/**
 * The Hub-to-UI API: a small HTTP server on this computer only, serving the UI build and /api/.
 *
 *   const ui = await startUiServer(hub, { hubId, userDid, staticDir })
 *   console.log(ui.url)   // http://127.0.0.1:<port>/#token=...   open this in the browser
 *
 * Routes:
 *   GET  /api/hub         → { name, vertical, status, networkMode }       (Hub record + live network)
 *   GET  /api/events      → server-sent events: network mode, Hub status, queue size, stale modules (uiEvents.ts)
 *   POST /api/agent/chat  → { code: "OK", content, toolResults } | { code, message }
 *                           body { messages: [{ role: "user" | "assistant", content }] }
 *   GET  /api/p2i/...     → plans, inventory log, lots (uiP2iRoutes.ts)
 *   GET  /api/bom[/<id>]  → BOM list, one costed BOM tree (uiBomRoutes.ts)
 *   GET  /api/p2p/orders[/<id>], POST /api/p2p/exceptions/<id>/resolve → purchasing (uiP2pRoutes.ts)
 *   GET  /api/o2c/orders[/<id>], /api/o2c/invoices/<id> → sales, leases, invoices (uiO2cRoutes.ts)
 *   GET  /api/supply-chain/shipments[/<id>] → shipments, custody timeline (uiSupplyChainRoutes.ts)
 *   GET  /api/onboarding, POST /api/onboarding/seat-block | activate → draft Hub setup (uiOnboardingRoutes.ts)
 *   GET|POST /api/menu, PATCH /api/menu/<id> → the Eatery's menu, owner side (uiMenuRoutes.ts)
 *   POST /api/guest-orders/<id>/accept | decline → the owner decides on a guest order (uiGuestOrderRoutes.ts)
 *   GET|PUT /api/reservations/settings, GET /api/reservations, POST .../<id>/accept|decline  reservations (uiReservationRoutes.ts)
 *   anything else         → a file from `staticDir`, or the SPA shell (index.html)
 *
 * Who may call it:
 *   - Bound to a loopback address only (127.0.0.1 by default); any other host is refused at start.
 *   - Every /api/ call needs `Authorization: Bearer <token>`. The token is random (32 bytes), made at
 *     start, and only shown in `url` (after #, so the browser never sends it to a server or a log).
 *   - The Host header must name this server (blocks DNS rebinding); an Origin header, when sent, must be
 *     this server's (blocks other web pages). No CORS headers are sent.
 *   - The chat runs as `userDid`, which must be an active user of the Hub (the agent layer checks).
 *
 * Request limits: JSON only, 256 KiB body, 50 messages, 4 000 characters each. Errors say what kind of
 * problem it was and nothing else; no stack, no internal detail.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";
import { z } from "zod";
import { getHubPublicProfile, getHubUserName } from "@sapps/hub-tenancy";
import type { Hub } from "./startHub.js";
import { AgentUserNotAllowed } from "./agentWiring.js";
import { p2iRoute, PlanNotReadyError } from "./uiP2iRoutes.js";
import { bomRoute } from "./uiBomRoutes.js";
import { p2pRoute } from "./uiP2pRoutes.js";
import { o2cRoute } from "./uiO2cRoutes.js";
import { supplyChainRoute } from "./uiSupplyChainRoutes.js";
import { onboardingRoute } from "./uiOnboardingRoutes.js";
import { createUiEventStreams } from "./uiEvents.js";
import { isMenuPath, menuRoute } from "./uiMenuRoutes.js";
import { guestOrderNeedsBody, guestOrderRoute, isGuestOrderPath } from "./uiGuestOrderRoutes.js";
import { isReservationPath, reservationNeedsBody, reservationRoute } from "./uiReservationRoutes.js";
import { RouteError } from "./uiRouteKit.js";

export type UiServerOptions = {
  /** The Hub's id in the tenancy record (hubs.hub_id). */
  hubId: string;
  /** Who uses this UI: an active roster member (the owner on a single-user Hub). */
  userDid: string;
  /** The UI build (packages/ui/build). Without it, only /api/ is served. */
  staticDir?: string;
  /** Loopback only. Default 127.0.0.1. */
  host?: string;
  /** Default 0 (any free port). */
  port?: number;
  /** For tests. Default: a fresh random token. */
  token?: string;
  /** For tests: how long a seat purchase waits for the Seednode ACK. Default 10 s. */
  seatAckTimeoutMs?: number;
  /** For tests: how often the event stream sends a keep-alive comment. Default 15 s. */
  heartbeatMs?: number;
};

export type UiServer = {
  /** Open this in the browser. Holds the access token after "#". */
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
};

export class InvalidUiServerConfig extends Error {
  constructor(detail: string) {
    super(`InvalidUiServerConfig: ${detail}`);
    this.name = "InvalidUiServerConfig";
  }
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const MAX_BODY = 256 * 1024;

const ChatBodySchema = z.strictObject({
  messages: z.array(z.strictObject({ role: z.enum(["user", "assistant"]), content: z.string().max(4_000) })).min(1).max(50),
});

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json\b/i.test(req.headers["content-type"] ?? "")) throw new HttpError(415, "JSON_REQUIRED");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "BODY_TOO_LARGE");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "BAD_JSON");
  }
}

function sameToken(given: string, expected: Buffer): boolean {
  const g = Buffer.from(given, "utf8");
  return g.length === expected.length && timingSafeEqual(g, expected);
}

export async function startUiServer(hub: Hub, options: UiServerOptions): Promise<UiServer> {
  const host = options.host ?? "127.0.0.1";
  if (!LOOPBACK.has(host)) throw new InvalidUiServerConfig("host must be a loopback address (127.0.0.1, ::1 or localhost)");
  if (typeof options.userDid !== "string" || !options.userDid.startsWith("did:")) throw new InvalidUiServerConfig("userDid must be a DID");
  const token = options.token ?? randomBytes(32).toString("base64url");
  if (token.length < 32) throw new InvalidUiServerConfig("token is too short");
  const tokenBytes = Buffer.from(token, "utf8");
  const root = options.staticDir ? resolve(options.staticDir) : null;
  let port = 0;

  const events = createUiEventStreams(hub, { hubId: options.hubId, ...(options.heartbeatMs !== undefined ? { heartbeatMs: options.heartbeatMs } : {}) });
  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const allowedOrigins = () => new Set([...allowedHosts()].map((h) => `http://${h}`));

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const auth = req.headers["authorization"] ?? "";
    if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7), tokenBytes)) throw new HttpError(401, "UNAUTHORIZED");

    if (path === "/api/hub" && req.method === "GET") {
      const profile = getHubPublicProfile(hub.tenancyDb, options.hubId);
      if (!profile) throw new HttpError(404, "HUB_NOT_PROVISIONED");
      return send(res, 200, { name: profile.name, vertical: profile.vertical, status: profile.status, networkMode: hub.networkStatus() });
    }

    if (path === "/api/events") {
      if (req.method !== "GET") throw new HttpError(405, "METHOD_NOT_ALLOWED");
      if (!events.open(req, res)) throw new HttpError(503, "TOO_MANY_STREAMS");
      return;
    }

    if (path === "/api/agent/chat" && req.method === "POST") {
      if (!hub.agent) throw new HttpError(404, "NO_AGENT");
      const body = ChatBodySchema.safeParse(await readJson(req));
      if (!body.success) throw new HttpError(400, "BAD_REQUEST");
      let reply;
      try {
        reply = await hub.agent.converse(hub.agent.session(), { userDid: options.userDid, messages: body.data.messages });
      } catch (error) {
        if (error instanceof AgentUserNotAllowed) throw new HttpError(403, "USER_NOT_ALLOWED");
        throw error;
      }
      if (reply.code !== "OK") return send(res, 200, { code: reply.code, message: reply.message });
      return send(res, 200, { code: "OK", content: reply.content, toolResults: reply.toolResults });
    }

    try {
      const onboarding = await onboardingRoute(
        { tenancyDb: hub.tenancyDb, hubId: options.hubId, userDid: options.userDid, seatAck: hub.seatAck, ...(options.seatAckTimeoutMs !== undefined ? { ackTimeoutMs: options.seatAckTimeoutMs } : {}) },
        req.method ?? "GET", new URL(req.url ?? "/", "http://x"),
      );
      if (onboarding !== null) return send(res, 200, onboarding);
      const deps = {
        erpDb: hub.erpDb, vertical: hub.vertical,
        actorDid: options.userDid,
        notify: { bus: hub.commandBus, fromHubDid: hub.did, vertical: hub.vertical, newId: randomUUID },
        writable: () => getHubPublicProfile(hub.tenancyDb, options.hubId)?.status === "active",
        nameOf: (did: string) => getHubUserName(hub.tenancyDb, options.hubId, did),
        // This Hub's own name from its record; any other Hub's from the name directory (self-declared).
        hubNameOf: (did: string) => (did === hub.did ? getHubPublicProfile(hub.tenancyDb, options.hubId)?.name ?? null : hub.hubName(did)),
      };
      const url = new URL(req.url ?? "/", "http://x");
      const method = req.method ?? "GET";
      if (isMenuPath(url.pathname)) {
        const input = method === "POST" || method === "PATCH" ? await readJson(req) : undefined;
        return send(res, 200, menuRoute({ ...deps, menuHubId: options.hubId }, method, url, input));
      }
      if (isReservationPath(url.pathname)) {
        const input = reservationNeedsBody(url.pathname, method) ? await readJson(req) : undefined;
        return send(res, 200, reservationRoute({ ...deps, reservationHubId: options.hubId }, method, url, input));
      }
      if (isGuestOrderPath(url.pathname)) {
        const input = guestOrderNeedsBody(url.pathname, method) ? await readJson(req) : undefined;
        return send(res, 200, guestOrderRoute(deps, method, url, input));
      }
      const body = p2iRoute(deps, method, url) ?? bomRoute(deps, method, url) ?? p2pRoute(deps, method, url)
        ?? o2cRoute(deps, method, url) ?? supplyChainRoute(deps, method, url);
      if (body !== null) return send(res, 200, body);
    } catch (error) {
      if (error instanceof PlanNotReadyError) return send(res, 409, { code: error.code, problems: error.problems });
      if (error instanceof RouteError) throw new HttpError(error.status, error.code);
      throw error;
    }

    throw new HttpError(path.startsWith("/api/agent") || path === "/api/hub" ? 405 : 404, "NOT_FOUND");
  }

  async function file(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (!root || (req.method !== "GET" && req.method !== "HEAD")) throw new HttpError(404, "NOT_FOUND");
    let target = normalize(join(root, decodeURIComponent(path)));
    if (target !== root && !target.startsWith(root + sep)) throw new HttpError(404, "NOT_FOUND");
    const isFile = await stat(target).then((s) => s.isFile(), () => false);
    if (!isFile) target = join(root, "index.html"); // the SPA shell answers every page route
    const bytes = await readFile(target).catch(() => null);
    if (!bytes) throw new HttpError(404, "NOT_FOUND");
    const type = TYPES[extname(target).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": target.includes(`${sep}_app${sep}immutable${sep}`) ? "public, max-age=31536000, immutable" : "no-cache",
      ...(type.startsWith("text/html") ? { "content-security-policy": CSP } : {}),
      ...(target.endsWith("service-worker.js") ? { "service-worker-allowed": "/" } : {}),
    });
    res.end(req.method === "HEAD" ? undefined : bytes);
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        if (!allowedHosts().has(req.headers.host ?? "")) throw new HttpError(421, "WRONG_HOST");
        const origin = req.headers.origin;
        if (origin !== undefined && !allowedOrigins().has(origin)) throw new HttpError(403, "WRONG_ORIGIN");
        const path = new URL(req.url ?? "/", "http://x").pathname;
        if (path.startsWith("/api/")) await api(req, res, path);
        else await file(req, res, path);
      } catch (error) {
        if (res.headersSent) return void res.end();
        if (error instanceof HttpError) return send(res, error.status, { code: error.code });
        hub.bus.emit("BusError", { event: "ui-server", error });
        send(res, 500, { code: "INTERNAL" });
      }
    })();
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 120_000;

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(options.port ?? 0, host, () => ok());
  });
  port = (server.address() as AddressInfo).port;
  const shown = host === "::1" ? "[::1]" : host;

  return {
    url: `http://${shown}:${port}/#token=${token}`,
    port,
    close: () => new Promise<void>((ok) => {
      server.closeAllConnections();
      server.close(() => ok());
    }),
  };
}
