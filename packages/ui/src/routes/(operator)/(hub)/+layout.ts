// Seeds the hub stores from the Tenancy API and sends draft / terminated Hubs elsewhere.
import { redirect } from "@sveltejs/kit";
import { loadHubSnapshot } from "$lib/services/tenancyApi.js";
import { currentVertical, hubName, hubStatus, networkMode } from "$stores/hub.js";
import { routeForStatus } from "$lib/nav.js";

export async function load(): Promise<{ connected: boolean }> {
  const snapshot = await loadHubSnapshot();
  if (!snapshot) return { connected: false };
  hubName.set(snapshot.name);
  currentVertical.set(snapshot.vertical);
  hubStatus.set(snapshot.status);
  if (snapshot.networkMode) networkMode.set(snapshot.networkMode);
  const elsewhere = routeForStatus(snapshot.status);
  if (elsewhere) redirect(307, elsewhere);
  return { connected: true };
}
