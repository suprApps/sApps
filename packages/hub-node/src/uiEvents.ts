/**
 * Live Hub events for the UI (TASK-UI-003): `GET /api/events`, a server-sent event stream, mounted by
 * uiServer.ts behind its token check (the UI reads it with fetch, so the bearer token is a header).
 *
 * Each event is one `data: <json>` line. What is sent, and nothing else:
 *   {"type":"snapshot","networkMode":"online|island","status":"draft|...","queued":n}   first, on connect
 *   {"type":"network","mode":"online|island"}         NodeReady, PeerReconnected, PeerDisconnected
 *   {"type":"hubStatus","status":"active|..."}        a lifecycle change of this Hub (hub-tenancy)
 *   {"type":"queue","queued":n}                       the outbound B2B queue grew or shrank
 *   {"type":"data","module":"P2P|O2C|SupplyChain"}    a B2B message arrived: views of that module are stale
 * Never sent: message payloads, Hub or peer DIDs, transaction ids, errors. A comment line every 15 s
 * keeps the stream open through proxies. At most `maxClients` streams at once (503 after that).
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { getHubPublicProfile, onHubStatusChange } from "@sapps/hub-tenancy";
import type { Hub } from "./startHub.js";

const MODULES = new Set(["P2P", "O2C", "SupplyChain"]);
const QUEUE_EVENTS = ["B2BMessageQueued", "B2BMessageSent", "OutboundQueueDrained", "QueueDrainComplete"] as const;

export type UiEventStreams = {
  /** Answer one GET /api/events. Returns false when the stream limit is reached (send 503). */
  open(req: IncomingMessage, res: ServerResponse): boolean;
  readonly clients: number;
};

export function createUiEventStreams(hub: Hub, opts: { hubId: string; maxClients?: number; heartbeatMs?: number }): UiEventStreams {
  const maxClients = opts.maxClients ?? 8;
  let clients = 0;

  return {
    get clients() {
      return clients;
    },
    open(req, res) {
      if (clients >= maxClients) return false;
      clients++;
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        connection: "keep-alive",
      });
      const send = (event: Record<string, unknown>) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      const status = () => getHubPublicProfile(hub.tenancyDb, opts.hubId)?.status ?? null;
      send({ type: "snapshot", networkMode: hub.networkStatus(), status: status(), queued: hub.outboundPending() });

      const offs: Array<() => void> = [];
      const network = () => send({ type: "network", mode: hub.networkStatus() });
      offs.push(hub.bus.on("PeerReconnected", network), hub.bus.on("PeerDisconnected", network));
      offs.push(hub.bus.on("NodeReady", (e) => send({ type: "network", mode: e.mode })));
      for (const name of QUEUE_EVENTS) offs.push(hub.bus.on(name, () => send({ type: "queue", queued: hub.outboundPending() })));
      offs.push(hub.bus.on("B2BMessageReceived", (e) => {
        if (MODULES.has(e.module)) send({ type: "data", module: e.module });
      }));
      offs.push(onHubStatusChange(hub.tenancyDb, (change) => {
        if (change.hubId === opts.hubId) send({ type: "hubStatus", status: change.to });
      }));
      const beat = setInterval(() => {
        if (!res.writableEnded) res.write(": ping\n\n");
      }, opts.heartbeatMs ?? 15_000);

      let closed = false;
      const close = () => {
        if (closed) return;
        closed = true;
        clients--;
        clearInterval(beat);
        for (const off of offs) off();
      };
      req.on("close", close);
      res.on("close", close);
      return true;
    },
  };
}
