import { getPublicMenu } from "$lib/consumer/publicApi.js";

// The menu call gives the restaurant's name and whether it is open to guests at all.
export async function load({ params }: { params: { hubId: string } }) {
  return { hubId: params.hubId, menu: await getPublicMenu(params.hubId) };
}
