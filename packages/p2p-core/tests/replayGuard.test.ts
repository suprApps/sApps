// Replay protection: claim-once, bounded, persistent, and applied only after full verification.
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  MemoryReplayGuard, SqliteReplayGuard, DEFAULT_REPLAY_WINDOW_MS, type ReplayGuard,
} from '../src/messaging/replayGuard.js';
import { receive, receiveEnvelope, send, DispatchReceiveError, type DispatchContext } from '../src/messaging/dispatch.js';
import { createEventBus } from '../src/messaging/bus.js';
import { initOutboundQueue } from '../src/messaging/outboundQueue.js';
import { isReplayedB2BMessage } from '../src/messaging/schema.js';
import { generateKeyPair, keyPairSigner, publicKeyToDID, signPayload } from '../src/identity/did.js';
import type { B2BTransaction } from '@sapps/shared-schemas';

const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

// ── The contract both guards must meet ───────────────────────────────────────

type Make = (opts?: { maxAgeMs?: number; marginMs?: number; now?: () => number }) => ReplayGuard & { size(): number };

const guards: Array<[string, Make]> = [
  ['MemoryReplayGuard', (o) => new MemoryReplayGuard(o)],
  ['SqliteReplayGuard', (o) => new SqliteReplayGuard(new Database(':memory:'), o)],
];

describe.each(guards)('%s', (_name, make) => {
  it('lets the first claim through and refuses the second', () => {
    const g = make();
    expect(g.claim('did:key:zA', 'tx-1')).toBe(true);
    expect(g.claim('did:key:zA', 'tx-1')).toBe(false);
    expect(g.claim('did:key:zA', 'tx-2')).toBe(true);
  });

  it('keeps senders apart: one Hub cannot use up another Hub\'s transaction ids', () => {
    const g = make();
    expect(g.claim('did:key:zA', 'tx-1')).toBe(true);
    expect(g.claim('did:key:zB', 'tx-1')).toBe(true);
    expect(g.claim('did:key:zB', 'tx-1')).toBe(false);
  });

  it('forgets a record only after the window plus the margin, so it never expires early', () => {
    let now = 1_000_000;
    const g = make({ maxAgeMs: 10_000, marginMs: 2_000, now: () => now });
    g.claim('did:key:zA', 'old');
    now += 11_999; // still inside window + margin
    g.claim('did:key:zA', 'new1'); // triggers a prune pass
    expect(g.claim('did:key:zA', 'old')).toBe(false);
    now += 62_000; // far past the window, and over a minute since the last prune pass
    g.claim('did:key:zA', 'new2');
    expect(g.size()).toBe(1); // only new2 remains: 'old' and 'new1' were pruned
    // Safe in practice: receive() refuses any message that old before it reaches the guard.
    expect(g.claim('did:key:zA', 'old')).toBe(true);
  });

  it('stays bounded: old records are pruned as new ones arrive', () => {
    let now = 0;
    const g = make({ maxAgeMs: 60_000, marginMs: 0, now: () => now });
    for (let i = 0; i < 500; i++) {
      now += 1_000; // one message a second for 500 s; a record lives 60 s
      g.claim('did:key:zA', `tx-${i}`);
    }
    expect(g.size()).toBeLessThan(130); // about a minute's worth plus the prune interval, never 500
  });

  it('rejects nonsense options', () => {
    expect(() => make({ maxAgeMs: 0 })).toThrow(RangeError);
    expect(() => make({ maxAgeMs: Number.NaN })).toThrow(RangeError);
    expect(() => make({ marginMs: -1 })).toThrow(RangeError);
  });

  it('defaults to a window longer than any realistic offline period', () => {
    expect(make().maxAgeMs).toBe(DEFAULT_REPLAY_WINDOW_MS);
    expect(DEFAULT_REPLAY_WINDOW_MS).toBeGreaterThanOrEqual(7 * DAY);
  });
});

describe('SqliteReplayGuard persistence', () => {
  it('still refuses a message after the process restarts (new guard, same file)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapps-replay-'));
    dirs.push(dir);
    const file = join(dir, 'queue.db');

    const db1 = new Database(file);
    expect(new SqliteReplayGuard(db1).claim('did:key:zA', 'tx-1')).toBe(true);
    db1.close();

    const db2 = new Database(file);
    const g2 = new SqliteReplayGuard(db2);
    expect(g2.claim('did:key:zA', 'tx-1')).toBe(false); // remembered
    expect(g2.claim('did:key:zA', 'tx-2')).toBe(true);
    expect(g2.size()).toBe(2);
    db2.close();
  });

  it('shares a database with the outbound queue without interfering', () => {
    const db = new Database(':memory:');
    initOutboundQueue(db);
    const g = new SqliteReplayGuard(db);
    expect(g.claim('did:key:zA', 'tx-1')).toBe(true);
    expect(db.prepare("SELECT COUNT(*) AS n FROM outbound_b2b_queue").get()).toEqual({ n: 0 });
  });
});

// ── Applied inside receive() ─────────────────────────────────────────────────

const sender = generateKeyPair();
const SENDER = publicKeyToDID(sender.publicKey);
const RECEIVER = publicKeyToDID(generateKeyPair().publicKey);

const tx = (over: Partial<B2BTransaction> = {}): B2BTransaction => ({
  '@context': 'https://sApps.io/vocab/v1', type: 'B2BTransaction', transactionId: randomUUID(),
  fromHub: SENDER, toHub: RECEIVER, vertical: 'Farm', module: 'P2P', payload: { n: 1 },
  signedBy: `${SENDER}#${SENDER.slice('did:key:'.length)}`, timestamp: new Date().toISOString(), ...over,
});

/** A message as it arrives: the message plus its envelope. */
const arrival = (m: B2BTransaction, signWith = sender) => ({
  ...m, _envelope: JSON.stringify(signPayload(m, signWith.privateKey, signWith.publicKey)),
});

const rctx = (replayGuard: ReplayGuard = new MemoryReplayGuard()) => {
  const bus = createEventBus();
  const got: string[] = [];
  bus.on('B2BMessageReceived', (e) => got.push(e.transactionId));
  return { bus, hubDid: RECEIVER, replayGuard, got };
};

describe('receive() with a replay guard', () => {
  it('accepts a message once and rejects its replay with a ReplayedB2BMessage cause', () => {
    const c = rctx();
    const m = tx();
    receive(arrival(m), c);
    let error: unknown;
    try { receive(arrival(m), c); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(DispatchReceiveError);
    expect(isReplayedB2BMessage((error as DispatchReceiveError).cause)).toBe(true);
    expect(c.got).toEqual([m.transactionId]); // delivered once
  });

  it('a forged copy does not use up the transaction id: the real message still goes through', () => {
    const c = rctx();
    const m = tx();
    const attacker = generateKeyPair();
    expect(() => receive(arrival(m, attacker), c)).toThrow(/signer does not match/); // fails verification
    expect(() => receive({ ...arrival(m), payload: { n: 999 } }, c)).toThrow(/does not match message body/);
    receive(arrival(m), c); // the genuine message is still accepted
    expect(c.got).toEqual([m.transactionId]);
  });

  it('the same transaction id from a different Hub is a different message', () => {
    const c = rctx();
    const id = randomUUID();
    const other = generateKeyPair();
    const otherDid = publicKeyToDID(other.publicKey);
    receive(arrival(tx({ transactionId: id })), c);
    receive(arrival(tx({ transactionId: id, fromHub: otherDid, signedBy: `${otherDid}#${otherDid.slice(8)}` }), other), c);
    expect(c.got).toEqual([id, id]);
  });

  it('refuses a message older than the window, without recording it', () => {
    const guard = new MemoryReplayGuard({ maxAgeMs: 1_000 });
    const c = rctx(guard);
    const old = tx({ timestamp: new Date(Date.now() - 5_000).toISOString() });
    expect(() => receive(arrival(old), c)).toThrow(/older than the replay window/);
    expect(guard.size()).toBe(0);
    expect(c.got).toEqual([]);
  });

  it('a message that waited days in a sender\'s queue is still accepted inside the default window', () => {
    const c = rctx();
    const m = tx({ timestamp: new Date(Date.now() - 3 * DAY).toISOString() });
    receive(arrival(m), c);
    expect(c.got).toEqual([m.transactionId]);
  });

  it('works through receiveEnvelope on the wire format, and survives a restart with the SQLite guard', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sapps-replay-'));
    dirs.push(dir);
    const file = join(dir, 'queue.db');

    // Produce a real wire string with send().
    let wire = '';
    const senderDb = new Database(':memory:');
    initOutboundQueue(senderDb);
    const sctx: DispatchContext = {
      signer: keyPairSigner(sender), db: senderDb, bus: createEventBus(), transport: async (_to, w) => { wire = w; },
    };
    const m = tx();
    await send(RECEIVER, m, sctx);

    const db1 = new Database(file);
    const first = rctx(new SqliteReplayGuard(db1));
    receiveEnvelope(wire, first);
    expect(first.got).toEqual([m.transactionId]);
    db1.close();

    // "Restart": a new connection, a new guard, a new bus.
    const db2 = new Database(file);
    const second = rctx(new SqliteReplayGuard(db2));
    let error: unknown;
    try { receiveEnvelope(wire, second); } catch (e) { error = e; }
    expect(isReplayedB2BMessage((error as DispatchReceiveError).cause)).toBe(true);
    expect(second.got).toEqual([]);
    db2.close();
  });

  it('without a guard, receive behaves as before (no replay check)', () => {
    const bus = createEventBus();
    const m = tx();
    receive(arrival(m), { bus, hubDid: RECEIVER });
    expect(() => receive(arrival(m), { bus, hubDid: RECEIVER })).not.toThrow();
  });
});
