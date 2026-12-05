// The Hub's public listings: an Eatery's guest menu, any other Hub's public catalogue.
import { get } from "svelte/store";
import { menuEnabled } from "@sapps/erp-domain/verticals";
import { listMenuItems } from "$lib/services/domainApi.js";
import { currentVertical } from "$stores/hub.js";

export async function load({ depends }: { depends: (key: string) => void }) {
  depends("app:menu");
  const eatery = menuEnabled(get(currentVertical));
  return {
    title: eatery ? "Guest menu" : "Catalogue",
    help: eatery
      ? "Guests see these items, with these prices, when they order online."
      : "Anyone can find these items, with these prices, in your public catalogue.",
    result: await listMenuItems(),
  };
}
