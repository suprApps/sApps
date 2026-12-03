// startSendSubscriber: local modules request delivery over the bus
import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { startSendSubscriber, type DispatchContext } from '../src/messaging/dispatch.js';
import { createEventBus } from '../src/messaging/bus.js';
import { initOutboundQueue, pendingCount } from '../src/messaging/outboundQueue.js';
import { generateKeyPair, publicKeyToDID, verifyEnvelope } from '../src/identity/did.js';
import type { B2BTransaction } from '@sapps/shared-schemas';

const kp = generateKeyPair();
const HUB = publicKeyToDID(kp.publicKey);
const PEER = publicKeyToDID(generateKeyPair().publicKey);

function setup(transport = vi.fn(async () => {})) {
  const db = new Database(':memory:');
  initOutboundQueue(db);
  const bus = createEventBus();
  const ctx: DispatchContext = { privateKey: kp.privateKey, publicKey: kp.publicKey, db, bus, transport };
  const errors: unknown[] = [];
  bus.on('BusError', (e) => errors.push(e.error));
  const sent: string[] = [];
  bus.on('B2BMessageSent', (e) => sent.push(e.transactionId));
  return { db, bus, ctx, transport, errors, sent };
}

const message = (over: Partial<B2BTransaction> = {}): B2BTransaction => ({
  '@context': 'https://sApps.io/vocab/v1', type: 'B2BTransaction', transactionId: randomUUID(),
  fromHub: HUB, toHub: PEER, vertical: 'Farm', module: 'P2P', payload: { kind: 'PurchaseOrder' },
  signedBy: `${HUB}#${HUB.slice('did:key:'.length)}`, timestamp: new Date().toISOString(), ...over,
});

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('startSendSubscriber', () => {
  it('signs and transmits a requested message, then emits B2BMessageSent', async () => {
    const s = setup();
    startSendSubscriber(s.ctx);
    const m = message();
    s.bus.emit('B2BSendRequested', { toHubDID: PEER, message: m });
    await settle();

    expect(s.transport).toHaveBeenCalledTimes(1);
    const [to, envelopeJson] = (s.transport.mock.calls[0] as unknown) as [string, string];
    expect(to).toBe(PEER);
    expect(verifyEnvelope(JSON.parse(envelopeJson))).toEqual(m); // signed by this Hub, payload intact
    expect(s.sent).toEqual([m.transactionId]);
    expect(s.errors).toHaveLength(0);
  });

  it('queues the message when the peer is unreachable (island mode)', async () => {
    const s = setup(vi.fn(async () => { throw new Error('offline'); }));
    startSendSubscriber(s.ctx);
    s.bus.emit('B2BSendRequested', { toHubDID: PEER, message: message() });
    await settle();
    expect(pendingCount(s.db)).toBe(1);
    expect(s.errors).toHaveLength(0);
  });

  it('refuses a message that claims another Hub as sender', async () => {
    const s = setup();
    startSendSubscriber(s.ctx);
    const other = publicKeyToDID(generateKeyPair().publicKey);
    s.bus.emit('B2BSendRequested', { toHubDID: PEER, message: message({ fromHub: other, signedBy: `${other}#${other.slice(8)}` }) });
    await settle();
    expect(s.transport).not.toHaveBeenCalled();
    expect(pendingCount(s.db)).toBe(0);
    expect(String(s.errors[0])).toMatch(/not this Hub/);
  });

  it('refuses a request whose toHubDID differs from message.toHub', async () => {
    const s = setup();
    startSendSubscriber(s.ctx);
    const third = publicKeyToDID(generateKeyPair().publicKey);
    s.bus.emit('B2BSendRequested', { toHubDID: third, message: message() });
    await settle();
    expect(s.transport).not.toHaveBeenCalled();
    expect(String(s.errors[0])).toMatch(/does not match/);
  });

  it('reports an invalid message as BusError and sends nothing', async () => {
    const s = setup();
    startSendSubscriber(s.ctx);
    s.bus.emit('B2BSendRequested', { toHubDID: PEER, message: message({ transactionId: 'not-a-uuid' }) });
    await settle();
    expect(s.transport).not.toHaveBeenCalled();
    expect(s.errors).toHaveLength(1);
  });

  it('stops listening after cleanup', async () => {
    const s = setup();
    const stop = startSendSubscriber(s.ctx);
    stop();
    s.bus.emit('B2BSendRequested', { toHubDID: PEER, message: message() });
    await settle();
    expect(s.transport).not.toHaveBeenCalled();
  });
});
