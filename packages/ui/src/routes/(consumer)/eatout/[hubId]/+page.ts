import { getPublicMenu } from "$lib/consumer/publicApi.js";

export async function load({ params }: { params: { hubId: string } }) {
  return { hubId: params.hubId, menu: await getPublicMenu(params.hubId) };
}
