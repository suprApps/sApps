import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CandidateHold } from "../src/network/iceHold.js";
import { addrKind, describeCandidate } from "../scripts/realnetIce.js";

const host = "candidate:1 1 UDP 2122252543 192.168.3.7 5000 typ host";
const relay = "candidate:2 1 UDP 41885439 104.30.136.9 4000 typ relay raddr 0.0.0.0 rport 0";

describe("CandidateHold", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const make = () => {
    const got: string[] = [];
    const hold = new CandidateHold<string>(() => (e) => got.push(e), { maxHoldMs: 2_000, relayGraceMs: 150 });
    return { got, hold };
  };

  it("holds host candidates, then sends all in order when gathering completes", () => {
    const { got, hold } = make();
    hold.push("a", host);
    hold.push("b", host);
    expect(got).toEqual([]);
    hold.release();
    hold.push("c", host);
    expect(got).toEqual(["a", "b", "c"]);
  });

  it("releases a short grace after a relay candidate", () => {
    const { got, hold } = make();
    hold.push("a", host);
    hold.push("s", "candidate:3 1 UDP 1686052607 102.182.118.4 5000 typ srflx raddr 192.168.3.7 rport 5000");
    hold.push("r", relay);
    vi.advanceTimersByTime(100);
    expect(got).toEqual([]);
    vi.advanceTimersByTime(60);
    expect(got).toEqual(["r", "s", "a"]); // relay first, then srflx, then host
  });

  it("releases after the maximum hold when nothing else happens", () => {
    const { got, hold } = make();
    hold.push("a", host);
    vi.advanceTimersByTime(2_001);
    expect(got).toEqual(["a"]);
  });

  it("uses the handler set at release time, and drops candidates when it is null", () => {
    let fn: ((e: string) => void) | null = null;
    const got: string[] = [];
    const hold = new CandidateHold<string>(() => fn, { maxHoldMs: 10, relayGraceMs: 1 });
    hold.push("a", host);
    fn = (e) => got.push(e);
    hold.release();
    expect(got).toEqual(["a"]);
    fn = null;
    hold.push("b", host);
    expect(got).toEqual(["a"]);
  });
});

describe("ICE debug helpers", () => {
  it("reads type, protocol and address kind, and masks the last octet", () => {
    expect(describeCandidate(relay)).toEqual({ type: "relay", protocol: "udp", addrKind: "public", addr: "104.30.136.x" });
    expect(describeCandidate(`a=${host}`)).toMatchObject({ type: "host", addrKind: "private", addr: "192.168.3.x" });
    expect(describeCandidate("")).toBeNull();
  });
  it("classifies address kinds", () => {
    expect(addrKind("10.1.2.3")).toBe("private");
    expect(addrKind("172.20.0.1")).toBe("private");
    expect(addrKind("100.77.1.1")).toBe("cgnat");
    expect(addrKind("8.8.8.8")).toBe("public");
    expect(addrKind("abc.local")).toBe("mdns");
  });
});
