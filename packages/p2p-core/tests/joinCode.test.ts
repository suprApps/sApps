// Join code: round trip, the address it builds, and every way it is refused.
import { describe, expect, it } from "vitest";
import { generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/identity/did.js";
import { createNode } from "../src/network/node.js";
import { MAX_SEEDNODE_ENDPOINTS, addJoinCode, encodeJoinCode, joinCodeFromAddrs, parseJoinCode, JoinCodeError, type JoinCodeErrorCode } from "../src/network/joinCode.js";

const signer = keyPairSigner(generateKeyPair());
const did = publicKeyToDID(signer.publicKey);
const code = encodeJoinCode({ host: "Seed.Example.com", did });
const refused = (fn: () => unknown): JoinCodeErrorCode | null => {
  try { fn(); return null; } catch (e) { return e instanceof JoinCodeError ? e.code : "format"; }
};

describe("join code", () => {
  it("round trips and builds the address ending in the peer id of the DID", async () => {
    expect(code).toMatch(/^sapps-seed:1:seed\.example\.com:443:z6Mk[1-9A-HJ-NP-Za-km-z]+:[0-9a-f]{8}$/);
    const parsed = parseJoinCode(code);
    expect(parsed).toMatchObject({ host: "seed.example.com", port: 443, did });
    const node = await createNode({
      listenAddrs: ["/ip4/127.0.0.1/tcp/0"], bootstrapPeers: [], iceServers: [], seednodeEndpoints: [], dhtMode: "server",
      natTimeouts: { stunMs: 1_500, turnMs: 300, seednodeMs: 300 }, bootstrapTimeoutMs: 300, reconnectIntervalMs: 150,
      dhtQueryTimeoutMs: 1_000, peerCacheTTLHours: 72, outboundRetry: { initialDelayMs: 5_000, maxDelayMs: 3_600_000, maxAttempts: 48 },
    }, { identity: signer });
    expect(parsed.endpoint).toBe(`/dns4/seed.example.com/tcp/443/tls/ws/p2p/${node.peerId.toString()}`);
  });

  it("accepts a code pasted over several lines or with spaces around it", () => {
    expect(parseJoinCode(`  ${code.slice(0, 20)}\n${code.slice(20)}  \n`).did).toBe(did);
  });

  it("is made from the addresses a Seednode prints, and from none for a local test Seednode", () => {
    const peer = parseJoinCode(code).endpoint.split("/p2p/")[1];
    expect(joinCodeFromAddrs(did, [`/ip4/127.0.0.1/tcp/4101/ws/p2p/${peer}`, `/dns4/seed.example.com/tcp/443/tls/ws/p2p/${peer}`])).toBe(code);
    expect(joinCodeFromAddrs(did, [`/ip4/127.0.0.1/tcp/4101/ws/p2p/${peer}`])).toBeNull();
  });

  it("refuses 3 damaged codes: typo, cut off, wrong prefix", () => {
    const typo = code.replace("seed.example.com", "seed.example.con");
    expect(refused(() => parseJoinCode(typo))).toBe("check");
    expect(refused(() => parseJoinCode(code.slice(0, -10)))).toBe("format");
    expect(refused(() => parseJoinCode(code.replace("sapps-seed", "other")))).toBe("format");
  });

  it("refuses a newer version, a changed DID, and text that is not a code", () => {
    expect(refused(() => parseJoinCode(code.replace(":1:", ":2:")))).toBe("version");
    expect(refused(() => parseJoinCode(code.replace(/:z6Mk/, ":z6Mj")))).toBe("check");
    expect(refused(() => parseJoinCode(""))).toBe("format");
    expect(refused(() => parseJoinCode("x".repeat(2000)))).toBe("format");
    expect(refused(() => parseJoinCode(undefined as unknown as string))).toBe("format");
  });

  it("refuses hosts that are not public names, even with a right checksum", () => {
    for (const host of ["127.0.0.1", "localhost", "10.0.0.5", "a b.example.com", "seed.example.com/x"]) {
      expect(refused(() => encodeJoinCode({ host, did }))).toBe("host");
    }
    expect(refused(() => encodeJoinCode({ host: "seed.example.com", port: 0, did }))).toBe("port");
    expect(refused(() => encodeJoinCode({ host: "seed.example.com", port: 70000, did }))).toBe("port");
    expect(refused(() => encodeJoinCode({ host: "seed.example.com", did: "did:key:zNope" }))).toBe("did");
  });
});

describe("addJoinCode", () => {
  it("adds a Seednode once, keeps the others, and caps the list", () => {
    const first = addJoinCode(["/dns4/old.example.com/tcp/443/tls/ws/p2p/12D3KooWold"], code);
    expect(first.added).toBe(true);
    expect(first.endpoints).toHaveLength(2);
    const again = addJoinCode(first.endpoints, code);
    expect(again).toMatchObject({ added: false });
    expect(again.endpoints).toEqual(first.endpoints);
    const full = Array.from({ length: MAX_SEEDNODE_ENDPOINTS }, (_, i) => `/dns4/s${i}.example.com/tcp/443/tls/ws/p2p/x${i}`);
    expect(refused(() => addJoinCode(full, code))).toBe("too_many");
  });

  it("changes nothing when the code is bad", () => {
    const list = ["/dns4/old.example.com/tcp/443/tls/ws/p2p/12D3KooWold"];
    expect(refused(() => addJoinCode(list, "sapps-seed:1:bad"))).toBe("format");
    expect(list).toHaveLength(1);
  });
});
