// End-to-end test hook. Only in a build made with `vite build --mode e2e`: Playwright sets the stores
// through `window.__sapps`. A normal build never calls this, so nothing is exposed.
import { currentVertical, hubName, hubStatus, networkMode, queuedCount } from "./stores/hub.js";
import { agentChat } from "./stores/agent.js";
import { offlineQueue } from "./services/offlineQueue.js";

export function installTestHooks(): void {
  (globalThis as unknown as { __sapps: unknown }).__sapps = {
    currentVertical, hubName, hubStatus, networkMode, queuedCount, agentChat, offlineQueue: offlineQueue(),
  };
}
