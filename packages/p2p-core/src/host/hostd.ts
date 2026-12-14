/**
 * `sapps-hostd`: a small always-on libp2p node that lets a signed controller start / stop / restart the services
 * on ONE host. It is not the Hub and not the Seednode, so restarting them never stops it.
 *
 *   controller --signed command--> Seednode relay --> hostd --(sc.exe / systemctl, fixed args)--> hub, seednode
 *
 * It has its own did:key, its own allowlist (`controlAllow`) and a fixed service list. It answers
 * `ControlDone` first and runs the change a moment later (see `detached`), because a restart of the Seednode or
 * the Hub can cut the link the answer travels on. Every request, accepted or refused, is one JSON line in `auditFile`.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { P2PCoreConfigSchema, type P2PCoreConfig } from "../config.js";
import { createEventBus } from "../messaging/bus.js";
import type { Signer } from "../identity/did.js";
import { publicKeyToDID } from "../identity/did.js";
import { registerControlHandler, type AuditRow, type AuditSink, type LifecycleExecutor } from "../network/control.js";
import { createNode, startNode, stopNode, type HubNode } from "../network/node.js";
import { startKeepalive, type PingService } from "../network/keepalive.js";
import { registerStatusHandler } from "../network/status.js";
import { waitForRelayReservation } from "../network/relay.js";
import { createServiceExecutor, detached, execFileRunner, systemdBackend, windowsBackend, type ServiceVerb } from "./serviceExecutor.js";

const did = z.string().startsWith("did:key:").max(200);

export const HostdConfigSchema = z.strictObject({
  /** libp2p settings. `seednodeEndpoints` holds the Seednode's wss address (ending /p2p/<id>). */
  network: P2PCoreConfigSchema.refine((n) => n.seednodeEndpoints.length > 0, { message: "network.seednodeEndpoints needs the Seednode address" }),
  /** DIDs that may command. Empty: nobody. */
  controlAllow: z.array(did).max(20).default([]),
  /** DIDs that may read this agent's signed status. */
  statusAllow: z.array(did).max(20).default([]),
  /** logical name -> OS service name. Only these names can be commanded. */
  services: z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/), z.string().regex(/^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$/)).refine((s) => Object.keys(s).length >= 1 && Object.keys(s).length <= 32, { message: "1 to 32 services" }),
  platform: z.enum(["windows", "systemd"]).default(process.platform === "win32" ? "windows" : "systemd"),
  /** JSONL audit file (appended). */
  auditFile: z.string().min(1),
  /** Where the agent's private key lives (created on first start). */
  keyFile: z.string().min(1),
  /** Wait this long for a service to stop, and again to start. */
  serviceTimeoutMs: z.number().int().min(1_000).max(120_000).default(15_000),
  /** Pause between "accepted" and the real change, so the answer is sent first. */
  actionDelayMs: z.number().int().min(100).max(10_000).default(400),
  /** How often the Seednode slot is checked and renewed. A short value gets the slot back fast after a Seednode restart. */
  relayCheckMs: z.number().int().min(1_000).max(60_000).default(5_000),
  keepaliveMs: z.number().int().min(0).max(600_000).default(25_000),
});
export type HostdConfig = z.infer<typeof HostdConfigSchema>;

/** One JSON line per request, appended. Creates the folder. */
export class FileAuditSink implements AuditSink {
  constructor(private readonly file: string) {
    mkdirSync(dirname(file), { recursive: true });
  }
  append(row: AuditRow): void {
    appendFileSync(this.file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }
}

export type HostdDeps = {
  signer: Signer;
  /** Default: the real service executor for `platform`. Tests inject a fake. */
  executor?: LifecycleExecutor;
  audit?: AuditSink;
  report?: (stage: string, data?: Record<string, unknown>) => void;
  /** Test: replace the network (e.g. to listen on loopback). */
  network?: P2PCoreConfig;
};

export type Hostd = { did: string; node: HubNode; stop(): Promise<void> };

export async function startHostd(config: HostdConfig, deps: HostdDeps): Promise<Hostd> {
  const report = deps.report ?? (() => {});
  const myDid = publicKeyToDID(deps.signer.publicKey);
  const inner = deps.executor ?? createServiceExecutor(
    config.platform === "windows" ? windowsBackend(execFileRunner) : systemdBackend(execFileRunner),
    { services: config.services, timeoutMs: config.serviceTimeoutMs },
  );
  const executor = detached(inner, (n) => Object.hasOwn(config.services, n), {
    delayMs: config.actionDelayMs,
    onResult: (r: { command: ServiceVerb; service: string; ok: boolean; error?: string }) => report("service_result", r),
  });

  const network = deps.network ?? config.network;
  const node = await createNode(network, { identity: deps.signer, reserveOnSeednodes: true });
  await startNode(node, createEventBus(), { relayCheckMs: config.relayCheckMs });
  const stops: Array<() => void | Promise<void>> = [];
  try {
    const seedId = /\/p2p\/([^/]+)$/.exec(network.seednodeEndpoints[0]!)?.[1] ?? "";
    node.addEventListener("peer:connect", (e) => report("peer_connect", { seednode: e.detail.toString() === seedId }));
    node.addEventListener("peer:disconnect", (e) => report("peer_disconnect", { seednode: e.detail.toString() === seedId }));
    const onError = (e: unknown) => report("error", { error: e instanceof Error ? e.message : String(e) });
    const control = new Set(config.controlAllow);
    const audit = deps.audit ?? new FileAuditSink(config.auditFile);
    const tracedAudit: AuditSink = { append: (row) => { audit.append(row); report("audit", { ...row }); } };
    stops.push(await registerControlHandler(node, deps.signer, { allow: () => control, services: Object.keys(config.services), executor, audit: tracedAudit, onError }));
    const status = new Set(config.statusAllow);
    stops.push(await registerStatusHandler(node, deps.signer, { role: "hostd", version: "0.1.0", info: () => ({ mode: "online" }), allow: () => status, onError }));

    const ping = (node.services as { ping?: PingService }).ping;
    const seedConn = () => node.getConnections().find((c) => c.remotePeer.toString() === seedId && !c.remoteAddr.toString().includes("/p2p-circuit"));
    if (config.keepaliveMs > 0 && ping) stops.push(startKeepalive(ping, seedConn, { intervalMs: config.keepaliveMs, onError: (e, failures) => report("keepalive_failed", { failures, error: e instanceof Error ? e.message : String(e) }) }));
    const heartbeat = setInterval(() => report("heartbeat", { seednodeConnected: seedConn() !== undefined, connections: node.getConnections().length }), 60_000);
    heartbeat.unref();
    stops.push(() => clearInterval(heartbeat));

    // shortcut: a missing slot at start is reported, not fatal; the relay keeper retries every relayCheckMs. Upgrade: none planned.
    const slot = await waitForRelayReservation(node, 60_000).then((a) => a.length, () => 0);
    report("hostd_ready", { did: myDid, peerId: node.peerId.toString(), relayAddrs: slot, services: Object.keys(config.services), controllers: control.size });
  } catch (error) {
    for (const s of stops.reverse()) await Promise.resolve(s()).catch(() => {});
    await stopNode(node).catch(() => {});
    throw error;
  }
  return {
    did: myDid, node,
    stop: async () => {
      for (const s of stops.reverse()) await Promise.resolve(s()).catch(() => {});
      await stopNode(node);
    },
  };
}
