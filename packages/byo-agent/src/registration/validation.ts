/**
 * Endpoint validation: TASK-BYO-010.
 *
 * `probeEndpoint` checks that a Hub owner's agent endpoint answers like an OpenAI-compatible chat API
 * before it is registered. It sends one tiny request and reads the reply.
 *
 * Rules:
 *  - Only `https://` URLs. Anything else is refused before any network call: the key would travel in clear.
 *  - Redirects are refused, not followed: a redirect could send the key somewhere else.
 *  - 10 second limit for the whole probe. The reply body is read up to 1 MiB.
 *  - Success is HTTP 200 with a JSON body that has a `choices` array. Anything else is an AgentEndpointError.
 *  - The error never contains the URL or the key, and the reply body is not copied into it.
 *
 * The model, and so the cost of the probe, is the Hub owner's choice: pass `model` if the endpoint needs one.
 */

export class AgentEndpointError extends Error {
  constructor(
    /** HTTP status of the reply, or null when there was no reply (refused URL, network error, timeout). */
    public readonly httpStatus: number | null,
    message: string
  ) {
    super(`AgentEndpointError: ${message}`);
    this.name = "AgentEndpointError";
  }
}

export type ProbeOptions = {
  /** Model name to put in the probe. Default: none; some endpoints require one. */
  model?: string;
  /** Default 10 000 ms. */
  timeoutMs?: number;
  /** For tests: the fetch to use. Default: the global fetch. */
  fetch?: typeof fetch;
};

export const PROBE_TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 1_048_576;

/** A minimal OpenAI-compatible chat request: one short message, one token back. */
export function probePayload(model?: string): Record<string, unknown> {
  return {
    ...(model !== undefined ? { model } : {}),
    messages: [{ role: "user", content: "ping" }],
    max_tokens: 1,
  };
}

function checkUrl(endpointUrl: unknown): URL {
  if (typeof endpointUrl !== "string") throw new AgentEndpointError(null, "endpoint must be an https:// URL");
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    throw new AgentEndpointError(null, "endpoint must be an https:// URL");
  }
  if (url.protocol !== "https:") throw new AgentEndpointError(null, "endpoint must be an https:// URL");
  // user:password@host in the URL would be sent as a second credential and can end up in logs.
  if (url.username !== "" || url.password !== "") throw new AgentEndpointError(null, "endpoint URL must not contain a user name or password");
  return url;
}

async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new AgentEndpointError(response.status, "reply is too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

/**
 * Probe an agent endpoint. Returns 'ok', or an AgentEndpointError (returned, not thrown).
 * `plaintextKey` is used for this one request only and is never stored or reported.
 */
export async function probeEndpoint(endpointUrl: string, plaintextKey: string, options: ProbeOptions = {}): Promise<"ok" | AgentEndpointError> {
  let url: URL;
  try {
    url = checkUrl(endpointUrl);
  } catch (error) {
    return error as AgentEndpointError;
  }
  if (typeof plaintextKey !== "string" || plaintextKey.trim() === "" || /[\r\n]/.test(plaintextKey)) {
    return new AgentEndpointError(null, "API key is missing or not valid");
  }

  const doFetch = options.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? PROBE_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await doFetch(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${plaintextKey}` },
        body: JSON.stringify(probePayload(options.model)),
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      return new AgentEndpointError(null, controller.signal.aborted ? "no reply within the time limit" : "could not reach the endpoint");
    }

    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return new AgentEndpointError(response.status, statusMessage(response.status));
    }

    let body: unknown;
    try {
      body = JSON.parse(await readLimited(response, MAX_BODY_BYTES));
    } catch (error) {
      if (error instanceof AgentEndpointError) return error;
      return new AgentEndpointError(controller.signal.aborted ? null : 200, controller.signal.aborted ? "no reply within the time limit" : "reply is not JSON");
    }
    if (typeof body !== "object" || body === null || !Array.isArray((body as { choices?: unknown }).choices)) {
      return new AgentEndpointError(200, "reply has no choices array: not an OpenAI-compatible chat endpoint");
    }
    return "ok";
  } finally {
    clearTimeout(timer);
  }
}

function statusMessage(status: number): string {
  if (status === 401 || status === 403) return "the endpoint refused the API key";
  if (status === 404) return "the endpoint was not found";
  if (status === 429) return "the endpoint is rate limiting";
  if (status >= 300 && status < 400) return "the endpoint redirected";
  if (status >= 500) return "the endpoint had a server error";
  return `the endpoint answered with HTTP ${status}`;
}
