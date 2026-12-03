/**
 * TASK-ERP-002 — B2B routing integration test.
 * Drives the real p2p-core receive() pipeline into the ERP router.
 */
import { describe, it, expect, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { receive } from "@sapps/p2p-core-src/messaging/dispatch.js";
import { createEventBus } from "@sapps/p2p-core-src/messaging/bus.js";
import {
  generateKeyPair,
  publicKeyToDID,
  signPayload,
} from "@sapps/p2p-core-src/identity/did.js";
import {
  startB2BRouter,
  routeB2BMessage,
  UnroutableB2BMessage,
  type B2BHandlerMap,
} from "../src/shared/b2bHandler.js";

const TO_DID = "did:key:z6MkqRYqQiSgvZQdnBytw86Qbs2ZWUkGv22od935YF4s8M7V";

function setup() {
  const kp = generateKeyPair();
  const did = publicKeyToDID(kp.publicKey);
  const bus = createEventBus();
  const handlers = {
    P2P: vi.fn(),
    O2C: vi.fn(),
    SupplyChain: vi.fn(),
  } satisfies B2BHandlerMap;
  const onError = vi.fn();
  startB2BRouter(bus, handlers, { onError });

  const buildTx = (module: "P2P" | "O2C" | "SupplyChain" | "BOM") => ({
    "@context": "https://sApps.io/vocab/v1",
    type: "B2BTransaction",
    transactionId: randomUUID(),
    fromHub: did,
    toHub: TO_DID,
    vertical: "Farm",
    module,
    payload: { sample: module },
    signedBy: `${did}#${did.slice("did:key:".length)}`,
    timestamp: new Date().toISOString(),
  });

  const signed = (tx: ReturnType<typeof buildTx>) => ({
    ...tx,
    _envelope: JSON.stringify(signPayload(tx as never, kp.privateKey, kp.publicKey)),
  });

  const flush = () => new Promise((r) => setTimeout(r, 0));
  return { bus, handlers, onError, buildTx, signed, flush };
}

describe("ERP-002 — B2B message routing", () => {
  it.each(["P2P", "O2C", "SupplyChain"] as const)(
    "routes a signed %s message to its handler only",
    async (module) => {
      const { bus, handlers, buildTx, signed, flush } = setup();
      const tx = buildTx(module);
      receive(signed(tx), { bus, hubDid: TO_DID });
      await flush();

      for (const name of ["P2P", "O2C", "SupplyChain"] as const) {
        expect(handlers[name]).toHaveBeenCalledTimes(name === module ? 1 : 0);
      }
      expect(handlers[module]).toHaveBeenCalledWith(
        expect.objectContaining({
          transactionId: tx.transactionId,
          fromHub: tx.fromHub,
          module,
          payload: { sample: module },
        })
      );
    }
  );

  it("never reaches a handler when the signature is invalid", async () => {
    const { bus, handlers, onError, buildTx, flush } = setup();
    const tx = buildTx("P2P");
    const badEnvelope = {
      payload: JSON.stringify(tx),
      signedBy: tx.signedBy,
      signature: "0".repeat(128),
      timestamp: new Date().toISOString(),
      nonce: "aabbccddeeff00112233445566778899",
    };
    expect(() =>
      receive({ ...tx, _envelope: JSON.stringify(badEnvelope) }, { bus, hubDid: TO_DID })
    ).toThrow();
    await flush();

    expect(handlers.P2P).not.toHaveBeenCalled();
    expect(handlers.O2C).not.toHaveBeenCalled();
    expect(handlers.SupplyChain).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("never reaches a handler when the message is unsigned", async () => {
    const { bus, handlers, buildTx, flush } = setup();
    expect(() => receive(buildTx("O2C"), { bus, hubDid: TO_DID })).toThrow();
    await flush();
    expect(handlers.O2C).not.toHaveBeenCalled();
  });

  it("reports a module with no handler through onError", async () => {
    const { bus, handlers, onError, buildTx, signed, flush } = setup();
    receive(signed(buildTx("BOM")), { bus, hubDid: TO_DID });
    await flush();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(UnroutableB2BMessage);
    expect(handlers.P2P).not.toHaveBeenCalled();
  });

  it("reports a failing handler through onError and keeps routing", async () => {
    const { bus, handlers, onError, buildTx, signed, flush } = setup();
    handlers.P2P.mockRejectedValueOnce(new Error("boom"));
    receive(signed(buildTx("P2P")), { bus, hubDid: TO_DID });
    receive(signed(buildTx("O2C")), { bus, hubDid: TO_DID });
    await flush();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(handlers.O2C).toHaveBeenCalledTimes(1);
  });

  it("stops routing after unsubscribe", async () => {
    const bus = createEventBus();
    const handler = vi.fn();
    const stop = startB2BRouter(bus, { P2P: handler });
    stop();
    bus.emit("B2BMessageReceived", {
      transactionId: randomUUID(),
      fromHub: TO_DID,
      vertical: "Farm",
      module: "P2P",
      payload: {},
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(handler).not.toHaveBeenCalled();
  });

  it("routeB2BMessage rejects an unknown module", async () => {
    await expect(
      routeB2BMessage(
        { transactionId: "x", fromHub: TO_DID, vertical: "Farm", module: "Nope", payload: {} },
        {}
      )
    ).rejects.toBeInstanceOf(UnroutableB2BMessage);
  });
});
