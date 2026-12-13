/** The Hub's audit log for signed start/stop/restart: one JSON line per request, appended and never rewritten. */
import { appendFileSync } from "node:fs";
import type { AuditRow, AuditSink } from "@sapps/p2p-core";

export class JsonlAuditSink implements AuditSink {
  constructor(private readonly file: string) {}
  /** Synchronous, so rows land in request order. A failed write throws; the caller reports it. */
  append(row: AuditRow): void {
    appendFileSync(this.file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  }
}
