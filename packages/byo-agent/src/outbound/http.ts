/**
 * The one HTTPS POST to a Hub owner's agent endpoint. Used by the registration probe (BYO-010) and
 * the agent client (BYO-040), so both follow the same rules:
 *
 *  - Only `https://` URLs without user:password. Anything else is refused before any network call.
 *  - Redirects are refused, not followed: a redirect could send the key somewhere else.
 *  - A time limit for the whole request, and the reply body is read up to a byte limit.
 *  - Success is HTTP 200 with a JSON body. Anything else is an AgentEndpointError.
 *  - Errors never contain the URL, the key or the reply body.
 *
 * The key is used for the Authorization header of this one request and kept nowhere else.
 */
import { endpointError, isAgentEndpointError, type AgentEndpointError } from "../routing/errors.js";

export const MAX_REPLY_BYTES = 1_048_576;

export type PostOptions = {
  timeoutMs: number;
  maxBytes?: number;
  fetch?: typeof fetch;
};

export function checkEndpointUrl(endpointUrl: unknown): URL | AgentEndpointError {
  const bad = endpointError(null, "endpoint must be an https:// URL");
  if (typeof endpointUrl !== "string") return bad;
  let url: URL;
  try {
    url = new URL(endpointUrl);
  } catch {
    return bad;
  }
  if (url.protocol !== "https:") return bad;
  // user:password@host in the URL would be sent as a second credential and can end up in logs.
  if (url.username !== "" || url.password !== "") return endpointError(null, "endpoint URL must not contain a user name or password");
  return url;
}

export const isUsableKey = (key: unknown): key is string =>
  typeof key === "string" && key.trim() !== "" && !/[\r\n]/.test(key);

async function readLimited(response: Response, limit: number): Promise<string | AgentEndpointError> {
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
      return endpointError(response.status, "reply is too large");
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

export function statusMessage(status: number): string {
  if (status === 401 || status === 403) return "the endpoint refused the API key";
  if (status === 404) return "the endpoint was not found";
  if (status === 429) return "the endpoint is rate limiting";
  if (status >= 300 && status < 400) return "the endpoint redirected";
  if (status >= 500) return "the endpoint had a server error";
  return `the endpoint answered with HTTP ${status}`;
}

/** POST `payload` as JSON. Returns the parsed JSON reply of an HTTP 200, or an AgentEndpointError. */
export async function postJsonToAgent(
  endpointUrl: string,
  key: string,
  payload: unknown,
  options: PostOptions
): Promise<{ body: unknown } | AgentEndpointError> {
  const url = checkEndpointUrl(endpointUrl);
  if (isAgentEndpointError(url)) return url;
  if (!isUsableKey(key)) return endpointError(null, "API key is missing or not valid");

  const doFetch = options.fetch ?? globalThis.fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs);
  const timedOut = () => endpointError(null, "no reply within the time limit");
  try {
    let response: Response;
    try {
      response = await doFetch(url.toString(), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });
    } catch {
      return controller.signal.aborted ? timedOut() : endpointError(null, "could not reach the endpoint");
    }

    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return endpointError(response.status, statusMessage(response.status));
    }

    let text: string | AgentEndpointError;
    try {
      text = await readLimited(response, options.maxBytes ?? MAX_REPLY_BYTES);
    } catch {
      return controller.signal.aborted ? timedOut() : endpointError(200, "reply could not be read");
    }
    if (isAgentEndpointError(text)) return text;

    try {
      return { body: JSON.parse(text) as unknown };
    } catch {
      return endpointError(200, "reply is not JSON");
    }
  } finally {
    clearTimeout(timer);
  }
}
