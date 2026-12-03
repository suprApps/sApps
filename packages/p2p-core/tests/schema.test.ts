import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  validateB2BMessage,
  NonceRegistry,
  InvalidB2BMessage,
  ReplayedB2BMessage,
  SAPPS_VOCAB_CONTEXT,
} from '../src/messaging/schema.js';

// ── Test fixtures ─────────────────────────────────────────────────────────────

const FROM_HUB = 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK';
const TO_HUB   = 'did:key:z6Mkf15unGXBzSGmNNfzgekMnJ2qUMH6DK8kgvxbVNNmHV6';
const SIGNED_BY = `${FROM_HUB}#${FROM_HUB.slice('did:key:'.length)}`;

function validMessage(overrides: Record<string, unknown> = {}): unknown {
  return {
    '@context': SAPPS_VOCAB_CONTEXT,
    type: 'B2BTransaction',
    transactionId: randomUUID(),
    fromHub: FROM_HUB,
    toHub: TO_HUB,
    vertical: 'Farm',
    module: 'P2P',
    payload: { poNumber: 'PO-001' },
    signedBy: SIGNED_BY,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// ── Happy path ────────────────────────────────────────────────────────────────

describe('valid message', () => {
  it('parses a well-formed B2BTransaction', () => {
    const result = validateB2BMessage(validMessage());
    expect(result.type).toBe('B2BTransaction');
    expect(result['@context']).toBe(SAPPS_VOCAB_CONTEXT);
  });

  it('returns a typed B2BTransaction with all fields', () => {
    const msg = validMessage();
    const result = validateB2BMessage(msg);
    expect(result.fromHub).toBe(FROM_HUB);
    expect(result.toHub).toBe(TO_HUB);
    expect(result.vertical).toBe('Farm');
    expect(result.module).toBe('P2P');
  });

  it('accepts all valid verticals', () => {
    for (const v of ['Reseller','Manufacturer','Farm','Eatery','Workshop','RealEstate']) {
      expect(() => validateB2BMessage(validMessage({ vertical: v }))).not.toThrow();
    }
  });

  it('accepts all valid ERP modules', () => {
    for (const m of ['P2I','BOM','P2P','O2C','SupplyChain']) {
      expect(() => validateB2BMessage(validMessage({ module: m }))).not.toThrow();
    }
  });
});

// ── Schema validation failures ────────────────────────────────────────────────

describe('schema rejections', () => {
  it('throws InvalidB2BMessage on missing transactionId', () => {
    const msg = validMessage();
    delete (msg as Record<string,unknown>)['transactionId'];
    expect(() => validateB2BMessage(msg)).toThrow(InvalidB2BMessage);
  });

  it('throws on non-UUID transactionId', () => {
    expect(() => validateB2BMessage(validMessage({ transactionId: 'not-a-uuid' })))
      .toThrow(InvalidB2BMessage);
  });

  it('throws on wrong @context', () => {
    expect(() =>
      validateB2BMessage(validMessage({ '@context': 'https://wrong.example.com/v1' }))
    ).toThrow(InvalidB2BMessage);
  });

  it('throws on wrong type', () => {
    expect(() => validateB2BMessage(validMessage({ type: 'UnknownType' })))
      .toThrow(InvalidB2BMessage);
  });

  it('throws on invalid vertical', () => {
    expect(() => validateB2BMessage(validMessage({ vertical: 'RestaurantChain' })))
      .toThrow(InvalidB2BMessage);
  });

  it('throws on invalid module', () => {
    expect(() => validateB2BMessage(validMessage({ module: 'CRM' })))
      .toThrow(InvalidB2BMessage);
  });

  it('throws on non-object input', () => {
    expect(() => validateB2BMessage('not-an-object')).toThrow(InvalidB2BMessage);
    expect(() => validateB2BMessage(null)).toThrow(InvalidB2BMessage);
    expect(() => validateB2BMessage(42)).toThrow(InvalidB2BMessage);
  });
});

// ── DID validation ────────────────────────────────────────────────────────────

describe('DID validation', () => {
  it('throws when fromHub is not a did:key DID', () => {
    expect(() =>
      validateB2BMessage(validMessage({ fromHub: 'did:web:example.com' }))
    ).toThrow(InvalidB2BMessage);
  });

  it('throws when toHub is not a did:key DID', () => {
    expect(() =>
      validateB2BMessage(validMessage({ toHub: 'did:web:example.com' }))
    ).toThrow(InvalidB2BMessage);
  });

  it('throws when fromHub and toHub are identical', () => {
    expect(() =>
      validateB2BMessage(validMessage({ toHub: FROM_HUB }))
    ).toThrow(/fromHub and toHub must be different/);
  });

  it('throws when signedBy does not belong to fromHub', () => {
    const wrongKey = `${TO_HUB}#${TO_HUB.slice('did:key:'.length)}`;
    expect(() =>
      validateB2BMessage(validMessage({ signedBy: wrongKey }))
    ).toThrow(/signedBy key reference does not belong to fromHub/);
  });
});

// ── Timestamp validation ──────────────────────────────────────────────────────

describe('timestamp validation', () => {
  it('accepts a timestamp from 1 hour ago', () => {
    const past = new Date(Date.now() - 3_600_000).toISOString();
    expect(() => validateB2BMessage(validMessage({ timestamp: past }))).not.toThrow();
  });

  it('throws when timestamp is 60 s in the future (beyond skew tolerance)', () => {
    const future = new Date(Date.now() + 60_000).toISOString();
    expect(() =>
      validateB2BMessage(validMessage({ timestamp: future }))
    ).toThrow(/timestamp is in the future/);
  });

  it('accepts a timestamp within the 30 s skew tolerance window', () => {
    const nearFuture = new Date(Date.now() + 10_000).toISOString();
    expect(() =>
      validateB2BMessage(validMessage({ timestamp: nearFuture }))
    ).not.toThrow();
  });
});

// ── Replay detection ──────────────────────────────────────────────────────────

describe('replay detection', () => {
  it('accepts the same transactionId with no registry', () => {
    const msg = validMessage();
    expect(() => validateB2BMessage(msg)).not.toThrow();
    expect(() => validateB2BMessage(msg)).not.toThrow();
  });

  it('rejects a replayed transactionId when registry is provided', () => {
    const registry = new NonceRegistry();
    const msg = validMessage();
    validateB2BMessage(msg, { nonceRegistry: registry });
    expect(() =>
      validateB2BMessage(msg, { nonceRegistry: registry })
    ).toThrow(ReplayedB2BMessage);
  });

  it('allows the same transactionId after TTL expiry', () => {
    vi.useFakeTimers();
    const registry = new NonceRegistry(1000); // 1 s TTL
    const msg = validMessage();
    validateB2BMessage(msg, { nonceRegistry: registry });

    // Advance past TTL
    vi.advanceTimersByTime(2000);

    // Should be allowed again
    expect(() =>
      validateB2BMessage(msg, { nonceRegistry: registry })
    ).not.toThrow();
    vi.useRealTimers();
  });

  it('two different transactionIds are both accepted', () => {
    const registry = new NonceRegistry();
    validateB2BMessage(validMessage(), { nonceRegistry: registry });
    validateB2BMessage(validMessage(), { nonceRegistry: registry });
    expect(registry.size()).toBe(2);
  });
});

// ── NonceRegistry ─────────────────────────────────────────────────────────────

describe('NonceRegistry', () => {
  it('has() returns false for unknown id', () => {
    const r = new NonceRegistry();
    expect(r.has('unknown')).toBe(false);
  });

  it('has() returns true after record()', () => {
    const r = new NonceRegistry();
    r.record('tx-1');
    expect(r.has('tx-1')).toBe(true);
  });

  it('prunes expired entries from size()', () => {
    vi.useFakeTimers();
    const r = new NonceRegistry(500);
    r.record('tx-old');
    vi.advanceTimersByTime(1000);
    r.record('tx-new');
    expect(r.size()).toBe(1);
    vi.useRealTimers();
  });
});
