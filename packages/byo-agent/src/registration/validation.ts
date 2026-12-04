/**
 * Endpoint validation: TASK-BYO-010.
 *
 * `probeEndpoint` checks that a Hub owner's agent endpoint answers like an OpenAI-compatible chat API
 * before it is registered. It sends one tiny request and reads the reply.
 *
 * Rules (the HTTP ones live in outbound/http.ts and are shared with the agent client):
 *  - Only `https://` URLs. Anything else is refused before any network call: the key would travel in clear.
 *  - Redirects are refused, not followed: a redirect could send the key somewhere else.
 *  - 10 second limit for the whole probe. The reply body is read up to 1 MiB.
 *  - Success is HTTP 200 with a JSON body that has a `choices` array. Anything else is an AgentEndpointError.
 *  - The error never contains the URL or the key, and the reply body is not copied into it.
 *
 * The model, and so the cost of the probe, is the Hub owner's choice: pass `model` if the endpoint needs one.
 * Errors are the plain typed objects from routing/errors.ts: returned, never thrown.
 */
import { endpointError, isAgentEndpointError, type AgentEndpointError } from "../routing/errors.js";
import { postJsonToAgent } from "../outbound/http.js";

export type ProbeOptions = {
  /** Model name to put in the probe. Default: none; some endpoints require one. */
  model?: string;
  /** Default 10 000 ms. */
  timeoutMs?: number;
  /** For tests: the fetch to use. Default: the global fetch. */
  fetch?: typeof fetch;
};

export const PROBE_TIMEOUT_MS = 10_000;

/** A minimal OpenAI-compatible chat request: one short message, one token back. */
export function probePayload(model?: string): Record<string, unknown> {
  return {
    ...(model !== undefined ? { model } : {}),
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 1,
  };
}

/**
 * Probe an agent endpoint. Returns 'ok', or an AgentEndpointError (returned, not thrown).
 * `plaintextKey` is used for this one request only and is never stored or reported.
 */
export async function probeEndpoint(endpointUrl: string, plaintextKey: string, options: ProbeOptions = {}): Promise<"ok" | AgentEndpointError> {
  const reply = await postJsonToAgent(endpointUrl, plaintextKey, probePayload(options.model), {
    timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  if (isAgentEndpointError(reply)) return reply;
  const body = reply.body;
  if (typeof body !== "object" || body === null || !Array.isArray((body as { choices?: unknown }).choices)) {
    return endpointError(200, "reply has no choices array: not an OpenAI-compatible chat endpoint");
  }
  return "ok";
}
