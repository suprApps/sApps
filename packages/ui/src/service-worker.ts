/// <reference types="@sveltejs/kit" />
/// <reference no-default-lib="true"/>
/// <reference lib="esnext" />
/// <reference lib="webworker" />
// TASK-UI-002: the offline shell.
//
//   - On install: precache the app (every built file, every static file, and the SPA shell page
//     served at "/", the static adapter's index.html fallback). One cache per build version.
//   - Page loads: network first, falling back to the cached shell, so the app opens offline.
//   - App files: from the cache (they are versioned by the build).
//   - /api/: network first, then the last cached answer; only successful GETs are cached.
//   - Anything else (other origins, non-GET): not touched.
//   - On activate: delete caches of older versions.
import { immutable as build, assets as files } from "$app/manifest";
import { version } from "$app/env";

const sw = self as unknown as ServiceWorkerGlobalScope;
// The SPA shell page (the static adapter's index.html fallback), as served at the root.
const SHELL = "/";
const APP_CACHE = `sapps-app-${version}`;
const API_CACHE = "sapps-api";
// $app/manifest lists files as { path } relative to the app root; the app is served at "/".
const toUrl = (entry: { path: string }) => `/${entry.path.replace(/^\/+/, "")}`;
const PRECACHE = [SHELL, ...build.map(toUrl), ...files.map(toUrl)];
const API_TIMEOUT_MS = 3_000;

sw.addEventListener("install", (event) => {
  event.waitUntil(caches.open(APP_CACHE).then((cache) => cache.addAll(PRECACHE)).then(() => sw.skipWaiting()));
});

sw.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("sapps-app-") && k !== APP_CACHE).map((k) => caches.delete(k))))
      .then(() => sw.clients.claim())
  );
});

async function networkFirst(request: Request, cacheName: string, fallback?: string): Promise<Response> {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetchWithTimeout(request, API_TIMEOUT_MS);
    if (response.ok && request.method === "GET" && cacheName === API_CACHE) await cache.put(request, response.clone());
    return response;
  } catch {
    const cached = (await cache.match(request)) ?? (fallback ? await caches.match(fallback) : undefined);
    if (cached) return cached;
    return new Response("Offline", { status: 503, headers: { "content-type": "text/plain" } });
  }
}

function fetchWithTimeout(request: Request, ms: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return fetch(request, { signal: controller.signal }).finally(() => clearTimeout(timer));
}

sw.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== sw.location.origin) return;

  if (url.pathname.startsWith("/api/")) {
    event.respondWith(networkFirst(request, API_CACHE));
  } else if (request.mode === "navigate") {
    event.respondWith(networkFirst(request, APP_CACHE, SHELL));
  } else if (PRECACHE.includes(url.pathname)) {
    event.respondWith(caches.match(url.pathname).then((hit) => hit ?? fetch(request)));
  }
});
