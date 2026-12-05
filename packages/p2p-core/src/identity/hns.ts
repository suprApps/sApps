/**
 * HNS + ENS name binding: TASK-P2P-003 / REQ-P2P-003.
 *
 *   bindName(name, did)        → the records the operator must publish (no write happens here)
 *   resolveName(name, opts?)   → the DID bound to the name, or null
 *
 * Order: Handshake first, through a DNS-over-HTTPS resolver (RFC 8484 wire format, GET), reading the
 * TXT record `sapps-did=<did>` on the name itself. When that gives no DID, ENS through Ethereum JSON-RPC:
 * registry `resolver(namehash)`, then `text(namehash, "sapps.did")` on that resolver.
 *
 * Rules:
 *   - Each lookup is limited to 5 s and 64 KiB; any failure counts as "no record". resolveName never throws.
 *   - Only a valid did:key comes back. Two different DIDs in one name's TXT records make the HNS
 *     answer void (then ENS is asked). When both HNS and ENS have a DID, HNS wins; they are not compared.
 *   - A name is a hint, not proof: DNS and RPC answers are not signed here. Whoever talks to the
 *     resolved Hub still checks its DID signatures, as every B2B message does.
 *   - ENS: plain ASCII lower-case names only (no full ENS normalisation), no wildcard or off-chain
 *     (CCIP-read) resolvers.
 *   - Endpoints are settings. The defaults are public services and may change.
 *
 * No Node built-ins: this runs in the browser too.
 */
import { keccak_256 } from "@noble/hashes/sha3";
import { didToPublicKey } from "./did.js";

export const DEFAULT_HNS_DOH = "https://query.hdns.io/dns-query";
export const DEFAULT_ENS_RPC = "https://ethereum-rpc.publicnode.com";
export const ENS_REGISTRY = "0x00000000000C2E074eC69A0dFb2997BA6C7d2e1e";
export const TXT_PREFIX = "sapps-did=";
export const ENS_TEXT_KEY = "sapps.did";
export const LOOKUP_TIMEOUT_MS = 5_000;
const MAX_REPLY = 64 * 1024;

export type NameOptions = {
  hnsDohUrl?: string;
  ensRpcUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
};

export class InvalidName extends Error {
  constructor(detail: string) {
    super(`InvalidName: ${detail}`);
    this.name = "InvalidName";
  }
}

// ── Names and DIDs ───────────────────────────────────────────────────────────

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/** Lower-case, no trailing dot; each label 1-63 of a-z 0-9 -; at most 253 characters. Throws InvalidName. */
export function normaliseName(name: string): string {
  const n = typeof name === "string" ? name.trim().toLowerCase().replace(/\.$/, "") : "";
  if (n.length === 0 || n.length > 253) throw new InvalidName("a name has 1 to 253 characters");
  if (!n.split(".").every((l) => LABEL.test(l))) throw new InvalidName("each label is a-z, 0-9 or '-', 1 to 63 long, not starting or ending with '-'");
  return n;
}

function validDid(value: string): string | null {
  try {
    didToPublicKey(value);
    return value;
  } catch {
    return null;
  }
}

// ── bindName ─────────────────────────────────────────────────────────────────

export type NameBinding = {
  name: string;
  did: string;
  /** Publish on the Handshake name: a TXT record with this value. */
  txt: { name: string; value: string };
  /** Or on ENS: a text record on the name's resolver. */
  ensText: { key: string; value: string };
};

/** The records that bind `did` to `name`. Nothing is written: the operator publishes them. */
export function bindName(name: string, did: string): NameBinding {
  const n = normaliseName(name);
  if (!validDid(did)) throw new InvalidName("did must be a valid did:key");
  return { name: n, did, txt: { name: n, value: `${TXT_PREFIX}${did}` }, ensText: { key: ENS_TEXT_KEY, value: did } };
}

// ── HTTP with limits ─────────────────────────────────────────────────────────

async function limitedFetch(url: string, init: RequestInit, opts: NameOptions): Promise<Uint8Array | null> {
  if (!/^https:\/\//.test(url)) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? LOOKUP_TIMEOUT_MS);
  try {
    const res = await (opts.fetch ?? fetch)(url, { ...init, redirect: "error", signal: controller.signal });
    if (!res.ok || !res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_REPLY) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) {
      all.set(c, at);
      at += c.byteLength;
    }
    return all;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ── HNS over DNS-over-HTTPS (RFC 8484) ───────────────────────────────────────

const TYPE_TXT = 16;
const ascii = new TextEncoder();

/** A DNS query for the TXT records of `name`, id 0 (RFC 8484 4.1), recursion desired. */
export function encodeTxtQuery(name: string): Uint8Array {
  const labels = normaliseName(name).split(".").map((l) => ascii.encode(l));
  const qname = labels.reduce((n, l) => n + 1 + l.length, 1);
  const out = new Uint8Array(12 + qname + 4);
  const view = new DataView(out.buffer);
  view.setUint16(2, 0x0100); // RD
  view.setUint16(4, 1); // one question
  let at = 12;
  for (const l of labels) {
    out[at++] = l.length;
    out.set(l, at);
    at += l.length;
  }
  out[at++] = 0;
  view.setUint16(at, TYPE_TXT);
  view.setUint16(at + 2, 1); // IN
  return out;
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Skip a (possibly compressed) name. Returns the offset after it, or -1 if it runs off the end. */
function skipName(msg: Uint8Array, at: number): number {
  for (let hops = 0; hops < 128; hops++) {
    if (at >= msg.length) return -1;
    const len = msg[at]!;
    if (len === 0) return at + 1;
    if ((len & 0xc0) === 0xc0) return at + 2 <= msg.length ? at + 2 : -1;
    at += 1 + len;
  }
  return -1;
}

/** The TXT strings in a DNS reply (each record's strings joined). Empty for NXDOMAIN, errors or junk. */
export function parseTxtAnswers(msg: Uint8Array): string[] {
  if (msg.length < 12) return [];
  const view = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
  if ((view.getUint16(2) & 0x8000) === 0) return []; // not a response
  if ((view.getUint16(2) & 0x000f) !== 0) return []; // NXDOMAIN or another error
  const qd = view.getUint16(4);
  const an = view.getUint16(6);
  let at = 12;
  for (let i = 0; i < qd; i++) {
    at = skipName(msg, at);
    if (at < 0 || at + 4 > msg.length) return [];
    at += 4;
  }
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const out: string[] = [];
  for (let i = 0; i < an; i++) {
    at = skipName(msg, at);
    if (at < 0 || at + 10 > msg.length) return out;
    const type = view.getUint16(at);
    const rdlen = view.getUint16(at + 8);
    at += 10;
    if (at + rdlen > msg.length) return out;
    if (type === TYPE_TXT) {
      let p = at;
      let text = "";
      while (p < at + rdlen) {
        const len = msg[p]!;
        if (p + 1 + len > at + rdlen) break;
        text += decoder.decode(msg.subarray(p + 1, p + 1 + len));
        p += 1 + len;
      }
      out.push(text);
    }
    at += rdlen;
  }
  return out;
}

/** The one DID in a TXT set, or null when there is none or more than one. */
export function didFromTxt(records: readonly string[]): string | null {
  const dids = new Set(records.filter((r) => r.startsWith(TXT_PREFIX)).map((r) => validDid(r.slice(TXT_PREFIX.length).trim())).filter((d): d is string => d !== null));
  return dids.size === 1 ? [...dids][0]! : null;
}

async function resolveHns(name: string, opts: NameOptions): Promise<string | null> {
  const url = `${opts.hnsDohUrl ?? DEFAULT_HNS_DOH}?dns=${base64url(encodeTxtQuery(name))}`;
  const reply = await limitedFetch(url, { method: "GET", headers: { accept: "application/dns-message" } }, opts);
  return reply ? didFromTxt(parseTxtAnswers(reply)) : null;
}

// ── ENS over JSON-RPC ────────────────────────────────────────────────────────

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string): Uint8Array | null => {
  const s = h.startsWith("0x") ? h.slice(2) : h;
  if (s.length % 2 !== 0 || !/^[0-9a-f]*$/i.test(s)) return null;
  return Uint8Array.from(s.match(/../g) ?? [], (x) => parseInt(x, 16));
};
const selector = (signature: string) => hex(keccak_256(ascii.encode(signature)).subarray(0, 4));

/** ENS namehash (EIP-137). */
export function ensNamehash(name: string): Uint8Array {
  let node: Uint8Array = new Uint8Array(32);
  const labels = normaliseName(name).split(".").reverse();
  for (const label of labels) {
    const joined = new Uint8Array(64);
    joined.set(node, 0);
    joined.set(keccak_256(ascii.encode(label)), 32);
    node = keccak_256(joined);
  }
  return node;
}

/** ABI call data for text(bytes32,string). */
export function encodeTextCall(node: Uint8Array, key: string): string {
  const k = ascii.encode(key);
  const padded = Math.ceil(k.length / 32) * 32;
  const len = new Uint8Array(32);
  new DataView(len.buffer).setUint32(28, k.length);
  const offset = new Uint8Array(32);
  offset[31] = 0x40;
  const data = new Uint8Array(padded);
  data.set(k);
  return `0x${selector("text(bytes32,string)")}${hex(node)}${hex(offset)}${hex(len)}${hex(data)}`;
}

/** Decode an ABI-encoded `string` return value. Null for anything malformed. */
export function decodeAbiString(result: string): string | null {
  const b = fromHex(result);
  if (!b || b.length < 64) return null;
  const view = new DataView(b.buffer);
  const offset = view.getUint32(28);
  if (offset + 32 > b.length) return null;
  const len = view.getUint32(offset + 28);
  if (offset + 32 + len > b.length || len > 1024) return null;
  return new TextDecoder("utf-8", { fatal: false }).decode(b.subarray(offset + 32, offset + 32 + len));
}

async function ethCall(to: string, data: string, opts: NameOptions): Promise<string | null> {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to, data }, "latest"] });
  const reply = await limitedFetch(opts.ensRpcUrl ?? DEFAULT_ENS_RPC, { method: "POST", headers: { "content-type": "application/json" }, body }, opts);
  if (!reply) return null;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(reply)) as { result?: unknown };
    return typeof parsed.result === "string" && /^0x[0-9a-fA-F]*$/.test(parsed.result) ? parsed.result : null;
  } catch {
    return null;
  }
}

async function resolveEns(name: string, opts: NameOptions): Promise<string | null> {
  const node = ensNamehash(name);
  const resolverWord = await ethCall(ENS_REGISTRY, `0x${selector("resolver(bytes32)")}${hex(node)}`, opts);
  const word = resolverWord ? fromHex(resolverWord) : null;
  if (!word || word.length !== 32) return null;
  const resolver = `0x${hex(word.subarray(12))}`;
  if (/^0x0{40}$/.test(resolver)) return null;
  const textResult = await ethCall(resolver, encodeTextCall(node, ENS_TEXT_KEY), opts);
  const text = textResult ? decodeAbiString(textResult) : null;
  return text ? validDid(text.trim()) : null;
}

// ── resolveName ──────────────────────────────────────────────────────────────

/** The DID bound to `name`: HNS first, then ENS. Null when neither has one, or on any failure. Never throws. */
export async function resolveName(name: string, opts: NameOptions = {}): Promise<string | null> {
  let n: string;
  try {
    n = normaliseName(name);
  } catch {
    return null;
  }
  try {
    return (await resolveHns(n, opts)) ?? (await resolveEns(n, opts));
  } catch {
    return null;
  }
}
