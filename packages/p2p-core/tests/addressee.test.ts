// receive() refuses a message that is not addressed to this Hub, however well it is signed.
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { receive, receiveEnvelope, send, DispatchReceiveError, type DispatchContext } from '../src/messaging/dispatch.js';
import { createEventBus } from '../src/messaging/bus.js';
import { initOutboundQueue } from '../src/messaging/outboundQueue.js';
import { MemoryReplayGuard } from '../src/messaging/replayGuard.js';
import { generateKeyPair, keyPairSigner, publicKeyToDID, signPayload } from '../src/identity/did.js';
import type { B2BTransaction } from '@sapps/shared-schemas';

const sender = generateKeyPair();
const SENDER = publicKeyToDID(sender.publicKey);
const ALICE = publicKeyToDID(generateKeyPair().publicKey);
const BOB = publicKeyToDID(generateKeyPair().publicKey);

const tx = (toHub: string): B2BTransaction => ({
  '@context': 'https://sApps.io/vocab/v1', type: 'B2BTransaction', transactionId: randomUUID(),
  fromHub: SENDER, toHub, vertical: 'Farm', module: 'P2P', payload: { n: 1 },
  signedBy: `${SENDER}#${SENDER.slice('did:key:'.length)}`, timestamp: new Date().toISOString(),
});

const arrival = (m: B2BTransaction) => ({ ...m, _envelope: JSON.stringify(signPayload(m, sender.privateKey, sender.publicKey)) });

const hub = (hubDid: string, replayGuard = new MemoryReplayGuard()) => {
  const bus = createEventBus();
  const got: string[] = [];
  bus.on('B2BMessageReceived', (e) => got.push(e.transactionId));
  return { bus, hubDid, replayGuard, got };
};

describe('addressee check', () => {
  it('accepts a message addressed to this Hub', () => {
    const alice = hub(ALICE);
    const m = tx(ALICE);
    expect(receive(arrival(m), alice).transactionId).toBe(m.transactionId);
    expect(alice.got).toEqual([m.transactionId]);
  });

  it('refuses a genuine, correctly signed message addressed to someone else, and does nothing with it', () => {
    const bob = hub(BOB);
    const forAlice = arrival(tx(ALICE));
    expect(() => receive(forAlice, bob)).toThrow(DispatchReceiveError);
    expect(() => receive(forAlice, bob)).toThrow(/not addressed to this Hub/);
    expect(bob.got).toEqual([]); // not delivered to the ERP
    expect(bob.replayGuard.size()).toBe(0); // and its id was not recorded
  });

  it('a message forwarded by a third party to the wrong Hub is refused', () => {
    // Alice received this for real. An attacker copies it and sends it on to Bob.
    const copied = arrival(tx(ALICE));
    expect(() => receive(copied, hub(BOB))).toThrow(/not addressed to this Hub/);
  });

  it('compares the whole DID: a one-character difference is a different Hub', () => {
    const almostAlice = ALICE.slice(0, -1) + (ALICE.endsWith('a') ? 'b' : 'a');
    expect(() => receive(arrival(tx(ALICE)), hub(almostAlice))).toThrow(/not addressed/);
  });

  it('is checked before the signature, so an unsigned stray message is also just "not addressed"', () => {
    expect(() => receive(tx(ALICE), hub(BOB))).toThrow(/not addressed to this Hub/);
  });

  it('works on the wire format: right Hub accepts, wrong Hub refuses', async () => {
    let wire = '';
    const db = new Database(':memory:');
    initOutboundQueue(db);
    const ctx: DispatchContext = { signer: keyPairSigner(sender), db, bus: createEventBus(), transport: async (_to, w) => { wire = w; } };
    await send(ALICE, tx(ALICE), ctx);

    const bob = hub(BOB);
    expect(() => receiveEnvelope(wire, bob)).toThrow(/not addressed to this Hub/);
    expect(bob.got).toEqual([]);

    const alice = hub(ALICE);
    receiveEnvelope(wire, alice);
    expect(alice.got).toHaveLength(1);
  });
});
