// A keystore handle can sign for a Hub without ever handing out the private key.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createKey, generateKeyPair, keyPairSigner, publicKeyToDID, signDetached, signDetachedWith,
  signPayload, signPayloadWith, verifyDetached, verifyEnvelope,
} from '../src/identity/index.js';

const dir = mkdtempSync(join(tmpdir(), 'sapps-signer-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('Signer', () => {
  it('a keystore handle signs envelopes that verify against its own DID', () => {
    const handle = createKey('signer-hub', { keystoreDir: dir, passphrase: 'a test passphrase' });
    const envelope = signPayloadWith(handle, { hello: 'world' });
    expect(envelope.signedBy.startsWith(handle.did)).toBe(true);
    expect(verifyEnvelope(envelope)).toEqual({ hello: 'world' });
    expect(Object.keys(handle).some((k) => /private/i.test(k))).toBe(false);
  });

  it('a keystore handle makes detached signatures that verify for its DID only', () => {
    const handle = createKey('signer-hub-2', { keystoreDir: dir, passphrase: 'a test passphrase' });
    const sig = signDetachedWith(handle, 'sapps.test.v1', 'message');
    expect(verifyDetached('sapps.test.v1', handle.did, 'message', sig)).toBe(true);
    expect(verifyDetached('sapps.test.v1', publicKeyToDID(generateKeyPair().publicKey), 'message', sig)).toBe(false);
  });

  it('the raw-key functions give the same results as the Signer functions', () => {
    const kp = generateKeyPair();
    expect(signDetached('d', 'm', kp.privateKey)).toBe(signDetachedWith(keyPairSigner(kp), 'd', 'm'));
    const viaRaw = signPayload({ a: 1 }, kp.privateKey, kp.publicKey);
    const viaSigner = signPayloadWith(keyPairSigner(kp), { a: 1 });
    expect(viaRaw.signedBy).toBe(viaSigner.signedBy);
    expect(verifyEnvelope(viaRaw)).toEqual(verifyEnvelope(viaSigner));
  });
});
