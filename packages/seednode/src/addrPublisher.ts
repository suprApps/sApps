/**
 * Keeps the Seednode's signed address record fresh in the directory (p2p-core addrRecord.ts).
 *
 * It publishes when started, when the public address changes (`publishNow`), and again every `republishMs`
 * (default 8 h, a third of the 24 h record lifetime) so a record never expires while the Seednode runs. A directory peer
 * that cannot be reached is tried again after 30 s, then 60 s, up to 5 min, until it answers. The record also goes into
 * this Seednode's own directory, so a Hub that reaches this Seednode can ask it directly.
 *
 * The sequence number is the clock in milliseconds (or one more than the last), so it rises across restarts without
 * a file. It carries no secret. With no public address there is nothing to publish and the last record stays until it expires.
 */
import {
  ADDR_DEFAULT_TTL_MS, isPublicSeednodeAddr, publishAddrRecord, signAddrRecord, type AddrDirectory, type HubNode, type Signer,
} from "@sapps/p2p-core";

export type AddrPublisherOptions = {
  node: HubNode;
  signer: Signer;
  /** This Seednode's own store. */
  directory: AddrDirectory;
  /** Directory peers to publish to (multiaddrs ending in /p2p/<id>). */
  peers: readonly string[];
  /** The addresses to publish now (the announced `addrs`). Only public web addresses are signed. */
  addrs: () => string[];
  now?: () => Date;
  ttlMs?: number;
  republishMs?: number;
  /** Tests and local development only: also sign ws and IP addresses. */
  allowLocalAddrs?: boolean;
  onError?: (error: unknown) => void;
};

export type AddrPublisher = { publishNow(): Promise<void>; stop(): void };

const RETRY_FIRST_MS = 30_000;
const RETRY_MAX_MS = 300_000;

export function startAddrPublisher(opts: AddrPublisherOptions): AddrPublisher {
  const now = opts.now ?? (() => new Date());
  const peerId = opts.node.peerId.toString();
  const peers = opts.peers.filter((p) => !p.includes(`/p2p/${peerId}`));
  let seq = 0;
  let timer: NodeJS.Timeout | undefined;
  let retryMs = RETRY_FIRST_MS;
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;

  const schedule = (ms: number) => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void publishNow(), ms);
    timer.unref();
  };

  const once = async (): Promise<void> => {
    const addrs = opts.addrs().filter((a) => isPublicSeednodeAddr(a, peerId) || (opts.allowLocalAddrs === true && a.includes(`/p2p/${peerId}`)));
    if (addrs.length === 0) return schedule(opts.republishMs ?? 8 * 3_600_000);
    seq = Math.max(seq + 1, now().getTime());
    const record = signAddrRecord(opts.signer, { addrs: addrs.slice(0, 4), seq, issuedAt: now(), ttlMs: opts.ttlMs ?? ADDR_DEFAULT_TTL_MS });
    opts.directory.put(record);
    const results = peers.length > 0 ? await publishAddrRecord(opts.node, peers, record, { ...(opts.allowLocalAddrs ? { allowLocalAddrs: true } : {}) }) : [];
    const failed = results.filter((r) => !r.ok);
    if (failed.length > 0) {
      opts.onError?.(new Error(`address record not stored by ${failed.length} of ${results.length} directory peers; trying again in ${Math.round(retryMs / 1000)} s`));
      schedule(retryMs);
      retryMs = Math.min(retryMs * 2, RETRY_MAX_MS);
    } else {
      retryMs = RETRY_FIRST_MS;
      schedule(opts.republishMs ?? 8 * 3_600_000);
    }
  };

  const publishNow = async (): Promise<void> => {
    if (stopped) return;
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await once().catch((error) => { opts.onError?.(error); schedule(retryMs); });
        } while (again && !stopped);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  return {
    publishNow,
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
