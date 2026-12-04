// TASK-BYO-040: agent HTTPS client. All network calls are mocked.
import { describe, it, expect, vi } from "vitest";
import { createAgentClient, agentRequestBody, type AgentMessage } from "../src/outbound/agentClient.js";
import { createAgentGateway } from "../src/gateway.js";
import { TOOL_MANIFEST } from "../src/tools/catalogue.js";
import type { DomainApi } from "../src/routing/dispatcher.js";

const URL_A = "https://agent-a.example.test/v1/chat/completions";
const KEY = "fake-key-for-tests-only";

const api = Object.fromEntries(TOOL_MANIFEST.map((t) => [t.name, () => ({})])) as unknown as DomainApi;
const session = createAgentGateway({ domainApi: api }).init("hub-1", "Farm", "online");
const messages: AgentMessage[] = [{ role: "user", content: "How much stock of p1?" }];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const completion = (message: Record<string, unknown>, finish = "stop") => json({ id: "c1", choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finish }], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } });

function setup(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, creds: { endpointUrl: string; key: string } | null = { endpointUrl: URL_A, key: KEY }) {
  const fetch = vi.fn(fetchImpl);
  const credentials = vi.fn(() => creds);
  const client = createAgentClient({ credentials, fetch: fetch as unknown as typeof globalThis.fetch, timeoutMs: 200 });
  return { client, fetch, credentials };
}

describe("send", () => {
  it("successful reply: AgentResponse with content", async () => {
    const { client, credentials } = setup(async () => completion({ content: "You have 4." }));
    const r = await client.send(session, messages);
    expect(r).toEqual({ code: "OK", content: "You have 4.", toolCalls: [], finishReason: "stop" });
    expect(credentials).toHaveBeenCalledWith("hub-1");
  });

  it("tool calls come back with parsed arguments; bad JSON arguments become undefined", async () => {
    const { client } = setup(async () =>
      completion({
        content: null,
        tool_calls: [
          { id: "t1", type: "function", function: { name: "get_inventory_levels", arguments: '{"productIds":["p1"]}' } },
          { id: "t2", type: "function", function: { name: "draft_purchase_order", arguments: "{not json" } },
        ],
      }, "tool_calls")
    );
    const r = await client.send(session, messages);
    expect(r).toEqual({
      code: "OK", content: null, finishReason: "tool_calls",
      toolCalls: [
        { id: "t1", name: "get_inventory_levels", params: { productIds: ["p1"] } },
        { id: "t2", name: "draft_purchase_order", params: undefined },
      ],
    });
  });

  it("503 reply: AgentEndpointError with httpStatus 503", async () => {
    const { client } = setup(async () => json({ error: "down" }, 503));
    expect(await client.send(session, messages)).toEqual({ code: "ENDPOINT_ERROR", httpStatus: 503, message: "the endpoint had a server error" });
  });

  it("the POST body has no model field (snapshot), tools in OpenAI function shape, bearer key", async () => {
    const { client, fetch } = setup(async () => completion({ content: "ok" }));
    await client.send(session, messages);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(URL_A);
    expect((init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${KEY}`);
    expect(init.redirect).toBe("error");
    const body = JSON.parse(init.body as string);
    expect("model" in body).toBe(false);
    expect(Object.keys(body).sort()).toEqual(["messages", "tools"]);
    expect(body.tools[0]).toMatchObject({ type: "function", function: { name: expect.any(String), parameters: { type: "object" } } });
    expect(body.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual(session.tools.map((t) => t["name"]));
    expect(agentRequestBody(messages, [])).toMatchInlineSnapshot(`
      {
        "messages": [
          {
            "content": "How much stock of p1?",
            "role": "user",
          },
        ],
      }
    `);
  });

  it("the endpoint URL and key never appear in an error", async () => {
    const failures: Array<() => Promise<Response>> = [
      async () => json({}, 503),
      async () => json({}, 401),
      async () => { throw new Error(`connect ECONNREFUSED ${URL_A}`); },
      async () => new Response("<html>not json</html>", { status: 200 }),
      async () => json({ choices: [] }),
      async () => json({ no: "choices" }),
    ];
    for (const f of failures) {
      const { client } = setup(f);
      const r = await client.send(session, messages);
      expect(r.code).toBe("ENDPOINT_ERROR");
      const text = JSON.stringify(r);
      expect(text).not.toContain("agent-a.example.test");
      expect(text).not.toContain(KEY);
    }
  });

  it("does not return usage figures", async () => {
    const { client } = setup(async () => completion({ content: "x" }));
    expect(JSON.stringify(await client.send(session, messages))).not.toMatch(/token|usage/);
  });

  it("times out with httpStatus null", async () => {
    const { client } = setup((_u, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))));
    expect(await client.send(session, messages)).toEqual({ code: "ENDPOINT_ERROR", httpStatus: null, message: "no reply within the time limit" });
  });

  it("no registered agent: error, and no network call", async () => {
    const { client, fetch } = setup(async () => completion({ content: "x" }), null);
    expect(await client.send(session, messages)).toMatchObject({ code: "ENDPOINT_ERROR", httpStatus: null });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a credentials lookup that throws is treated as no agent", async () => {
    const fetch = vi.fn();
    const client = createAgentClient({ credentials: () => { throw new Error("SecretUnreadable"); }, fetch: fetch as unknown as typeof globalThis.fetch });
    expect(await client.send(session, messages)).toMatchObject({ code: "ENDPOINT_ERROR" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses an http:// endpoint without a network call", async () => {
    const { client, fetch } = setup(async () => completion({ content: "x" }), { endpointUrl: "http://agent-a.example.test/v1", key: KEY });
    expect(await client.send(session, messages)).toEqual({ code: "ENDPOINT_ERROR", httpStatus: null, message: "endpoint must be an https:// URL" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reads credentials fresh for every call", async () => {
    const { client, credentials } = setup(async () => completion({ content: "x" }));
    await client.send(session, messages);
    await client.send(session, messages);
    expect(credentials).toHaveBeenCalledTimes(2);
  });

  it("an island session sends only offline tools", async () => {
    const island = createAgentGateway({ domainApi: api }).init("hub-1", "Farm", "island");
    const { client, fetch } = setup(async () => completion({ content: "x" }));
    await client.send(island, messages);
    const names = JSON.parse(fetch.mock.calls[0]![1].body as string).tools.map((t: { function: { name: string } }) => t.function.name);
    expect(names).not.toContain("dispatch_purchase_order");
  });
});
