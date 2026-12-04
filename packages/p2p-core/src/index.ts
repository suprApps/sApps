// @sapps/p2p-core — public surface
// TASK-P2P-001: scaffold only. Implementations added per wave.

export * from "./identity/index.js";
export * from "./network/index.js";
export * from "./messaging/index.js";
export * from "./storage/index.js";
export * from "./config.js";
// TASK-P2P-040: the factory that assembles all of the above. The named exports stay for code that
// needs one part on its own (tests, tools); a Hub should use createP2PCore.
export * from "./core.js";
