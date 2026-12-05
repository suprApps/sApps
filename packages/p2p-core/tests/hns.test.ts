// TASK-P2P-003: HNS + ENS name resolution. All HTTP is mocked; no live network calls.
import { describe, expect, it, vi } from "vitest";
import { keccak_256 } from "@noble/hashes/sha3";
import { generateKeyPair, publicKeyToDID } from "../src/identity/did.js";
import {
  bindName, resolveName, normaliseName, encodeTxtQuery, parseTxtAnswers, didFromTxt, ensNamehash, encodeTextCall,
  decodeAbiString, InvalidName, ENS_REGISTRY, DEFAULT_HNS_DOH, DEFAULT_ENS_RPC,
} from "../src/identity/hns.js";

const DID = publicKeyToDID(generateKeyPair().publicKey);
const OTHER = publicKeyToDID(generateKeyPair().publicKey);
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** A DNS reply to `query` with these TXT records (each split into 255-byte strings), or an rcode. */
function dnsReply(query: Uint8Array, txts: string[], rcode = 0): Uint8Array {
  const parts: number[] = [];
  const header = new Uint8Array(12);
  const v = new DataView(header.buffer);
  v.setUint16(2, 0x8180 | rcode);
  v.setUint16(4, 1);
  v.setUint16(6, rcode === 0 ? txts.length : 0);
  parts.push(...header, ...query.subarray(12));
  if (rcode === 0) {
    for (const t of txts) {
      const bytes = new TextEncoder().encode(t);
      const chunks: number[] = [];
      for (let i = 0; i < bytes.length; i += 255) {
        const c = bytes.subarray(i, i + 255);
        chunks.push(c.length, ...c);
      }
      parts.push(0xc0, 12, 0, 16, 0, 1, 0, 0, 0, 60, chunks.length >> 8, chunks.length & 0xff, ...chunks);
    }
  }
  return Uint8Array.from(parts);
}
const queryOf = (url: string) => {
  const b64 = new URL(url).searchParams.get("dns")!.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
function abiString(s: string): string {
  const b = new TextEncoder().encode(s);
  const pad = Math.ceil(b.length / 32) * 32;
  const out = new Uint8Array(64 + pad);
  out[31] = 0x20;
  new DataView(out.buffer).setUint32(60, b.length);
  out.set(b, 64);
  return `0x${hex(out)}`;
}

type Fake = { hns?: string[] | number | "fail"; ensResolver?: string; ensText?: string | "fail" };
function fakeFetch(f: Fake) {
  return vi.fn(async (url: string, init: RequestInit) => {
    if (url.startsWith(DEFAULT_HNS_DOH)) {
      if (f.hns === "fail") throw new Error("network down");
      if (typeof f.hns === "number") return new Response(dnsReply(queryOf(url), [], f.hns), { status: 200 });
      return new Response(dnsReply(queryOf(url), f.hns ?? []), { status: 200, headers: { "content-type": "application/dns-message" } });
    }
    if (url === DEFAULT_ENS_RPC) {
      const { params } = JSON.parse(init.body as string);
      const call = params[0] as { to: string; data: string };
      if (call.to === ENS_REGISTRY) {
        const addr = (f.ensResolver ?? "0x" + "0".repeat(40)).slice(2).padStart(64, "0");
        return Response.json({ jsonrpc: "2.0", id: 1, result: `0x${addr}` });
      }
      if (f.ensText === "fail") return new Response("bad gateway", { status: 502 });
      return Response.json({ jsonrpc: "2.0", id: 1, result: abiString(f.ensText ?? "") });
    }
    throw new Error(`unexpected ${url}`);
  });
}
const RESOLVER = "0x231b0ee14048e9dccd1d247744d114a4eb5e8e63";

describe("resolveName", () => {
  it("HNS answers: the DID from the TXT record, and ENS is not asked", async () => {
    const fetch = fakeFetch({ hns: ["v=spf1 -all", `sapps-did=${DID}`] });
    expect(await resolveName("myhub", { fetch: fetch as unknown as typeof globalThis.fetch })).toBe(DID);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toMatch(/^https:\/\/query\.hdns\.io\/dns-query\?dns=[A-Za-z0-9_-]+$/);
    expect((init.headers as Record<string, string>)["accept"]).toBe("application/dns-message");
  });

  it("HNS has no record (NXDOMAIN): ENS fallback gives the DID", async () => {
    const fetch = fakeFetch({ hns: 3, ensResolver: RESOLVER, ensText: DID });
    expect(await resolveName("myhub.eth", { fetch: fetch as unknown as typeof globalThis.fetch })).toBe(DID);
    const ensCalls = fetch.mock.calls.filter(([u]) => u === DEFAULT_ENS_RPC).map(([, i]) => JSON.parse(i.body as string).params[0]);
    expect(ensCalls[0]).toMatchObject({ to: ENS_REGISTRY });
    expect(ensCalls[1]).toMatchObject({ to: RESOLVER });
  });

  it("HNS lookup fails outright: ENS fallback still runs", async () => {
    const fetch = fakeFetch({ hns: "fail", ensResolver: RESOLVER, ensText: DID });
    expect(await resolveName("myhub.eth", { fetch: fetch as unknown as typeof globalThis.fetch })).toBe(DID);
  });

  it("both fail: null, no throw", async () => {
    for (const f of [{ hns: "fail" as const, ensText: "fail" as const, ensResolver: RESOLVER }, { hns: [] }, { hns: 2 }]) {
      expect(await resolveName("myhub.eth", { fetch: fakeFetch(f) as unknown as typeof globalThis.fetch })).toBeNull();
    }
    const throwing = (async () => { throw new Error("boom"); }) as unknown as typeof fetch;
    expect(await resolveName("myhub", { fetch: throwing })).toBeNull();
  });

  it("no ENS resolver, or a text record that is not a DID: null", async () => {
    expect(await resolveName("x.eth", { fetch: fakeFetch({ hns: [] }) as unknown as typeof globalThis.fetch })).toBeNull();
    expect(await resolveName("x.eth", { fetch: fakeFetch({ hns: [], ensResolver: RESOLVER, ensText: "did:web:example.com" }) as unknown as typeof globalThis.fetch })).toBeNull();
  });

  it("two different DIDs on the name: the HNS answer is void, ENS decides", async () => {
    const f = fakeFetch({ hns: [`sapps-did=${DID}`, `sapps-did=${OTHER}`], ensResolver: RESOLVER, ensText: OTHER });
    expect(await resolveName("x.eth", { fetch: f as unknown as typeof globalThis.fetch })).toBe(OTHER);
  });

  it("a bad name, or a non-https endpoint, gives null without any request", async () => {
    const fetch = vi.fn();
    expect(await resolveName("bad name!", { fetch: fetch as unknown as typeof globalThis.fetch })).toBeNull();
    expect(await resolveName("myhub", { fetch: fetch as unknown as typeof globalThis.fetch, hnsDohUrl: "http://plain.example/dns-query", ensRpcUrl: "http://plain.example" })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a lookup that hangs is cut off at the timeout", async () => {
    const hang = ((_u: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
    const t = Date.now();
    expect(await resolveName("myhub", { fetch: hang, timeoutMs: 50 })).toBeNull();
    expect(Date.now() - t).toBeLessThan(2_000);
  });

  it("a reply over 64 KiB is refused", async () => {
    const big = (async () => new Response(new Uint8Array(70 * 1024), { status: 200 })) as unknown as typeof fetch;
    expect(await resolveName("myhub", { fetch: big, ensRpcUrl: "https://rpc.example" })).toBeNull();
  });
});

describe("bindName", () => {
  it("gives the TXT and ENS text records to publish", () => {
    expect(bindName("MyHub.", DID)).toEqual({ name: "myhub", did: DID, txt: { name: "myhub", value: `sapps-did=${DID}` }, ensText: { key: "sapps.did", value: DID } });
  });
  it("refuses a bad name or DID", () => {
    expect(() => bindName("-bad", DID)).toThrow(InvalidName);
    expect(() => bindName("ok", "did:key:nope")).toThrow(/did:key/);
  });
});

describe("DNS wire format", () => {
  it("encodes a TXT query with id 0 and recursion desired", () => {
    const q = encodeTxtQuery("a.bc");
    expect(hex(q)).toBe("000001000001000000000000" + "0161" + "026263" + "00" + "0010" + "0001");
  });
  it("reads TXT records, joins split strings, and skips other types", () => {
    const q = encodeTxtQuery("myhub");
    const long = `sapps-did=${DID}${"x".repeat(300)}`;
    expect(parseTxtAnswers(dnsReply(q, ["hello", long]))).toEqual(["hello", long]);
  });
  it("returns nothing for NXDOMAIN, a query, or junk", () => {
    const q = encodeTxtQuery("myhub");
    expect(parseTxtAnswers(dnsReply(q, [], 3))).toEqual([]);
    expect(parseTxtAnswers(q)).toEqual([]);
    expect(parseTxtAnswers(new Uint8Array(5))).toEqual([]);
    const truncated = dnsReply(q, ["hello"]).subarray(0, 40);
    expect(() => parseTxtAnswers(truncated)).not.toThrow();
  });
  it("didFromTxt needs exactly one valid DID", () => {
    expect(didFromTxt([`sapps-did=${DID}`, `sapps-did=${DID}`])).toBe(DID);
    expect(didFromTxt([`sapps-did=${DID}`, `sapps-did=${OTHER}`])).toBeNull();
    expect(didFromTxt(["sapps-did=did:key:zBad"])).toBeNull();
    expect(didFromTxt([])).toBeNull();
  });
});

describe("ENS encoding", () => {
  it("namehash matches EIP-137 test vectors", () => {
    expect(hex(ensNamehash("eth"))).toBe("93cdeb708b7545dc668eb9280176169d1c33cfd8ed6f04690a0bcc88a93fc4ae");
    expect(hex(ensNamehash("foo.eth"))).toBe("de9b09fd7c5f901e23a3f19fecc54828e9c848539801e86591bd9801b019f84f");
  });
  it("text call starts with the text(bytes32,string) selector 0x59d1d43c", () => {
    expect(hex(keccak_256(new TextEncoder().encode("text(bytes32,string)"))).slice(0, 8)).toBe("59d1d43c");
    const data = encodeTextCall(ensNamehash("foo.eth"), "sapps.did");
    expect(data.slice(0, 10)).toBe("0x59d1d43c");
    // Arguments: node, offset 0x40, string length 9, then the key padded to 32 bytes.
    const args = data.slice(10);
    expect(args.slice(0, 64)).toBe(hex(ensNamehash("foo.eth")));
    expect(args.slice(64, 128)).toBe("40".padStart(64, "0"));
    expect(args.slice(128, 192)).toBe("9".padStart(64, "0"));
    expect(args.slice(192)).toBe(hex(new TextEncoder().encode("sapps.did")).padEnd(64, "0"));
    // A returned string (offset 0x20, then length and bytes) decodes back.
    expect(decodeAbiString(abiString("sapps.did"))).toBe("sapps.did");
  });
  it("decodeAbiString refuses malformed input", () => {
    expect(decodeAbiString("0x")).toBeNull();
    expect(decodeAbiString("0xzz")).toBeNull();
    expect(decodeAbiString(`0x${"00".repeat(31)}ff${"00".repeat(32)}`)).toBeNull();
  });
});

describe("normaliseName", () => {
  it("lower-cases and drops a trailing dot; refuses bad labels", () => {
    expect(normaliseName("  Shop.Example. ")).toBe("shop.example");
    for (const bad of ["", "a..b", "-a", "a-", "ünï", "a".repeat(64), `${"a.".repeat(127)}a`]) expect(() => normaliseName(bad)).toThrow(InvalidName);
  });
});
