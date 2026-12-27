import { beforeEach, describe, expect, it } from "vitest";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import { register } from "../../src/monitoring/metrics.js";
import {
  ANOMALY_RETENTION_DAYS,
  AUDIT_RETENTION_DAYS,
  DELIVERY_RETENTION_DAYS,
  RETENTION_DAYS,
  runRetention,
  startRetention,
  stopRetention,
} from "../../src/telemetry/retention.js";
import { createTenant, resetState, type Session } from "./helpers.js";

const LOCK_KEY = 7_305_118;

const metric = async (name: string, labels: Record<string, string> = {}) => {
  const { values } = (await register.getSingleMetric(name)!.get()) as {
    values: { value: number; labels: Record<string, string> }[];
  };
  return values.find((v) => Object.entries(labels).every(([k, x]) => v.labels[k] === x))?.value ?? 0;
};

const deletedLogs = () => metric("fluxgate_retention_deleted_rows_total", { table: "request_logs" });

const count = async (table: string) => {
  const [row] = await db.execute<{ n: number }>(sql.raw(`select count(*)::int as n from ${table}`));
  return row.n;
};

const addLogs = (rows: number, ageDays: number) =>
  db.execute(sql`
    insert into request_logs
    select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'GET', '/svc', 200, 5, 0, 0, false, true,
      now() - make_interval(days => ${ageDays}::int, secs => i)
    from generate_series(1, ${rows}::int) i
  `);

describe("retention", () => {
  let tenant: Session;
  beforeEach(async () => {
    await resetState();
    tenant = await createTenant();
  });

  it("deletes only what is past its age, in every table with a retention period", async () => {
    const id = tenant.tenantId;
    await db.execute(sql`delete from audit_events`);
    const endpoint = sql`(select id from webhook_endpoints limit 1)`;
    await db.execute(sql`insert into webhook_endpoints (tenant_id, url, encrypted_secret) values (${id}, 'x', 'x')`);
    // One row just inside the period and one just outside it.
    for (const offset of [-1, 1]) {
      const age = (days: number) => sql`now() - make_interval(days => ${days + offset}::int)`;
      await addLogs(1, RETENTION_DAYS + offset);
      await db.execute(sql`
        insert into anomalies (tenant_id, request_id, detector, score, model_version, top_feature,
          top_feature_value, attribution, features, message, detected_at)
        values (${id}, ${String(offset)}, 'forest', 0, 'v', 'f', 0, '{}', '{}', 'm', ${age(ANOMALY_RETENTION_DAYS)})`);
      await db.execute(sql`
        insert into webhook_deliveries (tenant_id, endpoint_id, event_type, payload, created_at)
        values (${id}, ${endpoint}, 'x', '{}', ${age(DELIVERY_RETENTION_DAYS)})`);
      await db.execute(sql`
        insert into audit_events (tenant_id, actor_id, actor_email, action, request_id, created_at)
        values (${id}, ${tenant.userId}, 'e', 'a', 'r', ${age(AUDIT_RETENTION_DAYS)})`);
    }

    const before = Date.now() / 1000;
    expect(await runRetention()).toBe(true);
    for (const table of ["request_logs", "anomalies", "webhook_deliveries", "audit_events", "sessions"]) {
      expect([table, await count(table)]).toEqual([table, 1]);
    }
    expect(await metric("fluxgate_retention_last_success_timestamp_seconds")).toBeGreaterThanOrEqual(before - 1);
  });

  it("does the work once when several instances run at the same time", async () => {
    await addLogs(9_000, RETENTION_DAYS + 1);
    await addLogs(10, RETENTION_DAYS - 1);
    const before = await deletedLogs();

    const results = await Promise.all([runRetention(), runRetention(), runRetention()]);

    expect(results).toContain(true);
    expect(await count("request_logs")).toBe(10);
    expect((await deletedLogs()) - before).toBe(9_000);
  });

  it("does nothing while another process holds the lock, and takes over when that one dies", async () => {
    await addLogs(10, RETENTION_DAYS + 1);
    const lastSuccess = await metric("fluxgate_retention_last_success_timestamp_seconds");
    const other = postgres(env.DATABASE_URL, { max: 1, onnotice: () => {} });
    const [{ pid }] = await other`select pg_backend_pid() as pid, pg_advisory_lock(${LOCK_KEY})`;

    expect(await runRetention()).toBe(false);
    expect(await count("request_logs")).toBe(10);
    expect(await metric("fluxgate_retention_last_success_timestamp_seconds")).toBe(lastSuccess);

    await db.execute(sql`select pg_terminate_backend(${pid}::int)`);
    await expect.poll(() => runRetention()).toBe(true);
    expect(await count("request_logs")).toBe(0);
    await other.end({ timeout: 1 });
  });

  it("leaves a row that is in use instead of waiting for it", async () => {
    await addLogs(3, RETENTION_DAYS + 1);
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from request_logs limit 1 for update`);
      expect(await runRetention()).toBe(true);
    });
    expect(await count("request_logs")).toBe(1);
  });

  it("stops after the batch in progress", async () => {
    await addLogs(20_000, RETENTION_DAYS + 1);
    startRetention();
    await expect.poll(() => count("request_logs")).toBeLessThan(20_000);
    const started = Date.now();
    await stopRetention();
    expect(Date.now() - started).toBeLessThan(2_000);

    const left = await count("request_logs");
    expect(left).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await count("request_logs")).toBe(left);
  });
});
