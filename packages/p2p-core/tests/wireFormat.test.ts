// Wire format: what send() transmits is exactly what receiveEnvelope() accepts
import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import {
  send, receiveEnvelope, DispatchReceiveError, MAX_ENVELOPE_BYTES,
  type DispatchContext, type TransportFn,
} from '../src/messaging/dispatch.js';
import { createEventBus } from '../src/messaging/bus.js';
import { initOutboundQueue } from '../src/messaging/outboundQueue.js';
import { generateKeyPair, keyPairSigner, publicKeyToDID, signPayload } from '../src/identity/did.js';
import type { B2BTransaction } from '@sapps/shared-schemas';

const sender = generateKeyPair();
const SENDER = publicKeyToDID(sender.publicKey);
const RECEIVER = publicKeyToDID(generateKeyPair().publicKey);

const tx = (over: Partial<B2BTransaction> = {}): B2BTransaction => ({
  '@context': 'https://sApps.io/vocab/v1', type: 'B2BTransaction', transactionId: randomUUID(),
  fromHub: SENDER, toHub: RECEIVER, vertical: 'Farm', module: 'P2P', payload: { qty: 5 },
  signedBy: `${SENDER}#${SENDER.slice('did:key:'.length)}`, timestamp: new Date().toISOString(), ...over,
});

/** Send through the real send() and capture the wire string. */
async function wire(message: B2BTransaction): Promise<string> {
  let captured = '';
  const transport: TransportFn = async (_to, json) => { captured = json; };
  const db = new Database(':memory:');
  initOutboundQueue(db);
  const ctx: DispatchContext = { signer: keyPairSigner(sender), db, bus: createEventBus(), transport };
  await send(RECEIVER, message, ctx);
  return captured;
}

const receiver = () => {
  const bus = createEventBus();
  const got: unknown[] = [];
  bus.on('B2BMessageReceived', (e) => got.push(e));
  return { ctx: { bus, hubDid: RECEIVER }, got };
};

describe('wire format round trip', () => {
  it('send() output is accepted by receiveEnvelope() and emits B2BMessageReceived', async () => {
    const m = tx();
    const r = receiver();
    const out = receiveEnvelope(await wire(m), r.ctx);
    expect(out).toEqual(m);
    expect(r.got).toEqual([{ transactionId: m.transactionId, fromHub: SENDER, vertical: 'Farm', module: 'P2P', payload: { qty: 5 } }]);
  });

  it('rejects a payload edited after signing', async () => {
    const env = JSON.parse(await wire(tx()));
    env.payload = env.payload.replace('"qty":5', '"qty":5000');
    const r = receiver();
    expect(() => receiveEnvelope(JSON.stringify(env), r.ctx)).toThrow(/signature verification failed/);
    expect(r.got).toHaveLength(0);
  });

  it('rejects an envelope signed by a key that is not fromHub', async () => {
    const attacker = generateKeyPair();
    const m = tx();
    const forged = JSON.stringify(signPayload(m, attacker.privateKey, attacker.publicKey));
    const r = receiver();
    expect(() => receiveEnvelope(forged, r.ctx)).toThrow(/signer does not match fromHub/);
    expect(r.got).toHaveLength(0);
  });

  it('rejects a smuggled _envelope key inside the signed payload', async () => {
    const m = { ...tx(), _envelope: 'x' } as unknown as B2BTransaction;
    const json = JSON.stringify(signPayload(m, sender.privateKey, sender.publicKey));
    const r = receiver();
    expect(() => receiveEnvelope(json, r.ctx)).toThrow(DispatchReceiveError);
    expect(r.got).toHaveLength(0);
  });

  it('rejects malformed input without throwing anything but DispatchReceiveError', () => {
    const r = receiver();
    const bad: unknown[] = [
      'not json', '[]', 'null', '{}', '{"payload":5}', '{"payload":"not json"}', '{"payload":"[]"}',
      JSON.stringify({ payload: JSON.stringify({ a: 1 }) }), 42, undefined, null,
    ];
    for (const b of bad) {
      expect(() => receiveEnvelope(b as string, r.ctx)).toThrow(DispatchReceiveError);
    }
    expect(r.got).toHaveLength(0);
  });

  it('rejects an oversize envelope before parsing it', () => {
    const r = receiver();
    expect(() => receiveEnvelope('x'.repeat(MAX_ENVELOPE_BYTES + 1), r.ctx)).toThrow(/size limit/);
  });

  it('rejects a schema-invalid message even when correctly signed', async () => {
    const json = JSON.stringify(signPayload({ ...tx(), module: 'Nope' }, sender.privateKey, sender.publicKey));
    expect(() => receiveEnvelope(json, receiver().ctx)).toThrow(/schema validation failed/);
  });
});
