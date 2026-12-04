// TASK-UI-040: agent chat panel. Store logic in plain TS; components rendered to HTML with svelte/server.
import { describe, expect, it, vi } from "vitest";
import { get, writable } from "svelte/store";
import { render } from "svelte/server";
import { createAgentStore, recordRefsFrom, MAX_HISTORY, type AgentPort } from "../src/lib/stores/agent.js";
import ChatThread from "../src/lib/components/agent/ChatThread.svelte";

const PO = "3f1c1d2e-8a4b-4c3d-9e5f-1a2b3c4d5e6f";
const reply = (content: string | null, toolResults?: Array<{ toolName: string; content: unknown }>) => ({ code: "OK", content, ...(toolResults ? { toolResults } : {}) });

function setup(replies: unknown[] = [reply("hello")]) {
  const online = writable(true);
  const chat = vi.fn<AgentPort["chat"]>(async () => replies.shift() ?? reply("..."));
  const agent = createAgentStore(online, { chat });
  return { online, chat, agent };
}
const html = (agent: ReturnType<typeof setup>["agent"], offline = false) => render(ChatThread, { props: { agent, offline } }).body;

describe("agent store", () => {
  it("sends the conversation and shows the reply", async () => {
    const { agent, chat } = setup([reply("You have 12 kg of steel.")]);
    await agent.send("  How much steel?  ");
    expect(chat).toHaveBeenCalledWith([{ role: "user", content: "How much steel?" }]);
    expect(get(agent).messages.map((m) => [m.role, m.text])).toEqual([["user", "How much steel?"], ["assistant", "You have 12 kg of steel."]]);
    await agent.send("And bolts?");
    expect(chat.mock.calls[1]![0]).toEqual([
      { role: "user", content: "How much steel?" }, { role: "assistant", content: "You have 12 kg of steel." }, { role: "user", content: "And bolts?" },
    ]);
  });

  it("offline: nothing is sent and the history stays", async () => {
    const { agent, chat, online } = setup();
    await agent.send("first");
    online.set(false);
    expect(get(agent).available).toBe(false);
    await agent.send("while offline");
    expect(chat).toHaveBeenCalledTimes(1);
    online.set(true);
    expect(get(agent).available).toBe(true);
    expect(get(agent).messages).toHaveLength(2);
  });

  it("no agent set up: unavailable until a port is given", async () => {
    const agent = createAgentStore(writable(true), null);
    expect(get(agent).available).toBe(false);
    const chat = vi.fn(async () => reply("hi"));
    agent.setPort({ chat });
    expect(get(agent).available).toBe(true);
    await agent.send("x");
    expect(chat).toHaveBeenCalledOnce();
  });

  it("ignores empty text and a second send while one is in flight", async () => {
    let release!: (v: unknown) => void;
    const chat = vi.fn(() => new Promise((r) => { release = r; }));
    const agent = createAgentStore(writable(true), { chat });
    await agent.send("   ");
    const first = agent.send("one");
    expect(get(agent).sending).toBe(true);
    await agent.send("two");
    release(reply("ok"));
    await first;
    expect(chat).toHaveBeenCalledOnce();
    expect(get(agent).sending).toBe(false);
  });

  it("agent errors, unreadable replies and a failing port become plain notices", async () => {
    const { agent } = setup([{ code: "ENDPOINT_ERROR", message: "connect ECONNREFUSED https://llm.example" }, { weird: true }]);
    await agent.send("a");
    await agent.send("b");
    const failing = createAgentStore(writable(true), { chat: async () => { throw new Error("boom https://llm.example"); } });
    await failing.send("c");
    const notices = [...get(agent).messages, ...get(failing).messages].filter((m) => m.role === "notice").map((m) => m.text);
    expect(notices).toEqual(["The agent could not be reached. Try again later.", "The agent's reply could not be read.", "The agent could not be reached. Try again later."]);
    expect(JSON.stringify(notices)).not.toContain("llm.example");
  });

  it("keeps at most MAX_HISTORY messages", async () => {
    const { agent } = setup([]);
    for (let i = 0; i < MAX_HISTORY; i++) await agent.send(`m${i}`);
    expect(get(agent).messages).toHaveLength(MAX_HISTORY);
  });
});

describe("recordRefsFrom", () => {
  it("turns known id fields into record cards with a built link", () => {
    expect(recordRefsFrom({ poId: PO, status: "draft", totalMinor: 3750 })).toEqual([{ kind: "Purchase order", id: PO, status: "draft", href: `/hub/p2p/orders/${PO}` }]);
    expect(recordRefsFrom({ leaseId: PO })[0]).toMatchObject({ kind: "Lease", status: null, href: `/hub/o2c/leases/${PO}` });
  });

  it("refuses odd ids and statuses, and never takes a link from the reply", () => {
    expect(recordRefsFrom({ poId: "../../admin" })).toEqual([]);
    expect(recordRefsFrom({ poId: "javascript:alert(1)" })).toEqual([]);
    expect(recordRefsFrom({ poId: PO, status: "<b>x</b>", href: "https://evil.example" })).toEqual([{ kind: "Purchase order", id: PO, status: null, href: `/hub/p2p/orders/${PO}` }]);
    for (const junk of [null, 1, "x", [], { __proto__: { poId: PO } }]) expect(recordRefsFrom(junk)).toEqual([]);
  });
});

describe("ChatThread (rendered)", () => {
  it("offline: says the Hub is offline, input and button disabled, no spinner", () => {
    const { agent, online } = setup();
    online.set(false);
    const out = html(agent, true);
    expect(out).toContain("Agent unavailable — Hub is offline");
    expect(out).toMatch(/<textarea[^>]*\sdisabled(=""|\s|>)/);
    expect(out).toMatch(/<button[^>]*\sdisabled(=""|\s|>)/);
    expect(out).not.toMatch(/spinner|Sending…/);
  });

  it("back online: enabled, with the earlier messages", async () => {
    const { agent, online } = setup([reply("hello there")]);
    await agent.send("hi");
    online.set(false);
    expect(html(agent, true)).toContain("hello there");
    online.set(true);
    const out = html(agent, false);
    expect(out).not.toContain("Agent unavailable");
    expect(out).not.toMatch(/<textarea[^>]*\sdisabled(=""|\s|>)/);
    expect(out).toContain("hi");
    expect(out).toContain("hello there");
  });

  it("renders a record card for a tool result that names a domain record", async () => {
    const { agent } = setup([reply("Drafted it.", [{ toolName: "draft_purchase_order", content: { poId: PO, status: "draft" } }])]);
    await agent.send("Draft a PO");
    const out = html(agent);
    expect(out).toContain('data-testid="domain-record-card"');
    expect(out).toContain(`href="/hub/p2p/orders/${PO}"`);
    expect(out).toContain("Purchase order");
    expect(out).toContain("Status: draft");
  });

  it("privacy snapshot: endpoint URL, key and key reference never reach the HTML; text is escaped", async () => {
    const leaky = {
      code: "OK",
      content: "<img src=x onerror=alert(1)> done",
      endpointUrl: "https://llm.example/v1",
      keyRef: "sec_secret-ref",
      agentConfig: { endpointUrl: "https://llm.example/v1", keyRef: "sec_secret-ref", key: "fake-key-for-tests-only" },
      toolResults: [{ toolName: "draft_purchase_order", content: { poId: PO, status: "draft", keyRef: "sec_secret-ref", endpointUrl: "https://llm.example/v1" } }],
    };
    const { agent } = setup([leaky]);
    await agent.send("go");
    const out = html(agent);
    for (const secret of ["llm.example", "sec_secret-ref", "fake-key-for-tests-only", "keyRef", "endpointUrl"]) expect(out).not.toContain(secret);
    expect(out).not.toContain("<img");
    expect(out).toContain("&lt;img");
    expect(out.replace(/<!--[^>]*-->/g, "").replace(/\s+/g, " ")).toMatchSnapshot();
  });
});
