/**
 * The Hub state handed to assembleAgentContext when the Hub chats with its agent.
 *
 * Read through domain functions only (no SQL here):
 *   - name and vertical: the tenancy Hub record;
 *   - inventory: erp-domain listInventoryLevels (public inventory fields);
 *   - orders: erp-domain listOrdersForCustomer for this user (their own, no drafts), tagged with the
 *     user's id so assembleAgentContext keeps them.
 * There is no product catalogue in the ERP yet, so none is passed.
 *
 * assembleAgentContext still filters all of it: this only gathers.
 */
import type { HubDb } from "@sapps/hub-tenancy/db";
import { getHubPublicProfile } from "@sapps/hub-tenancy";
import type { ErpDb } from "@sapps/erp-domain/db";
import { listInventoryLevels, listOrdersForCustomer } from "@sapps/erp-domain";

export function buildAgentHubState(deps: { tenancyDb: HubDb; erpDb: ErpDb; hubId: string }, userDid: string): Record<string, unknown> {
  const profile = getHubPublicProfile(deps.tenancyDb, deps.hubId);
  return {
    hubName: profile?.name,
    vertical: profile?.vertical,
    inventory: listInventoryLevels(deps.erpDb),
    orders: listOrdersForCustomer(deps.erpDb, { did: userDid }, 50).map((o) => ({ ...o, userId: userDid })),
  };
}
