import { getTableName, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "../db/index.js";
import {
  accountLinks,
  anomalies,
  auditEvents,
  incidents,
  requestKeyRollups,
  requestLogs,
  requestRollups,
  sessions,
  webhookDeliveries,
} from "../db/schema.js";
import { createChildLogger } from "../lib/logger.js";
import { retentionDeletedRows, retentionLastSuccess } from "../monitoring/metrics.js";

const log = createChildLogger("retention");

const DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_DAYS = 7;
export const ANOMALY_RETENTION_DAYS = 90;
export const INCIDENT_RETENTION_DAYS = 90;
export const DELIVERY_RETENTION_DAYS = 30;
export const AUDIT_RETENTION_DAYS = 365;

const INTERVAL_MS = 60 * 60 * 1000;
const BATCH = 2_000;
/** Between batches, so that a long run leaves most of the database's time to others. */
const PAUSE_MS = 50;
/** For one batch. Bounds how long shutdown waits, and how long a lost connection keeps the lock. */
const BATCH_TIMEOUT = "10s";
/** Any fixed number. Advisory locks are shared by everything that uses the database. */
const LOCK_KEY = 7_305_118;

interface Policy {
  table: PgTable;
  /** Has an index of its own, or each batch would scan the table. */
  age: PgColumn;
  maxAgeMs: number;
}

const POLICIES: Policy[] = [
  { table: requestLogs, age: requestLogs.createdAt, maxAgeMs: RETENTION_DAYS * DAY_MS },
  { table: requestRollups, age: requestRollups.hour, maxAgeMs: RETENTION_DAYS * DAY_MS },
  { table: requestKeyRollups, age: requestKeyRollups.hour, maxAgeMs: RETENTION_DAYS * DAY_MS },
  { table: anomalies, age: anomalies.detectedAt, maxAgeMs: ANOMALY_RETENTION_DAYS * DAY_MS },
  // An open incident has no resolved_at, so it is never old enough.
  { table: incidents, age: incidents.resolvedAt, maxAgeMs: INCIDENT_RETENTION_DAYS * DAY_MS },
  { table: webhookDeliveries, age: webhookDeliveries.createdAt, maxAgeMs: DELIVERY_RETENTION_DAYS * DAY_MS },
  { table: auditEvents, age: auditEvents.createdAt, maxAgeMs: AUDIT_RETENTION_DAYS * DAY_MS },
  // Both are refused once expired, so this only keeps the tables small.
  { table: sessions, age: sessions.expiresAt, maxAgeMs: 0 },
  { table: accountLinks, age: accountLinks.expiresAt, maxAgeMs: 0 },
];

/**
 * Deletes one batch, or returns null if another process is deleting one right now.
 *
 * The advisory lock belongs to the transaction, not the session. It therefore needs no
 * connection of its own between batches, cannot be left behind on a pooled connection
 * (including one from an external pooler), and ends with the transaction if this process dies.
 */
const deleteBatch = ({ table, age }: Policy, before: string) =>
  db.transaction(async (tx) => {
    await tx.execute(sql`
      select set_config('statement_timeout', ${BATCH_TIMEOUT}, true),
        set_config('idle_in_transaction_session_timeout', ${BATCH_TIMEOUT}, true)
    `);
    const [lock] = await tx.execute<{ held: boolean }>(
      sql`select pg_try_advisory_xact_lock(${LOCK_KEY}) as held`,
    );
    if (!lock.held) return null;
    // Rows that something else is changing are left for the next run instead of waited for.
    // ctid is the row's address, which works for a table with any kind of key.
    const result = await tx.execute(sql`
      with expired as materialized (
        select ctid from ${table} where ${age} < ${before}::timestamptz
        order by ${age} limit ${BATCH} for update skip locked
      )
      delete from ${table} where ctid = any(array(select ctid from expired))
    `);
    return (result as unknown as { count: number }).count;
  });

/**
 * Deletes everything past its age, oldest first, in small transactions. Returns whether it
 * got to the end. It stops early on `signal`, or when another process is doing the same.
 */
export const runRetention = async (now = Date.now(), signal?: AbortSignal): Promise<boolean> => {
  let complete = true;
  for (const policy of POLICIES) {
    const table = getTableName(policy.table);
    const before = new Date(now - policy.maxAgeMs).toISOString();
    let deleted: number | null = BATCH;
    try {
      while (deleted === BATCH) {
        if (signal?.aborted) return false;
        deleted = await deleteBatch(policy, before);
        if (deleted === null) return false;
        if (deleted > 0) retentionDeletedRows.inc({ table }, deleted);
        if (deleted === BATCH) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      }
    } catch (err) {
      // The other tables still get their turn.
      complete = false;
      log.warn({ err, table }, "Retention failed for a table");
    }
  }
  if (complete) retentionLastSuccess.setToCurrentTime();
  return complete;
};

let timer: NodeJS.Timeout | undefined;
let running: Promise<unknown> | undefined;
let stopping = new AbortController();

const tick = () => {
  // A first run on a large table can take longer than the interval.
  running ??= runRetention(Date.now(), stopping.signal)
    .finally(() => {
      running = undefined;
    });
};

export const startRetention = () => {
  stopping = new AbortController();
  // Also at startup: an instance restarted more often than hourly would never run it.
  tick();
  timer = setInterval(tick, INTERVAL_MS);
  timer.unref();
};

/** Waits for the batch in progress, at most. */
export const stopRetention = async () => {
  clearInterval(timer);
  stopping.abort();
  await running;
};
