import { cleanSearch, getPublicCatalogue } from "$lib/consumer/publicApi.js";

export async function load({ params, url }: { params: { hubId: string }; url: URL }) {
  const search = cleanSearch({ q: url.searchParams.get("q") ?? "", category: url.searchParams.get("category") ?? "" });
  return { hubId: params.hubId, search, catalogue: await getPublicCatalogue(params.hubId, search) };
}
