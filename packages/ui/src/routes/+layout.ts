// The Hub runs locally: a single-page app, rendered in the browser only (no SSR, no prerender).
import { connectHub } from "$lib/services/hubApi.js";

export const ssr = false;
export const prerender = false;

let connected: boolean | null = null;

/** Runs before every page's load: plugs the Hub in once, from the #token in the URL. */
export function load(): { hubConnected: boolean } {
  connected ??= connectHub({
    location: window.location,
    storage: window.sessionStorage,
    replaceUrl: (url) => history.replaceState(history.state, "", url),
  });
  return { hubConnected: connected };
}
