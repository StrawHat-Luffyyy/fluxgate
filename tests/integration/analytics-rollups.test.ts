import { readdirSync, readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import { requestLogs } from "../../src/db/schema.js";
import { getAnalyticsOverview, type AnalyticsRange } from "../../src/services/analytics.service.js";
import { runRetention } from "../../src/telemetry/retention.js";
import { redis } from "../../src/redis/client.js";
import { resetState } from "./helpers.js";

type Log = typeof requestLogs.$inferInsert;

const HOUR_MS = 60 * 60 * 1000;
const RANGE_MS = { "1h": HOUR_MS, "24h": 24 * HOUR_MS, "7d": 7 * 24 * HOUR_MS } as const;
const pick = <T>(values: T[]) => values[Math.floor(Math.random() * values.length)];

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const keys = { [tenantA]: [crypto.randomUUID(), crypto.randomUUID()], [tenantB]: [crypto.randomUUID()] };

const log = (tenantId: string, ageMs: number, values: Partial<Log> = {}): Log => ({
  requestId: crypto.randomUUID(),
  tenantId,
  apiKeyId: pick(keys[tenantId]),
  method: "GET",
  routePrefix: pick(["/a", "/b", "/c"]),
  statusCode: pick([200, 200, 404, 502]),
  latencyMs: Math.floor(Math.random() ** 3 * 5_000),
  requestBytes: 0,
  responseBytes: 0,
  rateLimited: false,
  upstreamCalled: true,
  createdAt: new Date(Date.now() - ageMs),
  ...values,
});

const limited = { statusCode: 429, rateLimited: true, upstreamCalled: false, latencyMs: 0 };

/** Random times over 8 days, so that some are out of range and some are in its first, partial hour. */
const randomLogs = (tenantId: string, count: number) =>
  Array.from({ length: count }, (_, i) =>
    log(tenantId, Math.random() * 8 * 24 * HOUR_MS, i % 20 === 0 ? limited : {}),
  );

const insert = async (rows: Log[]) => {
  for (let i = 0; i < rows.length; i += 500) {
    await db.insert(requestLogs).values(rows.slice(i, i + 500)).onConflictDoNothing();
  }
};

const percentile = (sorted: number[], fraction: number) => {
  const rank = fraction * (sorted.length - 1);
  const low = sorted[Math.floor(rank)];
  return low + (rank - Math.floor(rank)) * (sorted[Math.ceil(rank)] - low);
};

const rollups = () =>
  db.execute(sql`
    select tenant_id, hour, route_prefix as name, latency_ms, requests, errors, rate_limited, latency_sum from request_rollups
    union all
    select tenant_id, hour, api_key_id::text, null, requests, null, rate_limited, null from request_key_rollups
    order by 1, 2, 3, 4
  `);

beforeEach(async () => {
  await resetState();
});

describe("analytics from hourly rollups", () => {
  it.each(["24h", "7d"] as const)("give the same %s totals as the rows themselves", async (range) => {
    // The start of the range moves with the clock, so no row may be close to it.
    const cutoff = Date.now() - RANGE_MS[range];
    const rows = randomLogs(tenantA, 4_000).filter((row) => Math.abs(row.createdAt.getTime() - cutoff) > 30_000);
    await insert([...rows, ...randomLogs(tenantB, 1_000)]);
    const inRange = rows.filter((row) => row.createdAt.getTime() >= cutoff);

    const { summary, timeSeries, topRoutes, topConsumers } = await getAnalyticsOverview(tenantA, range);

    const measured = inRange.filter((row) => row.upstreamCalled).map((row) => row.latencyMs).sort((x, y) => x - y);
    expect(summary.totalRequests).toBe(inRange.length);
    expect(summary.errorCount).toBe(inRange.filter((row) => row.statusCode >= 500).length);
    expect(summary.rateLimitedCount).toBe(inRange.filter((row) => row.rateLimited).length);
    expect(summary.avgLatencyMs).toBeCloseTo(measured.reduce((a, b) => a + b, 0) / measured.length, 6);
    for (const [actual, fraction] of [
      [summary.p50LatencyMs, 0.5],
      [summary.p95LatencyMs, 0.95],
      [summary.p99LatencyMs, 0.99],
    ] as const) {
      const exact = percentile(measured, fraction);
      expect(Math.abs(actual! - exact)).toBeLessThanOrEqual(exact * 0.026 + 0.5);
    }

    expect(timeSeries.reduce((sum, bucket) => sum + bucket.requests, 0)).toBe(inRange.length);
    for (const route of topRoutes) {
      const own = inRange.filter((row) => row.routePrefix === route.routePrefix);
      expect([route.requests, route.errors]).toEqual([own.length, own.filter((row) => row.statusCode >= 500).length]);
    }
    expect(topRoutes).toHaveLength(3);
    for (const consumer of topConsumers) {
      const own = inRange.filter((row) => row.apiKeyId === consumer.apiKeyId);
      expect([consumer.requests, consumer.rateLimited]).toEqual([own.length, own.filter((r) => r.rateLimited).length]);
    }
    expect(topConsumers).toHaveLength(2);
  });

  it("count a row once when its batch is written again", async () => {
    const rows = randomLogs(tenantA, 50).map((row) => ({ ...row, createdAt: new Date(Date.now() - 2 * HOUR_MS) }));
    await insert(rows);
    await insert([...rows, log(tenantA, 2 * HOUR_MS)]);
    expect((await getAnalyticsOverview(tenantA, "24h")).summary.totalRequests).toBe(51);
  });

  it("lose nothing when several gateways write the same hour at once", async () => {
    const batches = Array.from({ length: 12 }, () => Array.from({ length: 200 }, () => log(tenantA, 2 * HOUR_MS)));
    await Promise.all(batches.map((batch) => db.insert(requestLogs).values(batch)));
    expect((await getAnalyticsOverview(tenantA, "24h")).summary.totalRequests).toBe(2_400);
  });

  it("report no latency, instead of zero, when no request reached an upstream", async () => {
    await insert(Array.from({ length: 5 }, () => log(tenantA, 2 * HOUR_MS, limited)));
    const { summary } = await getAnalyticsOverview(tenantA, "24h");
    expect(summary).toMatchObject({ totalRequests: 5, p50LatencyMs: null, p99LatencyMs: null, avgLatencyMs: null });
  });

  it.each(["1h", "24h", "7d"] satisfies AnalyticsRange[])("never include another tenant's rows in %s", async (range) => {
    // The last one is in the partial hour at the start, which is read from the rows themselves.
    const ages = [1_000, 23 * HOUR_MS, 5 * 24 * HOUR_MS, RANGE_MS[range] - 15_000];
    await insert(ages.map((age) => log(tenantB, age)));
    const overview = await getAnalyticsOverview(tenantA, range);
    expect(overview.summary.totalRequests).toBe(0);
    expect([overview.topRoutes, overview.topConsumers]).toEqual([[], []]);
    expect(overview.timeSeries.every((bucket) => bucket.requests === 0)).toBe(true);
  });

  it("are deleted at the same age as the rows, without changing what is still in range", async () => {
    await insert(randomLogs(tenantA, 1_000));
    const before = (await getAnalyticsOverview(tenantA, "7d")).summary.totalRequests;
    expect(await runRetention()).toBe(true);
    await redis.flushdb();
    // A row may leave the range between the two reads.
    expect(before - (await getAnalyticsOverview(tenantA, "7d")).summary.totalRequests).toBeLessThanOrEqual(1);
    const [{ old }] = await db.execute<{ old: number }>(sql`
      select (select count(*) from request_rollups where hour < now() - interval '7 days 1 minute')::int
        + (select count(*) from request_key_rollups where hour < now() - interval '7 days 1 minute')::int as old`);
    expect(old).toBe(0);
  });

  it("are filled by the migration for rows that were already there", async () => {
    // By name: the number in front can change when branches are combined.
    const file = readdirSync("drizzle").find((name) => name.endsWith("_request_rollup_trigger.sql"))!;
    const statements = readFileSync(`drizzle/${file}`, "utf8").split("--> statement-breakpoint");
    await insert([...randomLogs(tenantA, 1_000), ...randomLogs(tenantB, 500)]);
    const fromTrigger = await rollups();
    expect(fromTrigger.length).toBeGreaterThan(500);

    const undo = new Error("Rolled back on purpose");
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`drop trigger request_logs_rollup on request_logs`);
        await tx.execute(sql`drop function add_to_request_rollups`);
        await tx.execute(sql`truncate request_rollups, request_key_rollups`);
        for (const statement of statements) await tx.execute(sql.raw(statement));
        const [{ same }] = await tx.execute<{ same: number }>(sql`select sum(requests)::int as same from request_rollups`);
        expect(same).toBe(1_500);
        const backfilled = await tx.execute(sql`
          select tenant_id, hour, route_prefix as name, latency_ms, requests, errors, rate_limited, latency_sum from request_rollups
          union all
          select tenant_id, hour, api_key_id::text, null, requests, null, rate_limited, null from request_key_rollups
          order by 1, 2, 3, 4`);
        expect([...backfilled]).toEqual([...fromTrigger]);
        throw undo;
      }),
    ).rejects.toBe(undo);
  });
});
