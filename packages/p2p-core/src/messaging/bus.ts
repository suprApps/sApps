/**
 * Internal typed event bus for the sApps P2P core layer.
 *
 * Design goals:
 *  - Fully typed: each event name maps to a specific payload type.
 *  - Synchronous delivery: listeners run in the order they were registered.
 *  - No external dependencies: pure TypeScript, zero I/O.
 *  - Wildcard '*' listener receives every event (for logging / tracing).
 *  - once() support: auto-unsubscribes after first delivery.
 *  - Error isolation: a throwing listener is caught; bus continues delivery
 *    to remaining listeners and re-emits an 'BusError' event.
 *
 * TASK-P2P-030
 */

// ── Event catalogue (spec §Internal Event Bus) ───────────────────────────────

import type { B2BTransaction } from '@sapps/shared-schemas';

export type BusEvents = {
  /** libp2p node is ready. mode='island' means no bootstrap peers were reachable. */
  NodeReady: { mode: 'online' | 'island' };
  /** A previously-known peer reconnected. */
  PeerReconnected: { peerId: string };
  /** A connected peer disconnected. */
  PeerDisconnected: { peerId: string };
  /** A B2B message was successfully dispatched. */
  B2BMessageSent: { transactionId: string; toHub: string };
  /** A validated, signature-verified B2B message was received from a remote Hub. */
  B2BMessageReceived: { transactionId: string; fromHub: string; vertical: string; module: string; payload: unknown };
  /** NAT traversal failed; message has been queued for retry. */
  NATTraversalFailed: { toHub: string; reason: string };
  /** Hub DID rotation completed. */
  DIDRotated: { hubId: string; newDID: string };
  /** All pending outbound messages have been delivered. */
  OutboundQueueDrained: { count: number };
  /** Transport failed; message was added to the outbound queue. */
  B2BMessageQueued: { transactionId: string; toHubDID: string; queueId: number };
  /** A drain pass completed with at least one delivery or dead-letter. */
  QueueDrainComplete: { delivered: number; retried: number; dead: number };
  /** A local module (e.g. the ERP) asks the P2P layer to deliver a B2B message. */
  B2BSendRequested: { toHubDID: string; message: B2BTransaction };
  /** A listener threw during delivery. The bus caught it and continued. */
  BusError: { event: string; error: unknown };
};

export type BusEventName = keyof BusEvents;

// ── Listener types ────────────────────────────────────────────────────────────

type Listener<E extends BusEventName> = (payload: BusEvents[E]) => void;
type WildcardListener = (event: BusEventName, payload: BusEvents[BusEventName]) => void;

type Registration<E extends BusEventName> = {
  listener: Listener<E>;
  once: boolean;
};

// ── EventBus class ────────────────────────────────────────────────────────────

export class EventBus {
  private readonly listeners = new Map<
    BusEventName,
    Registration<BusEventName>[]
  >();
  private readonly wildcards: { listener: WildcardListener; once: boolean }[] = [];

  // ── Subscribe ──────────────────────────────────────────────────────────────

  /** Subscribe to a specific event. Returns an unsubscribe function. */
  on<E extends BusEventName>(event: E, listener: Listener<E>): () => void {
    return this.register(event, listener, false);
  }

  /** Subscribe to a specific event; unsubscribes automatically after first delivery. */
  once<E extends BusEventName>(event: E, listener: Listener<E>): () => void {
    return this.register(event, listener, true);
  }

  /**
   * Subscribe to all events.
   * The wildcard listener receives the event name and its payload on every emit.
   */
  onAny(listener: WildcardListener): () => void {
    const entry = { listener, once: false };
    this.wildcards.push(entry);
    return () => {
      const idx = this.wildcards.indexOf(entry);
      if (idx >= 0) this.wildcards.splice(idx, 1);
    };
  }

  /** Unsubscribe a specific listener from a specific event. */
  off<E extends BusEventName>(event: E, listener: Listener<E>): void {
    const registrations = this.listeners.get(event);
    if (!registrations) return;
    const idx = registrations.findIndex(r => r.listener === listener);
    if (idx >= 0) registrations.splice(idx, 1);
  }

  // ── Emit ───────────────────────────────────────────────────────────────────

  /**
   * Emit an event synchronously.
   * Delivers to all registered listeners in order, then wildcards.
   * A listener that throws is caught; a BusError event is emitted instead
   * (unless the event IS BusError, to prevent recursion).
   */
  emit<E extends BusEventName>(event: E, payload: BusEvents[E]): void {
    this.deliver(event, payload);
  }

  /**
   * Like emit, but throws the first listener error after every listener has run. For callers that
   * must not report success when a listener failed (an inbound message that was not applied).
   */
  emitStrict<E extends BusEventName>(event: E, payload: BusEvents[E]): void {
    const errors = this.deliver(event, payload);
    if (errors.length > 0) throw errors[0];
  }

  private deliver<E extends BusEventName>(event: E, payload: BusEvents[E]): unknown[] {
    const errors: unknown[] = [];
    const registrations = this.listeners.get(event);
    if (registrations) {
      // Snapshot before iteration so once() removals don't affect the loop
      const snapshot = [...registrations];
      for (const reg of snapshot) {
        if (reg.once) this.off(event, reg.listener as Listener<E>);
        this.safeCall(event, () => (reg.listener as Listener<E>)(payload), errors);
      }
    }

    // Wildcard delivery
    const wcSnapshot = [...this.wildcards];
    for (const wc of wcSnapshot) {
      if (wc.once) {
        const idx = this.wildcards.indexOf(wc);
        if (idx >= 0) this.wildcards.splice(idx, 1);
      }
      this.safeCall(event, () => wc.listener(event, payload), errors);
    }
    return errors;
  }

  // ── Utilities ──────────────────────────────────────────────────────────────

  /** Number of listeners registered for a specific event. */
  listenerCount(event: BusEventName): number {
    return this.listeners.get(event)?.length ?? 0;
  }

  /** Remove all listeners (optionally scoped to one event). */
  removeAllListeners(event?: BusEventName): void {
    if (event) {
      this.listeners.delete(event);
    } else {
      this.listeners.clear();
      this.wildcards.splice(0);
    }
  }

  /**
   * Wait for a specific event, resolving with its payload.
   * Optionally times out (ms). On timeout, rejects with a TimeoutError.
   */
  waitFor<E extends BusEventName>(
    event: E,
    timeoutMs?: number
  ): Promise<BusEvents[E]> {
    return new Promise<BusEvents[E]>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;

      const unsub = this.once(event, payload => {
        if (timer) clearTimeout(timer);
        resolve(payload);
      });

      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          unsub();
          reject(new Error(`waitFor('${event}') timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
    });
  }

  // ── Private ────────────────────────────────────────────────────────────────

  private register<E extends BusEventName>(
    event: E,
    listener: Listener<E>,
    once: boolean
  ): () => void {
    if (!this.listeners.has(event)) {
      this.listeners.set(event, []);
    }
    const reg: Registration<E> = { listener, once };
    this.listeners.get(event)!.push(reg as Registration<BusEventName>);
    return () => this.off(event, listener);
  }

  private safeCall(event: BusEventName, fn: () => void, errors: unknown[] = []): void {
    try {
      fn();
    } catch (error) {
      errors.push(error);
      if (event !== 'BusError') {
        this.emit('BusError', { event, error });
      }
      // If BusError itself throws, we swallow to prevent infinite recursion
    }
  }
}

// ── Singleton factory ─────────────────────────────────────────────────────────

/**
 * Create a new EventBus instance.
 * Each Hub process should create its own bus and pass it via dependency injection.
 */
export function createEventBus(): EventBus {
  return new EventBus();
}
