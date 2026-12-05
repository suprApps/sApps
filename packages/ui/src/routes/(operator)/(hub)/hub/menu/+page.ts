// The guest menu (Eatery only). Other verticals get a 403 page.
import { error } from "@sveltejs/kit";
import { get } from "svelte/store";
import { menuEnabled } from "@sapps/erp-domain/verticals";
import { listMenuItems } from "$lib/services/domainApi.js";
import { currentVertical } from "$stores/hub.js";

export async function load({ parent, depends }: { parent: () => Promise<{ connected: boolean }>; depends: (key: string) => void }) {
  const { connected } = await parent();
  if (connected && !menuEnabled(get(currentVertical))) error(403, "The guest menu is for Eatery Hubs");
  depends("app:menu");
  return { result: await listMenuItems() };
}
