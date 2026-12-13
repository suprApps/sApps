// Cloudflare TURN credentials helper: mocked fetch, no network.
import { describe, expect, it, vi } from "vitest";
import { describeIceServers, fetchCloudflareIceServers, TurnCredentialsError } from "../src/network/turn.js";

const ENV = { CF_TURN_KEY_ID: "key123", CF_TURN_API_TOKEN: "super-secret-token" };
const GOOD = { iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }, { urls: ["turn:turn.cloudflare.com:3478?transport=udp", "turns:turn.cloudflare.com:443?transport=tcp"], username: "u-secret", credential: "c-secret" }] };
const json = (body: unknown, status = 201) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as TurnCredentialsError);

describe("fetchCloudflareIceServers", () => {
  it("posts the ttl with the bearer token to the key's generate-ice-servers URL and returns the list", async () => {
    const f = vi.fn(async () => json(GOOD));
    const servers = await fetchCloudflareIceServers(ENV, { fetch: f as unknown as typeof fetch, ttlSeconds: 7200 });
    expect(servers).toEqual(GOOD.iceServers);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://rtc.live.cloudflare.com/v1/turn/keys/key123/credentials/generate-ice-servers");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer super-secret-token");
    expect(JSON.parse(init.body as string)).toEqual({ ttl: 7200 });
  });

  it("asks for the env vars when they are missing, without calling fetch", async () => {
    const f = vi.fn();
    const e = await fail(fetchCloudflareIceServers({ CF_TURN_KEY_ID: "k" }, { fetch: f as unknown as typeof fetch }));
    expect(e?.code).toBe("not_configured");
    expect(e?.message).toContain("CF_TURN_API_TOKEN");
    expect(f).not.toHaveBeenCalled();
  });

  it("rejects a key id that could change the URL", async () => {
    const e = await fail(fetchCloudflareIceServers({ ...ENV, CF_TURN_KEY_ID: "a/../b" }, { fetch: vi.fn() as unknown as typeof fetch }));
    expect(e?.code).toBe("not_configured");
  });

  it("names a wrong key or token (401) and never prints either", async () => {
    const e = await fail(fetchCloudflareIceServers(ENV, { fetch: (async () => json({ error: "no" }, 401)) as unknown as typeof fetch }));
    expect(e?.code).toBe("http");
    expect(e?.message).toContain("401");
    expect(e?.message).not.toContain("super-secret-token");
    expect(e?.message).not.toContain("key123");
  });

  it("times out", async () => {
    const hang = ((_u: string, init: RequestInit) => new Promise((_, no) => init.signal?.addEventListener("abort", () => no(init.signal!.reason)))) as unknown as typeof fetch;
    const e = await fail(fetchCloudflareIceServers(ENV, { fetch: hang, timeoutMs: 30 }));
    expect(e?.code).toBe("timeout");
  });

  it("reports a network failure and a malformed answer with a code", async () => {
    const down = await fail(fetchCloudflareIceServers(ENV, { fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch }));
    expect(down?.code).toBe("network");
    const bad = await fail(fetchCloudflareIceServers(ENV, { fetch: (async () => json({ iceServers: [] })) as unknown as typeof fetch }));
    expect(bad?.code).toBe("malformed");
    const notJson = await fail(fetchCloudflareIceServers(ENV, { fetch: (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch }));
    expect(notJson?.code).toBe("malformed");
  });

  it("describeIceServers gives counts only", () => {
    const d = describeIceServers(GOOD.iceServers);
    expect(d).toEqual({ servers: 2, turn: true });
    expect(JSON.stringify(d)).not.toContain("secret");
  });
});
