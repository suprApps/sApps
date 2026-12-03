/**
 * JSON-LD sApps vocab validator (P2P-031).
 *
 * Validates inbound and outbound B2B messages against the canonical
 * sApps vocab schema before any state mutation occurs.
 *
 * Responsibilities:
 *  - Structural validation via the shared B2BTransactionSchema (zod).
 *  - @context must be exactly "https://sApps.io/vocab/v1".
 *  - type must be "B2BTransaction".
 *  - Temporal guard: timestamp must not be in the future (clock skew tolerance: 30 s).
 *  - Nonce registry: rejects replayed transactionIds within the TTL window (1 h default).
 *  - fromHub and toHub must be valid did:key DIDs.
 *  - signedBy must reference a key inside fromHub's DID (key fragment check).
 *
 * What it does NOT do (owned by other layers):
 *  - Cryptographic signature verification (owned by dispatch.ts, uses identity/did.ts).
 *  - Per-module payload validation (owned by erp-domain).
 *  - Seat / billing checks (owned by hub-tenancy).
 *
 * TASK-P2P-031
 */

import { ZodError } from 'zod';
import { B2BTransactionSchema, type B2BTransaction } from '@sapps/shared-schemas';

// ── Constants ─────────────────────────────────────────────────────────────────

export const SAPPS_VOCAB_CONTEXT = 'https://sApps.io/vocab/v1' as const;

/** Maximum clock skew allowed between sender and receiver (ms). */
const CLOCK_SKEW_TOLERANCE_MS = 30_000;

/** How long a transactionId is kept in the nonce registry (ms). Default 1 h. */
const DEFAULT_NONCE_TTL_MS = 3_600_000;

// ── Error types ───────────────────────────────────────────────────────────────

export class InvalidB2BMessage extends Error {
  constructor(
    public readonly reason: string,
    public readonly detail?: unknown
  ) {
    super(`InvalidB2BMessage: ${reason}`);
    this.name = 'InvalidB2BMessage';
  }
}

export class ReplayedB2BMessage extends Error {
  constructor(public readonly transactionId: string) {
    super(`ReplayedB2BMessage: transactionId already seen: ${transactionId}`);
    this.name = 'ReplayedB2BMessage';
  }
}

// ── Nonce registry ────────────────────────────────────────────────────────────

type NonceEntry = { seenAt: number };

/**
 * In-memory nonce registry.
 * Keeps track of seen transactionIds to reject replays.
 * Prunes expired entries on each insertion to prevent unbounded growth.
 *
 * For multi-process deployments this would be backed by SQLite (outbound_queue
 * table already has idempotency_key). The in-memory version is correct for a
 * single Hub process and is what P2P-031 requires.
 */
export class NonceRegistry {
  private readonly entries = new Map<string, NonceEntry>();

  constructor(private readonly ttlMs: number = DEFAULT_NONCE_TTL_MS) {}

  /**
   * Returns true if the transactionId has been seen within the TTL window.
   */
  has(transactionId: string): boolean {
    const entry = this.entries.get(transactionId);
    if (!entry) return false;
    if (Date.now() - entry.seenAt > this.ttlMs) {
      this.entries.delete(transactionId);
      return false;
    }
    return true;
  }

  /**
   * Records a transactionId. Prunes expired entries first.
   */
  record(transactionId: string): void {
    this.prune();
    this.entries.set(transactionId, { seenAt: Date.now() });
  }

  /** Number of live entries in the registry. */
  size(): number {
    this.prune();
    return this.entries.size;
  }

  private prune(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, entry] of this.entries) {
      if (entry.seenAt < cutoff) this.entries.delete(id);
    }
  }
}

// ── Validator ─────────────────────────────────────────────────────────────────

export type ValidateOptions = {
  /**
   * If provided, replay detection is performed against this registry.
   * Pass the same registry instance for the lifetime of the Hub process.
   */
  nonceRegistry?: NonceRegistry;
  /**
   * Override clock skew tolerance (ms). Defaults to 30 000.
   */
  clockSkewMs?: number;
};

/**
 * Validate a raw (untrusted) message object as a B2BTransaction.
 *
 * Returns the parsed, type-safe B2BTransaction on success.
 * Throws InvalidB2BMessage or ReplayedB2BMessage on failure.
 *
 * Call this BEFORE any signature verification or state mutation.
 */
export function validateB2BMessage(
  raw: unknown,
  options: ValidateOptions = {}
): B2BTransaction {
  const { nonceRegistry, clockSkewMs = CLOCK_SKEW_TOLERANCE_MS } = options;

  // 1. Structural + type validation via zod
  let parsed: B2BTransaction;
  try {
    parsed = B2BTransactionSchema.parse(raw);
  } catch (err) {
    if (err instanceof ZodError) {
      throw new InvalidB2BMessage('schema validation failed', err.issues);
    }
    throw new InvalidB2BMessage('unparseable message', err);
  }

  // 2. @context must be exactly the sApps vocab URI
  if (parsed['@context'] !== SAPPS_VOCAB_CONTEXT) {
    throw new InvalidB2BMessage(
      `invalid @context: expected "${SAPPS_VOCAB_CONTEXT}", got "${parsed['@context']}"`
    );
  }

  // 3. timestamp must not be in the future (beyond clock skew tolerance)
  const sentAt = new Date(parsed.timestamp).getTime();
  if (Number.isNaN(sentAt)) {
    throw new InvalidB2BMessage(`unparseable timestamp: ${parsed.timestamp}`);
  }
  if (sentAt > Date.now() + clockSkewMs) {
    throw new InvalidB2BMessage(
      `timestamp is in the future: ${parsed.timestamp} (skew tolerance: ${clockSkewMs}ms)`
    );
  }

  // 4. fromHub and toHub must be did:key DIDs
  if (!parsed.fromHub.startsWith('did:key:z')) {
    throw new InvalidB2BMessage(
      `fromHub is not a did:key DID: ${parsed.fromHub}`
    );
  }
  if (!parsed.toHub.startsWith('did:key:z')) {
    throw new InvalidB2BMessage(
      `toHub is not a did:key DID: ${parsed.toHub}`
    );
  }

  // 5. fromHub and toHub must be different
  if (parsed.fromHub === parsed.toHub) {
    throw new InvalidB2BMessage('fromHub and toHub must be different DIDs');
  }

  // 6. signedBy must reference a key inside fromHub
  //    Convention: "did:key:z...#z..." — the DID prefix must match fromHub.
  const signerDID = parsed.signedBy.split('#')[0];
  if (signerDID !== parsed.fromHub) {
    throw new InvalidB2BMessage(
      `signedBy key reference does not belong to fromHub. ` +
      `fromHub=${parsed.fromHub}, signerDID=${signerDID}`
    );
  }

  // 7. Replay detection (optional — requires a NonceRegistry)
  if (nonceRegistry) {
    if (nonceRegistry.has(parsed.transactionId)) {
      throw new ReplayedB2BMessage(parsed.transactionId);
    }
    nonceRegistry.record(parsed.transactionId);
  }

  return parsed;
}

/**
 * Type-guard: returns true if the error is an InvalidB2BMessage.
 */
export function isInvalidB2BMessage(err: unknown): err is InvalidB2BMessage {
  return err instanceof InvalidB2BMessage;
}

/**
 * Type-guard: returns true if the error is a ReplayedB2BMessage.
 */
export function isReplayedB2BMessage(err: unknown): err is ReplayedB2BMessage {
  return err instanceof ReplayedB2BMessage;
}
