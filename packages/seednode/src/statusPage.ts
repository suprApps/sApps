/**
 * The "Is my Seednode working?" page: plain words for a business owner, no jargon, no secret.
 * `diagnose` turns the health report into one verdict (green, amber or red) with a reason and the steps that fix it.
 * `renderStatusPage` turns that into one HTML page: no external font, script or picture, refreshes itself every 5 s.
 * The same page is served at http://127.0.0.1:4199/ and written to status.html next to health.json (for when the port is busy).
 *
 * Words that must never appear in the page (test: statusPage.test.ts): DID, relay, tunnel, multiaddr, peer, libp2p, JSON.
 */
import type { HealthReport } from "./health.js";

export type Verdict = {
  /** green = working, amber = starting or busy (it fixes itself), red = needs help. */
  color: "green" | "amber" | "red";
  /** Big headline. */
  title: string;
  /** One or two short sentences: what is wrong. */
  reason: string;
  /** Plain steps, one fix per case. Empty when green. */
  steps: string[];
  /** Which fault this is (for tests and the file reader). */
  case: "working" | "starting" | "busy" | "no_internet" | "address_down" | "port_busy" | "status_port_busy" | "bad_passphrase" | "bad_settings" | "cannot_start" | "stopped";
};

export const STATUS_PAGE_PORT = 4199;
/** The status file is older than this many seconds: the Seednode is not running any more. */
export const STALE_AFTER_SECONDS = 30;

const RESTART = "Restart this computer.";
const REPAIR = "If it is still red, run the sApps Seednode setup file again. Your settings and your code stay the same.";

const hhmm = (iso: string | null): string | null => {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
};

export function diagnose(r: HealthReport): Verdict {
  if (r.problem === "bad_passphrase") {
    return { color: "red", case: "bad_passphrase", title: "Your Seednode needs help", reason: "Your Seednode could not open its secret key. The passphrase it has saved is not the right one.",
      steps: ["Run the sApps Seednode setup file again.", "When it asks, type your passphrase again. Use the one you chose when you first set up this Seednode.", "Wait a minute. This page turns green when it works."] };
  }
  if (r.problem === "port_busy") {
    return { color: "red", case: "port_busy", title: "Your Seednode needs help", reason: "Another program on this computer is using the number your Seednode needs.",
      steps: [RESTART, "If it is still red, close programs you do not need, then restart again.", "Still red? Run the sApps Seednode setup file again."] };
  }
  if (r.problem === "bad_settings") {
    return { color: "red", case: "bad_settings", title: "Your Seednode needs help", reason: "The settings of your Seednode have a value that is not allowed. The safety limits stay on.",
      steps: ["Open Start > Settings > Apps, and remove sApps Seednode. When it asks, keep your Seednode key.", "Run the sApps Seednode setup file again."] };
  }
  if (r.problem === "other") {
    return { color: "red", case: "cannot_start", title: "Your Seednode needs help", reason: "Your Seednode could not start.",
      steps: [RESTART, REPAIR] };
  }
  if (r.overall === "stopped") {
    return { color: "red", case: "stopped", title: "Your Seednode needs help", reason: "Your Seednode is stopped.",
      steps: [RESTART, "If it is still red, open Start > Services, find sApps Seednode and choose Start.", REPAIR] };
  }
  if (r.healthPortBusy) {
    return { color: "red", case: "status_port_busy", title: "Your Seednode needs help",
      reason: `Another program is using the number ${STATUS_PAGE_PORT}, so this check cannot work as it should.`,
      steps: [RESTART, "If it is still red, close programs you do not need, then restart again."] };
  }
  const t = r.tunnel;
  if (!t && r.ownAddress) {
    return { color: "green", case: "working", title: "Your Seednode is working", reason: "Your Seednode is running. Others reach it at the address you gave. Keep the program that gives you that address running.", steps: [] };
  }
  if (!t || t.state === "up") {
    return { color: "green", case: "working", title: "Your Seednode is working", reason: "Your Hubs and devices can reach it right now. You do not need to do anything.", steps: [] };
  }
  if (t.reason === "rate_limited") {
    const at = hhmm(t.nextAttemptAt);
    return { color: "amber", case: "busy", title: "Your Seednode is waiting",
      reason: `The internet service that gives your Seednode its public address is busy.${at ? ` It will try again by itself at ${at}.` : " It will try again by itself in a few minutes."}`,
      steps: ["You do not need to do anything. Keep this computer on."] };
  }
  if (t.state === "starting") {
    return { color: "amber", case: "starting", title: "Your Seednode is starting", reason: "It is getting ready. This takes up to a minute.", steps: ["Wait a minute. This page updates by itself."] };
  }
  if (r.internet === false || t.reason === "no_internet") {
    return { color: "red", case: "no_internet", title: "Your Seednode needs help", reason: "This computer cannot reach the internet.",
      steps: ["Check that Wi-Fi is on, or that the network cable is plugged in.", "Open a web page in your browser to test it.", "When the internet is back, this page turns green by itself."] };
  }
  return { color: "red", case: "address_down", title: "Your Seednode needs help", reason: "Your Seednode has no public address right now, so nobody outside can reach it.",
    steps: [RESTART, "Wait two minutes. This page updates by itself.", REPAIR] };
}

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const COLORS = { green: "#1b7f3b", amber: "#b26a00", red: "#b3261e" } as const;

export function renderStatusPage(r: HealthReport, opts: { refreshSeconds?: number } = {}): string {
  const v = diagnose(r);
  const refresh = opts.refreshSeconds ?? 5;
  const code = r.joinCode ? esc(r.joinCode) : null;
  const steps = v.steps.length ? `<ol>${v.steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>` : "";
  const checked = new Date(r.updatedAt);
  const checkedAt = Number.isNaN(checked.getTime()) ? "" : checked.toLocaleTimeString();
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="${refresh}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(v.title)}</title>
<style>
body{margin:0;font-family:Segoe UI,Arial,sans-serif;background:#f4f5f7;color:#1c1c1c}
main{max-width:640px;margin:0 auto;padding:24px}
.banner{background:${COLORS[v.color]};color:#fff;border-radius:12px;padding:28px 24px}
.banner h1{margin:0 0 8px;font-size:32px}
.banner p{margin:0;font-size:20px}
.card{background:#fff;border-radius:12px;padding:20px 24px;margin-top:16px;font-size:18px}
.card h2{margin:0 0 8px;font-size:20px}
ol{margin:8px 0 0;padding-left:24px} li{margin:6px 0}
.code{font-family:Consolas,monospace;font-size:20px;word-break:break-all;background:#eef0f3;padding:10px;border-radius:8px}
button{font-size:18px;padding:10px 20px;margin-top:10px;border:0;border-radius:8px;background:#1b4f9c;color:#fff;cursor:pointer}
small{color:#555}
</style></head><body><main>
<div class="banner" id="banner" data-color="${v.color}"><h1>${esc(v.title)}</h1><p>${esc(v.reason)}</p></div>
${steps ? `<div class="card"><h2>What to do</h2>${steps}</div>` : ""}
<div class="card"><h2>Your Seednode</h2>
<p>Name: <b>${esc(r.name || "")}</b></p>
<p>Safety limits: <b>on</b></p>
${code ? `<p>Your connection code. Give it to the people who set up your Hub:</p><div class="code" id="code">${code}</div><button type="button" id="copy">Copy</button>` : "<p>Your connection code shows here when your Seednode is ready.</p>"}
</div>
<p><small>Checked at ${esc(checkedAt)}. This page updates by itself every ${refresh} seconds.</small></p>
</main>
<script>
(function(){
var b=document.getElementById("copy"),c=document.getElementById("code");
if(b&&c)b.onclick=function(){var t=c.textContent;function done(){b.textContent="Copied";}
if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(t).then(done,fallback);}else{fallback();}
function fallback(){var a=document.createElement("textarea");a.value=t;document.body.appendChild(a);a.select();try{document.execCommand("copy");done();}catch(e){b.textContent="Select the code and press Ctrl+C";}document.body.removeChild(a);}};
var age=(Date.now()-Date.parse(${JSON.stringify(r.updatedAt)}))/1000;
if(age>${STALE_AFTER_SECONDS}){var n=document.getElementById("banner");n.style.background="${COLORS.red}";
n.innerHTML="<h1>Your Seednode needs help</h1><p>This page has not been updated for a while. Your Seednode may be stopped.</p><p>Restart this computer. If it is still red, run the sApps Seednode setup file again.</p>";}
})();
</script></body></html>
`;
}
