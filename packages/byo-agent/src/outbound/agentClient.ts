/**
 * Agent HTTPS client: TASK-BYO-040.
 *
 *   client.send(session, messages, tools?) → AgentResponse | AgentEndpointError
 *
 * Sends an OpenAI-compatible chat request to the Hub owner's own endpoint, with the Hub owner's own key.
 *
 * Rules:
 *  - The key is fetched (decrypted) for each call through `credentials(hubId)`, used for the one
 *    request's header, and held by nothing after it. JS strings cannot be wiped, so the key lives
 *    until garbage collection, but no object, log or error keeps a reference.
 *  - No `model` field is sent: the platform never picks the model. The operator's endpoint decides.
 *  - The HTTP rules are outbound/http.ts: https only, no redirects, time and size limits, and the
 *    URL and key never appear in an error.
 *  - Usage figures in the reply (tokens and so on) are not read or returned: the platform has no
 *    view of agent spend.
 *  - Tool calls in the reply come back with their arguments parsed. Arguments that are not JSON come
 *    back as `undefined`, so the gateway answers them with a VALIDATION_ERROR.
 */
import { z } from "zod";
import { endpointError, isAgentEndpointError, type AgentEndpointError } from "../routing/errors.js";
import { postJsonToAgent } from "./http.js";
import type { AgentSession } from "../gateway.js";

export const AGENT_TIMEOUT_MS = 60_000;

/** OpenAI-compatible chat messages, as far as the Hub sends them. */
export type AgentMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ReadonlyArray<{ id: string; type: "function"; function: { name: string; arguments: string } }> }
  | { role: "tool"; tool_call_id: string; content: string };

export type AgentToolCall = { id: string; name: string; params: unknown };

export type AgentResponse = {
  readonly code: "OK";
  readonly content: string | null;
  readonly toolCalls: readonly AgentToolCall[];
  readonly finishReason: string | null;
};

export type AgentClientDeps = {
  /** The endpoint and plaintext key for one call, or null when no agent is registered (AgentRegistry.getCredentials). */
  credentials(hubId: string): { endpointUrl: string; key: string } | null;
  /** Default 60 000 ms. */
  timeoutMs?: number;
  /** For tests. Default: the global fetch. */
  fetch?: typeof fetch;
};

export type AgentClient = {
  send(session: AgentSession, messages: readonly AgentMessage[], tools?: ReadonlyArray<Record<string, unknown>>): Promise<AgentResponse | AgentEndpointError>;
};

const ReplySchema = z.object({
  choices: z.array(
    z.object({
      message: z.object({
        content: z.string().nullable().optional(),
        tool_calls: z
          .array(z.object({ id: z.string(), function: z.object({ name: z.string(), arguments: z.string() }) }))
          .optional(),
      }),
      finish_reason: z.string().nullable().optional(),
    })
  ).min(1),
});

/** The request body. Exported for tests: no `model`, tools in the OpenAI `{ type: "function" }` shape. */
export function agentRequestBody(messages: readonly AgentMessage[], tools: ReadonlyArray<Record<string, unknown>>): Record<string, unknown> {
  return {
    messages,
    ...(tools.length > 0 ? { tools: tools.map((fn) => ({ type: "function", function: fn })) } : {}),
  };
}

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

export function createAgentClient(deps: AgentClientDeps): AgentClient {
  return {
    async send(session, messages, tools = session.tools) {
      let creds: { endpointUrl: string; key: string } | null;
      try {
        creds = deps.credentials(session.hubId);
      } catch {
        creds = null;
      }
      if (!creds) return endpointError(null, "no agent is registered for this Hub");

      const reply = await postJsonToAgent(creds.endpointUrl, creds.key, agentRequestBody(messages, tools), {
        timeoutMs: deps.timeoutMs ?? AGENT_TIMEOUT_MS,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      creds = null;
      if (isAgentEndpointError(reply)) return reply;

      const parsed = ReplySchema.safeParse(reply.body);
      if (!parsed.success) return endpointError(200, "reply is not an OpenAI-compatible chat completion");
      const choice = parsed.data.choices[0]!;
      return Object.freeze({
        code: "OK" as const,
        content: choice.message.content ?? null,
        toolCalls: Object.freeze(
          (choice.message.tool_calls ?? []).map((c) => Object.freeze({ id: c.id, name: c.function.name, params: parseArguments(c.function.arguments) }))
        ),
        finishReason: choice.finish_reason ?? null,
      });
    },
  };
}
