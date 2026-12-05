// The Hub runs locally: a single-page app, rendered in the browser only (no SSR, no prerender).
// Shared by both sides; the Hub is plugged in by (operator)/+layout.ts, never here.
export const ssr = false;
export const prerender = false;
