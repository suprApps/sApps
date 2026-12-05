// The Hub's public listings: an Eatery's guest menu, any other Hub's public catalogue. The title
// follows the vertical store in the page, because on a fresh load the layout sets it after this runs.
import { listMenuItems } from "$lib/services/domainApi.js";

export async function load({ depends }: { depends: (key: string) => void }) {
  depends("app:menu");
  return { result: await listMenuItems() };
}
