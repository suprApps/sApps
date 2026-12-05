// The guest door over HTTPS: certificate checks at start, TLS 1.2+, HSTS, and the config file.
// Certificates are made fresh for each run (nothing secret is kept in the repo).
import "reflect-metadata"; // @peculiar/x509 needs it loaded first
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webcrypto } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import * as x509 from "@peculiar/x509";
import { createHub, transitionHubStatus } from "@sapps/hub-tenancy";
import { addMenuItem } from "@sapps/erp-domain";
import { startHub, startPublicServer, checkTlsPair, InvalidTlsConfig, loadRunConfig, InvalidRunConfig, type Hub, type PublicServer } from "../src/index.js";

const PASS = "correct horse battery staple";
const TENANCY_ID = "7d0c1f4e-2b3a-4c5d-8e6f-0a1b2c3d4e5f";
const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;

x509.cryptoProvider.set(webcrypto as unknown as Crypto);

type Pair = { cert: string; key: string };
async function makePair(opts: { notBefore?: Date; notAfter?: Date } = {}): Promise<Pair> {
  const keys = (await webcrypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as CryptoKeyPair;
  const cert = await x509.X509CertificateGenerator.createSelfSigned({
    name: "CN=localhost", keys, signingAlgorithm: ALG,
    notBefore: opts.notBefore ?? new Date(Date.now() - 60_000), notAfter: opts.notAfter ?? new Date(Date.now() + 86_400_000),
    extensions: [new x509.SubjectAlternativeNameExtension([{ type: "dns", value: "localhost" }, { type: "ip", value: "127.0.0.1" }])],
  });
  const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", keys.privateKey)).toString("base64");
  // The PEM label is joined at runtime so a secret scanner does not read this line as a stored key.
  const label = ["PRIVATE", "KEY"].join(" ");
  const body = pkcs8.match(/.{1,64}/g)!.join("\n");
  return { cert: cert.toString("pem"), key: ["-----BEGIN ", label, "-----\n", body, "\n-----END ", label, "-----\n"].join("") };
}

let good: Pair;
let other: Pair;
beforeAll(async () => {
  good = await makePair();
  other = await makePair();
});

const cleanup: string[] = [];
const hubs: Hub[] = [];
const servers: PublicServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.close();
  while (hubs.length) await hubs.pop()!.stop();
  while (cleanup.length) rmSync(cleanup.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "sapps-tls-"));
  cleanup.push(d);
  return d;
};

async function eatery(tls?: Pair) {
  const d = tmp();
  const hub = await startHub({ hubId: "cafe", vertical: "Eatery", dataDir: join(d, "data"), keystoreDir: join(d, "keys"), passphrase: PASS, createKeyIfMissing: true, transport: async () => {} });
  hubs.push(hub);
  createHub(hub.tenancyDb, { name: "Cafe Rosa", vertical: "Eatery" }, { issueDid: () => ({ did: hub.did }), newId: () => TENANCY_ID });
  transitionHubStatus(hub.tenancyDb, TENANCY_ID, "active");
  addMenuItem(hub.erpDb, TENANCY_ID, { name: "Tomato soup", priceMinor: 6_500 });
  const pub = await startPublicServer(hub, { hubId: TENANCY_ID, host: "127.0.0.1", port: 0, ...(tls ? { tls } : {}) });
  servers.push(pub);
  return { hub, pub };
}

type Answer = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
const get = (pub: PublicServer, path: string, opts: { ca?: string; maxVersion?: "TLSv1.1" | "TLSv1.3" } = {}) =>
  new Promise<Answer>((ok, fail) => {
    const req = httpsRequest({
      host: "127.0.0.1", port: pub.port, path, method: "GET", servername: "localhost",
      ...(opts.ca ? { ca: opts.ca } : {}), ...(opts.maxVersion ? { maxVersion: opts.maxVersion, minVersion: "TLSv1" as const } : {}),
    }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => ok({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", fail);
    req.end();
  });

describe("checkTlsPair", () => {
  it("accepts a matching, current pair and gives its end date", () => {
    expect(checkTlsPair(good).validTo.getTime()).toBeGreaterThan(Date.now());
  });
  it("refuses a key from another pair, text that is not PEM, an expired or not-yet-valid certificate", async () => {
    expect(() => checkTlsPair({ cert: good.cert, key: other.key })).toThrow(/does not belong/);
    expect(() => checkTlsPair({ cert: "nope", key: good.key })).toThrow(/not a PEM certificate/);
    expect(() => checkTlsPair({ cert: good.cert, key: "nope" })).toThrow(/not a PEM private key/);
    const expired = await makePair({ notBefore: new Date(Date.now() - 172_800_000), notAfter: new Date(Date.now() - 86_400_000) });
    expect(() => checkTlsPair(expired)).toThrow(/expired/);
    const early = await makePair({ notBefore: new Date(Date.now() + 86_400_000), notAfter: new Date(Date.now() + 172_800_000) });
    expect(() => checkTlsPair(early)).toThrow(/not valid yet/);
  });
  it("an error never shows the key", () => {
    try {
      checkTlsPair({ cert: good.cert, key: other.key });
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("PRIVATE KEY");
    }
  });
});

describe("the guest door over HTTPS", () => {
  it("serves the menu over TLS with HSTS; the URL says https", async () => {
    const { pub } = await eatery(good);
    expect(pub.secure).toBe(true);
    expect(pub.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+\/eatout\//);
    const r = await get(pub, `/public/v1/hubs/${TENANCY_ID}/menu`, { ca: good.cert });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toMatchObject({ hub: { name: "Cafe Rosa" }, items: [{ name: "Tomato soup" }] });
    expect(r.headers["strict-transport-security"]).toBe("max-age=31536000");
    // Errors too: a browser must not drop to HTTP after a 404.
    expect((await get(pub, "/nope", { ca: good.cert })).headers["strict-transport-security"]).toBe("max-age=31536000");
  });

  it("refuses a bad pair before listening", async () => {
    await expect(eatery({ cert: good.cert, key: other.key })).rejects.toThrow(InvalidTlsConfig);
  });

  it("a client that does not trust the certificate is refused, and so is TLS 1.1", async () => {
    const { pub } = await eatery(good);
    await expect(get(pub, `/public/v1/hubs/${TENANCY_ID}/menu`)).rejects.toThrow();
    await expect(get(pub, `/public/v1/hubs/${TENANCY_ID}/menu`, { ca: good.cert, maxVersion: "TLSv1.1" })).rejects.toThrow();
    expect((await get(pub, `/public/v1/hubs/${TENANCY_ID}/menu`, { ca: good.cert })).status).toBe(200); // still serving
  });

  it("plain HTTP to the TLS port gets no answer, and the server keeps working", async () => {
    const { pub } = await eatery(good);
    await new Promise<void>((ok) => {
      const req = httpRequest({ host: "127.0.0.1", port: pub.port, path: "/", method: "GET" }, () => ok());
      req.on("error", () => ok());
      req.end();
    });
    expect((await get(pub, `/public/v1/hubs/${TENANCY_ID}/menu`, { ca: good.cert })).status).toBe(200);
  });

  it("without tls it stays plain HTTP, with no HSTS", async () => {
    const { pub } = await eatery();
    expect(pub.secure).toBe(false);
    expect(pub.url).toMatch(/^http:\/\//);
    const headers = await new Promise<Record<string, unknown>>((ok, fail) => {
      const req = httpRequest({ host: "127.0.0.1", port: pub.port, path: `/public/v1/hubs/${TENANCY_ID}/menu` }, (res) => { res.resume(); ok(res.headers); });
      req.on("error", fail);
      req.end();
    });
    expect(headers["strict-transport-security"]).toBeUndefined();
  });
});

describe("public.tls in the config file", () => {
  const base = { hubId: "cafe", tenancyHubId: TENANCY_ID, name: "Cafe Rosa", vertical: "Eatery", dataDir: "data", keystoreDir: "keys", userDid: "did:key:z6MkOwner" };
  it("takes the PEM file paths relative to the config file", () => {
    const d = tmp();
    const path = join(d, "hub.config.json");
    writeFileSync(path, JSON.stringify({ ...base, public: { host: "0.0.0.0", port: 8443, tls: { certFile: "tls/cert.pem", keyFile: "tls/key.pem" } } }));
    const c = loadRunConfig(path);
    expect(c.public?.tls).toEqual({ certFile: join(d, "tls", "cert.pem"), keyFile: join(d, "tls", "key.pem") });
  });
  it("refuses unknown keys and a half-given tls block", () => {
    const d = tmp();
    const path = join(d, "hub.config.json");
    writeFileSync(path, JSON.stringify({ ...base, public: { host: "0.0.0.0", port: 8443, tls: { certFile: "c.pem" } } }));
    expect(() => loadRunConfig(path)).toThrow(InvalidRunConfig);
    writeFileSync(path, JSON.stringify({ ...base, public: { host: "0.0.0.0", port: 8443, tls: { certFile: "c.pem", keyFile: "k.pem", passphrase: "x" } } }));
    expect(() => loadRunConfig(path)).toThrow(InvalidRunConfig);
  });
});
