// Hub Tenancy — drizzle-orm SQLite schema
// TASK-TEN-010 / TASK-TEN-011 / TASK-TEN-012
// All state is Hub-local and encrypted at rest. Never synced to Seednode.
//
// Allowed values are enforced twice: by zod and the state machines in code, and by CHECK
// constraints here, so a bug or a hand-run SQL statement cannot store an impossible state.

import { sqliteTable, text, integer, blob, index, uniqueIndex, check } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

// ── Hub record ────────────────────────────────────────────────────────────────

export const hubs = sqliteTable("hubs", {
  hubId:              text("hub_id").primaryKey(),           // stable UUID
  did:                text("did").notNull().unique(),         // did:key or did:hns
  name:               text("name").notNull(),
  vertical:           text("vertical").notNull(),             // Vertical enum
  status:             text("status").notNull().default("draft"), // HubStatus
  seatBlocksPurchased: integer("seat_blocks_purchased").notNull().default(0),
  createdAt:          text("created_at").notNull(),
  updatedAt:          text("updated_at").notNull(),
}, (t) => ({
  statusValid: check("hubs_status_valid", sql`${t.status} in ('draft','active','suspended','terminated')`),
  seatsValid:  check("hubs_seat_blocks_nonneg", sql`${t.seatBlocksPurchased} >= 0`),
}));

// ── Seat roster ───────────────────────────────────────────────────────────────

export const hubUsers = sqliteTable("hub_users", {
  did:            text("did").primaryKey(),                   // user's DID
  hubId:          text("hub_id").notNull().references(() => hubs.hubId),
  name:           text("name").notNull(),
  role:           text("role").notNull(),                     // HubRole
  status:         text("status").notNull().default("active"), // active | deactivated
  bootstrap:      integer("bootstrap", { mode: "boolean" }).notNull().default(false),
  addedAt:        text("added_at").notNull(),
  deactivatedAt:  text("deactivated_at"),
}, (t) => ({
  hubIdx:      index("hub_users_hub_idx").on(t.hubId),
  // Owner bootstrap is write-once: at most one bootstrap user per Hub, ever (rows are never deleted).
  oneBootstrap: uniqueIndex("hub_users_one_bootstrap_uq").on(t.hubId).where(sql`${t.bootstrap} = 1`),
  // Only an owner can be the bootstrap user.
  bootstrapIsOwner: check("hub_users_bootstrap_is_owner", sql`${t.bootstrap} = 0 or ${t.role} = 'owner'`),
  roleValid:   check("hub_users_role_valid", sql`${t.role} in ('owner','admin','staff')`),
  statusValid: check("hub_users_status_valid", sql`${t.status} in ('active','deactivated')`),
  // A user is deactivated exactly when it has a deactivation time.
  deactivatedConsistent: check("hub_users_deactivated_at_consistent", sql`(${t.status} = 'deactivated') = (${t.deactivatedAt} is not null)`),
}));

// ── Billing events (APPEND-ONLY: triggers in migration 0001 abort UPDATE and DELETE) ──

export const billingEvents = sqliteTable("billing_events", {
  id:              text("id").primaryKey(),                   // UUID
  hubId:           text("hub_id").notNull().references(() => hubs.hubId),
  eventType:       text("event_type").notNull(),              // e.g. "BillingCycleClose"
  activeSeatCount: integer("active_seat_count").notNull(),
  seatBlocksBilled: integer("seat_blocks_billed").notNull(),
  // Seat blocks the Hub had bought when the event was written (REQ-TEN-021). 0 on rows written before this column.
  seatBlocksPurchased: integer("seat_blocks_purchased").notNull().default(0),
  chargeZAR:       integer("charge_zar").notNull(),           // in rands (not minor)
  billingMonth:    text("billing_month").notNull(),           // YYYY-MM
  createdAt:       text("created_at").notNull(),
  // HARD RULE: NO token_count, model_name, latency, or agent fields ever added here
}, (t) => ({
  hubMonthIdx:  index("billing_events_hub_month_idx").on(t.hubId, t.billingMonth),
  // A month is closed once, and charged successfully at most once, per Hub.
  oncePerMonth: uniqueIndex("billing_events_once_per_month_uq").on(t.hubId, t.billingMonth, t.eventType)
    .where(sql`${t.eventType} in ('BillingCycleClose', 'ChargeSubmitted')`),
  amountsValid: check("billing_events_amounts_nonneg", sql`${t.activeSeatCount} >= 0 and ${t.seatBlocksBilled} >= 0 and ${t.chargeZAR} >= 0`),
  monthValid:   check("billing_events_month_format", sql`${t.billingMonth} glob '[0-9][0-9][0-9][0-9]-[0-1][0-9]'`),
}));

// ── Seat block purchase events (async; seats unlock only after Seednode ACK) ──

export const seatPurchaseEvents = sqliteTable("seat_purchase_events", {
  id:            text("id").primaryKey(),
  hubId:         text("hub_id").notNull().references(() => hubs.hubId),
  blocksAdded:   integer("blocks_added").notNull(),
  status:        text("status").notNull().default("pending"), // pending | acked | failed
  emittedAt:     text("emitted_at").notNull(),
  ackedAt:       text("acked_at"),                           // null until Seednode ACK
}, (t) => ({
  hubIdx:      index("seat_purchase_events_hub_idx").on(t.hubId),
  blocksValid: check("seat_purchase_events_blocks_positive", sql`${t.blocksAdded} > 0`),
  statusValid: check("seat_purchase_events_status_valid", sql`${t.status} in ('pending','acked','failed')`),
  // An ACK time exists exactly when the purchase was acknowledged.
  ackedConsistent: check("seat_purchase_events_acked_at_consistent", sql`(${t.status} = 'acked') = (${t.ackedAt} is not null)`),
}));

// ── Outbound queue (B2B events awaiting P2P delivery) ────────────────────────

export const outboundQueue = sqliteTable("outbound_queue", {
  id:             text("id").primaryKey(),
  hubId:          text("hub_id").notNull().references(() => hubs.hubId),
  eventType:      text("event_type").notNull(),
  payload:        text("payload").notNull(),                  // JSON
  idempotencyKey: text("idempotency_key").notNull().unique(),
  status:         text("status").notNull().default("pending"), // pending | sent | failed
  createdAt:      text("created_at").notNull(),
  sentAt:         text("sent_at"),
  failReason:     text("fail_reason"),
}, (t) => ({
  statusValid: check("outbound_queue_status_valid", sql`${t.status} in ('pending','sent','failed')`),
}));

// ── BYO-Agent (Hub-local only; never on the DHT, in billing, or in B2B messages) ──

/** Encrypted secrets, such as the Hub owner's agent API key. Only ciphertext is stored. */
export const agentSecrets = sqliteTable("agent_secrets", {
  ref:        text("ref").primaryKey(),                      // random id; this is the "key reference"
  hubId:      text("hub_id").notNull().references(() => hubs.hubId),
  iv:         blob("iv", { mode: "buffer" }).notNull(),      // 12 bytes, AES-256-GCM nonce
  ciphertext: blob("ciphertext", { mode: "buffer" }).notNull(), // ciphertext followed by the 16-byte tag
  createdAt:  text("created_at").notNull(),
}, (t) => ({
  hubIdx:  index("agent_secrets_hub_idx").on(t.hubId),
  ivValid: check("agent_secrets_iv_length", sql`length(${t.iv}) = 12`),
}));

/**
 * One row per Hub that has tried to register an agent. No row means unregistered.
 * A `validation-failed` row has no key: the probe failed, so nothing usable was stored.
 */
export const agentConfig = sqliteTable("agent_config", {
  hubId:            text("hub_id").primaryKey().references(() => hubs.hubId),
  endpointUrl:      text("endpoint_url").notNull(),
  keyRef:           text("key_ref").references(() => agentSecrets.ref),
  telemetryEnabled: integer("telemetry_enabled", { mode: "boolean" }).notNull().default(false),
  status:           text("status").notNull(),                // registered | validation-failed
  registeredAt:     text("registered_at"),                   // when it was last registered successfully
  updatedAt:        text("updated_at").notNull(),
}, (t) => ({
  statusValid:  check("agent_config_status_valid", sql`${t.status} in ('registered','validation-failed')`),
  // A registered agent always has a key; a failed one never does.
  keyMatches:   check("agent_config_key_matches_status", sql`(${t.status} = 'registered') = (${t.keyRef} is not null)`),
  httpsOnly:    check("agent_config_https_only", sql`${t.endpointUrl} like 'https://%'`),
}));

// ── Agent activity log (BYO-050; APPEND-ONLY: triggers in migration 0005) ────
//
// Opt-in telemetry for the Hub owner. Tool name, outcome and duration are AES-256-GCM encrypted in
// `ciphertext`; only the Hub id and time are in clear, for ordering and purge.
// HARD RULE: no token count, model name, prompt, response or cost column is ever added here.

export const activityLog = sqliteTable("activity_log", {
  logId:      text("log_id").primaryKey(),                   // UUID
  hubId:      text("hub_id").notNull().references(() => hubs.hubId),
  createdAt:  integer("created_at").notNull(),               // Unix ms
  iv:         blob("iv", { mode: "buffer" }).notNull(),      // 12 bytes
  ciphertext: blob("ciphertext", { mode: "buffer" }).notNull(), // JSON { toolName, status, durationMs } + 16-byte tag
}, (t) => ({
  hubTimeIdx: index("activity_log_hub_time_idx").on(t.hubId, t.createdAt),
  ivValid:    check("activity_log_iv_length", sql`length(${t.iv}) = 12`),
}));

/**
 * A row here, for the length of one transaction, is what lets the DELETE trigger on activity_log
 * pass for that Hub. Only `purge` (deregister, Hub purge) writes it.
 */
export const activityLogPurge = sqliteTable("activity_log_purge", {
  hubId: text("hub_id").primaryKey(),
});
