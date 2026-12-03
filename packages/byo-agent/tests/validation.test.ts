// TASK-BYO-010: probing an agent endpoint. No live network calls: every test passes its own fetch.
import { describe, it, expect, vi, afterEach } from "vitest";
import { probeEndpoint, probePayload, PROBE_TIMEOUT_MS } from "../src/registration/validation.js";
import { isAgentEndpointError, type AgentEndpointError } from "../src/routing/errors.js";

const URL_ = "https://agent.example.test/v1/chat/completions";
// Not a real key. Low-entropy on purpose so secret scanners do not flag it.
const KEY = "fake-key-for-tests-only";

const json = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const okBody = { choices: [{ message: { role: "assistant", content: "pong" } }] };
const mock = (impl: (url: string, init: RequestInit) => Promise<Response>) => vi.fn(impl) as unknown as typeof fetch & ReturnType<typeof vi.fn>;

/** Nothing in an error may give away where the agent lives or what the key is. */
function expectClean(e: AgentEndpointError) {
  const text = `${e.message} ${JSON.stringify(e)}`;
  expect(text).not.toContain("agent.example.test");
  expect(text).not.toContain(KEY);
}

afterEach(() => vi.useRealTimers());

describe("probeEndpoint", () => {
  it("http:// is refused without any network call", async () => {
    const f = mock(async () => json(200, okBody));
    const r = await probeEndpoint("http://agent.example.test/v1/chat/completions", KEY, { fetch: f });
    expect(isAgentEndpointError(r)).toBe(true);
    expect((r as AgentEndpointError).httpStatus).toBeNull();
    expect(f).not.toHaveBeenCalled();
    expectClean(r as AgentEndpointError);
  });

  it("other bad URLs are refused without a call too", async () => {
    const f = mock(async () => json(200, okBody));
    for (const bad of ["", "agent.example.test", "ftp://agent.example.test", "javascript:alert(1)", "https://user:pw@agent.example.test/v1", "HTTP://agent.example.test"]) {
      const r = await probeEndpoint(bad, KEY, { fetch: f });
      expect(isAgentEndpointError(r), bad).toBe(true);
    }
    expect(isAgentEndpointError(await probeEndpoint(123 as never, KEY, { fetch: f }))).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });

  it("an empty key, or one with a line break, is refused without a call", async () => {
    const f = mock(async () => json(200, okBody));
    for (const bad of ["", "   ", "sk-1\r\nX-Injected: yes"]) expect(isAgentEndpointError(await probeEndpoint(URL_, bad, { fetch: f }))).toBe(true);
    expect(f).not.toHaveBeenCalled();
  });

  it("200 with a choices array: ok", async () => {
    const f = mock(async () => json(200, okBody));
    expect(await probeEndpoint(URL_, KEY, { fetch: f })).toBe("ok");
  });

  it("sends one POST: Bearer key, JSON, the tiny probe, redirects refused", async () => {
    const f = mock(async () => json(200, okBody));
    await probeEndpoint(URL_, KEY, { fetch: f, model: "my-model" });
    expect(f).toHaveBeenCalledTimes(1);
    const [url, init] = f.mock.calls[0]! as [string, RequestInit];
    expect(url).toBe(URL_);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect((init.headers as Record<string, string>)["content-type"]).toBe("application/json");
    expect(init.redirect).toBe("error");
    expect(JSON.parse(String(init.body))).toEqual({ model: "my-model", messages: [{ role: "user", content: "ping" }], max_tokens: 1 });
  });

  it("without a model, none is sent", () => {
    expect(probePayload()).toEqual({ messages: [{ role: "user", content: "ping" }], max_tokens: 1 });
  });

  it("401: AgentEndpointError with httpStatus 401, and nothing about the URL or key", async () => {
    const f = mock(async () => json(401, { error: { message: `bad key ${KEY} for agent.example.test` } }));
    const r = await probeEndpoint(URL_, KEY, { fetch: f });
    expect(isAgentEndpointError(r)).toBe(true);
    expect((r as AgentEndpointError).httpStatus).toBe(401);
    expect((r as AgentEndpointError).message).toMatch(/refused the API key/);
    expectClean(r as AgentEndpointError); // the body echoed both; the error copies neither
  });

  it("other statuses are errors with that status", async () => {
    for (const status of [400, 403, 404, 429, 500, 503, 201, 204]) {
      const r = await probeEndpoint(URL_, KEY, { fetch: mock(async () => new Response(status === 204 ? null : "{}", { status })) });
      expect((r as AgentEndpointError).httpStatus, String(status)).toBe(status);
    }
  });

  it("200 but not an OpenAI-style reply: error", async () => {
    for (const body of ["not json", "[]", "null", JSON.stringify({ choices: "nope" }), JSON.stringify({ data: [] })]) {
      const r = await probeEndpoint(URL_, KEY, { fetch: mock(async () => json(200, body)) });
      expect(isAgentEndpointError(r), body).toBe(true);
      expect((r as AgentEndpointError).httpStatus).toBe(200);
    }
  });

  it("a reply over 1 MiB is refused", async () => {
    const big = JSON.stringify({ choices: [], pad: "x".repeat(1_100_000) });
    const r = await probeEndpoint(URL_, KEY, { fetch: mock(async () => json(200, big)) });
    expect((r as AgentEndpointError).message).toMatch(/too large/);
  });

  it("timeout: AgentEndpointError with httpStatus null, after the time limit", async () => {
    const f = mock((_u, init) => new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
    const started = Date.now();
    const r = await probeEndpoint(URL_, KEY, { fetch: f, timeoutMs: 100 });
    expect(isAgentEndpointError(r)).toBe(true);
    expect((r as AgentEndpointError).httpStatus).toBeNull();
    expect((r as AgentEndpointError).message).toMatch(/time limit/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expectClean(r as AgentEndpointError);
  });

  it("the default time limit is 10 seconds", async () => {
    vi.useFakeTimers();
    let aborted = false;
    const f = mock((_u, init) => new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
    }));
    const pending = probeEndpoint(URL_, KEY, { fetch: f });
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS - 1);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    expect(((await pending) as AgentEndpointError).httpStatus).toBeNull();
    expect(PROBE_TIMEOUT_MS).toBe(10_000);
  });

  it("network failure or a refused redirect: httpStatus null, with no detail from the error passed on", async () => {
    const f = mock(async () => { throw new TypeError(`fetch failed: redirect to http://evil.example.test with ${KEY}`); });
    const r = await probeEndpoint(URL_, KEY, { fetch: f });
    expect((r as AgentEndpointError).httpStatus).toBeNull();
    expect((r as AgentEndpointError).message).toMatch(/could not reach/);
    expect((r as AgentEndpointError).message).not.toContain("evil");
    expectClean(r as AgentEndpointError);
  });

  it("errors are returned, never thrown", async () => {
    await expect(probeEndpoint("http://x", KEY, { fetch: mock(async () => json(200, okBody)) })).resolves.toMatchObject({ code: "ENDPOINT_ERROR" });
    await expect(probeEndpoint(URL_, KEY, { fetch: mock(async () => { throw new Error("boom"); }) })).resolves.toMatchObject({ code: "ENDPOINT_ERROR" });
  });

  it("makes no live network call: the global fetch is never touched when one is passed", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("live network call"); });
    await probeEndpoint(URL_, KEY, { fetch: mock(async () => json(200, okBody)) });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});
