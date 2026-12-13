/**
 * Short-lived TURN credentials from Cloudflare Realtime TURN (Node side).
 *
 *   const ice = await fetchCloudflareIceServers(process.env);   // CF_TURN_KEY_ID, CF_TURN_API_TOKEN
 *
 * POST https://rtc.live.cloudflare.com/v1/turn/keys/{KEY_ID}/credentials/generate-ice-servers
 * with `Authorization: Bearer <token>` and `{"ttl": seconds}`. The answer is `{ "iceServers": [...] }`.
 * The key id and token come only from the environment. Neither they nor the credentials are ever put in an error message or a log.
 */
import { z } from "zod";

export type IceServer = { urls: string | string[]; username?: string; credential?: string };

export class TurnCredentialsError extends Error {
  constructor(readonly code: "not_configured" | "timeout" | "network" | "http" | "malformed", detail: string) {
    super(`TurnCredentialsError(${code}): ${detail}`);
    this.name = "TurnCredentialsError";
  }
}

const ResponseSchema = z.object({
  iceServers: z.array(z.object({
    urls: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
    username: z.string().optional(),
    credential: z.string().optional(),
  })).min(1),
});

export type TurnEnv = { CF_TURN_KEY_ID?: string | undefined; CF_TURN_API_TOKEN?: string | undefined };
export type TurnOptions = {
  fetch?: typeof fetch;
  /** Request timeout. Default 10 s. */
  timeoutMs?: number;
  /** Lifetime of the credentials in seconds. Default 3600, bounded 60..86400. */
  ttlSeconds?: number;
};

/** Ask Cloudflare for ICE servers (STUN and TURN with a username and password). Throws TurnCredentialsError. */
export async function fetchCloudflareIceServers(env: TurnEnv, opts: TurnOptions = {}): Promise<IceServer[]> {
  const keyId = env.CF_TURN_KEY_ID?.trim();
  const token = env.CF_TURN_API_TOKEN?.trim();
  if (!keyId || !token) throw new TurnCredentialsError("not_configured", "set CF_TURN_KEY_ID and CF_TURN_API_TOKEN (Cloudflare dashboard, Realtime, TURN Server)");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(keyId)) throw new TurnCredentialsError("not_configured", "CF_TURN_KEY_ID has characters a key id never has");
  const ttl = Math.min(86_400, Math.max(60, Math.floor(opts.ttlSeconds ?? 3_600)));
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const doFetch = opts.fetch ?? fetch;

  let response: Response;
  try {
    response = await doFetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === "TimeoutError" || name === "AbortError") throw new TurnCredentialsError("timeout", `no answer from Cloudflare within ${timeoutMs} ms`);
    throw new TurnCredentialsError("network", "could not reach rtc.live.cloudflare.com");
  }
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403 ? " (check CF_TURN_KEY_ID and CF_TURN_API_TOKEN)" : response.status === 404 ? " (is the key id right?)" : "";
    throw new TurnCredentialsError("http", `Cloudflare answered HTTP ${response.status}${hint}`);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new TurnCredentialsError("malformed", "the answer is not JSON");
  }
  const parsed = ResponseSchema.safeParse(body);
  if (!parsed.success) throw new TurnCredentialsError("malformed", "the answer has no iceServers list");
  return parsed.data.iceServers;
}

/** Counts for a log line: how many servers, and whether any TURN entry carries a password. Never the credentials. */
export function describeIceServers(servers: readonly IceServer[]): { servers: number; turn: boolean } {
  const urls = servers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]));
  return { servers: servers.length, turn: urls.some((u) => /^turns?:/.test(u)) };
}
