// A tunnel restart long after the Seednode started: the new name gets its own DNS wait and grace, and the check uses the public IP.
import * as http from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalTunnelWatcher } from "../src/externalTunnel.js";
import { checkVia, makeCheck, resolvePublic, SEEDNODE_GET_REPLY } from "../src/tunnel.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 3_000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error("timeout"); await sleep(5); } };
const OLD = "old-fox-1111.trycloudflare.com";
const NEW = "new-fox-2222.trycloudflare.com";

describe("tunnel restart after a long Seednode run", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(1_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  function setup(o: { dns: () => boolean; check?: () => boolean }) {
    let host = OLD;
    const checked: string[] = [];
    const w = new ExternalTunnelWatcher({
      metricsPort: 1, pollIntervalMs: 10,
      metrics: async () => ({ host }),
      dnsReady: async () => o.dns(),
      check: async (h) => { checked.push(h); return o.check ? o.check() : true; },
    });
    return { w, checked, setHost: (h: string) => { host = h; } };
  }

  it("(a) stays starting, with no check, until public DNS has the new name, then goes up", async () => {
    let dns = true;
    const { w, checked, setHost } = setup({ dns: () => dns });
    w.start();
    try {
      await until(() => w.getStatus().state === "up");
      vi.setSystemTime(1_000_000 + 10 * 60_000); // Seednode has run 10 minutes
      dns = false; checked.length = 0;
      setHost(NEW);
      await until(() => w.getStatus().host === NEW);
      await sleep(80);
      expect(w.getStatus()).toMatchObject({ state: "starting", host: NEW, reason: null });
      expect(checked).toEqual([]); // the OS resolver was not asked, so no negative answer was cached
      dns = true;
      await until(() => w.getStatus().state === "up");
      expect(w.getStatus().address).toBe(`/dns4/${NEW}/tcp/443/tls/ws`);
    } finally { await w.stop(); }
  });

  it("(c) a name that never answers is starting inside the grace, red only after the grace counted from the name's first sighting", async () => {
    const { w, setHost } = setup({ dns: () => true, check: () => false });
    w.start();
    try {
      await sleep(60);
      expect(w.getStatus().state).toBe("starting"); // old name, never answered, 0 s
      vi.setSystemTime(1_000_000 + 10 * 60_000);
      setHost(NEW);
      await until(() => w.getStatus().host === NEW);
      await sleep(80);
      expect(w.getStatus().state).toBe("starting"); // 10 min after the Seednode start, but 0 s after the name
      vi.setSystemTime(1_000_000 + 10 * 60_000 + 61_000);
      await until(() => w.getStatus().state === "down");
      expect(w.getStatus().reason).toBe("not_answering");
    } finally { await w.stop(); }
  });

  it("when public DNS never answers, the check runs after 60 s from the name", async () => {
    const { w, checked } = setup({ dns: () => false });
    w.start();
    try {
      await sleep(60);
      expect(checked).toEqual([]);
      vi.setSystemTime(1_000_000 + 61_000);
      await until(() => w.getStatus().state === "up");
      expect(checked.length).toBeGreaterThan(0);
    } finally { await w.stop(); }
  });
});

describe("check through the public IP", () => {
  it("(b) makeCheck connects to the publicly resolved IP, not the OS answer", async () => {
    const via = vi.fn(async () => true);
    expect(await makeCheck(async () => ["104.16.231.132"], via)("x.trycloudflare.com", 500)).toBe(true);
    expect(via).toHaveBeenCalledWith("x.trycloudflare.com", "104.16.231.132", 500);
  });

  it("makeCheck falls back to the normal path when public DNS does not know the name", async () => {
    const via = vi.fn(async () => true);
    expect(await makeCheck(async () => [], via)("127.0.0.1:1", 500)).toBe(false);
    expect(via).not.toHaveBeenCalled();
  });

  it("checkVia sends the host name as Host, uses the given IP for the connection, and wants the 400 ws-only reply", async () => {
    let hostHeader = "";
    let reply = { code: 400, text: SEEDNODE_GET_REPLY };
    const srv = http.createServer((req, res) => { hostHeader = req.headers.host ?? ""; res.writeHead(reply.code).end(reply.text); });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const port = (srv.address() as { port: number }).port;
    try {
      // "no-such-name.invalid" cannot resolve: only the injected IP can make this connect.
      expect(await checkVia("no-such-name.invalid", "127.0.0.1", 1_000, http as never, port)).toBe(true);
      expect(hostHeader).toBe(`no-such-name.invalid:${port}`);
      reply = { code: 404, text: "not found" };
      expect(await checkVia("no-such-name.invalid", "127.0.0.1", 1_000, http as never, port)).toBe(false);
    } finally { srv.closeAllConnections(); await new Promise((ok) => srv.close(ok)); }
  });

  it("checkVia is false on a timeout and on a refused connection", async () => {
    const srv = http.createServer(() => { /* never answers */ });
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const port = (srv.address() as { port: number }).port;
    try {
      expect(await checkVia("no-such-name.invalid", "127.0.0.1", 150, http as never, port)).toBe(false);
    } finally { srv.closeAllConnections(); await new Promise((ok) => srv.close(ok)); }
    expect(await checkVia("no-such-name.invalid", "127.0.0.1", 500, http as never, 1)).toBe(false);
  });

  it("resolvePublic is empty for a name that cannot exist", async () => {
    expect(await resolvePublic("no-such-name.invalid")).toEqual([]);
  });
});
