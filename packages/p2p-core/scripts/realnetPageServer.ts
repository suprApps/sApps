// Serves the browser test page on 127.0.0.1 (Cloudflare Tunnel puts https in front of it).
//   GET /            the page
//   GET /client.js   the page script, bundled for the browser from realnetPage.ts
//   GET /ice         fresh Cloudflare TURN credentials, only with the start-up token in the `x-realnet-token` header.
// The token is random per start and printed on the console. The page reads it from the URL fragment (#t=...), which a
// browser never sends to a server, so the tunnel and its logs never see it.
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fetchCloudflareIceServers, type IceServer, type TurnCredentialsError } from "../src/network/turn.js";

const PAGE_HTML = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>sApps real-network test</title>
<style>body{font:14px system-ui;margin:1rem;max-width:56rem}input[type=text]{width:100%;font:12px monospace}pre{background:#111;color:#ddd;padding:.5rem;white-space:pre-wrap;word-break:break-all}button{font-size:1rem;padding:.4rem 1rem}</style>
<h3>sApps real-network test</h3>
<p>Your client DID (add it to the Hub's <code>clientAllow</code>): <code id="did">...</code></p>
<label>Seednode address<input type="text" id="seed" placeholder="/dns4/seed.daup.co.za/tcp/443/tls/ws/p2p/12D3Koo..."></label>
<label>Hub DID<input type="text" id="hub" placeholder="did:key:z6Mk..."></label>
<p><label><input type="checkbox" id="turn" checked> use Cloudflare TURN</label>
<label><input type="checkbox" id="relay"> relay-only (force TURN)</label></p>
<p><button id="run">Run</button> <span id="verdict"></span></p>
<pre id="out"></pre>
<script type="module" src="/client.js"></script>`;

export type PageServer = { url: string; token: string; port: number; close(): Promise<void> };

export type PageServerOptions = {
  port: number;
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;
  /** Fixed token, for tests. Default: 24 random bytes. */
  token?: string;
};

const safeEqual = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function startPageServer(opts: PageServerOptions): Promise<PageServer> {
  const token = opts.token ?? randomBytes(24).toString("base64url");
  const built = await build({
    entryPoints: [fileURLToPath(new URL("./realnetPage.ts", import.meta.url))],
    bundle: true, write: false, platform: "browser", format: "esm", logLevel: "silent",
    alias: { "@sapps/shared-schemas": fileURLToPath(new URL("../../shared-schemas/src/index.ts", import.meta.url)) },
  });
  const js = built.outputFiles[0]!.text;

  const server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0];
    const send = (code: number, type: string, body: string) => res.writeHead(code, { "content-type": type, "cache-control": "no-store" }).end(body);
    if (req.method !== "GET") return send(405, "text/plain", "method not allowed");
    if (path === "/") return send(200, "text/html; charset=utf-8", PAGE_HTML);
    if (path === "/client.js") return send(200, "text/javascript", js);
    if (path === "/ice") {
      const given = req.headers["x-realnet-token"];
      if (typeof given !== "string" || !safeEqual(given, token)) return send(401, "text/plain", "unauthorized");
      fetchCloudflareIceServers(opts.env, { ...(opts.fetch ? { fetch: opts.fetch } : {}) }).then(
        (iceServers: IceServer[]) => send(200, "application/json", JSON.stringify({ iceServers })),
        (error: TurnCredentialsError) => send(502, "application/json", JSON.stringify({ error: error.message })),
      );
      return;
    }
    return send(404, "text/plain", "not found");
  });
  await new Promise<void>((ok, no) => {
    server.once("error", no);
    server.listen(opts.port, "127.0.0.1", ok); // loopback only: the tunnel connects from this machine
  });
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}/`, token, port, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}
