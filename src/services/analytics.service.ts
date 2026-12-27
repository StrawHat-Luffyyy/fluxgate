import { sql } from "drizzle-orm";
import { analyticsDb } from "../db/index.js";
import { AppError } from "../lib/AppError.js";
import { cacheGet, cacheSet } from "../redis/cache.js";

const HOUR_MS = 60 * 60 * 1000;

export const ANALYTICS_RANGES = {
  "1h": { ms: HOUR_MS, bucketMs: 60 * 1000 },
  "24h": { ms: 24 * HOUR_MS, bucketMs: HOUR_MS },
  "7d": { ms: 7 * 24 * HOUR_MS, bucketMs: 6 * HOUR_MS },
} as const;

export type AnalyticsRange = keyof typeof ANALYTICS_RANGES;

const TOP_N = 10;

type Row = Record<string, unknown>;

const CACHE_TTL_SECONDS = 10;
const STATEMENT_TIMEOUT_MS = 5_000;

const num = (value: unknown) => (value === null || value === undefined ? 0 : Number(value));

// No traffic means no latency, which is different from a latency of zero.
const numOrNull = (value: unknown) => (value === null || value === undefined ? null : Number(value));

/**
 * What percentile_cont returns, but from counts per latency instead of one row per request:
 * `running` is the number of requests up to this latency, `measured` the number in the group.
 */
const percentile = (fraction: number) => {
  const at = (round: "floor" | "ceil") =>
    `min(latency_ms) filter (where running > ${round}(${fraction} * (measured - 1)))`;
  return sql.raw(`${at("floor")} + mod(${fraction} * (max(measured) - 1), 1) * (${at("ceil")} - ${at("floor")})`);
};

/**
 * Every number here is an aggregate of real rows in request_logs, anomalies and incidents,
 * and the tenant filter is in each part of each query.
 *
 * Whole hours are read from the hourly rollups, because a busy tenant has millions of rows
 * in 7 days. The part of an hour at the start of the range, and all of the 1h range, are
 * read from request_logs.
 */
const queryOverview = async (tenantId: string, range: AnalyticsRange) => {
  const { ms, bucketMs } = ANALYTICS_RANGES[range];
  const now = Date.now();
  const start = now - ms;
  const since = sql`${new Date(start).toISOString()}::timestamptz`;
  const rolledUpFrom =
    range === "1h"
      ? sql`'infinity'::timestamptz`
      : sql`${new Date(Math.ceil(start / HOUR_MS) * HOUR_MS).toISOString()}::timestamptz`;
  const bucketOf = (time: "hour" | "created_at" | "detected_at" | "started_at") =>
    sql`date_bin(${bucketMs} * interval '1 millisecond', ${sql.identifier(time)}, 'epoch'::timestamptz)`;
  const rollups = sql`where tenant_id = ${tenantId} and hour >= ${rolledUpFrom}`;
  const logs = sql`
    from request_logs
    where tenant_id = ${tenantId} and created_at >= ${since} and created_at < ${rolledUpFrom}`;

  // One transaction, so one connection, with settings that are local to it because
  // connection poolers refuse them at startup.
  const [groups, anomalyBuckets, incidentBuckets, consumers] = await analyticsDb.transaction(async (db) => {
    // Compiling takes longer than these queries do, and with the default work_mem a busy
    // tenant's 7 days are sorted on disk. This pool has two connections, so 32 MB is safe.
    await db.execute(sql`
      select set_config('statement_timeout', ${String(STATEMENT_TIMEOUT_MS)}, true),
        set_config('jit', 'off', true), set_config('work_mem', '32MB', true)
    `);
    return [
      // The totals, the chart and the routes, in one pass. A latency of -1 means that no
      // upstream was called: a 429 answered in a millisecond says nothing about upstream
      // latency and would flatter the p50.
      await db.execute(sql`
        with cells as (
          select ${bucketOf("hour")} as bucket, route_prefix, latency_ms, requests, errors, rate_limited, latency_sum
          from request_rollups ${rollups}
          union all
          select ${bucketOf("created_at")}, route_prefix, case when upstream_called then latency_ms else -1 end,
            1, (status_code >= 500)::int, rate_limited::int, case when upstream_called then latency_ms else 0 end
          ${logs}
        ),
        latencies as (
          select grouping(bucket) = 0 as is_bucket, grouping(route_prefix) = 0 as is_route,
            bucket, route_prefix, latency_ms, sum(requests) as requests, sum(errors) as errors,
            sum(rate_limited) as rate_limited, sum(latency_sum) as latency_sum
          from cells
          group by grouping sets ((latency_ms), (bucket, latency_ms), (route_prefix, latency_ms))
        ),
        ranked as (
          select *,
            sum(requests) filter (where latency_ms >= 0)
              over (partition by is_bucket, is_route, bucket, route_prefix order by latency_ms) as running,
            sum(requests) filter (where latency_ms >= 0)
              over (partition by is_bucket, is_route, bucket, route_prefix) as measured
          from latencies
        ),
        summaries as (
          select is_bucket, is_route, bucket, route_prefix,
            sum(requests) as requests,
            sum(errors) as errors,
            sum(rate_limited) as rate_limited,
            sum(latency_sum) / max(measured) as avg_latency,
            ${percentile(0.5)} as p50,
            ${percentile(0.95)} as p95,
            ${percentile(0.99)} as p99,
            row_number() over (partition by is_route order by sum(requests) desc, route_prefix) as position
          from ranked
          group by is_bucket, is_route, bucket, route_prefix
        )
        select * from summaries where not is_route or position <= ${TOP_N} order by position
      `),
      await db.execute(sql`
        select ${bucketOf("detected_at")} as bucket, count(*) as total, count(*) filter (where status = 'open') as open
        from anomalies
        where tenant_id = ${tenantId} and detected_at >= ${since}
        group by 1
      `),
      await db.execute(sql`
        select ${bucketOf("started_at")} as bucket, count(*) as total
        from incidents
        where tenant_id = ${tenantId} and started_at >= ${since}
        group by 1
      `),
      await db.execute(sql`
        with cells as (
          select api_key_id, requests, rate_limited from request_key_rollups ${rollups}
          union all
          select api_key_id, 1, rate_limited::int ${logs}
        ),
        top as (
          select api_key_id, sum(requests) as requests, sum(rate_limited) as rate_limited
          from cells group by api_key_id order by requests desc, api_key_id limit ${TOP_N}
        )
        select t.*, k.name, k.hint
        from top t
        left join api_keys k on k.id = t.api_key_id and k.tenant_id = ${tenantId}
        order by t.requests desc, t.api_key_id
      `),
    ] as unknown as Row[][];
  });

  const totals = groups.find((row) => !row.is_bucket && !row.is_route);
  const total = num(totals?.requests);
  const byTime = (rows: Row[]) => new Map(rows.map((row) => [new Date(row.bucket as string).getTime(), row]));
  const requestsAt = byTime(groups.filter((row) => row.is_bucket));
  const anomaliesAt = byTime(anomalyBuckets);
  const incidentsAt = byTime(incidentBuckets);
  const sumOf = (rows: Row[], column: string) => rows.reduce((sum, row) => sum + num(row[column]), 0);

  // Every bucket is listed, so that charts show a gap as zero traffic.
  const times: number[] = [];
  for (let time = Math.floor(start / bucketMs) * bucketMs; time <= now; time += bucketMs) times.push(time);

  return {
    range,
    summary: {
      totalRequests: total,
      errorCount: num(totals?.errors),
      errorRate: total === 0 ? 0 : num(totals?.errors) / total,
      rateLimitedCount: num(totals?.rate_limited),
      avgLatencyMs: numOrNull(totals?.avg_latency),
      p50LatencyMs: numOrNull(totals?.p50),
      p95LatencyMs: numOrNull(totals?.p95),
      p99LatencyMs: numOrNull(totals?.p99),
      totalAnomalies: sumOf(anomalyBuckets, "total"),
      openAnomalies: sumOf(anomalyBuckets, "open"),
    },
    timeSeries: times.map((time) => {
      const row = requestsAt.get(time);
      return {
        time: new Date(time).toISOString(),
        requests: num(row?.requests),
        errors: num(row?.errors),
        rateLimited: num(row?.rate_limited),
        p50LatencyMs: numOrNull(row?.p50),
        p95LatencyMs: numOrNull(row?.p95),
        p99LatencyMs: numOrNull(row?.p99),
        anomalies: num(anomaliesAt.get(time)?.total),
        // Those that started then, so that adding up the buckets counts each once.
        incidentsStarted: num(incidentsAt.get(time)?.total),
      };
    }),
    topRoutes: groups
      .filter((row) => row.is_route)
      .map((row) => ({
        routePrefix: row.route_prefix as string,
        requests: num(row.requests),
        errors: num(row.errors),
        p95LatencyMs: numOrNull(row.p95),
      })),
    topConsumers: consumers.map((row) => ({
      apiKeyId: row.api_key_id as string,
      name: (row.name as string | null) ?? "Unknown key",
      hint: (row.hint as string | null) ?? "",
      requests: num(row.requests),
      rateLimited: num(row.rate_limited),
    })),
  };
};

export type AnalyticsOverview = Awaited<ReturnType<typeof queryOverview>>;

const loadOverview = async (
  key: string,
  tenantId: string,
  range: AnalyticsRange,
): Promise<AnalyticsOverview> => {
  const cached = await cacheGet(key);
  if (cached) return JSON.parse(cached) as AnalyticsOverview;

  try {
    const overview = await queryOverview(tenantId, range);
    await cacheSet(key, JSON.stringify(overview), CACHE_TTL_SECONDS);
    return overview;
  } catch (err) {
    if ((err as { cause?: { code?: string } }).cause?.code === "57014") {
      throw AppError.serviceUnavailable("Analytics query timed out", "ANALYTICS_TIMEOUT");
    }
    throw err;
  }
};

const inFlight = new Map<string, Promise<AnalyticsOverview>>();

/**
 * Cached briefly, because dashboards poll and the query is heavy. Requests that arrive
 * while it runs share its result, or an expired entry would start one query per open tab.
 *
 * Everything that changes the result must be in the key: it decides who sees whose data.
 */
export const getAnalyticsOverview = (
  tenantId: string,
  range: AnalyticsRange = "24h",
): Promise<AnalyticsOverview> => {
  const key = `fluxgate:analytics:${tenantId}:${range}`;
  let overview = inFlight.get(key);
  if (!overview) {
    // Removed on failure too, so that the next request tries again.
    overview = loadOverview(key, tenantId, range).finally(() => inFlight.delete(key));
    inFlight.set(key, overview);
  }
  return overview;
};
