/**
 * Send / receive dispatch pipeline (P2P-033).
 *
 * Composes: JSON-LD validator → DID signer → transport → outbound queue fallback.
 *
 * send(toHubDID, payload, ctx):
 *   1. validateB2BMessage(payload) — throw InvalidB2BMessage on bad schema
 *   2. signPayloadWith(signer, payload) → SignedEnvelope
 *   3. ctx.transport(toHubDID, envelope) — caller-supplied; throws on failure
 *   4. On transport throw → enqueue(db, toHubDID, payload) with retry policy
 *   5. On success → bus.emit('B2BMessageSent', { transactionId })
 *
 * receive(rawMessage, ctx):
 *   1. validateB2BMessage(raw) — throw InvalidB2BMessage on bad schema
 *   2. verifyEnvelope(env) — throw on invalid DID signature
 *   3. bus.emit('B2BMessageReceived', payload)
 *
 * Drain loop:
 *   Call startDrainLoop(db, ctx) once at Hub startup.
 *   Listens for 'PeerReconnected' bus event and flushes retryable queue entries.
 *
 * Transport is an injected dependency — the NAT traversal layer (nat.ts, Phase 2)
 * provides the real implementation; tests inject a stub or a failing function.
 * This keeps dispatch fully testable today and decoupled from libp2p.
 *
 * TASK-P2P-033
 */

import type Database from 'better-sqlite3';
import type { B2BTransaction } from '@sapps/shared-schemas';
import { validateB2BMessage, ReplayedB2BMessage, type ValidateOptions } from './schema.js';
import type { ReplayGuard } from './replayGuard.js';
import {
  enqueue,
  drain,
  pendingCount,
  type EnqueueOptions,
  type DrainOptions,
} from './outboundQueue.js';
import { isDeepStrictEqual } from 'node:util';
import { publicKeyToDID, signPayloadWith, verifyEnvelope, type SignedEnvelope, type Signer } from '../identity/did.js';
import type { EventBus } from './bus.js';

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * Caller-supplied transport function.
 * Receives the target Hub DID and the SignedEnvelope JSON string.
 * Throws on delivery failure (network error, peer unreachable, etc.).
 * Returns void on success.
 */
export type TransportFn = (
  toHubDID: string,
  envelopeJson: string
) => Promise<void>;

/**
 * Dispatch context — injected dependencies.
 * Keeps the pipeline testable without spinning up a real libp2p node.
 */
export type DispatchContext = {
  /**
   * Signs for this Hub. Pass the keystore handle (`loadKey`): the private key stays
   * inside the keystore and this module never sees it.
   */
  signer: Signer;
  /** SQLite database for outbound queue persistence. */
  db: Database.Database;
  /** Transport implementation. Throws on failure. */
  transport: TransportFn;
  /** Internal event bus. */
  bus: EventBus;
  /** Options forwarded to validateB2BMessage. */
  validateOptions?: ValidateOptions;
  /**
   * Rejects a message received twice, and one older than the guard's window. Applied after the
   * message is verified. Use SqliteReplayGuard so protection survives a restart.
   */
  replayGuard?: ReplayGuard;
  /** Options forwarded to enqueue on transport failure. */
  enqueueOptions?: EnqueueOptions;
  /** Options forwarded to drain during the reconnect flush. */
  drainOptions?: DrainOptions;
  /**
   * Retry policy (config.outboundRetry). New messages get maxAttempts; drain uses the delays.
   * Rows already queued keep the maxAttempts they were stored with. Default: the queue's own (5 tries).
   */
  outboundRetry?: { initialDelayMs: number; maxDelayMs: number; maxAttempts: number };
};

/**
 * What receive() needs. `hubDid` is this Hub's own DID: a message whose `toHub` is anyone
 * else is refused. It is required, so a caller cannot forget it.
 */
export type ReceiveContext = Pick<DispatchContext, 'bus' | 'validateOptions' | 'replayGuard'> & {
  hubDid: string;
};

// ── Errors ────────────────────────────────────────────────────────────────────

export class DispatchSendError extends Error {
  constructor(
    public readonly cause: unknown,
    public readonly queued: boolean
  ) {
    super(
      queued
        ? `DispatchSendError: transport failed — message queued for retry`
        : `DispatchSendError: transport failed and message could NOT be queued`
    );
    this.name = 'DispatchSendError';
  }
}

export class DispatchReceiveError extends Error {
  constructor(
    public readonly reason: string,
    public readonly cause?: unknown
  ) {
    super(`DispatchReceiveError: ${reason}`);
    this.name = 'DispatchReceiveError';
  }
}

// ── Send ──────────────────────────────────────────────────────────────────────

/**
 * Validate, sign, and send a B2BTransaction to toHubDID.
 *
 * Returns `{ delivered: true }` on successful transport.
 * Returns `{ delivered: false, queueId: number }` when transport failed but
 * the message was successfully queued for retry.
 * Throws DispatchSendError if both transport AND enqueue fail.
 */
export async function send(
  toHubDID: string,
  payload: B2BTransaction,
  ctx: DispatchContext
): Promise<{ delivered: true } | { delivered: false; queueId: number }> {
  // 1. Schema validation (throws InvalidB2BMessage on failure)
  validateB2BMessage(payload, ctx.validateOptions);

  // 2. Sign the payload with the Hub's key
  const envelope = signPayloadWith(ctx.signer, payload);
  const envelopeJson = JSON.stringify(envelope);

  // 3. Attempt transport
  try {
    await ctx.transport(toHubDID, envelopeJson);
    // 4. Success
    ctx.bus.emit('B2BMessageSent', {
      transactionId: payload.transactionId,
      toHub: toHubDID,
    });
    return { delivered: true };
  } catch (transportErr) {
    // 5. Transport failed — enqueue for retry
    try {
      const queueId = enqueue(ctx.db, toHubDID, payload, enqueueOptionsOf(ctx));
      ctx.bus.emit('B2BMessageQueued', {
        transactionId: payload.transactionId,
        toHubDID,
        queueId,
      });
      return { delivered: false, queueId };
    } catch {
      throw new DispatchSendError(transportErr, false);
    }
  }
}

// ── Receive ───────────────────────────────────────────────────────────────────

/**
 * Validate and authenticate an inbound B2BTransaction.
 *
 * rawMessage: the raw (untrusted) object from the network.
 * Returns the validated, signed B2BTransaction on success.
 * Throws DispatchReceiveError on schema failure or invalid DID signature.
 */
export function receive(rawMessage: unknown, ctx: ReceiveContext): B2BTransaction {
  // 1. Schema validation
  let parsed: B2BTransaction;
  try {
    parsed = validateB2BMessage(rawMessage, ctx.validateOptions);
  } catch (err) {
    throw new DispatchReceiveError('schema validation failed', err);
  }

  // 1b. Addressee. A signed message for another Hub is genuine but not ours: it may have been
  //     misrouted or forwarded by someone hoping we act on it. Nothing is recorded or emitted.
  if (parsed.toHub !== ctx.hubDid) {
    throw new DispatchReceiveError('message is not addressed to this Hub');
  }

  // 2. DID signature verification
  //    The inbound message must be wrapped in a SignedEnvelope.
  //    By convention the top-level rawMessage carries a `_envelope` key when
  //    it arrives over the wire. If not present, we still validate the payload
  //    schema but cannot verify the signature — throw to prevent unsigned
  //    messages from being accepted.
  const raw = rawMessage as Record<string, unknown>;
  if (!raw._envelope || typeof raw._envelope !== 'string') {
    throw new DispatchReceiveError(
      'missing _envelope field — message was not signed'
    );
  }
  let envelope: SignedEnvelope;
  let signedPayload: unknown;
  try {
    envelope = JSON.parse(raw._envelope) as SignedEnvelope;
    // verifyEnvelope throws on invalid signature
    signedPayload = verifyEnvelope(envelope);
  } catch (err) {
    throw new DispatchReceiveError('DID signature verification failed', err);
  }

  // 2a. Signer binding: the key that signed must belong to the sending Hub.
  const signerDID = String(envelope.signedBy).split('#')[0];
  if (signerDID !== parsed.fromHub) {
    throw new DispatchReceiveError(
      'envelope signer does not match fromHub'
    );
  }

  // 2b. Payload binding: the signed bytes must be exactly this message.
  const { _envelope: _omit, ...unsignedMessage } = raw;
  if (!isDeepStrictEqual(signedPayload, unsignedMessage)) {
    throw new DispatchReceiveError(
      'signed payload does not match message body'
    );
  }

  // 2c. Replay protection. This runs LAST among the checks: a message that fails any check
  //     above must not use up its transaction id, or anyone could block a real message by
  //     sending a forged copy first.
  if (ctx.replayGuard) {
    const ageMs = Date.now() - Date.parse(parsed.timestamp);
    if (ageMs > ctx.replayGuard.maxAgeMs) {
      throw new DispatchReceiveError('message is older than the replay window');
    }
    if (!ctx.replayGuard.claim(parsed.fromHub, parsed.transactionId)) {
      throw new DispatchReceiveError('replayed message', new ReplayedB2BMessage(parsed.transactionId));
    }
  }

  // 3. Emit on internal bus for ERP domain / other subscribers
  //    If a listener fails, the message was not applied: release the claim and refuse, so the
  //    sender keeps it queued and retries. Never answer accepted for a message nobody handled.
  try {
    ctx.bus.emitStrict('B2BMessageReceived', {
      transactionId: parsed.transactionId,
      fromHub: parsed.fromHub,
      vertical: parsed.vertical,
      module: parsed.module,
      payload: parsed.payload,
    });
  } catch (err) {
    ctx.replayGuard?.release(parsed.fromHub, parsed.transactionId);
    throw new DispatchReceiveError('a listener failed to process the message', err);
  }

  return parsed;
}

// ── Drain loop ────────────────────────────────────────────────────────────────

/**
 * Wire the outbound queue drain loop to the event bus.
 * When the bus emits 'PeerReconnected', flush all pending retryable queue
 * entries through the transport.
 *
 * Returns a cleanup function that removes the listener.
 */
export function startDrainLoop(ctx: DispatchContext): () => void {
  // One pass at a time. A second PeerReconnected during a pass asks for one more pass afterwards;
  // two passes at once would read the same rows and deliver a message twice.
  let running = false;
  let again = false;

  const pass = async () => {
    // A reconnect means the peer is up: messages waiting out a retry delay are tried now.
    const result = await drain(ctx.db, async (_payload) => {
      // The queue stores the original B2BTransaction JSON.
      // Re-sign and transmit.
      const freshEnvelope = signPayloadWith(ctx.signer, _payload);
      await ctx.transport(_payload.toHub, JSON.stringify(freshEnvelope));
    }, { ...drainOptionsOf(ctx), ignoreBackoff: true });

    if (result.delivered > 0 || result.dead > 0) {
      ctx.bus.emit('QueueDrainComplete', result);
    }
    if (pendingCount(ctx.db) === 0 && result.delivered > 0) {
      ctx.bus.emit('OutboundQueueDrained', { count: result.delivered });
    }
  };

  const handler = async () => {
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      do {
        again = false;
        await pass();
      } while (again);
    } catch (error) {
      ctx.bus.emit('BusError', { event: 'PeerReconnected', error });
    } finally {
      running = false;
    }
  };

  ctx.bus.on('PeerReconnected', handler);
  return () => ctx.bus.off('PeerReconnected', handler);
}

/**
 * Manually trigger a drain pass (useful at startup or after manual reconnect).
 * Does NOT require a 'PeerReconnected' event.
 */
export async function drainNow(ctx: DispatchContext): Promise<{
  delivered: number;
  retried: number;
  dead: number;
}> {
  return drain(ctx.db, async (_payload) => {
    const freshEnvelope = signPayloadWith(ctx.signer, _payload);
    await ctx.transport(_payload.toHub, JSON.stringify(freshEnvelope));
  }, drainOptionsOf(ctx));
}

/** Explicit enqueueOptions win over the retry policy. */
function enqueueOptionsOf(ctx: DispatchContext): EnqueueOptions | undefined {
  const r = ctx.outboundRetry;
  return r ? { maxAttempts: r.maxAttempts, ...ctx.enqueueOptions } : ctx.enqueueOptions;
}

function drainOptionsOf(ctx: DispatchContext): DrainOptions | undefined {
  const r = ctx.outboundRetry;
  return r ? { retry: { initialDelayMs: r.initialDelayMs, maxDelayMs: r.maxDelayMs }, ...ctx.drainOptions } : ctx.drainOptions;
}

// ── Send requests from local modules ─────────────────────────────────────────

/**
 * Subscribe to 'B2BSendRequested' so local modules (the ERP) can ask for a B2B
 * message to be delivered without touching transport. Each request goes through
 * send(): validate, sign, transport, or queue when the peer is unreachable.
 *
 * A request is refused (reported as 'BusError', nothing sent) when its sender is
 * not this Hub or when `toHubDID` does not match the message's `toHub`: this Hub
 * signs with its own key only, and a misaddressed message would be rejected by
 * the receiver anyway.
 *
 * Returns a cleanup function that removes the listener.
 */
export function startSendSubscriber(ctx: DispatchContext): () => void {
  const hubDid = publicKeyToDID(ctx.signer.publicKey);

  const handler = (req: { toHubDID: string; message: B2BTransaction }) => {
    const fail = (error: unknown) =>
      ctx.bus.emit('BusError', { event: 'B2BSendRequested', error });

    if (req.message.fromHub !== hubDid) {
      return fail(new Error('B2BSendRequested: message.fromHub is not this Hub'));
    }
    if (req.message.toHub !== req.toHubDID) {
      return fail(new Error('B2BSendRequested: toHubDID does not match message.toHub'));
    }
    send(req.toHubDID, req.message, ctx).catch(fail);
  };

  ctx.bus.on('B2BSendRequested', handler);
  return () => ctx.bus.off('B2BSendRequested', handler);
}

// ── Wire format ───────────────────────────────────────────────────────────────

/** Largest accepted inbound envelope (1 MiB). Larger input is rejected before parsing. */
export const MAX_ENVELOPE_BYTES = 1_048_576;

/**
 * Receive a message exactly as `send()` puts it on the wire: the SignedEnvelope
 * as a JSON string. This is the entry point for the transport layer.
 *
 * The envelope's `payload` is the signed B2BTransaction. It is unpacked and
 * handed to receive(), which checks the schema, the signature, that the signer is
 * `fromHub`, and that the signed bytes are the message. Anything that fails
 * throws DispatchReceiveError and emits nothing.
 */
export function receiveEnvelope(envelopeJson: string, ctx: ReceiveContext): B2BTransaction {
  if (typeof envelopeJson !== 'string') {
    throw new DispatchReceiveError('envelope must be a JSON string');
  }
  if (Buffer.byteLength(envelopeJson, 'utf8') > MAX_ENVELOPE_BYTES) {
    throw new DispatchReceiveError('envelope exceeds the size limit');
  }

  let transaction: Record<string, unknown>;
  try {
    const envelope = JSON.parse(envelopeJson) as { payload?: unknown };
    if (typeof envelope.payload !== 'string') throw new Error('payload is not a string');
    const inner: unknown = JSON.parse(envelope.payload);
    if (typeof inner !== 'object' || inner === null || Array.isArray(inner)) {
      throw new Error('payload is not an object');
    }
    transaction = inner as Record<string, unknown>;
  } catch (err) {
    throw new DispatchReceiveError('envelope is not valid', err);
  }

  return receive({ ...transaction, _envelope: envelopeJson }, ctx);
}
