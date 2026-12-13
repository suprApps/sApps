// Browser page script for the real-network run. Bundled by realnetPageServer.ts; imports only the browser entry.
// Prefill: ?seed=<seednode addr>&hub=<hub did>   TURN token: #t=<token> (from the console of `realnet.ts page`)
//          &webrtcMs=N  WebRTC stage timeout, 1000..120000 ms (default 30000; libp2p's own 6 s per-address cap is raised to match).
//          &debug=1 logs every ICE candidate (type, protocol, address kind) and state change.
//          &local=1 lets the page dial private addresses (local smoke test only).
import { hooks, peers } from "./realnetPcTap.js"; // first: it must wrap RTCPeerConnection before libp2p loads
import { createBrowserNode, generateKeyPair, keyPairSigner, publicKeyToDID } from "../src/browser.js";
import { watchPeerConnection } from "./realnetIce.js";
import { runClientFlow, type Report } from "./realnetFlow.js";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
const webrtcMs = Math.min(120_000, Math.max(1_000, Number(params.get("webrtcMs")) || 30_000));
const token = new URLSearchParams(location.hash.slice(1)).get("t") ?? "";

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));

// The client key lives in this browser's localStorage, so its DID stays the same between runs.
function clientKey() {
  const stored = localStorage.getItem("sapps-realnet-key");
  if (stored && /^[0-9a-f]{128}$/.test(stored)) return keyPairSigner({ privateKey: unhex(stored.slice(0, 64)), publicKey: unhex(stored.slice(64)) });
  const kp = generateKeyPair();
  localStorage.setItem("sapps-realnet-key", hex(kp.privateKey) + hex(kp.publicKey));
  return keyPairSigner(kp);
}

async function candidateType(): Promise<string | null> {
  for (const pc of [...peers].reverse()) {
    if (pc.connectionState !== "connected") continue;
    const stats = await pc.getStats();
    const pairType = (pair: { localCandidateId?: string; remoteCandidateId?: string } | undefined) =>
      pair ? `${stats.get(pair.localCandidateId ?? "")?.candidateType ?? "?"}/${stats.get(pair.remoteCandidateId ?? "")?.candidateType ?? "?"}` : null;
    for (const s of stats.values()) {
      if (s.type === "transport" && s.selectedCandidatePairId) {
        const t = pairType(stats.get(s.selectedCandidatePairId));
        if (t) return t;
      }
    }
    for (const s of stats.values()) {
      if (s.type === "candidate-pair" && s.state === "succeeded" && (s.nominated || s.selected)) {
        return `${stats.get(s.localCandidateId)?.candidateType ?? "?"}/${stats.get(s.remoteCandidateId)?.candidateType ?? "?"}`;
      }
    }
  }
  return null;
}

const signer = clientKey();
$("did").textContent = publicKeyToDID(signer.publicKey);
$<HTMLInputElement>("seed").value = params.get("seed") ?? "";
$<HTMLInputElement>("hub").value = params.get("hub") ?? "";

$("run").addEventListener("click", async () => {
  const button = $<HTMLButtonElement>("run");
  button.disabled = true;
  $("out").textContent = "";
  $("verdict").textContent = "running...";
  const t0 = Date.now();
  const report: Report = (stage, data = {}) => {
    $("out").textContent += `${JSON.stringify({ stage, t: Date.now() - t0, ...data })}\n`;
  };
  const relayOnly = $<HTMLInputElement>("relay").checked;
  if (params.get("debug") === "1") hooks.onPeer = (pc) => watchPeerConnection(pc, report, "page", t0);
  let pass = false;
  let node: Awaited<ReturnType<typeof createBrowserNode>> | null = null;
  try {
    report("start", { agent: navigator.userAgent, relayOnly, turn: $<HTMLInputElement>("turn").checked, page: location.origin });
    let iceServers: { urls: string | string[]; username?: string; credential?: string }[] = [];
    if ($<HTMLInputElement>("turn").checked) {
      const r = await fetch("/ice", { headers: { "x-realnet-token": token } });
      if (!r.ok) throw new Error(`TURN credentials: HTTP ${r.status} (open the page with the #t=<token> from the console)`);
      iceServers = ((await r.json()) as { iceServers: typeof iceServers }).iceServers;
      report("turn_credentials", { ok: true, servers: iceServers.length });
    }
    node = await createBrowserNode({ identity: signer, iceServers, dialTimeoutMs: webrtcMs, ...(relayOnly ? { iceTransportPolicy: "relay" as const } : {}), ...(params.get("local") === "1" ? { allowInsecureLocal: true } : {}) });
    pass = await runClientFlow({
      node, signer, seedAddr: $<HTMLInputElement>("seed").value.trim(), hubDid: $<HTMLInputElement>("hub").value.trim(),
      relayOnly, requireWebrtc: relayOnly, seedTimeoutMs: 20_000, signInTimeoutMs: 20_000, webrtcTimeoutMs: webrtcMs, report, candidateType,
    });
  } catch (error) {
    report("error", { error: error instanceof Error ? error.message : String(error) });
  } finally {
    await Promise.resolve(node?.stop()).catch(() => {});
  }
  report("final", { pass, totalMs: Date.now() - t0 });
  $("verdict").textContent = pass ? "PASS" : "FAIL";
  button.disabled = false;
});
