// P2I routes exist only for a vertical whose rule pack enables P2I. Others get a 403 page.
import { error } from "@sveltejs/kit";
import { get } from "svelte/store";
import { isModuleEnabled } from "@sapps/erp-domain/verticals";
import { currentVertical } from "$stores/hub.js";

export async function load({ parent }: { parent: () => Promise<{ connected: boolean }> }): Promise<{ connected: boolean }> {
  const { connected } = await parent();
  if (connected && !isModuleEnabled(get(currentVertical), "P2I")) error(403, "Plan to inventory is not available for this kind of Hub");
  return { connected };
}
