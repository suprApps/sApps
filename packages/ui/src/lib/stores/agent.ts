// Agent chat store: TASK-UI-040.
//
// The UI renders the agent conversation; it does not own the agent wiring. All agent traffic goes
// through an injected AgentPort (the Hub's domain API, e.g. hub.agent.chat on the Hub side). This
// file makes no network call and never sees the agent endpoint, key or key reference: a reply is
// parsed with a strict schema, and only text plus domain record references are kept.
//
// `available` follows the network: in island mode (offline) the panel is disabled and says why.
// The message history is kept, so going back online shows the earlier messages.
import { derived, get, writable, type Readable } from "svelte/store";
import { z } from "zod";
import { isOnline } from "./hub.js";

export const MAX_MESSAGE_CHARS = 4_000;
export const MAX_HISTORY = 200;

/** A domain record a tool result points to. Rendered as a card that links to the ERP view. */
export type DomainRecordRef = { kind: DomainRecordKind; id: string; status: string | null; href: string };
export type DomainRecordKind = "Purchase order" | "Sales order" | "Production plan" | "Lease" | "Bill of materials";

export type ChatMessage =
  | { id: number; role: "user"; text: string }
  | { id: number; role: "assistant"; text: string; records: DomainRecordRef[] }
  | { id: number; role: "notice"; text: string };

/** What the Hub sends back for one chat turn. Anything else in the reply is ignored. */
export const AgentReplySchema = z.discriminatedUnion("code", [
  z.object({
    code: z.literal("OK"),
    content: z.string().nullable(),
    toolResults: z.array(z.object({ toolName: z.string(), content: z.unknown() })).optional(),
  }),
  z.object({ code: z.enum(["ENDPOINT_ERROR", "TOOL_UNAVAILABLE", "VALIDATION_ERROR", "DOMAIN_ERROR"]), message: z.string().optional() }),
]);
export type AgentReply = z.infer<typeof AgentReplySchema>;

/** How the UI reaches the Hub's agent. Messages are the conversation so far, user and assistant text only. */
export type AgentPort = {
  chat(messages: ReadonlyArray<{ role: "user" | "assistant"; content: string }>): Promise<unknown>;
};

/** Which id field means which record, and where its ERP view is. */
const RECORD_FIELDS: ReadonlyArray<{ field: string; kind: DomainRecordKind; route: string }> = [
  { field: "poId", kind: "Purchase order", route: "/hub/p2p/orders" },
  { field: "orderId", kind: "Sales order", route: "/hub/o2c/orders" },
  { field: "planId", kind: "Production plan", route: "/hub/p2i/plans" },
  { field: "leaseId", kind: "Lease", route: "/hub/o2c/leases" },
  { field: "bomId", kind: "Bill of materials", route: "/hub/bom" },
];
const SAFE_ID = /^[A-Za-z0-9-]{1,64}$/;
const SAFE_STATUS = /^[a-z_-]{1,32}$/;

/** Pure: the record cards for a tool result. Only well-formed ids; the href is built here, never taken from the reply. */
export function recordRefsFrom(content: unknown): DomainRecordRef[] {
  if (typeof content !== "object" || content === null || Array.isArray(content)) return [];
  const c = content as Record<string, unknown>;
  const status = typeof c["status"] === "string" && SAFE_STATUS.test(c["status"]) ? c["status"] : null;
  for (const { field, kind, route } of RECORD_FIELDS) {
    const id = Object.hasOwn(c, field) ? c[field] : undefined;
    if (typeof id === "string" && SAFE_ID.test(id)) return [{ kind, id, status, href: `${route}/${encodeURIComponent(id)}` }];
  }
  return [];
}

const ERROR_TEXT: Record<string, string> = {
  ENDPOINT_ERROR: "The agent could not be reached. Try again later.",
  TOOL_UNAVAILABLE: "The agent asked for something this Hub cannot do right now.",
  VALIDATION_ERROR: "The agent sent a request the Hub could not accept.",
  DOMAIN_ERROR: "The Hub could not complete the agent's request.",
};

export type AgentState = {
  available: boolean;
  sending: boolean;
  messages: ChatMessage[];
};

export type AgentStore = Readable<AgentState> & {
  /** Send one user message. Does nothing while offline, while sending, or for empty text. */
  send(text: string): Promise<void>;
  /** Plug in the Hub's agent. Until then the panel reports the agent as not set up. */
  setPort(port: AgentPort | null): void;
  clear(): void;
};

export function createAgentStore(online: Readable<boolean> = isOnline, initialPort: AgentPort | null = null): AgentStore {
  let port = initialPort;
  let nextId = 1;
  const inner = writable<{ sending: boolean; messages: ChatMessage[] }>({ sending: false, messages: [] });
  const portVersion = writable(0); // bumped on setPort, so `available` is worked out again
  const combined = derived([inner, online, portVersion], ([$inner, $online]): AgentState => ({ ...$inner, available: $online && port !== null }));

  type NewMessage = ChatMessage extends infer M ? (M extends ChatMessage ? Omit<M, "id"> : never) : never;
  const push = (m: NewMessage) =>
    inner.update((s) => ({ ...s, messages: [...s.messages, { ...m, id: nextId++ } as ChatMessage].slice(-MAX_HISTORY) }));

  return {
    subscribe: combined.subscribe,

    async send(raw) {
      const text = typeof raw === "string" ? raw.trim().slice(0, MAX_MESSAGE_CHARS) : "";
      const s = get(combined);
      if (!text || !s.available || s.sending || !port) return;
      push({ role: "user", text });
      inner.update((v) => ({ ...v, sending: true }));
      const history = get(inner).messages
        .filter((m): m is Extract<ChatMessage, { role: "user" | "assistant" }> => m.role === "user" || m.role === "assistant")
        .map((m) => ({ role: m.role, content: m.text }));
      try {
        const parsed = AgentReplySchema.safeParse(await port.chat(history));
        if (!parsed.success) {
          push({ role: "notice", text: "The agent's reply could not be read." });
        } else if (parsed.data.code === "OK") {
          const records = (parsed.data.toolResults ?? []).flatMap((r) => recordRefsFrom(r.content));
          push({ role: "assistant", text: (parsed.data.content ?? "").slice(0, MAX_MESSAGE_CHARS), records });
        } else {
          push({ role: "notice", text: ERROR_TEXT[parsed.data.code] ?? "Something went wrong." });
        }
      } catch {
        push({ role: "notice", text: "The agent could not be reached. Try again later." });
      } finally {
        inner.update((v) => ({ ...v, sending: false }));
      }
    },

    setPort(p) {
      port = p;
      portVersion.update((n) => n + 1);
    },

    clear() {
      inner.set({ sending: false, messages: [] });
    },
  };
}

/** The app's agent chat. The Hub shell calls `agentChat.setPort(...)` once the Hub is connected. */
export const agentChat = createAgentStore();
