import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { RateLimitConfig } from "../middleware/rateLimiter.js";

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  plan: text("plan").notNull().default("free"), // 'free', 'pro', 'enterprise'
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updated_at: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const apiKeys = pgTable("api_keys", {
  id: uuid("id").primaryKey().defaultRandom(),
  // Foreign key linking the key to the tenant. Cascade delete ensures if
  // the tenant is deleted, all their keys are wiped automatically.
  tenantId: uuid("tenant_id")
    .references(() => tenants.id, { onDelete: "cascade" })
    .notNull(),
  name: text("name").notNull().default("Default"),
  keyHash: text("key_hash").notNull().unique(),
  hint: text("hint").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  // Behind by up to a minute, see keyUsage.service.ts.
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  // A limit for this key alone, on top of the tenant's.
  rateLimit: jsonb("rate_limit").$type<RateLimitConfig>(),
  // The key that this one was rotated to. It may still work until expires_at.
  replacedBy: uuid("replaced_by"),
}, (table) => [index("api_keys_tenant_idx").on(table.tenantId)]);

export const gatewayRoutes = pgTable(
  "gateway_routes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .references(() => tenants.id, { onDelete: "cascade" })
      .notNull(),
    pathPrefix: text("path_prefix").notNull(),
    targetUrl: text("target_url").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("tenant_path_idx").on(table.tenantId, table.pathPrefix),
  ],
);

export const roleEnum = pgEnum("role", ["admin", "viewer"]);
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id")
    .references(() => tenants.id, { onDelete: "cascade" })
    .notNull(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  role: roleEnum("role").notNull().default("viewer"),
}, (table) => [index("users_tenant_idx").on(table.tenantId)]);

// One row per signed-in browser. Deleting it ends that session on its next request.
export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .references(() => users.id, { onDelete: "cascade" })
      .notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("sessions_user_idx").on(table.userId),
    index("sessions_expires_idx").on(table.expiresAt),
  ],
);

export const accountLinkKindEnum = pgEnum("account_link_kind", ["invite", "password_reset"]);

// Single-use links that let someone set their own password. Only a hash of the token
// is stored, and using a link deletes its row.
export const accountLinks = pgTable(
  "account_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .references(() => tenants.id, { onDelete: "cascade" })
      .notNull(),
    kind: accountLinkKindEnum("kind").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    email: text("email").notNull(),
    role: roleEnum("role").notNull(),
    // The account a reset is for. Null for an invite, which has no account yet.
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    // Cascades, so an admin who is removed cannot come back through their own invite.
    createdBy: uuid("created_by")
      .references(() => users.id, { onDelete: "cascade" })
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    // A new link for the same person replaces the old one.
    uniqueIndex("account_links_tenant_kind_email_idx").on(table.tenantId, table.kind, table.email),
    index("account_links_created_by_idx").on(table.createdBy),
    index("account_links_user_idx").on(table.userId),
  ],
);

// Who changed what. Written in the same transaction as the change, and never updated.
export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .references(() => tenants.id, { onDelete: "cascade" })
      .notNull(),
    // No foreign key, and the email is a copy: the record must outlive the account.
    actorId: uuid("actor_id").notNull(),
    actorEmail: text("actor_email").notNull(),
    action: text("action").notNull(),
    targetId: text("target_id"),
    details: jsonb("details").notNull().default({}),
    ip: text("ip"),
    requestId: text("request_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("audit_events_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("audit_events_created_idx").on(table.createdAt),
  ],
);

export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .references(() => tenants.id, { onDelete: "cascade" })
      .notNull(),
    url: text("url").notNull(),
    // AES-256-GCM ciphertext: see lib/secretBox.ts.
    encryptedSecret: text("encrypted_secret").notNull(),
    // After a rotation, payloads are signed with both secrets until this expires.
    previousEncryptedSecret: text("previous_encrypted_secret"),
    previousSecretExpiresAt: timestamp("previous_secret_expires_at", { withTimezone: true }),
    enabledAt: timestamp("enabled_at", { withTimezone: true }).defaultNow(), // null means disabled
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [index("webhook_endpoints_tenant_idx").on(table.tenantId)],
);

export const deliveryStatusEnum = pgEnum("webhook_delivery_status", [
  "pending",
  "delivered",
  "dead",
]);

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .references(() => tenants.id, { onDelete: "cascade" })
      .notNull(),
    endpointId: uuid("endpoint_id")
      .references(() => webhookEndpoints.id, { onDelete: "cascade" })
      .notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").notNull(),
    status: deliveryStatusEnum("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastStatusCode: integer("last_status_code"),
    lastError: text("last_error"),
    // When a pending row is due. The queue does the timing; the sweeper uses this to find
    // rows that the queue has lost, which are the ones well past it.
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }),
  },
  (table) => [
    index("webhook_deliveries_tenant_created_idx").on(table.tenantId, table.createdAt),
    // Partial, so they stay as small as the backlog: for the sweeper, and for the age of
    // the oldest pending delivery.
    index("webhook_deliveries_pending_due_idx")
      .on(table.nextAttemptAt)
      .where(sql`${table.status} = 'pending'`),
    index("webhook_deliveries_pending_created_idx")
      .on(table.createdAt)
      .where(sql`${table.status} = 'pending'`),
    // Without it, deleting an endpoint scans the whole table to cascade.
    index("webhook_deliveries_endpoint_idx").on(table.endpointId),
    // For retention, which deletes by age across tenants.
    index("webhook_deliveries_created_idx").on(table.createdAt),
  ],
);

export const rateLimitStrategyEnum = pgEnum("rate_limit_strategy", [
  "token_bucket",
  "leaky_bucket",
  "sliding_window",
]);

export const rateLimitConfigs = pgTable("rate_limit_configs", {
  tenantId: uuid("tenant_id")
    .primaryKey()
    .references(() => tenants.id, { onDelete: "cascade" }),
  strategy: rateLimitStrategyEnum("strategy").notNull(),
  capacity: integer("capacity").notNull(),
  refillRate: doublePrecision("refill_rate").notNull(),
  windowMs: integer("window_ms").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

// One row per authenticated gateway request. Kept for RETENTION_DAYS, see
// telemetry/retention.ts.
export const requestLogs = pgTable(
  "request_logs",
  {
    requestId: uuid("request_id").primaryKey(),
    // No foreign key, on purpose. Rows are inserted in batches, so one buffered row
    // for a just-deleted tenant would fail the batch and lose other tenants' rows.
    // Orphans age out through retention.
    tenantId: uuid("tenant_id").notNull(),
    apiKeyId: uuid("api_key_id").notNull(),
    method: text("method").notNull(),
    routePrefix: text("route_prefix").notNull(),
    statusCode: integer("status_code").notNull(),
    latencyMs: integer("latency_ms").notNull(),
    requestBytes: bigint("request_bytes", { mode: "number" }).notNull(),
    responseBytes: bigint("response_bytes", { mode: "number" }).notNull(),
    rateLimited: boolean("rate_limited").notNull(),
    upstreamCalled: boolean("upstream_called").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    index("request_logs_tenant_created_idx").on(table.tenantId, table.createdAt),
    index("request_logs_created_idx").on(table.createdAt),
  ],
);

// Hourly totals of request_logs, for charts longer than an hour. A trigger on request_logs
// adds to both tables in the transaction that inserts the rows, so they always agree. The
// trigger is only in the migration: Drizzle does not know about it, and `db:push` leaves it out.
export const requestRollups = pgTable(
  "request_rollups",
  {
    tenantId: uuid("tenant_id").notNull(),
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    routePrefix: text("route_prefix").notNull(),
    // Within 2.5% of the real latency, then rounded to a whole number. This keeps an hour to
    // a few hundred rows per route, and still allows percentiles over any set of rows. -1 if
    // no upstream was called.
    latencyMs: integer("latency_ms").notNull(),
    requests: integer("requests").notNull(),
    errors: integer("errors").notNull(),
    rateLimited: integer("rate_limited").notNull(),
    // Exact, for the average.
    latencySum: bigint("latency_sum", { mode: "number" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.hour, table.routePrefix, table.latencyMs] }),
    index("request_rollups_hour_idx").on(table.hour),
  ],
);

export const requestKeyRollups = pgTable(
  "request_key_rollups",
  {
    tenantId: uuid("tenant_id").notNull(),
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    apiKeyId: uuid("api_key_id").notNull(),
    requests: integer("requests").notNull(),
    rateLimited: integer("rate_limited").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.tenantId, table.hour, table.apiKeyId] }),
    index("request_key_rollups_hour_idx").on(table.hour),
  ],
);

export const incidentStatusEnum = pgEnum("incident_status", ["open", "acknowledged", "resolved"]);

export const incidents = pgTable(
  "incidents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .references(() => tenants.id, { onDelete: "cascade" })
      .notNull(),
    // Empty when the alert did not name a route, as from an older consumer. Not null,
    // because the unique index below would let any number of nulls through.
    routePrefix: text("route_prefix").notNull(),
    signal: text("signal").notNull(),
    status: incidentStatusEnum("status").notNull().default("open"),
    detector: text("detector").notNull(),
    summary: text("summary").notNull(),
    // What the numbers below measure: "share", "p50", "p90", "requests_per_minute", a feature.
    statistic: text("statistic").notNull(),
    baseline: doublePrecision("baseline"),
    threshold: doublePrecision("threshold"),
    observed: doublePrecision("observed").notNull(),
    peak: doublePrecision("peak").notNull(),
    // Flagged requests. Stays 0 for a window detector, which judges minutes.
    eventCount: bigint("event_count", { mode: "number" }).notNull().default(0),
    requestIds: jsonb("request_ids").$type<string[]>().notNull(),
    // These three are event time, from the requests themselves.
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    // The incident resolves itself if nothing more is heard of it by then.
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    resolution: text("resolution"),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    acknowledgedBy: text("acknowledged_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // What makes opening an incident idempotent, whatever the consumer or a second
    // gateway does.
    uniqueIndex("incidents_one_open_idx")
      .on(table.tenantId, table.routePrefix, table.signal)
      .where(sql`status <> 'resolved'`),
    index("incidents_key_created_idx").on(table.tenantId, table.routePrefix, table.signal, table.createdAt),
    index("incidents_tenant_started_idx").on(table.tenantId, table.startedAt, table.id),
    index("incidents_expiry_idx").on(table.expiresAt).where(sql`status <> 'resolved'`),
    // For retention, which deletes by age across tenants.
    index("incidents_resolved_idx").on(table.resolvedAt),
  ],
);

export const anomalyStatusEnum = pgEnum("anomaly_status", [
  "open",
  "acknowledged",
  "resolved",
]);

export const anomalies = pgTable(
  "anomalies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tenantId: uuid("tenant_id")
      .references(() => tenants.id, { onDelete: "cascade" })
      .notNull(),
    // The incident this request is evidence of. Null for rows from before incidents.
    incidentId: uuid("incident_id").references(() => incidents.id, { onDelete: "set null" }),
    requestId: text("request_id").notNull(),
    status: anomalyStatusEnum("status").notNull().default("open"),
    detector: text("detector").notNull(),
    score: doublePrecision("score").notNull(),
    modelVersion: text("model_version").notNull(),
    topFeature: text("top_feature").notNull(),
    topFeatureValue: doublePrecision("top_feature_value").notNull(),
    attribution: jsonb("attribution").notNull(),
    features: jsonb("features").notNull(),
    message: text("message").notNull(),
    detectedAt: timestamp("detected_at", { withTimezone: true }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Kafka delivery is at-least-once: this is what makes alerts idempotent.
    uniqueIndex("anomalies_tenant_request_idx").on(table.tenantId, table.requestId),
    index("anomalies_tenant_detected_idx").on(table.tenantId, table.detectedAt),
    // For retention, which deletes by age across tenants.
    index("anomalies_detected_idx").on(table.detectedAt),
    index("anomalies_incident_idx").on(table.incidentId),
  ],
);
