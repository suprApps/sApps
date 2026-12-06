/**
 * The Hub's public door for guests (TASK-UI-031 EatOut, TASK-UI-032 catalogue). A second HTTP server,
 * separate from the owner's loopback UI server, and OFF unless the config turns it on.
 *
 *   GET  /public/v1/hubs/<hubId>/catalogue?q=&category=  → { hub: { name }, categories, total, items }   any active Hub
 *   GET  /public/v1/hubs/<hubId>/menu    → { hub: { name }, items }   the public menu projection (Eatery)
 *   POST /public/v1/hubs/<hubId>/orders  → { order }                  a guest order (Eatery); body: GuestOrderRequest
 *   GET  /public/v1/hubs/<hubId>/reservations/availability?date=&partySize=  → { availability }  (Eatery)
 *   POST /public/v1/hubs/<hubId>/reservations  → { reservation }   a reservation request; body: ReservationRequest
 *   GET  /public/v1/hubs/<hubId>/reservations/status/<token> → { status }  waiting | accepted | declined
 *   GET  /public/v1/hubs/<hubId>/orders/status/<token> → { status }   waiting | accepted | declined, for the token's holder only
 *   GET  /eatout/..., /catalogue/...     → the UI's SPA shell (consumer pages only)
 *   GET  /_app/..., /manifest.webmanifest, /favicon.*, /icon*  → UI build assets
 *   anything else                        → 404
 *
 * What it never does: no owner API (/api/ is not served here), no token, no cookies, no CORS. It
 * answers for one Hub only, and only while that Hub is `active` (the menu and orders also need an
 * Eatery); otherwise every route is 404 NOT_FOUND (a closed Hub looks like no Hub). It sends only the
 * public listing fields and the guest's own receipt. Limits: JSON only, 16 KiB body; per address 60
 * menu or catalogue reads a minute and 5 orders in 10 minutes; at most 60 orders a minute in all
 * (429 TOO_MANY_REQUESTS).
 *
 * With `tls` (a certificate and its key, PEM) it speaks HTTPS only: TLS 1.2 or newer, and every
 * answer carries Strict-Transport-Security so a browser keeps to HTTPS. Without `tls` it speaks plain
 * HTTP, which is only fit for a LAN or behind a proxy that does TLS.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";
import { getHubPublicProfile } from "@sapps/hub-tenancy";
import {
  AvailabilityQuerySchema, CatalogueQuerySchema, GuestOrderRefused, guestOrderStatus, menuEnabled, placeGuestOrder, placeReservation,
  publicCatalogue, publicMenu, reservationAvailability, ReservationRefused, reservationStatus,
} from "@sapps/erp-domain";
import type { Hub } from "./startHub.js";

export type PublicServerOptions = {
  /** The Hub's id in the tenancy record; also the id in the public URLs. */
  hubId: string;
  /** Where to listen, e.g. "0.0.0.0" to accept other machines. No default: it must be chosen. */
  host: string;
  port: number;
  /** The UI build (packages/ui/build). Without it, only /public/v1/ is served. */
  staticDir?: string;
  /** Serve HTTPS with this certificate (chain) and private key, both PEM. Without it: plain HTTP. */
  tls?: { cert: string; key: string };
  limits?: Partial<typeof DEFAULT_LIMITS>;
  now?: () => number;
};

export class InvalidTlsConfig extends Error {
  constructor(detail: string) {
    super(`InvalidTlsConfig: ${detail}`);
    this.name = "InvalidTlsConfig";
  }
}

/** One year; no includeSubDomains, since the Hub cannot speak for other hosts on the domain. */
const HSTS = "max-age=31536000";

/**
 * Check a certificate and key before listening, so a bad pair stops the start with a plain message
 * instead of failing on the first guest. Returns the certificate's end of validity.
 */
export function checkTlsPair(tls: { cert: string; key: string }, now: Date = new Date()): { validTo: Date } {
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(tls.cert);
  } catch {
    throw new InvalidTlsConfig("the certificate is not a PEM certificate");
  }
  let key;
  try {
    key = createPrivateKey(tls.key);
  } catch {
    throw new InvalidTlsConfig("the key is not a PEM private key");
  }
  if (!cert.checkPrivateKey(key)) throw new InvalidTlsConfig("the key does not belong to the certificate");
  const validTo = new Date(cert.validTo);
  if (validTo.getTime() <= now.getTime()) throw new InvalidTlsConfig(`the certificate expired on ${validTo.toISOString()}`);
  if (new Date(cert.validFrom).getTime() > now.getTime()) throw new InvalidTlsConfig("the certificate is not valid yet");
  return { validTo };
}

export const DEFAULT_LIMITS = {
  menuPerMinute: 60,
  ordersPer10Minutes: 5,
  ordersPerMinuteTotal: 60,
  /** How many client addresses are tracked at once; the oldest are dropped. */
  trackedClients: 10_000,
};

export type PublicServer = {
  readonly url: string;
  readonly port: number;
  /** True when it speaks HTTPS. */
  readonly secure: boolean;
  close(): Promise<void>;
};

const MAX_BODY = 16 * 1024;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon",
};
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const PLAIN_HEADERS: Record<string, string> = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY" };

class PublicError extends Error {
  constructor(readonly status: number, readonly code: string, readonly reason?: string) {
    super(code);
  }
}

/** Fixed-window counters per key; the oldest keys go first when the table is full. */
function windowCounter(limit: number, windowMs: number, maxKeys: number, now: () => number) {
  const hits = new Map<string, { start: number; count: number }>();
  return (key: string): boolean => {
    const t = now();
    let h = hits.get(key);
    if (!h || t - h.start >= windowMs) {
      hits.delete(key);
      h = { start: t, count: 0 };
      hits.set(key, h);
      if (hits.size > maxKeys) hits.delete(hits.keys().next().value!);
    }
    h.count++;
    return h.count <= limit;
  };
}

export async function startPublicServer(hub: Hub, options: PublicServerOptions): Promise<PublicServer> {
  if (options.tls) checkTlsPair(options.tls);
  const secure = Boolean(options.tls);
  const BASE_HEADERS = secure ? { ...PLAIN_HEADERS, "strict-transport-security": HSTS } : PLAIN_HEADERS;
  const limits = { ...DEFAULT_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const root = options.staticDir ? resolve(options.staticDir) : null;
  const menuLimit = windowCounter(limits.menuPerMinute, 60_000, limits.trackedClients, now);
  const orderLimit = windowCounter(limits.ordersPer10Minutes, 600_000, limits.trackedClients, now);
  const orderTotal = windowCounter(limits.ordersPerMinuteTotal, 60_000, 1, now);
  const base = `/public/v1/hubs/${options.hubId}`;

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { ...BASE_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };

  /** The Hub as a guest may see it, or null when it is not open to guests (menu and orders: Eateries only). */
  const openHub = (eateryOnly: boolean) => {
    const profile = getHubPublicProfile(hub.tenancyDb, options.hubId);
    return profile && profile.status === "active" && (!eateryOnly || menuEnabled(profile.vertical)) ? profile : null;
  };

  /** ?q=&category= : each key once, nothing else. */
  const catalogueQuery = (url: URL): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [key, value] of url.searchParams) {
      if (key in out) throw new PublicError(400, "BAD_QUERY");
      out[key] = value;
    }
    return out;
  };

  async function readJson(req: IncomingMessage): Promise<unknown> {
    if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new PublicError(415, "JSON_REQUIRED");
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > MAX_BODY) throw new PublicError(413, "BODY_TOO_LARGE");
      chunks.push(chunk as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new PublicError(400, "BAD_JSON");
    }
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL, client: string): Promise<void> {
    const path = url.pathname;
    if (path === `${base}/catalogue`) {
      if (req.method !== "GET") throw new PublicError(405, "METHOD_NOT_ALLOWED");
      if (!menuLimit(client)) throw new PublicError(429, "TOO_MANY_REQUESTS");
      const profile = openHub(false);
      if (!profile) throw new PublicError(404, "NOT_FOUND");
      const query = CatalogueQuerySchema.safeParse(catalogueQuery(url));
      if (!query.success) throw new PublicError(400, "BAD_QUERY");
      return send(res, 200, { hub: { name: profile.name }, ...publicCatalogue(hub.erpDb, options.hubId, query.data) });
    }
    if (path === `${base}/reservations/availability`) {
      if (req.method !== "GET") throw new PublicError(405, "METHOD_NOT_ALLOWED");
      if (!menuLimit(client)) throw new PublicError(429, "TOO_MANY_REQUESTS");
      if (!openHub(true)) throw new PublicError(404, "NOT_FOUND");
      const q = catalogueQuery(url);
      if (Object.keys(q).some((k) => k !== "date" && k !== "partySize") || !/^\d{1,3}$/.test(q.partySize ?? "")) throw new PublicError(400, "BAD_QUERY");
      const query = AvailabilityQuerySchema.safeParse({ date: q.date, partySize: Number(q.partySize) });
      if (!query.success) throw new PublicError(400, "BAD_QUERY");
      return send(res, 200, { availability: reservationAvailability(hub.erpDb, options.hubId, query.data, new Date(now())) });
    }
    if (url.search !== "") throw new PublicError(400, "BAD_QUERY");
    const reservationOf = /^\/reservations\/status\/([^/]+)$/.exec(path.slice(base.length));
    if (path.startsWith(`${base}/`) && reservationOf) {
      if (req.method !== "GET") throw new PublicError(405, "METHOD_NOT_ALLOWED");
      if (!menuLimit(client)) throw new PublicError(429, "TOO_MANY_REQUESTS");
      if (!openHub(true)) throw new PublicError(404, "NOT_FOUND");
      const status = reservationStatus(hub.erpDb, decodeURIComponent(reservationOf[1]!));
      if (!status) throw new PublicError(404, "NOT_FOUND");
      return send(res, 200, { status });
    }
    if (path === `${base}/reservations`) {
      if (req.method !== "POST") throw new PublicError(405, "METHOD_NOT_ALLOWED");
      if (!openHub(true)) throw new PublicError(404, "NOT_FOUND");
      if (!orderLimit(client) || !orderTotal("all")) throw new PublicError(429, "TOO_MANY_REQUESTS");
      const input = await readJson(req);
      try {
        return send(res, 201, { reservation: placeReservation(hub.erpDb, options.hubId, input, { now: new Date(now()) }) });
      } catch (error) {
        if (error instanceof ReservationRefused) throw new PublicError(422, "RESERVATION_REFUSED", error.reason);
        throw error;
      }
    }
    const statusOf = /^\/orders\/status\/([^/]+)$/.exec(path.slice(base.length));
    if (path.startsWith(`${base}/`) && statusOf) {
      if (req.method !== "GET") throw new PublicError(405, "METHOD_NOT_ALLOWED");
      if (!menuLimit(client)) throw new PublicError(429, "TOO_MANY_REQUESTS");
      if (!openHub(true)) throw new PublicError(404, "NOT_FOUND");
      const status = guestOrderStatus(hub.erpDb, decodeURIComponent(statusOf[1]!));
      if (!status) throw new PublicError(404, "NOT_FOUND");
      return send(res, 200, { status });
    }
    if (path === `${base}/menu`) {
      if (req.method !== "GET") throw new PublicError(405, "METHOD_NOT_ALLOWED");
      if (!menuLimit(client)) throw new PublicError(429, "TOO_MANY_REQUESTS");
      const profile = openHub(true);
      if (!profile) throw new PublicError(404, "NOT_FOUND");
      return send(res, 200, { hub: { name: profile.name }, items: publicMenu(hub.erpDb, options.hubId) });
    }
    if (path === `${base}/orders`) {
      if (req.method !== "POST") throw new PublicError(405, "METHOD_NOT_ALLOWED");
      if (!openHub(true)) throw new PublicError(404, "NOT_FOUND");
      if (!orderLimit(client) || !orderTotal("all")) throw new PublicError(429, "TOO_MANY_REQUESTS");
      const input = await readJson(req);
      try {
        return send(res, 201, { order: placeGuestOrder(hub.erpDb, options.hubId, input) });
      } catch (error) {
        if (error instanceof GuestOrderRefused) throw new PublicError(422, "ORDER_REFUSED", error.reason);
        throw error;
      }
    }
    throw new PublicError(404, "NOT_FOUND");
  }

  async function file(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (!root || (req.method !== "GET" && req.method !== "HEAD")) throw new PublicError(404, "NOT_FOUND");
    const asset = path.startsWith("/_app/") || /^\/(manifest\.webmanifest|favicon\.[a-z]+|icon[\w.-]*\.(png|svg))$/.test(path);
    const page = ["/eatout", "/catalogue"].some((p) => path === p || path.startsWith(`${p}/`));
    if (!asset && !page) throw new PublicError(404, "NOT_FOUND");
    const target = page ? join(root, "index.html") : normalize(join(root, decodeURIComponent(path)));
    if (!target.startsWith(root + sep)) throw new PublicError(404, "NOT_FOUND");
    const isFile = await stat(target).then((s) => s.isFile(), () => false);
    if (!isFile) throw new PublicError(404, "NOT_FOUND");
    const bytes = await readFile(target);
    const type = TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      ...BASE_HEADERS, "content-type": type,
      "cache-control": target.includes(`${sep}_app${sep}immutable${sep}`) ? "public, max-age=31536000, immutable" : "no-cache",
      ...(type.startsWith("text/html") ? { "content-security-policy": CSP } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : bytes);
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://x");
        const path = url.pathname;
        const client = req.socket.remoteAddress ?? "unknown";
        if (path.startsWith("/public/")) await api(req, res, url, client);
        else await file(req, res, path);
      } catch (error) {
        if (res.headersSent) return void res.end();
        if (error instanceof PublicError) return send(res, error.status, { code: error.code, ...(error.reason ? { reason: error.reason } : {}) });
        hub.bus.emit("BusError", { event: "public-server", error });
        send(res, 500, { code: "INTERNAL" });
      }
    })();
  };
  const server: Server = options.tls
    ? createTlsServer({ cert: options.tls.cert, key: options.tls.key, minVersion: "TLSv1.2" }, handler)
    : createServer(handler);
  // A failed handshake (plain HTTP to the TLS port, an old client) is the client's problem, not the Hub's.
  server.on("tlsClientError", (_error, socket) => socket.destroy());
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  server.maxHeadersCount = 50;

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(options.port, options.host, () => ok());
  });
  const port = (server.address() as AddressInfo).port;
  const shown = options.host.includes(":") ? `[${options.host}]` : options.host;
  return {
    url: `${secure ? "https" : "http"}://${shown}:${port}/eatout/${options.hubId}`,
    secure,
    port,
    close: () => new Promise<void>((ok) => {
      server.closeAllConnections();
      server.close(() => ok());
    }),
  };
}
