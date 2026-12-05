import { redirect } from "@sveltejs/kit";

export function load(): never {
  redirect(307, "/hub/p2i/plans");
}
