// Hub-to-UI connection, browser side.
import { afterEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import { takeToken, hubPorts, connectHub, HubApiError } from "../src/lib/services/hubApi.js";
import { loadHubSnapshot, setTenancyPort } from "../src/lib/services/tenancyApi.js";
import { agentChat } from "../src/lib/stores/agent.js";

const TOKEN = "test-token-0123456789abcdefghijklmnopqrstuv";
function env(hash: string, saved: string | null = null) {
  const store = new Map<string, string>(saved ? [["sapps.hubToken", saved]] : []);
  const replaced: string[] = [];
  return {
    env: {
      location: { hash, pathname: "/hub", search: "?x=1" },
      storage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
      replaceUrl: (u: string) => void replaced.push(u),
    },
    store,
    replaced,
  };
}
afterEach(() => {
  setTenancyPort(null);
  agentChat.setPort(null);
});

describe("takeToken", () => {
  it("reads #token=, saves it for the tab, and removes it from the address bar", () => {
    const e = env(`#token=${TOKEN}`);
    expect(takeToken(e.env)).toBe(TOKEN);
    expect(e.store.get("sapps.hubToken")).toBe(TOKEN);
    expect(e.replaced).toEqual(["/hub?x=1"]);
  });
  it("uses the saved token when the URL has none", () => {
    expect(takeToken(env("", TOKEN).env)).toBe(TOKEN);
    expect(takeToken(env("").env)).toBeNull();
  });
  it("refuses a malformed token but still strips it from the URL", () => {
    const e = env("#token=<script>");
    expect(takeToken(e.env)).toBeNull();
    expect(e.replaced).toHaveLength(1);
    expect(e.store.size).toBe(0);
  });
});

describe("hubPorts", () => {
  it("calls same-origin paths with the bearer token and no cookies", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ name: "Mill", vertical: "Manufacturer", status: "active", networkMode: "island" }), { status: 200 }));
    const { tenancy, agent } = hubPorts(TOKEN, fetch as unknown as typeof globalThis.fetch);
    await tenancy.getHubSnapshot();
    await agent.chat([{ role: "user", content: "hi" }]);
    expect(fetch.mock.calls.map((c) => (c as unknown[])[0])).toEqual(["/api/hub", "/api/agent/chat"]);
    for (const c of fetch.mock.calls) {
      const init = (c as unknown[])[1] as RequestInit;
      expect((init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(init.credentials).toBe("omit");
    }
    expect(JSON.parse(((fetch.mock.calls[1] as unknown[])[1] as RequestInit).body as string)).toEqual({ messages: [{ role: "user", content: "hi" }] });
  });
  it("throws HubApiError on a non-2xx answer", async () => {
    const { tenancy } = hubPorts(TOKEN, (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch);
    await expect(tenancy.getHubSnapshot()).rejects.toThrow(HubApiError);
  });
});

describe("connectHub", () => {
  it("with a token: plugs in the Tenancy API and the agent chat", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ name: "Mill", vertical: "Manufacturer", status: "active", networkMode: "online" }), { status: 200 }));
    expect(connectHub(env(`#token=${TOKEN}`).env, fetch as unknown as typeof globalThis.fetch)).toBe(true);
    expect(await loadHubSnapshot()).toEqual({ name: "Mill", vertical: "Manufacturer", status: "active", networkMode: "online" });
    expect(get(agentChat).available).toBe(true);
  });
  it("without a token: nothing is plugged in", async () => {
    expect(connectHub(env("").env)).toBe(false);
    expect(await loadHubSnapshot()).toBeNull();
  });
});
