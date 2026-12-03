// Context assembly — TASK-BYO-032
// Pure function: assembleAgentContext(hubState, requestingUser, toolName) → PromptContext
// MUST NOT include: cost of goods, supplier margins, raw seat roster, billing history, PII.
// MAY include: inventory levels, order status, public catalogue, requesting user's own records.

export interface PromptContext {
  toolName: string;
  userContext: {
    did: string;
    role: string;
  };
  domainContext: Record<string, unknown>;
}

export interface RequestingUser {
  did: string;
  role: string;
}

/** Assemble what the agent prompt may see for a given tool call.
 *  Pure function — no I/O, fully unit-testable. */
export function assembleAgentContext(
  _hubState: Record<string, unknown>,
  requestingUser: RequestingUser,
  toolName: string
): PromptContext {
  // TODO: implement per-tool projection rules (TASK-BYO-032)
  // This stub enforces the hard rule: no cost, margin, roster, billing, or PII fields
  // reach the agent. Each tool's projection is added here as a named case.
  return {
    toolName,
    userContext: {
      did: requestingUser.did,
      role: requestingUser.role,
    },
    domainContext: {},
  };
}
