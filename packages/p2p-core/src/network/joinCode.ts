/**
 * Join code: one short line that tells a Hub where a Seednode is.
 *
 *   sapps-seed:1:<host>:<port>:<did:key body>:<check>
 *
 * It holds public data only: the Seednode's DNS name, port and DID. No secret goes in it. The last
 * part is a checksum that catches typos and cut-off pastes. It is NOT a signature and proves nothing
 * about who made the code. Trust comes from the connection: the address ends in the peer id that the
 * DID maps to, and the Noise handshake refuses a host that does not hold that key.
 *
 * Only public DNS names are accepted (`/dns4/<host>/tcp/<port>/tls/ws`), so a code cannot point a Hub
 * at an IP address, `localhost` or a private name.
 */
import { createHash } from "node:crypto";
import { isDidKey } from "../identity/did.js";
import { peerIdFromDid } from "./nat.js";

export const JOIN_CODE_PREFIX = "sapps-seed";
export const JOIN_CODE_VERSION = "1";
/** Most Seednodes a Hub keeps from join codes. */
export const MAX_SEEDNODE_ENDPOINTS = 8;
const MAX_CODE_LENGTH = 512;
const DID_PREFIX = "did:key:";
const HOST = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export type JoinCodeErrorCode = "format" | "version" | "host" | "port" | "did" | "check" | "too_many";

export class JoinCodeError extends Error {
  constructor(readonly code: JoinCodeErrorCode, message: string) {
    super(message);
    this.name = "JoinCodeError";
  }
}

export type JoinCode = { host: string; port: number; did: string };
export type ParsedJoinCode = JoinCode & { endpoint: string };

const checkOf = (body: string): string => createHash("sha256").update(body).digest("hex").slice(0, 8);

function validate(host: string, port: number, did: string): void {
  if (!HOST.test(host)) throw new JoinCodeError("host", "The Seednode name is not a public web address (for example seed.example.com).");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new JoinCodeError("port", "The port number is not valid.");
  if (!isDidKey(did)) throw new JoinCodeError("did", "The Seednode ID in the code is not valid.");
}

/** Make a join code. Throws `JoinCodeError` for a host that is not a public DNS name, a bad port, or a bad DID. */
export function encodeJoinCode(input: { host: string; port?: number; did: string }): string {
  const host = input.host.trim().toLowerCase();
  const port = input.port ?? 443;
  validate(host, port, input.did);
  const body = `${JOIN_CODE_PREFIX}:${JOIN_CODE_VERSION}:${host}:${port}:${input.did.slice(DID_PREFIX.length)}`;
  return `${body}:${checkOf(body)}`;
}

/** Read a join code. Throws `JoinCodeError` with a code and a plain message; never returns a half-valid result. */
export function parseJoinCode(text: string): ParsedJoinCode {
  const raw = typeof text === "string" ? text.replace(/\s+/g, "") : "";
  if (raw.length === 0 || raw.length > MAX_CODE_LENGTH) throw new JoinCodeError("format", "That is not a join code. Copy the whole line from the Seednode.");
  const parts = raw.split(":");
  if (parts.length !== 6 || parts[0] !== JOIN_CODE_PREFIX) throw new JoinCodeError("format", "That is not a join code. Copy the whole line from the Seednode.");
  const [, version, hostRaw, portRaw, didBody, check] = parts as [string, string, string, string, string, string];
  if (version !== JOIN_CODE_VERSION) throw new JoinCodeError("version", "This code is from a newer version. Update this Hub first.");
  const body = parts.slice(0, 5).join(":");
  if (check.toLowerCase() !== checkOf(body)) throw new JoinCodeError("check", "The code has a typo or is cut off. Copy it again.");
  const host = hostRaw.toLowerCase();
  const port = /^\d{1,5}$/.test(portRaw) ? Number(portRaw) : NaN;
  const did = `${DID_PREFIX}${didBody}`;
  validate(host, port, did);
  return { host, port, did, endpoint: `/dns4/${host}/tcp/${port}/tls/ws/p2p/${peerIdFromDid(did)}` };
}

/**
 * The join code for a Seednode, from the addresses it prints (`seed.addrs`). Null when none is a public
 * `/dns4/<host>/tcp/<port>/tls/ws` address (a local test Seednode has no code).
 */
export function joinCodeFromAddrs(did: string, addrs: readonly string[]): string | null {
  for (const a of addrs) {
    const m = /^\/dns4\/([^/]+)\/tcp\/(\d{1,5})\/tls\/ws(?:\/p2p\/[^/]+)?$/.exec(a);
    if (!m) continue;
    try {
      return encodeJoinCode({ host: m[1]!, port: Number(m[2]), did });
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Add the Seednode in `code` to a Hub's `seednodeEndpoints`. Returns a new list. A Seednode that is
 * already listed is not added twice. Throws `JoinCodeError` if the code is bad or the list is full.
 */
export function addJoinCode(endpoints: readonly string[], code: string): { endpoints: string[]; added: boolean; parsed: ParsedJoinCode } {
  const parsed = parseJoinCode(code);
  if (endpoints.includes(parsed.endpoint)) return { endpoints: [...endpoints], added: false, parsed };
  if (endpoints.length >= MAX_SEEDNODE_ENDPOINTS) throw new JoinCodeError("too_many", `This Hub already uses ${MAX_SEEDNODE_ENDPOINTS} Seednodes. Remove one first.`);
  return { endpoints: [...endpoints, parsed.endpoint], added: true, parsed };
}
