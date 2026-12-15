// The "Is my Seednode working?" page: every case turns a health report into plain words, with no jargon and no secret.
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildReport, startHealth, type HealthReport, type StartupProblem } from "../src/health.js";
import { diagnose, renderStatusPage } from "../src/statusPage.js";
import type { TunnelStatus } from "../src/tunnel.js";

const CODE = "SEED-ABCD-EFGH-JKLM";
const SECRET = "correct horse battery staple";
const DID = "did:key:z6MkTestTestTestTest";
const NOW = new Date("2026-12-15T12:00:00Z");

const tunnel = (p: Partial<TunnelStatus> = {}): TunnelStatus => ({
  state: "up", host: "x.trycloudflare.com", address: "/dns4/x.trycloudflare.com/tcp/443/tls/ws", changedAt: NOW.toISOString(), lastError: "C:\\secret\\path", starts: 1, reason: null, nextAttemptAt: null, ...p,
});
const report = (p: { tunnel?: TunnelStatus | null; problem?: StartupProblem; internet?: boolean | null; healthPortBusy?: boolean; stopped?: boolean; ownAddress?: boolean } = {}): HealthReport => {
  const r = buildReport({ did: DID, version: "0.1.5", addr: "/dns4/x.trycloudflare.com/tcp/443/tls/ws/p2p/12D3KooWabc", joinCode: CODE, tunnel: "tunnel" in p ? p.tunnel! : tunnel(), name: "shop-seednode",
    ...(p.problem ? { problem: p.problem } : {}), ...(p.internet !== undefined ? { internet: p.internet } : {}), ...(p.healthPortBusy ? { healthPortBusy: true } : {}), ...(p.ownAddress ? { ownAddress: true } : {}) }, NOW);
  return p.stopped ? { ...r, overall: "stopped" } : r;
};

const DENY = [/\bDID\b/, /relay/i, /tunnel/i, /multiaddr/i, /peer/i, /libp2p/i, /JSON/i, /did:key/i, /cloudflare/i, /trycloudflare/i, /12D3/];
const visibleText = (html: string): string => html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ");

const cases: Array<[string, HealthReport, string, string, string]> = [
  ["healthy", report(), "green", "working", "Your Seednode is working"],
  ["own address, no tunnel", report({ tunnel: null }), "green", "working", "Your Seednode is working"],
  ["own address given, listening", report({ tunnel: null, ownAddress: true }), "green", "working", "Others reach it at the address you gave"],
  ["own address, bad passphrase stays red", report({ tunnel: null, ownAddress: true, problem: "bad_passphrase" }), "red", "bad_passphrase", "type your passphrase again"],
  ["own address, stopped stays red", report({ tunnel: null, ownAddress: true, stopped: true }), "red", "stopped", "Your Seednode is stopped."],
  ["own address, status port busy stays red", report({ tunnel: null, ownAddress: true, healthPortBusy: true }), "red", "status_port_busy", "Another program is using the number 4199"],
  ["public address down", report({ tunnel: tunnel({ state: "down", address: null, reason: "exited" }), internet: true }), "red", "address_down", "Restart this computer."],
  ["service stopped", report({ tunnel: tunnel({ state: "down", address: null, reason: "exited" }) }), "red", "address_down", "Restart this computer."],
  ["no internet (probe)", report({ tunnel: tunnel({ state: "down", address: null, reason: "exited" }), internet: false }), "red", "no_internet", "Check that Wi-Fi is on"],
  ["no internet (reason)", report({ tunnel: tunnel({ state: "down", address: null, reason: "no_internet" }) }), "red", "no_internet", "Check that Wi-Fi is on"],
  ["busy (429)", report({ tunnel: tunnel({ state: "down", address: null, reason: "rate_limited", nextAttemptAt: new Date(NOW.getTime() + 120_000).toISOString() }) }), "amber", "busy", "try again by itself at"],
  ["starting", report({ tunnel: tunnel({ state: "starting", address: null }) }), "amber", "starting", "Wait a minute"],
  ["port busy (Seednode port)", report({ problem: "port_busy", tunnel: null }), "red", "port_busy", "another program"],
  ["port busy (status page port)", report({ healthPortBusy: true }), "red", "status_port_busy", "Another program is using the number 4199"],
  ["bad passphrase", report({ problem: "bad_passphrase", tunnel: null }), "red", "bad_passphrase", "type your passphrase again"],
  ["bad settings", report({ problem: "bad_settings", tunnel: null }), "red", "bad_settings", "not allowed"],
  ["stopped", report({ stopped: true }), "red", "stopped", "Your Seednode is stopped."],
];

describe("status page wording", () => {
  it.each(cases)("%s", (_n, r, color, kase, text) => {
    const v = diagnose(r);
    expect(v.color).toBe(color);
    expect(v.case).toBe(kase);
    const html = renderStatusPage(r);
    expect(html.toLowerCase()).toContain(text.toLowerCase());
    expect(html).toContain(v.title);
    if (color === "red") expect(v.steps.length).toBeGreaterThan(0); // every red case has a fix
    if (color === "green") expect(v.steps).toHaveLength(0);
  });

  it("a 429 says when it will try again, as HH:MM", () => {
    expect(renderStatusPage(cases.find((c) => c[0] === "busy (429)")![1])).toMatch(/again by itself at \d{1,2}:\d{2}/);
  });

  it("no case holds jargon or a secret", () => {
    for (const [name, r] of cases) {
      const html = renderStatusPage({ ...r, seednodeDid: DID });
      const text = visibleText(html);
      for (const re of DENY) expect(text, `${name}: ${re}`).not.toMatch(re);
      expect(html, name).not.toContain(SECRET);
      expect(html, name).not.toContain("C:\\secret"); // the last error line never reaches the page
      expect(html, name).not.toContain(DID);
      expect(html, name).not.toMatch(/https?:\/\/(?!127\.0\.0\.1)/); // no external font, script or picture
    }
  });

  it("shows the name, the connection code with a Copy button, 'Safety limits: on', and refreshes every 5 s", () => {
    const html = renderStatusPage(report());
    expect(html).toContain("shop-seednode");
    expect(html).toContain(CODE);
    expect(html).toContain(">Copy<");
    expect(html).toContain("Safety limits: <b>on</b>");
    expect(html).toContain('<meta http-equiv="refresh" content="5">');
    expect(html).not.toMatch(/<(link|img|iframe)\b|src=/i);
  });

  it("escapes a name", () => {
    expect(renderStatusPage({ ...report(), name: "<script>x</script>" })).not.toContain("<script>x");
  });
});

describe("status page server and file", () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
  const dir = () => { const d = mkdtempSync(join(tmpdir(), "sapps-page-")); dirs.push(d); return d; };

  it("serves the page at / and keeps /health as JSON, only for a loopback Host", async () => {
    const d = dir();
    const h = await startHealth({ port: 0, statusFile: join(d, "status", "health.json"), report: () => report() });
    try {
      const base = `http://127.0.0.1:${h.port}`;
      const page = await fetch(`${base}/`);
      expect(page.headers.get("content-type")).toContain("text/html");
      expect(await page.text()).toContain("Your Seednode is working");
      const json = await (await fetch(`${base}/health`)).json() as { overall: string };
      expect(json.overall).toBe("ok");
      expect((await fetch(`${base}/other`)).status).toBe(404);
      expect(readFileSync(join(d, "status", "status.html"), "utf8")).toContain("Your Seednode is working");
    } finally { await h.stop(); }
  });

  it("port busy: writes the status files anyway, and the file says so", async () => {
    const d = dir();
    const blocker = createServer();
    await new Promise<void>((ok) => blocker.listen(0, "127.0.0.1", ok));
    const busyPort = (blocker.address() as { port: number }).port;
    let health: Awaited<ReturnType<typeof startHealth>> | null = null;
    try {
      health = await startHealth({ port: busyPort, statusFile: join(d, "health.json"), report: () => report({ healthPortBusy: Boolean(health?.listenError) }) });
      expect(health.port).toBeNull();
      health.update();
      expect(readFileSync(join(d, "status.html"), "utf8")).toContain("Another program is using the number 4199");
      expect(JSON.parse(readFileSync(join(d, "health.json"), "utf8")).healthPortBusy).toBe(true);
    } finally {
      await health?.stop();
      await new Promise<void>((ok) => blocker.close(() => ok()));
    }
  });

  it("the file page turns red by itself when it is old (the Seednode stopped)", () => {
    const html = renderStatusPage({ ...report(), updatedAt: "2026-01-01T00:00:00Z" });
    expect(html).toContain("Date.now()-Date.parse(");
    expect(html).toContain("Your Seednode may be stopped");
  });

  it("the stop writes a red 'stopped' page", async () => {
    const d = dir();
    const h = await startHealth({ port: 0, statusFile: join(d, "health.json"), report: () => report() });
    await h.stop();
    expect(readFileSync(join(d, "status.html"), "utf8")).toContain("Your Seednode is stopped.");
  });
});

describe("status page edge cases", () => {
  it("busy without a retry time, or with an unreadable one, says 'in a few minutes' and shows no clock time", () => {
    for (const nextAttemptAt of [null, "not-a-date"]) {
      const v = diagnose(report({ tunnel: tunnel({ state: "down", address: null, reason: "rate_limited", nextAttemptAt }) }));
      expect(v.case).toBe("busy");
      expect(v.reason).toContain("in a few minutes");
      expect(v.reason).not.toContain(" at ");
    }
  });
  it("an unreadable update time leaves the 'Checked at' time empty and a given refresh time is used", () => {
    const html = renderStatusPage({ ...report(), updatedAt: "garbage" }, { refreshSeconds: 9 });
    expect(html).toContain("Checked at . This page");
    expect(html).toContain('content="9"');
    expect(html).toContain("every 9 seconds");
  });
  it("with no connection code it says so and shows no copy button; the default refresh is 5 seconds", () => {
    const html = renderStatusPage({ ...report(), joinCode: null });
    expect(html).toContain("Your connection code shows here when your Seednode is ready.");
    expect(html).not.toContain('id="copy"');
    expect(html).toContain('content="5"');
  });
  it("a problem outranks a stopped Seednode, and the stopped case names the Start button in Services", () => {
    expect(diagnose({ ...report({ problem: "other", tunnel: null }), overall: "stopped" }).case).toBe("cannot_start");
    const v = diagnose(report({ stopped: true }));
    expect(v.case).toBe("stopped");
    expect(v.steps.join(" ")).toContain("Services");
  });
});
