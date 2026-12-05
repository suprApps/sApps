// Hub-to-UI connection (browser side). Talks to the Hub's local API (hub-node uiServer.ts).
//
// The Hub prints a URL like http://127.0.0.1:PORT/#token=...  The token is read from the fragment
// once, kept in sessionStorage (this tab only, gone when it closes), and removed from the address
// bar. Every /api/ call sends it as a bearer token, to this same origin only.
//
// connectHub plugs the Hub in: the Tenancy API (Hub name, vertical, status, network mode) and the
// agent chat. Without a token the app stays "not connected".
import { setTenancyPort, loadHubSnapshot, type TenancyPort } from "./tenancyApi.js";
import { DomainHttpError, setDomainPort, type DomainPort } from "./domainApi.js";
import { agentChat, type AgentPort } from "../stores/agent.js";
import { hubStatus, networkMode } from "../stores/hub.js";
import { startBusSubscriber, type OpenEventStream, type StaleModule } from "./busSubscriber.js";

const TOKEN_KEY = "sapps.hubToken";
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

type Env = {
  location: Pick<Location, "hash" | "pathname" | "search">;
  storage: Pick<Storage, "getItem" | "setItem">;
  replaceUrl: (url: string) => void;
};

/** The token from #token=..., saved for this tab and removed from the URL; else the saved one; else null. */
export function takeToken(env: Env): string | null {
  const match = /(?:^#|&)token=([^&]+)/.exec(env.location.hash);
  if (match) {
    const token = decodeURIComponent(match[1]!);
    env.replaceUrl(env.location.pathname + env.location.search); // never leave the token in the address bar
    if (TOKEN_RE.test(token)) {
      env.storage.setItem(TOKEN_KEY, token);
      return token;
    }
    return null;
  }
  const saved = env.storage.getItem(TOKEN_KEY);
  return saved && TOKEN_RE.test(saved) ? saved : null;
}

export class HubApiError extends Error {
  /** The Hub's error code (e.g. "NO_SEEDNODE"), when its answer carried one. */
  constructor(readonly status: number, readonly code: string | null = null) {
    super(`HubApiError: the Hub answered ${status}${code ? ` ${code}` : ""}`);
    this.name = "HubApiError";
  }
}

/** The `code` of an error answer: upper-case letters and underscores only, else null. */
async function errorCode(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { code?: unknown };
    return typeof body.code === "string" && /^[A-Z_]{1,40}$/.test(body.code) ? body.code : null;
  } catch {
    return null;
  }
}

const toDomainError = (error: unknown): never => {
  throw error instanceof HubApiError ? new DomainHttpError(error.status) : error;
};

/** The ports, on top of a fetch that adds the token. Same-origin /api/ paths only. */
export function hubPorts(token: string, doFetch: typeof fetch = fetch): { tenancy: TenancyPort; agent: AgentPort; domain: DomainPort } {
  const call = async (path: string, init: RequestInit = {}) => {
    if (!/^\/api\/[A-Za-z0-9/_.%?=&:-]*$/.test(path) || path.includes("..")) throw new HubApiError(400);
    const res = await doFetch(path, {
      ...init,
      credentials: "omit",
      headers: { ...(init.headers as Record<string, string> | undefined), authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new HubApiError(res.status, await errorCode(res));
    return res.json() as Promise<unknown>;
  };
  return {
    domain: {
      get: (path) => call(path).catch(toDomainError),
      post: (path) => call(path, { method: "POST" }).catch(toDomainError),
      send: (method, path, body) =>
        call(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(toDomainError),
    },
    tenancy: {
      getHubSnapshot: () => call("/api/hub"),
      getOnboarding: () => call("/api/onboarding"),
      buySeatBlock: () => call("/api/onboarding/seat-block", { method: "POST" }),
      activate: () => call("/api/onboarding/activate", { method: "POST" }),
    },
    agent: {
      chat: (messages) => call("/api/agent/chat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages }) }),
    },
  };
}

/** Opens GET /api/events with the token as a header (EventSource cannot send one), same origin only. */
export function eventsOpener(token: string, doFetch: typeof fetch = fetch): OpenEventStream {
  return async (signal) => {
    const res = await doFetch("/api/events", { credentials: "omit", signal, headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" } });
    if (!res.ok || !res.body) throw new HubApiError(res.status);
    return res.body;
  };
}

let openEvents: OpenEventStream | null = null;

/** Plug the Hub in. Returns false when there is no token (the app stays "not connected"). */
export function connectHub(env: Env, doFetch: typeof fetch = fetch): boolean {
  const token = takeToken(env);
  if (!token) return false;
  const ports = hubPorts(token, doFetch);
  setTenancyPort(ports.tenancy);
  agentChat.setPort(ports.agent);
  setDomainPort(ports.domain);
  openEvents = eventsOpener(token, doFetch);
  return true;
}

/**
 * Keep the stores current from the Hub's live events (busSubscriber.ts). While the stream is down,
 * status and network mode are polled instead, so the shell never shows a stale state for long.
 * `onData` runs when a module's data changed on the Hub. Returns a stop function.
 */
export function startHubEvents(onData: (module: StaleModule) => void, opts: { pollMs?: number } = {}): () => void {
  if (!openEvents) return () => {};
  let stopPoll: (() => void) | null = null;
  const stopEvents = startBusSubscriber(openEvents, {
    onData,
    onState: (state) => {
      if (state === "live") {
        stopPoll?.();
        stopPoll = null;
      } else if (state === "down" && !stopPoll) {
        stopPoll = pollHubStatus(opts.pollMs);
      }
    },
  });
  return () => {
    stopEvents();
    stopPoll?.();
  };
}

/** Re-read status and network mode every `intervalMs`. Returns a stop function. */
export function pollHubStatus(intervalMs = 15_000): () => void {
  const timer = setInterval(() => {
    void loadHubSnapshot().then((s) => {
      if (!s) return;
      hubStatus.set(s.status);
      if (s.networkMode) networkMode.set(s.networkMode);
    });
  }, intervalMs);
  return () => clearInterval(timer);
}
