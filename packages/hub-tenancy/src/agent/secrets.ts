/**
 * Hub-local secret store for the BYO-Agent API key (TASK-TEN-021).
 *
 * The plaintext is encrypted with AES-256-GCM before it touches the database. What is stored is a random
 * reference (`ref`), a fresh 12-byte nonce, and the ciphertext with its tag. The reference is what
 * `agent_config.key_ref` holds: it is useless without the store's encryption key.
 *
 * The encryption key never comes from a file or an environment variable. `secretKeyFromSigner` derives it
 * from the Hub's own identity key: the Hub signs a fixed, purpose-only message (Ed25519 signatures are
 * deterministic, so the result is the same on every start) and HKDF turns that into a 32-byte key. The
 * private key itself is never read. A different Hub, or a copied database without the keystore, cannot decrypt.
 *
 * The ref and the Hub id are bound into each ciphertext (AES-GCM associated data), so a ciphertext copied to
 * another row or another Hub fails to decrypt instead of quietly revealing a key.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { HubDb } from "../db/client.js";
import { agentSecrets } from "../db/schema.js";

/** Anything that signs with the Hub key. The keystore handle satisfies this. */
export type HubSigner = { readonly publicKey: Uint8Array; sign(message: Uint8Array): Uint8Array };

export const SECRET_KEY_DOMAIN = "sapps.agent-secret-store.v1";

export class SecretNotFound extends Error {
  constructor() {
    super("SecretNotFound: no such secret");
    this.name = "SecretNotFound";
  }
}

export class SecretUnreadable extends Error {
  constructor() {
    super("SecretUnreadable: the secret could not be decrypted with this Hub's key");
    this.name = "SecretUnreadable";
  }
}

/** The 32-byte store key for this Hub. Same key on every start; another Hub gets a different one. */
export function secretKeyFromSigner(signer: HubSigner): Uint8Array {
  return hubKeyFor(signer, SECRET_KEY_DOMAIN);
}

/**
 * A 32-byte key for one purpose, from the Hub signer. Different `domain` strings give unrelated keys,
 * so the secret store and the activity log never share a key.
 */
export function hubKeyFor(signer: HubSigner, domain: string): Uint8Array {
  const seed = signer.sign(new TextEncoder().encode(domain));
  return new Uint8Array(hkdfSync("sha256", seed, signer.publicKey, domain, 32));
}

export type SecretStore = {
  /** Encrypt and store. Returns the reference to put in `agent_config.key_ref`. */
  put(hubId: string, plaintext: string, now?: Date): string;
  /** Decrypt. Use the result for one request and drop it; never store or log it. */
  reveal(hubId: string, ref: string): string;
  /** Remove one secret. Returns true when it existed. */
  remove(ref: string): boolean;
  /** Remove every secret of a Hub. Returns how many went. */
  removeAllFor(hubId: string): number;
};

const aad = (hubId: string, ref: string) => Buffer.from(`${SECRET_KEY_DOMAIN}|${hubId}|${ref}`, "utf8");

export function createSecretStore(db: HubDb, key: Uint8Array): SecretStore {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new RangeError("secret store key must be 32 bytes");
  const k = Buffer.from(key); // own copy: a caller zeroing theirs does not break the store

  return {
    put(hubId, plaintext, now = new Date()) {
      if (typeof plaintext !== "string" || plaintext.length === 0) throw new TypeError("secret must be a non-empty string");
      const ref = `sec_${randomUUID()}`;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", k, iv);
      cipher.setAAD(aad(hubId, ref));
      const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
      db.insert(agentSecrets).values({ ref, hubId, iv, ciphertext, createdAt: now.toISOString() }).run();
      return ref;
    },

    reveal(hubId, ref) {
      const row = db.select().from(agentSecrets).where(eq(agentSecrets.ref, ref)).get();
      if (!row || row.hubId !== hubId) throw new SecretNotFound();
      const body = Buffer.from(row.ciphertext);
      if (body.length < 16) throw new SecretUnreadable();
      try {
        const decipher = createDecipheriv("aes-256-gcm", k, Buffer.from(row.iv));
        decipher.setAAD(aad(hubId, ref));
        decipher.setAuthTag(body.subarray(body.length - 16));
        return Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString("utf8");
      } catch {
        throw new SecretUnreadable();
      }
    },

    remove(ref) {
      return db.delete(agentSecrets).where(eq(agentSecrets.ref, ref)).run().changes > 0;
    },

    removeAllFor(hubId) {
      return db.delete(agentSecrets).where(eq(agentSecrets.hubId, hubId)).run().changes;
    },
  };
}
