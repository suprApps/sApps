// Sales routes exist only for a vertical whose rule pack enables O2C (today: all six). Others get a 403 page.
import { get } from "svelte/store";
import { requireModule } from "$lib/moduleGate.js";
import { salesLayout, type SalesLayout } from "$lib/o2cView.js";
import { currentVertical } from "$stores/hub.js";

export async function load({ parent }: { parent: () => Promise<{ connected: boolean }> }): Promise<{ connected: boolean; layout: SalesLayout }> {
  const { connected } = await parent();
  requireModule(connected, "O2C", "Sales");
  return { connected, layout: salesLayout(get(currentVertical)) };
}
