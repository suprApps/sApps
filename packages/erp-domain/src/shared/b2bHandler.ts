/**
 * TASK-ERP-002 — Cross-Hub B2B message routing.
 *
 * Subscribes to the `B2BMessageReceived` bus event and routes each message
 * to a module handler by `module`. The bus only emits after p2p-core has
 * validated the schema and verified the DID signature, so unsigned or
 * tampered messages never reach this router.
 *
 * erp-domain does not import p2p-core: it depends only on the structural
 * `B2BBus` interface below.
 */

export type RoutableModule = "P2P" | "O2C" | "SupplyChain";

export const ROUTABLE_MODULES: readonly RoutableModule[] = ["P2P", "O2C", "SupplyChain"];

/** Shape of the `B2BMessageReceived` bus event. */
export type InboundB2BMessage = {
  transactionId: string;
  fromHub: string;
  vertical: string;
  module: string;
  payload: unknown;
};

export type B2BModuleHandler = (
  message: InboundB2BMessage & { module: RoutableModule }
) => void | Promise<void>;

export type B2BHandlerMap = Record<RoutableModule, B2BModuleHandler>;

/** Minimal bus surface the router needs. p2p-core's EventBus satisfies it. */
export interface B2BBus {
  on(
    event: "B2BMessageReceived",
    listener: (message: InboundB2BMessage) => void
  ): () => void;
}

export class UnroutableB2BMessage extends Error {
  constructor(
    public readonly transactionId: string,
    public readonly module: string
  ) {
    super(`UnroutableB2BMessage: no handler for module "${module}" (tx ${transactionId})`);
    this.name = "UnroutableB2BMessage";
  }
}

export type B2BRouterOptions = {
  /** Called when a message has no handler or a handler throws/rejects. */
  onError?: (error: unknown, message: InboundB2BMessage) => void;
};

export function isRoutableModule(value: string): value is RoutableModule {
  return (ROUTABLE_MODULES as readonly string[]).includes(value);
}

/**
 * Route one message. Resolves after the handler finishes.
 * Throws UnroutableB2BMessage for modules without a handler.
 */
export async function routeB2BMessage(
  message: InboundB2BMessage,
  handlers: Partial<B2BHandlerMap>
): Promise<void> {
  if (!isRoutableModule(message.module)) {
    throw new UnroutableB2BMessage(message.transactionId, message.module);
  }
  const handler = handlers[message.module];
  if (!handler) {
    throw new UnroutableB2BMessage(message.transactionId, message.module);
  }
  await handler({ ...message, module: message.module });
}

/**
 * Subscribe the router to the bus. Returns an unsubscribe function.
 * Handler failures go to `onError`; they never break other listeners.
 */
export function startB2BRouter(
  bus: B2BBus,
  handlers: Partial<B2BHandlerMap>,
  options: B2BRouterOptions = {}
): () => void {
  return bus.on("B2BMessageReceived", (message) => {
    routeB2BMessage(message, handlers).catch((err) => options.onError?.(err, message));
  });
}
