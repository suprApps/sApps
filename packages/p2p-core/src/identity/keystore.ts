/**
 * Encrypted local key store.
 *
 * Stores Hub Ed25519 keypairs on disk, encrypted with AES-256-GCM.
 * The Hub's private key NEVER leaves this module in plaintext.
 *
 * File layout (one JSON file per Hub):
 *   ~/.sapps/keystore/<hubId>.enc.json
 *   { iv: hex, salt: hex, ciphertext: hex }
 *
 * Key derivation: PBKDF2-SHA512 (600 000 iterations) over a passphrase.
 * For automated / test use: passphrase can be supplied via env var SAPPS_KS_PASS.
 *
 * TASK-P2P-002
 */

import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { ed25519 } from '@noble/curves/ed25519';
import { publicKeyToDID, type KeyPair } from './did.js';

// ── Types ────────────────────────────────────────────────────────────────────

type EncryptedKeyFile = {
  version: 1;
  hubId: string;
  did: string;
  iv: string;         // 12-byte hex
  salt: string;       // 32-byte hex
  ciphertext: string; // hex of AES-GCM encrypted JSON { privateKey, publicKey }
  authTag: string;    // 16-byte hex GCM auth tag
};

export type KeystoreHandle = {
  hubId: string;
  did: string;
  /** Sign a message; private key is never returned. */
  sign(message: Uint8Array): Uint8Array;
  /** Raw public key bytes. */
  publicKey: Uint8Array;
};

// ── Helpers ──────────────────────────────────────────────────────────────────

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  return pbkdf2Sync(passphrase, salt, 600_000, 32, 'sha512');
}

function encrypt(
  data: string,
  passphrase: string
): Pick<EncryptedKeyFile, 'iv' | 'salt' | 'ciphertext' | 'authTag'> {
  const salt = randomBytes(32);
  const iv = randomBytes(12);
  const key = deriveKey(passphrase, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(data, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('hex'),
    salt: salt.toString('hex'),
    ciphertext: ciphertext.toString('hex'),
    authTag: cipher.getAuthTag().toString('hex'),
  };
}

function decrypt(
  enc: Pick<EncryptedKeyFile, 'iv' | 'salt' | 'ciphertext' | 'authTag'>,
  passphrase: string
): string {
  const key = deriveKey(passphrase, Buffer.from(enc.salt, 'hex'));
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(enc.iv, 'hex')
  );
  decipher.setAuthTag(Buffer.from(enc.authTag, 'hex'));
  return decipher.update(enc.ciphertext, 'hex', 'utf8') + decipher.final('utf8');
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Create a new keypair for hubId and persist it encrypted to keystoreDir.
 * Passphrase is taken from options or SAPPS_KS_PASS env var.
 */
export function createKey(
  hubId: string,
  options: { keystoreDir: string; passphrase?: string }
): KeystoreHandle {
  const passphrase = options.passphrase ?? process.env.SAPPS_KS_PASS;
  if (!passphrase) throw new Error('Keystore passphrase required (SAPPS_KS_PASS)');

  const privateKey = ed25519.utils.randomPrivateKey();
  const publicKey = ed25519.getPublicKey(privateKey);
  const did = publicKeyToDID(publicKey);

  const plaintext = JSON.stringify({
    privateKey: Buffer.from(privateKey).toString('hex'),
    publicKey: Buffer.from(publicKey).toString('hex'),
  });

  const enc = encrypt(plaintext, passphrase);
  const file: EncryptedKeyFile = { version: 1, hubId, did, ...enc };

  mkdirSync(options.keystoreDir, { recursive: true });
  const path = join(options.keystoreDir, `${hubId}.enc.json`);
  writeFileSync(path, JSON.stringify(file, null, 2), { mode: 0o600 });

  return makeHandle(hubId, did, privateKey, publicKey);
}

/**
 * Load an existing keypair from disk and decrypt it.
 */
export function loadKey(
  hubId: string,
  options: { keystoreDir: string; passphrase?: string }
): KeystoreHandle {
  const passphrase = options.passphrase ?? process.env.SAPPS_KS_PASS;
  if (!passphrase) throw new Error('Keystore passphrase required (SAPPS_KS_PASS)');

  const path = join(options.keystoreDir, `${hubId}.enc.json`);
  if (!existsSync(path)) throw new Error(`No keystore entry for hubId: ${hubId}`);

  const file: EncryptedKeyFile = JSON.parse(readFileSync(path, 'utf8'));
  const plaintext = decrypt(file, passphrase);
  const { privateKey: privHex, publicKey: pubHex } = JSON.parse(plaintext) as {
    privateKey: string;
    publicKey: string;
  };

  const privateKey = Uint8Array.from(Buffer.from(privHex, 'hex'));
  const publicKey = Uint8Array.from(Buffer.from(pubHex, 'hex'));
  return makeHandle(hubId, file.did, privateKey, publicKey);
}

/**
 * Returns true if a keystore entry exists for hubId.
 */
export function keystoreExists(hubId: string, keystoreDir: string): boolean {
  return existsSync(join(keystoreDir, `${hubId}.enc.json`));
}

function makeHandle(
  hubId: string,
  did: string,
  privateKey: Uint8Array,
  publicKey: Uint8Array
): KeystoreHandle {
  return {
    hubId,
    did,
    publicKey,
    sign(message: Uint8Array): Uint8Array {
      return ed25519.sign(message, privateKey);
    },
  };
}
