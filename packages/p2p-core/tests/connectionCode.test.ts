// Connection code v2: format, Crockford reading rules, typo detection, v1 still read.
import { describe, expect, it } from "vitest";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";
import { ConnectionCodeError, decodeConnectionCode, encodeConnectionCode, parseConnectionCode, crockfordEncode } from "../src/network/connectionCode.js";
import { encodeJoinCode } from "../src/network/joinCode.js";

const did = publicKeyToDID(keyPairSigner(generateKeyPair()).publicKey);
const code = encodeConnectionCode(did);
const body = code.replace(/^SEED-/, "").replace(/-/g, "");
const group = (b: string) => `SEED-${b.match(/.{4}/g)!.join("-")}`;
const refusedWith = (text: string): string | null => {
  try { decodeConnectionCode(text); return null; } catch (e) { return e instanceof ConnectionCodeError ? e.code : "other"; }
};
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

describe("connection code v2", () => {
  it("is SEED- plus 14 groups of 4, and the same every time for one key", () => {
    expect(code).toMatch(/^SEED(-[0-9A-HJKMNP-TV-Z]{4}){14}$/);
    expect(encodeConnectionCode(did)).toBe(code);
    expect(decodeConnectionCode(code)).toBe(did);
  });

  it("reads lower case, spaces, line breaks, missing hyphens, I and L as 1, O as 0", () => {
    expect(decodeConnectionCode(code.toLowerCase())).toBe(did);
    expect(decodeConnectionCode(code.replace(/-/g, " "))).toBe(did);
    expect(decodeConnectionCode(`  ${code.replace(/-(?=....-....-)/, "\r\n")}  `)).toBe(did);
    expect(decodeConnectionCode(code.replace(/-/g, ""))).toBe(did);
    // Swap every 1 for I or l and every 0 for O or o in turn: still the same key.
    const odd = body.replace(/1/g, "I").replace(/0/g, "o");
    expect(decodeConnectionCode(group(odd.replace(/I/g, "l")))).toBe(did);
    expect(decodeConnectionCode(group(odd))).toBe(did);
  });

  it("matches the Crockford base32 test vector", () => {
    // 5 bytes "hello" -> NBSWY3DP in RFC 4648; Crockford: D1JPRV3F
    expect(crockfordEncode(new TextEncoder().encode("hello"))).toBe("D1JPRV3F");
  });

  it("refuses every single wrong character (all 56 places, all 31 other characters)", () => {
    let tried = 0;
    for (let i = 0; i < body.length; i++) {
      for (const c of ALPHABET) {
        if (c === body[i]) continue;
        // An alias is not a different character: 1 / I / L and 0 / O read the same.
        tried += 1;
        expect(refusedWith(group(body.slice(0, i) + c + body.slice(i + 1))), `position ${i} -> ${c}`).not.toBeNull();
      }
    }
    expect(tried).toBe(56 * 31);
  });

  it("refuses every swap of two neighbouring different characters, and every dropped or added character", () => {
    for (let i = 0; i < body.length - 1; i++) {
      if (body[i] === body[i + 1]) continue;
      expect(refusedWith(group(body.slice(0, i) + body[i + 1] + body[i] + body.slice(i + 2))), `swap at ${i}`).not.toBeNull();
    }
    for (let i = 0; i < body.length; i++) {
      expect(refusedWith(`SEED-${body.slice(0, i) + body.slice(i + 1)}`), `drop ${i}`).toBe("format");
      expect(refusedWith(`SEED-${body.slice(0, i)}7${body.slice(i)}`), `add ${i}`).toBe("format");
    }
  });

  it("refuses other shapes with a plain format error", () => {
    for (const bad of ["", "SEED", "SEED-", code.slice(5), `X${code}`, code.replace(/^SEED/, "SEEDS"), `${code}-0000`, "SEED-" + "U".repeat(56), "x".repeat(500)]) {
      expect(refusedWith(bad), JSON.stringify(bad.slice(0, 20))).not.toBeNull();
    }
    expect(refusedWith(group(body.slice(0, 55) + "U"))).toBe("format");
  });

  it("parseConnectionCode reads v2, and still reads a v1 join code", () => {
    expect(parseConnectionCode(code)).toEqual({ version: 2, did });
    const v1 = encodeJoinCode({ host: "seed.example.com", did });
    expect(parseConnectionCode(v1)).toMatchObject({ version: 1, host: "seed.example.com", did });
    expect(() => parseConnectionCode("sapps-seed:1:seed.example.com:443:zzz:00000000")).toThrow();
  });

  it("refuses a bad DID to encode, and input that is not text", () => {
    expect(() => encodeConnectionCode("did:key:zNotAKey")).toThrow(ConnectionCodeError);
    expect(() => encodeConnectionCode(42 as unknown as string)).toThrow(ConnectionCodeError);
    expect(refusedWith(42 as unknown as string)).toBe("format");
    expect(() => parseConnectionCode(undefined as unknown as string)).toThrow(ConnectionCodeError);
    expect(crockfordEncode(Uint8Array.from([255]))).toBe("ZW"); // a trailing part-character is padded with zero bits
  });

  it("does not depend on any address: nothing in the code is a host", () => {
    expect(code).not.toMatch(/[a-z]/);
    expect(code.length).toBe(5 + 14 * 5 - 1);
  });
});
