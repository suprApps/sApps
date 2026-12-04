/**
 * Encrypted storage for the agent activity log (TASK-BYO-050). Hub-local only.
 *
 * A row holds the tool name, outcome and duration, AES-256-GCM encrypted with a key derived from the
 * Hub signer (`activityLogKeyFromSigner`, its own HKDF domain). The Hub id and log id are bound in as
 * associated data, so a row moved to another Hub or id fails to read. Only the Hub id and the time are
 * in clear.
 *
 * The table is append-only (migration 0005): UPDATE always fails, DELETE fails unless it runs inside
 * `purge`. The opt-in check (telemetry on or off) is the BYO-Agent layer's job; this file only stores.
 *
 * HARD RULE: an entry has no token count, model name, prompt, response or cost. The schema below is
 * strict, so an extra field is refused rather than stored.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { asc, eq, sql } from "drizzle-orm";
import type { HubDb } from "../db/client.js";
import { activityLog, activityLogPurge } from "../db/schema.js";
import { hubKeyFor, type HubSigner } from "./secrets.js";

export const ACTIVITY_LOG_KEY_DOMAIN = "sapps.agent-activity-log.v1";

export const ACTIVITY_STATUSES = ["success", "validation-error", "domain-error", "unavailable"] as const;

/** What is encrypted per row. Strict: no other field can be stored. */
export const ActivityPayloadSchema = z.strictObject({
  toolName: z.string().min(1).max(64).regex(/^[a-z][a-z0-9_]*$/),
  status: z.enum(ACTIVITY_STATUSES),
  durationMs: z.number().int().nonnegative(),
});
export type ActivityPayload = z.infer<typeof ActivityPayloadSchema>;

export type ActivityRecord = ActivityPayload & { logId: string; hubId: string; timestamp: number };

export class ActivityRowUnreadable extends Error {
  constructor() {
    super("ActivityRowUnreadable: a log row could not be decrypted with this Hub's key");
    this.name = "ActivityRowUnreadable";
  }
}

export function activityLogKeyFromSigner(signer: HubSigner): Uint8Array {
  return hubKeyFor(signer, ACTIVITY_LOG_KEY_DOMAIN);
}

export type ActivityLogStore = {
  /** Encrypt and append one row. Returns its id. */
  append(hubId: string, entry: ActivityPayload, timestamp: number): string;
  /** Decrypt the Hub's rows, oldest first. For the Hub owner only. */
  list(hubId: string): ActivityRecord[];
  /** Number of rows for the Hub (no decryption). */
  count(hubId: string): number;
  /** Delete every row of the Hub. The only delete the trigger allows. Returns how many went. */
  purge(hubId: string): number;
};

const aad = (hubId: string, logId: string) => Buffer.from(`${ACTIVITY_LOG_KEY_DOMAIN}|${hubId}|${logId}`, "utf8");

export function createActivityLogStore(db: HubDb, key: Uint8Array): ActivityLogStore {
  if (!(key instanceof Uint8Array) || key.length !== 32) throw new RangeError("activity log key must be 32 bytes");
  const k = Buffer.from(key);

  return {
    append(hubId, entry, timestamp) {
      const payload = ActivityPayloadSchema.parse(entry);
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) throw new RangeError("timestamp must be Unix milliseconds");
      const logId = randomUUID();
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", k, iv);
      cipher.setAAD(aad(hubId, logId));
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final(), cipher.getAuthTag()]);
      db.insert(activityLog).values({ logId, hubId, createdAt: timestamp, iv, ciphertext }).run();
      return logId;
    },

    list(hubId) {
      const rows = db.select().from(activityLog).where(eq(activityLog.hubId, hubId)).orderBy(asc(activityLog.createdAt), asc(activityLog.logId)).all();
      return rows.map((row) => {
        const body = Buffer.from(row.ciphertext);
        let payload: ActivityPayload;
        try {
          if (body.length < 16) throw new Error("short");
          const decipher = createDecipheriv("aes-256-gcm", k, Buffer.from(row.iv));
          decipher.setAAD(aad(row.hubId, row.logId));
          decipher.setAuthTag(body.subarray(body.length - 16));
          const text = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]).toString("utf8");
          payload = ActivityPayloadSchema.parse(JSON.parse(text));
        } catch {
          throw new ActivityRowUnreadable();
        }
        return { logId: row.logId, hubId: row.hubId, timestamp: row.createdAt, ...payload };
      });
    },

    count(hubId) {
      return db.select({ n: sql<number>`count(*)` }).from(activityLog).where(eq(activityLog.hubId, hubId)).get()?.n ?? 0;
    },

    purge(hubId) {
      return db.transaction(() => {
        db.insert(activityLogPurge).values({ hubId }).onConflictDoNothing().run();
        const removed = db.delete(activityLog).where(eq(activityLog.hubId, hubId)).run().changes;
        db.delete(activityLogPurge).where(eq(activityLogPurge.hubId, hubId)).run();
        return removed;
      });
    },
  };
}
