// Supply-chain routes exist only for a vertical whose rule pack enables it. Others get a 403 page.
import { requireModule } from "$lib/moduleGate.js";

export async function load({ parent }: { parent: () => Promise<{ connected: boolean }> }): Promise<{ connected: boolean }> {
  const { connected } = await parent();
  requireModule(connected, "SupplyChain", "Supply chain");
  return { connected };
}
