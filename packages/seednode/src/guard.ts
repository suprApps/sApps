/**
 * Start guard for the installed service. When the Seednode cannot start (wrong passphrase, port taken, bad settings), the service
 * must not just die: it stays up in a small "problem" mode that writes health.json and the status page (and serves it when it can),
 * so the "Is my Seednode working?" check shows red with the fix. Port-taken and unknown problems are retried every `retryMs`.
 * Nothing from the error text goes to the report or the log except the short problem word.
 */
import { buildReport, startHealth, type HealthServer, type StartupProblem } from "./health.js";
import { SeednodeBadPassphrase } from "./seednode.js";

export function classifyStartupError(e: unknown): StartupProblem {
  if (e instanceof SeednodeBadPassphrase) return "bad_passphrase";
  const err = e as { name?: string; code?: string; message?: string } | null;
  const msg = String(err?.message ?? "");
  if (err?.code === "EADDRINUSE" || /EADDRINUSE|address already in use/i.test(msg)) return "port_busy";
  if (err?.name === "InvalidSeednodeConfig" || /^Invalid(NodeLimits|RelayLimits|SeatLimits|P2PConfig)/.test(err?.name ?? "") || /^Invalid\w*(Limits|Config)/.test(msg)) return "bad_settings";
  return "other";
}

export type Stoppable = { stop(): Promise<void> };

export async function runGuarded<T extends Stoppable>(o: {
  start: () => Promise<T>;
  version: string;
  /** Read when a problem is shown: the settings may have been read by then. */
  target: () => { name: string; port: number; statusFile: string };
  /** Wait before trying again after a retryable problem. Default 30 s. */
  retryMs?: number;
  /** A problem that was fixed outside (a retry worked) calls this with the running Seednode. */
  onStarted?: (seed: T) => void;
  log?: (line: string) => void;
  now?: () => Date;
}): Promise<{ problem: StartupProblem | null; seed: T | null; stop(): Promise<void> }> {
  const now = o.now ?? (() => new Date());
  let seed: T | null = null;
  let problem: StartupProblem | null = null;
  let degraded: HealthServer | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;

  const attempt = async (): Promise<void> => {
    if (closed) return;
    try {
      seed = await o.start();
      problem = null;
      o.onStarted?.(seed);
    } catch (e) {
      problem = classifyStartupError(e);
      o.log?.(`The Seednode could not start (${problem}).`);
      if (closed) return;
      const p = problem;
      const tg = o.target();
      degraded = await startHealth({ port: tg.port, statusFile: tg.statusFile, report: () => buildReport({ did: "", version: o.version, addr: null, tunnel: null, name: tg.name, problem: p, healthPortBusy: Boolean(degraded?.listenError) }, now()) });
      if (p === "port_busy" || p === "other") {
        timer = setTimeout(() => {
          void (async () => {
            const d = degraded;
            degraded = null;
            await d?.stop();
            await attempt();
          })();
        }, o.retryMs ?? 30_000);
      }
    }
  };
  await attempt();
  return {
    get problem() { return problem; },
    get seed() { return seed; },
    async stop() {
      closed = true;
      if (timer) clearTimeout(timer);
      await degraded?.stop();
      await seed?.stop();
    },
  };
}
