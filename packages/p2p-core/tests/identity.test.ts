import { describe, it, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import {
  generateKeyPair,
  publicKeyToDID,
  didToPublicKey,
  buildDIDDocument,
  signPayload,
  verifyEnvelope,
  DIDDocumentSchema,
} from '../src/identity/did.js';
import { createKey, loadKey, keystoreExists } from '../src/identity/keystore.js';

// ── DID round-trip ────────────────────────────────────────────────────────────

describe('DID round-trip', () => {
  it('generates a keypair', () => {
    const { privateKey, publicKey } = generateKeyPair();
    expect(privateKey).toHaveLength(32);
    expect(publicKey).toHaveLength(32);
  });

  it('encodes public key as a valid did:key', () => {
    const { publicKey } = generateKeyPair();
    const did = publicKeyToDID(publicKey);
    expect(did).toMatch(/^did:key:z/);
  });

  it('decodes did:key back to the same public key', () => {
    const { publicKey } = generateKeyPair();
    const did = publicKeyToDID(publicKey);
    const recovered = didToPublicKey(did);
    expect(recovered).toEqual(publicKey);
  });

  it('two different keypairs produce different DIDs', () => {
    const did1 = publicKeyToDID(generateKeyPair().publicKey);
    const did2 = publicKeyToDID(generateKeyPair().publicKey);
    expect(did1).not.toBe(did2);
  });

  it('rejects a non-did:key string', () => {
    expect(() => didToPublicKey('did:web:example.com')).toThrow();
  });
});

// ── DID document ─────────────────────────────────────────────────────────────

describe('DID document', () => {
  it('builds a valid DID document that passes zod schema', () => {
    const { publicKey } = generateKeyPair();
    const doc = buildDIDDocument(publicKey, '/ip4/127.0.0.1/tcp/4001');
    expect(() => DIDDocumentSchema.parse(doc)).not.toThrow();
  });

  it('document id matches the encoded DID', () => {
    const { publicKey } = generateKeyPair();
    const did = publicKeyToDID(publicKey);
    const doc = buildDIDDocument(publicKey);
    expect(doc.id).toBe(did);
  });

  it('authentication references the verification method', () => {
    const { publicKey } = generateKeyPair();
    const doc = buildDIDDocument(publicKey);
    expect(doc.authentication[0]).toBe(doc.verificationMethod[0].id);
  });

  it('service array is empty when no endpoint provided', () => {
    const { publicKey } = generateKeyPair();
    const doc = buildDIDDocument(publicKey);
    expect(doc.service).toHaveLength(0);
  });

  it('service array has one entry when endpoint is provided', () => {
    const { publicKey } = generateKeyPair();
    const doc = buildDIDDocument(publicKey, '/ip4/127.0.0.1/tcp/4001');
    expect(doc.service).toHaveLength(1);
    expect(doc.service[0].type).toBe('sAppsHub');
  });
});

// ── Sign / verify ─────────────────────────────────────────────────────────────

describe('sign and verify', () => {
  it('verifies a correctly signed envelope', () => {
    const { privateKey, publicKey } = generateKeyPair();
    const payload = { type: 'TestMessage', data: 'hello' };
    const envelope = signPayload(payload, privateKey, publicKey);
    const recovered = verifyEnvelope(envelope);
    expect(recovered).toEqual(payload);
  });

  it('throws on a tampered payload', () => {
    const { privateKey, publicKey } = generateKeyPair();
    const envelope = signPayload({ data: 'original' }, privateKey, publicKey);
    const tampered = { ...envelope, payload: JSON.stringify({ data: 'tampered' }) };
    expect(() => verifyEnvelope(tampered)).toThrow(/SignatureInvalid/);
  });

  it('throws on a tampered signature', () => {
    const { privateKey, publicKey } = generateKeyPair();
    const envelope = signPayload({ data: 'hello' }, privateKey, publicKey);
    const tampered = { ...envelope, signature: 'a'.repeat(128) };
    expect(() => verifyEnvelope(tampered)).toThrow();
  });

  it('a key from a different keypair cannot verify the envelope', () => {
    const kp1 = generateKeyPair();
    const kp2 = generateKeyPair();
    const envelope = signPayload({ data: 'hello' }, kp1.privateKey, kp1.publicKey);
    // Swap the signedBy DID to point to kp2's key
    const did2 = publicKeyToDID(kp2.publicKey);
    const keyId2 = `${did2}#${did2.slice('did:key:'.length)}`;
    const spoofed = { ...envelope, signedBy: keyId2 };
    expect(() => verifyEnvelope(spoofed)).toThrow();
  });
});

// ── Keystore ──────────────────────────────────────────────────────────────────

describe('keystore', () => {
  let tmpDir: string;

  it('creates and loads a key round-trip', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sapps-ks-test-'));
    try {
      const passphrase = 'test-passphrase-abc123';
      const hubId = 'hub-test-001';

      const created = createKey(hubId, { keystoreDir: tmpDir, passphrase });
      expect(created.hubId).toBe(hubId);
      expect(created.did).toMatch(/^did:key:z/);
      expect(keystoreExists(hubId, tmpDir)).toBe(true);

      const loaded = loadKey(hubId, { keystoreDir: tmpDir, passphrase });
      expect(loaded.did).toBe(created.did);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('signing with the loaded key produces a verifiable envelope', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sapps-ks-test-'));
    try {
      const passphrase = 'test-passphrase-xyz';
      const hubId = 'hub-sign-test';

      createKey(hubId, { keystoreDir: tmpDir, passphrase });
      const handle = loadKey(hubId, { keystoreDir: tmpDir, passphrase });

      const { sha512 } = await import('@noble/hashes/sha512');
      const { verifyEnvelope: ve, SignedEnvelopeSchema: ses } = await import(
        '../src/identity/did.js'
      );
      const { ed25519 } = await import('@noble/curves/ed25519');

      const payloadStr = JSON.stringify({ test: true });
      const nonce = Buffer.from(ed25519.utils.randomPrivateKey().slice(0, 16)).toString('hex');
      const timestamp = new Date().toISOString();
      const message = sha512(new TextEncoder().encode(payloadStr + nonce + timestamp));
      const sigBytes = handle.sign(message);

      const envelope = ses.parse({
        payload: payloadStr,
        signedBy: `${handle.did}#${handle.did.slice('did:key:'.length)}`,
        signature: Buffer.from(sigBytes).toString('hex'),
        timestamp,
        nonce,
      });

      expect(() => ve(envelope)).not.toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('wrong passphrase throws on load', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sapps-ks-test-'));
    try {
      createKey('hub-pw-test', { keystoreDir: tmpDir, passphrase: 'correct' });
      expect(() =>
        loadKey('hub-pw-test', { keystoreDir: tmpDir, passphrase: 'wrong' })
      ).toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws when hub has no keystore entry', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'sapps-ks-test-'));
    try {
      expect(() =>
        loadKey('no-such-hub', { keystoreDir: tmpDir, passphrase: 'x' })
      ).toThrow(/no keystore entry/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
