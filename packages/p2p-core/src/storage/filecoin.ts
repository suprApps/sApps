/**
 * Filecoin pin service: TASK-P2P-022, REQ-P2P-032.
 *
 * This is a stub. `pin` records the intent and returns `PinPending`; nothing leaves the machine and no
 * deal is made. The real service replaces it behind the same interface via `createFilecoinPinService`.
 *
 * One rule holds for the stub and for any real service: a pin puts the content on storage providers
 * anyone can read, so only PUBLIC blocks may be pinned. SHARED_B2B and PRIVATE blocks are refused
 * (see blockPolicy.ts). The check lives here, in the factory's wrapper, so a real implementation
 * cannot skip it.
 */
import type { CID } from "multiformats/cid";
import { getClassification, type ClassifiedStore } from "./blockPolicy.js";

export type PinStatus = "PinPending";
export type PinResult = { status: PinStatus; cid: string };

export interface FilecoinPinService {
  pin(cid: CID): Promise<PinResult>;
}

export class PinNotPermitted extends Error {
  constructor(cid: string, reason: string) {
    super(`PinNotPermitted: ${cid}: ${reason}`);
    this.name = "PinNotPermitted";
  }
}

export type FilecoinPinConfig = {
  /** Where blocks and their classes live. */
  store: ClassifiedStore;
  /** Where the intent is logged. Defaults to nothing, so a library never writes to the console on its own. */
  log?: (message: string, fields: { cid: string }) => void;
  /**
   * The real pinning backend. Without it the stub answers `PinPending`.
   * It is only called for blocks that passed the visibility check.
   */
  backend?: FilecoinPinService;
};

export function createFilecoinPinService(config: FilecoinPinConfig): FilecoinPinService {
  const { store, log, backend } = config;
  return {
    async pin(cid: CID): Promise<PinResult> {
      const id = cid.toString();
      const { class: cls } = getClassification(store, cid);
      if (cls !== "PUBLIC") throw new PinNotPermitted(id, `${cls} blocks are never pinned to Filecoin`);
      if (!(await store.helia.blockstore.has(cid))) throw new PinNotPermitted(id, "block is not stored on this Hub");

      log?.("filecoin pin requested", { cid: id });
      return backend ? backend.pin(cid) : { status: "PinPending", cid: id };
    },
  };
}
