import { describe, it, expect } from 'vitest';
import { generateKeyPair, publicKeyToDID, signDetached, verifyDetached } from '../src/identity/did.js';

const kp = generateKeyPair();
const DID = publicKeyToDID(kp.publicKey);
const DOMAIN = 'sapps.test.v1';

describe('detached signatures', () => {
  it('verifies a signature made by the key behind the DID', () => {
    const sig = signDetached(DOMAIN, 'hello', kp.privateKey);
    expect(sig).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyDetached(DOMAIN, DID, 'hello', sig)).toBe(true);
  });

  it('is deterministic', () => {
    expect(signDetached(DOMAIN, 'm', kp.privateKey)).toBe(signDetached(DOMAIN, 'm', kp.privateKey));
  });

  it('rejects a changed message, another domain, another signer, and bad signatures', () => {
    const sig = signDetached(DOMAIN, 'hello', kp.privateKey);
    const other = generateKeyPair();
    expect(verifyDetached(DOMAIN, DID, 'hellO', sig)).toBe(false);
    expect(verifyDetached('sapps.other.v1', DID, 'hello', sig)).toBe(false);
    expect(verifyDetached(DOMAIN, publicKeyToDID(other.publicKey), 'hello', sig)).toBe(false);
    expect(verifyDetached(DOMAIN, DID, 'hello', sig.replace(/^./, sig[0] === 'a' ? 'b' : 'a'))).toBe(false);
    for (const bad of ['', 'zz', sig.slice(2), sig + '00', sig.toUpperCase()]) {
      expect(verifyDetached(DOMAIN, DID, 'hello', bad)).toBe(false);
    }
  });

  it('returns false, not an exception, for a malformed DID', () => {
    const sig = signDetached(DOMAIN, 'hello', kp.privateKey);
    for (const did of ['', 'nope', 'did:web:example.com', 'did:key:zNotAKey']) {
      expect(verifyDetached(DOMAIN, did, 'hello', sig)).toBe(false);
    }
  });

  it('different (domain, message) splits of the same text never share a signature', () => {
    const s = signDetached('a', 'b:c', kp.privateKey);
    expect(verifyDetached('a', DID, 'b:c', s)).toBe(true);
    expect(verifyDetached('a:b', DID, 'c', s)).toBe(false);
    expect(verifyDetached('ab', DID, ':c', s)).toBe(false);
  });
});