/**
 * Connection code v2: one line a customer reads aloud or pastes. It names the Seednode by its key, not by its address.
 *
 *   SEED-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX   (14 groups of 4)
 *
 * The 56 characters are Crockford base32 of 35 bytes: the Seednode's 32-byte Ed25519 public key, then a 3-byte
 * checksum (the first bytes of SHA-256 over a fixed label and the key). The "SEED" prefix is the version: a future
 * format gets another prefix. The code holds no address, so it does not change when the tunnel name changes. It
 * holds no secret. The checksum is not a signature: it only catches typos. Trust comes from the signed address record
 * (addrRecord.ts) and the Noise handshake, which both need the private key.
 *
 * Reading follows Crockford: case does not matter, hyphens, spaces and line breaks are ignored, I and L read as 1,
 * O reads as 0. A single wrong character or two swapped characters are refused (the tests try every one).
 *
 * `parseConnectionCode` also reads the v1 code (`sapps-seed:1:...`, joinCode.ts), so old codes keep working.
 */
import { createHash } from "node:crypto";
import { didToPublicKey, isDidKey, publicKeyToDID } from "../identity/did.js";
import { JoinCodeError, parseJoinCode, type ParsedJoinCode } from "./joinCode.js";

export const CONNECTION_CODE_PREFIX = "SEED";
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CHECK_LABEL = "sapps.connection-code.v2";
const KEY_BYTES = 32;
const CHECK_BYTES = 3;
const BODY_CHARS = 56; // (32 + 3) bytes * 8 bits / 5

/** Crockford base32, no padding. The input length must make whole characters (a multiple of 5 bytes). */
export function crockfordEncode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** Decode Crockford base32 (already cleaned: upper case, I L O mapped). Returns null for a character outside the alphabet. */
function crockfordDecode(text: string): Uint8Array | null {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of text) {
    const v = ALPHABET.indexOf(ch);
    if (v < 0) return null;
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
    value &= (1 << bits) - 1;
  }
  return Uint8Array.from(out);
}

const checkOf = (key: Uint8Array): Uint8Array =>
  createHash("sha256").update(CHECK_LABEL).update(key).digest().subarray(0, CHECK_BYTES);

export type ConnectionCodeErrorCode = "format" | "check" | "did";

export class ConnectionCodeError extends Error {
  constructor(readonly code: ConnectionCodeErrorCode, message: string) {
    super(message);
    this.name = "ConnectionCodeError";
  }
}

/** The v2 code for a Seednode DID. It depends on the key only, so it is the same for the life of the key. */
export function encodeConnectionCode(did: string): string {
  if (!isDidKey(did)) throw new ConnectionCodeError("did", "The Seednode ID is not valid.");
  const key = didToPublicKey(did);
  const body = new Uint8Array(KEY_BYTES + CHECK_BYTES);
  body.set(key, 0);
  body.set(checkOf(key), KEY_BYTES);
  const chars = crockfordEncode(body);
  return `${CONNECTION_CODE_PREFIX}-${chars.match(/.{4}/g)!.join("-")}`;
}

/** Read a v2 code and return the Seednode DID. Throws `ConnectionCodeError`; never returns a half-valid result. */
export function decodeConnectionCode(text: string): string {
  const raw = typeof text === "string" ? text.toUpperCase().replace(/[\s-]+/g, "") : "";
  const bad = new ConnectionCodeError("format", "That is not a connection code. Copy the whole code from the Seednode.");
  if (raw.length > 128 || !raw.startsWith(CONNECTION_CODE_PREFIX)) throw bad;
  const body = raw.slice(CONNECTION_CODE_PREFIX.length).replace(/[IL]/g, "1").replace(/O/g, "0");
  if (body.length !== BODY_CHARS) throw bad;
  const bytes = crockfordDecode(body);
  if (!bytes || bytes.length !== KEY_BYTES + CHECK_BYTES) throw bad;
  const key = bytes.subarray(0, KEY_BYTES);
  const check = checkOf(key);
  if (!bytes.subarray(KEY_BYTES).every((b, i) => b === check[i])) throw new ConnectionCodeError("check", "The code has a typo or is cut off. Copy it again.");
  const did = publicKeyToDID(key);
  if (!isDidKey(did)) throw new ConnectionCodeError("did", "The Seednode ID in the code is not valid.");
  return did;
}

export type ParsedConnectionCode = { version: 2; did: string } | ({ version: 1 } & ParsedJoinCode);

/** Read a v2 code, or a v1 join code. Throws `ConnectionCodeError` or `JoinCodeError` with a plain message. */
export function parseConnectionCode(text: string): ParsedConnectionCode {
  const t = typeof text === "string" ? text.trim() : "";
  if (/^sapps-seed:/i.test(t)) return { version: 1, ...parseJoinCode(t) };
  return { version: 2, did: decodeConnectionCode(t) };
}

export { JoinCodeError };
