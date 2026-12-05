// P2I routes exist only for a vertical whose rule pack enables P2I. Others get a 403 page.
import { requireModule } from "$lib/moduleGate.js";

export async function load({ parent }: { parent: () => Promise<{ connected: boolean }> }): Promise<{ connected: boolean }> {
  const { connected } = await parent();
  requireModule(connected, "P2I", "Plan to inventory");
  return { connected };
}
