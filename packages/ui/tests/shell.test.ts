// TASK-UI-011: the Hub shell. Rendered to HTML with svelte/server; stores set directly.
import { afterEach, describe, expect, it } from "vitest";
import { render } from "svelte/server";
import { createRawSnippet } from "svelte";
import AppShell from "../src/lib/components/shell/AppShell.svelte";
import ChatThread from "../src/lib/components/agent/ChatThread.svelte";
import { navItemsFor, routeForStatus } from "../src/lib/nav.js";
import { currentVertical, hubName, hubStatus, networkMode, queuedCount } from "../src/lib/stores/hub.js";
import { createAgentStore } from "../src/lib/stores/agent.js";
import { loadHubSnapshot, setTenancyPort } from "../src/lib/services/tenancyApi.js";
import { writable } from "svelte/store";

const page = createRawSnippet(() => ({ render: () => "<p>page body</p>" }));
const shell = (props: Record<string, unknown> = {}) => render(AppShell, { props: { children: page, ...props } }).body;

afterEach(() => {
  networkMode.set("online");
  hubStatus.set("active");
  currentVertical.set("Reseller");
  queuedCount.set(0);
  hubName.set("");
  setTenancyPort(null);
});

describe("navItemsFor (vertical gating in one place)", () => {
  const modules = (v: Parameters<typeof navItemsFor>[0]) => navItemsFor(v).map((i) => i.module).filter(Boolean);
  it("follows each vertical's rule pack", () => {
    expect(modules("Manufacturer")).toEqual(["P2I", "BOM", "P2P", "O2C", "SupplyChain"]);
    expect(modules("Reseller")).toEqual(["P2P", "O2C", "SupplyChain"]);
    expect(modules("RealEstate")).toEqual(["P2P", "O2C"]);
  });
  it("always has Overview and Agent", () => {
    for (const v of ["Reseller", "Farm", "Eatery"] as const) expect(navItemsFor(v).map((i) => i.label)).toEqual(expect.arrayContaining(["Overview", "Agent"]));
  });
});

describe("routeForStatus", () => {
  it("sends draft to onboarding and terminated to the closed page", () => {
    expect(routeForStatus("draft")).toBe("/onboarding");
    expect(routeForStatus("terminated")).toBe("/closed");
    expect(routeForStatus("active")).toBeNull();
    expect(routeForStatus("suspended")).toBeNull();
  });
});

describe("AppShell", () => {
  it("renders the page with the header, sync badge and nav", () => {
    hubName.set("Green Farm");
    const out = shell();
    expect(out).toContain("page body");
    expect(out).toContain("Green Farm");
    expect(out).toContain("Sync status");
    expect(out).toContain('aria-label="Hub sections"');
  });

  it("Manufacturer shows the BOM item; Reseller does not", () => {
    currentVertical.set("Manufacturer");
    expect(shell()).toContain('data-nav="BOM"');
    currentVertical.set("Reseller");
    expect(shell()).not.toContain('data-nav="BOM"');
  });

  it("island mode shows the offline banner; online hides it", () => {
    networkMode.set("island");
    expect(shell()).toContain('data-testid="offline-banner"');
    networkMode.set("online");
    expect(shell()).not.toContain('data-testid="offline-banner"');
  });

  it("suspended shows the read-only banner", () => {
    hubStatus.set("suspended");
    expect(shell()).toContain('data-testid="suspended-banner"');
    hubStatus.set("active");
    expect(shell()).not.toContain('data-testid="suspended-banner"');
  });

  it("shows the queue counter only when something is queued", () => {
    expect(shell()).not.toContain('data-testid="queue-counter"');
    queuedCount.set(3);
    expect(shell()).toContain("3 queued");
  });

  it("says when no Hub is connected", () => {
    expect(shell({ connected: false })).toContain('data-testid="not-connected"');
  });

  it("marks the current page in the nav", () => {
    expect(shell({ current: "/hub/agent" })).toMatch(/href="\/hub\/agent"[^>]*aria-current="page"/);
  });
});

describe("suspended Hub: create controls are disabled", () => {
  it("the agent chat input and Send are disabled and say why", () => {
    const agent = createAgentStore(writable(true), { chat: async () => ({ code: "OK", content: "x" }) });
    const out = render(ChatThread, { props: { agent, readOnly: true } }).body;
    expect(out).toContain("this Hub is read-only");
    expect(out).toMatch(/<textarea[^>]*\sdisabled(=""|\s|>)/);
    expect(out).toMatch(/<button[^>]*\sdisabled(=""|\s|>)/);
  });
});

describe("tenancyApi", () => {
  it("no port: null (not connected)", async () => {
    expect(await loadHubSnapshot()).toBeNull();
  });
  it("checks the answer strictly", async () => {
    setTenancyPort({ getHubSnapshot: async () => ({ name: "Mill", vertical: "Manufacturer", status: "active" }) });
    expect(await loadHubSnapshot()).toEqual({ name: "Mill", vertical: "Manufacturer", status: "active" });
    setTenancyPort({ getHubSnapshot: async () => ({ name: "Mill", vertical: "Manufacturer", status: "active", seatRoster: [] }) });
    expect(await loadHubSnapshot()).toBeNull();
    setTenancyPort({ getHubSnapshot: async () => { throw new Error("down"); } });
    expect(await loadHubSnapshot()).toBeNull();
  });
});
