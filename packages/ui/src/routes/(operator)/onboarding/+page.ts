// A draft Hub's setup. An active Hub goes to its home; terminated to the closed page.
import { redirect } from "@sveltejs/kit";
import { getOnboarding, loadHubSnapshot } from "$lib/services/tenancyApi.js";
import { currentVertical, hubName, hubStatus } from "$stores/hub.js";

export async function load() {
  const snapshot = await loadHubSnapshot();
  if (snapshot) {
    hubName.set(snapshot.name);
    currentVertical.set(snapshot.vertical);
    hubStatus.set(snapshot.status);
    if (snapshot.status === "terminated") redirect(307, "/closed");
    if (snapshot.status !== "draft") redirect(307, "/hub");
  }
  return { name: snapshot?.name ?? null, result: await getOnboarding() };
}
