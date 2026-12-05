// BOM routes exist only for a vertical whose rule pack enables BOM. Others get a 403 page.
import { requireModule } from "$lib/moduleGate.js";

export async function load({ parent }: { parent: () => Promise<{ connected: boolean }> }): Promise<{ connected: boolean }> {
  const { connected } = await parent();
  requireModule(connected, "BOM", "Bills of materials");
  return { connected };
}
