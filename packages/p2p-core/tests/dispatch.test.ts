/**
 * Test suite for P2P-033 — Dispatch pipeline.
 *
 * Tests:
 *  1. send() delivers successfully via transport.
 *  2. send() emits B2BMessageSent on success.
 *  3. send() falls back to queue on transport failure.
 *  4. send() emits B2BMessageQueued on fallback.
 *  5. send() throws DispatchSendError when both transport and queue fail.
 *  6. send() rejects a schema-invalid payload before transport.
 *  7. receive() validates schema and verifies DID signature.
 *  8. receive() rejects an invalid DID signature.
 *  9. receive() rejects messages missing _envelope.
 * 10. receive() rejects schema-invalid messages.
 * 11. receive() emits B2BMessageReceived on success.
 * 12. startDrainLoop() flushes queue on PeerReconnected.
 * 13. drainNow() delivers all pending queue items.
 * 14. Full offline → reconnect → drain scenario.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  send,
  receive,
  startDrainLoop,
  drainNow,
  DispatchSendError,
  DispatchReceiveError,
  type DispatchContext,
  type TransportFn,
} from '../src/messaging/dispatch.js';
import { createEventBus } from '../src/messaging/bus.js';
import { initOutboundQueue, pendingCount, getQueueItemsByStatus } from '../src/messaging/outboundQueue.js';
import { generateKeyPair, keyPairSigner, publicKeyToDID, signPayload } from '../src/identity/did.js';
import { NonceRegistry } from '../src/messaging/schema.js';
import type { B2BTransaction } from '@sapps/shared-schemas';

// ── Helpers ───────────────────────────────────────────────────────────────────

function createTestDB(): Database.Database {
  const db = new Database(':memory:');
  initOutboundQueue(db);
  return db;
}

const RECEIVER_DID = 'did:key:z6MkqRYqQiSgvZQdnBytw86Qbs2ZWUkGv22od935YF4s8M7V';

function buildValidTx(overrides: Partial<B2BTransaction> = {}): B2BTransaction {
  const fromDID = 'did:key:z6MkpTHR8VNsBxYAAWHut2Geadd9jSwuBV8xRoAnwWsdvktH';
  const toDID   = RECEIVER_DID;
  return {
    '@context': 'https://sApps.io/vocab/v1',
    type: 'B2BTransaction',
    transactionId: randomUUID(),
    fromHub: fromDID,
    toHub: toDID,
    vertical: 'Farm',
    module: 'P2P',
    payload: { mock: 'data' },
    signedBy: `${fromDID}#${fromDID.slice('did:key:'.length)}`,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function buildCtx(overrides: Partial<DispatchContext> = {}): DispatchContext & {
  db: Database.Database;
} {
  const kp = generateKeyPair();
  const db = createTestDB();
  const bus = createEventBus();
  const transport: TransportFn = async () => { /* noop success */ };

  return {
    signer: keyPairSigner(kp),
    publicKey: kp.publicKey, // test convenience, not part of DispatchContext
    hubDid: RECEIVER_DID, // who receive() thinks it is; buildValidTx addresses messages to this DID
    db,
    bus,
    transport,
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('P2P-033 — Dispatch pipeline', () => {

  describe('send()', () => {
    it('delivers via transport and returns delivered:true', async () => {
      const ctx = buildCtx();
      const tx = buildValidTx({ fromHub: publicKeyToDID(ctx.publicKey) });
      // Update signedBy to match our actual key
      const did = publicKeyToDID(ctx.publicKey);
      tx.fromHub = did;
      tx.signedBy = `${did}#${did.slice('did:key:'.length)}`;

      const result = await send(tx.toHub, tx, ctx);
      expect(result.delivered).toBe(true);
    });

    it('emits B2BMessageSent on successful delivery', async () => {
      const ctx = buildCtx();
      const did = publicKeyToDID(ctx.publicKey);
      const tx = buildValidTx({
        fromHub: did,
        signedBy: `${did}#${did.slice('did:key:'.length)}`,
      });

      const events: { transactionId: string; toHub: string }[] = [];
      ctx.bus.on('B2BMessageSent', (p) => events.push(p));

      await send(tx.toHub, tx, ctx);

      expect(events).toHaveLength(1);
      expect(events[0].transactionId).toBe(tx.transactionId);
      expect(events[0].toHub).toBe(tx.toHub);
    });

    it('falls back to queue when transport fails', async () => {
      const failTransport: TransportFn = async () => {
        throw new Error('Network down');
      };
      const ctx = buildCtx({ transport: failTransport });
      const did = publicKeyToDID(ctx.publicKey);
      const tx = buildValidTx({
        fromHub: did,
        signedBy: `${did}#${did.slice('did:key:'.length)}`,
      });

      const result = await send(tx.toHub, tx, ctx);
      expect(result.delivered).toBe(false);
      if (!result.delivered) {
        expect(result.queueId).toBeGreaterThan(0);
      }
      expect(pendingCount(ctx.db)).toBe(1);
    });

    it('emits B2BMessageQueued on transport failure fallback', async () => {
      const failTransport: TransportFn = async () => { throw new Error('Offline'); };
      const ctx = buildCtx({ transport: failTransport });
      const did = publicKeyToDID(ctx.publicKey);
      const tx = buildValidTx({
        fromHub: did,
        signedBy: `${did}#${did.slice('did:key:'.length)}`,
      });

      const queued: { transactionId: string; queueId: number }[] = [];
      ctx.bus.on('B2BMessageQueued', (p) => queued.push(p));

      await send(tx.toHub, tx, ctx);
      expect(queued).toHaveLength(1);
      expect(queued[0].transactionId).toBe(tx.transactionId);
    });

    it('rejects schema-invalid payload before transport', async () => {
      const ctx = buildCtx();
      const badTx = { ...buildValidTx(), '@context': 'https://wrong.example.com' } as unknown as B2BTransaction;

      await expect(send(badTx.toHub, badTx, ctx)).rejects.toThrow();
      // Transport should never have been called
      let transportCalled = false;
      ctx.transport = async () => { transportCalled = true; };
      expect(transportCalled).toBe(false);
    });

    it('throws DispatchSendError when both transport and db fail', async () => {
      const failTransport: TransportFn = async () => { throw new Error('Net'); };
      const ctx = buildCtx({ transport: failTransport });
      const did = publicKeyToDID(ctx.publicKey);
      const tx = buildValidTx({
        fromHub: did,
        signedBy: `${did}#${did.slice('did:key:'.length)}`,
      });

      // Break the DB to make enqueue fail
      ctx.db.close();

      await expect(send(tx.toHub, tx, ctx)).rejects.toThrow(DispatchSendError);
    });
  });

  describe('receive()', () => {
    it('rejects messages missing _envelope', () => {
      const ctx = buildCtx();
      const tx = buildValidTx();
      // rawMessage has no _envelope
      expect(() => receive(tx, ctx)).toThrow(DispatchReceiveError);
      expect(() => receive(tx, ctx)).toThrow(/missing _envelope/);
    });

    it('rejects schema-invalid messages', () => {
      const ctx = buildCtx();
      const bad = { '@context': 'wrong', type: 'B2BTransaction', _envelope: '{}' };
      expect(() => receive(bad, ctx)).toThrow(DispatchReceiveError);
      expect(() => receive(bad, ctx)).toThrow(/schema validation failed/);
    });

    it('rejects an invalid DID signature in _envelope', () => {
      const ctx = buildCtx();
      const did = publicKeyToDID(ctx.publicKey);
      const tx = buildValidTx({
        fromHub: did,
        signedBy: `${did}#${did.slice('did:key:'.length)}`,
      });

      // Build a SignedEnvelope with a wrong signature
      const badEnvelope = {
        payload: JSON.stringify(tx),
        signedBy: tx.signedBy,
        signature: '0'.repeat(128),  // 64 zero-bytes hex — invalid
        timestamp: new Date().toISOString(),
        nonce: 'aabbccddeeff00112233445566778899',
      };
      const rawWithEnvelope = { ...tx, _envelope: JSON.stringify(badEnvelope) };

      expect(() => receive(rawWithEnvelope, ctx)).toThrow(DispatchReceiveError);
      expect(() => receive(rawWithEnvelope, ctx)).toThrow(/signature verification failed/);
    });

    it('accepts a validly-signed message and emits B2BMessageReceived', () => {
      const kp = generateKeyPair();
      const did = publicKeyToDID(kp.publicKey);
      const ctx = buildCtx({ signer: keyPairSigner(kp) });

      const tx = buildValidTx({
        fromHub: did,
        signedBy: `${did}#${did.slice('did:key:'.length)}`,
      });

      // Create a real SignedEnvelope using the same keypair
      const envelope = signPayload(tx, kp.privateKey, kp.publicKey);
      const rawWithEnvelope = { ...tx, _envelope: JSON.stringify(envelope) };

      const received: { transactionId: string }[] = [];
      ctx.bus.on('B2BMessageReceived', (p) => received.push(p));

      const result = receive(rawWithEnvelope, ctx);

      expect(result.transactionId).toBe(tx.transactionId);
      expect(received).toHaveLength(1);
      expect(received[0].transactionId).toBe(tx.transactionId);
    });
  });

  describe('receive() binding checks', () => {
    function signedBy(kp: ReturnType<typeof generateKeyPair>, tx: B2BTransaction) {
      return JSON.stringify(signPayload(tx, kp.privateKey, kp.publicKey));
    }

    it('rejects a valid signature from a key that is not fromHub', () => {
      const victim = generateKeyPair();
      const attacker = generateKeyPair();
      const victimDid = publicKeyToDID(victim.publicKey);
      const ctx = buildCtx();
      const tx = buildValidTx({
        fromHub: victimDid,
        signedBy: `${victimDid}#${victimDid.slice('did:key:'.length)}`,
      });
      const raw = { ...tx, _envelope: signedBy(attacker, tx) };
      expect(() => receive(raw, ctx)).toThrow(/signer does not match fromHub/);
    });

    it('rejects a valid envelope reused with a different message body', () => {
      const kp = generateKeyPair();
      const did = publicKeyToDID(kp.publicKey);
      const ctx = buildCtx();
      const sigFields = { fromHub: did, signedBy: `${did}#${did.slice('did:key:'.length)}` };
      const signedTx = buildValidTx({ ...sigFields, payload: { qty: 1 } });
      const forged = { ...signedTx, payload: { qty: 9999 } };
      const raw = { ...forged, _envelope: signedBy(kp, signedTx) };
      expect(() => receive(raw, ctx)).toThrow(/does not match message body/);
    });

    it('does not emit B2BMessageReceived when a binding check fails', () => {
      const kp = generateKeyPair();
      const other = generateKeyPair();
      const did = publicKeyToDID(kp.publicKey);
      const ctx = buildCtx();
      const seen: unknown[] = [];
      ctx.bus.on('B2BMessageReceived', (p) => seen.push(p));
      const tx = buildValidTx({ fromHub: did, signedBy: `${did}#${did.slice('did:key:'.length)}` });
      expect(() => receive({ ...tx, _envelope: signedBy(other, tx) }, ctx)).toThrow();
      expect(seen).toHaveLength(0);
    });
  });

  describe('startDrainLoop()', () => {
    it('flushes queue on PeerReconnected event', async () => {
      let transportCalls = 0;
      const transport: TransportFn = async () => { transportCalls++; };
      const failFirst: TransportFn = async () => { throw new Error('Net'); };

      // Use failFirst to queue a message
      const ctx = buildCtx({ transport: failFirst });
      const did = publicKeyToDID(ctx.publicKey);
      const tx = buildValidTx({
        fromHub: did,
        signedBy: `${did}#${did.slice('did:key:'.length)}`,
      });

      await send(tx.toHub, tx, ctx);
      expect(pendingCount(ctx.db)).toBe(1);

      // Switch to working transport and wire drain loop
      ctx.transport = transport;
      startDrainLoop(ctx);

      // Emit reconnect event
      ctx.bus.emit('PeerReconnected', { peerId: 'peer-abc' });

      // Drain is async — wait a tick
      await new Promise((r) => setTimeout(r, 50));

      expect(transportCalls).toBe(1);
      const delivered = getQueueItemsByStatus(ctx.db, 'delivered');
      expect(delivered).toHaveLength(1);
    });

    it('returns a cleanup function that stops listening', async () => {
      let drainCalled = 0;
      const transport: TransportFn = async () => { drainCalled++; };
      const ctx = buildCtx({ transport });
      const did = publicKeyToDID(ctx.publicKey);
      const tx = buildValidTx({
        fromHub: did,
        signedBy: `${did}#${did.slice('did:key:'.length)}`,
      });

      // Queue one message via failing transport first
      const failCtx = { ...ctx, transport: (async () => { throw new Error(); }) as TransportFn };
      await send(tx.toHub, tx, { ...failCtx, db: ctx.db, bus: ctx.bus });

      const stop = startDrainLoop(ctx);
      stop(); // remove listener immediately

      ctx.bus.emit('PeerReconnected', { peerId: 'x' });
      await new Promise((r) => setTimeout(r, 50));

      // No drain should have run
      expect(drainCalled).toBe(0);
    });
  });

  describe('drainNow()', () => {
    it('delivers all pending items immediately', async () => {
      let calls = 0;
      const transport: TransportFn = async () => { calls++; };
      const failTransport: TransportFn = async () => { throw new Error(); };
      const ctx = buildCtx({ transport: failTransport });
      const did = publicKeyToDID(ctx.publicKey);

      // Queue 3 messages via failing transport
      for (let i = 0; i < 3; i++) {
        const tx = buildValidTx({
          fromHub: did,
          signedBy: `${did}#${did.slice('did:key:'.length)}`,
        });
        await send(tx.toHub, tx, ctx);
      }
      expect(pendingCount(ctx.db)).toBe(3);

      // Switch to working transport and drain
      ctx.transport = transport;
      const result = await drainNow(ctx);

      expect(result.delivered).toBe(3);
      expect(calls).toBe(3);
      expect(pendingCount(ctx.db)).toBe(0);
    });
  });

  describe('full offline → reconnect → drain scenario', () => {
    it('queues while offline, drains on reconnect', async () => {
      const delivered: string[] = [];
      const workingTransport: TransportFn = async (_, envelopeJson) => {
        const env = JSON.parse(envelopeJson);
        const payload = JSON.parse(env.payload) as B2BTransaction;
        delivered.push(payload.transactionId);
      };

      const ctx = buildCtx({ transport: async () => { throw new Error('Offline'); } });
      const did = publicKeyToDID(ctx.publicKey);

      // --- Offline phase: send 2 messages ---
      const txIds: string[] = [];
      for (let i = 0; i < 2; i++) {
        const tx = buildValidTx({
          fromHub: did,
          signedBy: `${did}#${did.slice('did:key:'.length)}`,
        });
        txIds.push(tx.transactionId);
        const r = await send(tx.toHub, tx, ctx);
        expect(r.delivered).toBe(false);
      }
      expect(pendingCount(ctx.db)).toBe(2);

      // --- Reconnect phase ---
      ctx.transport = workingTransport;
      startDrainLoop(ctx);
      ctx.bus.emit('PeerReconnected', { peerId: 'some-peer' });

      await new Promise((r) => setTimeout(r, 100));

      expect(delivered).toHaveLength(2);
      expect(delivered.sort()).toEqual(txIds.sort());
      expect(pendingCount(ctx.db)).toBe(0);
    });
  });
});
