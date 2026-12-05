// Operator side (the Hub's own UI: /hub, /onboarding, /closed). Plugs the Hub in once, from the
// #token in the URL. Consumer routes are outside this group and never load any of it.
import { connectHub } from "$lib/services/hubApi.js";

let connected: boolean | null = null;

/** Runs before every operator page's load. */
export function load(): { hubConnected: boolean } {
  connected ??= connectHub({
    location: window.location,
    storage: window.sessionStorage,
    replaceUrl: (url) => history.replaceState(history.state, "", url),
  });
  return { hubConnected: connected };
}
