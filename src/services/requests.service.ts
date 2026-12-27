import { and, desc, eq, gte, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import { analyticsDb, db } from "../db/index.js";
import { anomalies, apiKeys, requestLogs } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { cacheGet, cacheSet } from "../redis/cache.js";
import { ANALYTICS_RANGES, type AnalyticsRange } from "./analytics.service.js";
import { listIncidents } from "./incident.service.js";

const STATEMENT_TIMEOUT_MS = 5_000;
const PULSE_CACHE_SECONDS = 5;
const PREVIOUS_CACHE_SECONDS = 60;
const ROUTES_CACHE_SECONDS = 10;
const TOP_ROUTES = 10;
const PULSE_WINDOW_MINUTES = 15;
// The navigation shows "99+" from here, so counting further would be wasted work.
const OPEN_ANOMALIES_CAP = 100;
/** As many as the overview names. The rest are only counted. */
const PULSE_INCIDENTS = 3;

export type StatusFilter = "2xx" | "3xx" | "4xx" | "5xx" | "limited" | number;

export interface RequestCursor {
  createdAt: string;
  id: string;
}

export interface RequestFilter {
  from: Date;
  to?: Date;
  route?: string;
  status?: StatusFilter;
  keyId?: string;
  minLatencyMs?: number;
  maxLatencyMs?: number;
  cursor?: RequestCursor;
  limit: number;
}

type AnalyticsTx = Parameters<Parameters<typeof analyticsDb.transaction>[0]>[0];

/**
 * On the small analytics pool with a time limit: a filter that matches almost nothing can
 * read every row in its window, and must not take connections that authentication needs.
 */
const bounded = async <T>(run: (tx: AnalyticsTx) => Promise<T>): Promise<T> => {
  try {
    return await analyticsDb.transaction(async (tx) => {
      await tx.execute(sql.raw(`set local statement_timeout = ${STATEMENT_TIMEOUT_MS}`));
      return run(tx);
    });
  } catch (err) {
    if ((err as { cause?: { code?: string } }).cause?.code === "57014") {
      throw AppError.serviceUnavailable(
        "This search took too long. Choose a shorter time range.",
        "REQUESTS_TIMEOUT",
      );
    }
    throw err;
  }
};

const statusCondition = (status: StatusFilter): SQL => {
  if (status === "limited") return eq(requestLogs.rateLimited, true);
  if (typeof status === "number") return eq(requestLogs.statusCode, status);
  const floor = Number(status[0]) * 100;
  return and(gte(requestLogs.statusCode, floor), lt(requestLogs.statusCode, floor + 100))!;
};

const requestColumns = {
  requestId: requestLogs.requestId,
  createdAt: requestLogs.createdAt,
  method: requestLogs.method,
  routePrefix: requestLogs.routePrefix,
  statusCode: requestLogs.statusCode,
  latencyMs: requestLogs.latencyMs,
  requestBytes: requestLogs.requestBytes,
  responseBytes: requestLogs.responseBytes,
  rateLimited: requestLogs.rateLimited,
  upstreamCalled: requestLogs.upstreamCalled,
  apiKeyId: requestLogs.apiKeyId,
};

/** Newest first. `(created_at, request_id)` is unique, so rows arriving meanwhile move nothing. */
export const listRequests = (tenantId: string, filter: RequestFilter) =>
  bounded(async (tx) => {
    const conditions = [eq(requestLogs.tenantId, tenantId), gte(requestLogs.createdAt, filter.from)];
    if (filter.to) conditions.push(lt(requestLogs.createdAt, filter.to));
    if (filter.route) conditions.push(eq(requestLogs.routePrefix, filter.route));
    if (filter.status) conditions.push(statusCondition(filter.status));
    if (filter.keyId) conditions.push(eq(requestLogs.apiKeyId, filter.keyId));
    if (filter.minLatencyMs !== undefined) {
      conditions.push(gte(requestLogs.latencyMs, filter.minLatencyMs));
    }
    if (filter.maxLatencyMs !== undefined) {
      conditions.push(lte(requestLogs.latencyMs, filter.maxLatencyMs));
    }
    if (filter.cursor) {
      conditions.push(
        sql`(${requestLogs.createdAt}, ${requestLogs.requestId}) < (${filter.cursor.createdAt}::timestamptz, ${filter.cursor.id}::uuid)`,
      );
    }

    const rows = await tx
      .select({
        ...requestColumns,
        // Microseconds, which a JavaScript Date drops.
        cursorAt: sql<string>`to_char(${requestLogs.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(requestLogs)
      .where(and(...conditions))
      .orderBy(desc(requestLogs.createdAt), desc(requestLogs.requestId))
      .limit(filter.limit);
    if (rows.length === 0) return [];

    // Not a join: with one, Postgres may sort every matching row before cutting the page.
    const keys = await tx
      .select({ id: apiKeys.id, name: apiKeys.name, hint: apiKeys.hint })
      .from(apiKeys)
      .where(
        and(
          eq(apiKeys.tenantId, tenantId),
          inArray(apiKeys.id, [...new Set(rows.map((row) => row.apiKeyId))]),
        ),
      );
    const keyById = new Map(keys.map((key) => [key.id, key]));
    return rows.map((row) => ({
      ...row,
      keyName: keyById.get(row.apiKeyId)?.name ?? null,
      keyHint: keyById.get(row.apiKeyId)?.hint ?? null,
    }));
  });

export const getRequest = async (tenantId: string, requestId: string) => {
  const [row] = await db
    .select({
      request: { ...requestColumns, keyName: apiKeys.name, keyHint: apiKeys.hint },
      anomaly: { id: anomalies.id, status: anomalies.status, message: anomalies.message },
    })
    .from(requestLogs)
    .leftJoin(apiKeys, and(eq(apiKeys.id, requestLogs.apiKeyId), eq(apiKeys.tenantId, tenantId)))
    .leftJoin(anomalies, and(eq(anomalies.tenantId, tenantId), eq(anomalies.requestId, requestId)))
    .where(and(eq(requestLogs.requestId, requestId), eq(requestLogs.tenantId, tenantId)))
    .limit(1);
  if (!row) throw AppError.notFound("Request not found");
  return row;
};

const cached = async <T>(key: string, ttlSeconds: number, load: () => Promise<T>): Promise<T> => {
  const hit = await cacheGet(key);
  if (hit) return JSON.parse(hit) as T;
  const value = await load();
  await cacheSet(key, JSON.stringify(value), ttlSeconds);
  return value;
};

type Row = Record<string, unknown>;
const rowsOf = (result: unknown) => result as Row[];

const getRecentTraffic = (tenantId: string) =>
  cached(`fluxgate:requests:pulse:${tenantId}`, PULSE_CACHE_SECONDS, () =>
    bounded(async (tx) => {
      const since = new Date(Date.now() - PULSE_WINDOW_MINUTES * 60_000).toISOString();
      const [recent] = rowsOf(
        await tx.execute(sql`
          select
            count(*) as requests,
            count(*) filter (where status_code >= 500) as failed,
            count(*) filter (where rate_limited) as limited
          from request_logs
          where tenant_id = ${tenantId} and created_at >= ${since}::timestamptz
        `),
      );
      const [worst] = rowsOf(
        await tx.execute(sql`
          select route_prefix, count(*) as failed
          from request_logs
          where tenant_id = ${tenantId} and created_at >= ${since}::timestamptz and status_code >= 500
          group by route_prefix
          order by failed desc, route_prefix
          limit 1
        `),
      );
      const [ever] = rowsOf(
        await tx.execute(sql`
          select
            (select max(created_at) from request_logs where tenant_id = ${tenantId}) as last_at,
            exists (
              select 1 from request_logs where tenant_id = ${tenantId} and upstream_called
            ) as proxied
        `),
      );
      return {
        windowMinutes: PULSE_WINDOW_MINUTES,
        recent: {
          requests: Number(recent.requests),
          failed: Number(recent.failed),
          limited: Number(recent.limited),
          worstRoute: worst
            ? { routePrefix: worst.route_prefix as string, failed: Number(worst.failed) }
            : null,
        },
        lastRequestAt: ever.last_at ? new Date(ever.last_at as string).toISOString() : null,
        hasProxied: ever.proxied as boolean,
      };
    }),
  );

/** Cheap enough for every page to poll: what is happening now, whatever range is on screen. */
export const getPulse = async (tenantId: string) => {
  const traffic = await getRecentTraffic(tenantId);
  // Not cached, like the count below: someone who resolves an incident expects this to follow
  // at once. One after the other, because these connections are shared with authentication.
  const { incidents, activeCount } = await listIncidents(tenantId, {
    status: "active",
    limit: PULSE_INCIDENTS,
  });
  const [open] = rowsOf(
    await db.execute(sql`
      select count(*) as total from (
        select 1 from anomalies
        where tenant_id = ${tenantId} and status = 'open'
        limit ${OPEN_ANOMALIES_CAP}
      ) as capped
    `),
  );
  return { ...traffic, openAnomalies: Number(open.total), activeIncidents: activeCount, incidents };
};

/**
 * What became of the requests on each route. Most failures first, so that a quiet route that
 * is entirely broken is not hidden behind the busy ones.
 */
export const getRouteOutcomes = (tenantId: string, range: AnalyticsRange) =>
  cached(`fluxgate:requests:routes:${tenantId}:${range}`, ROUTES_CACHE_SECONDS, async () => {
    const since = new Date(Date.now() - ANALYTICS_RANGES[range].ms).toISOString();
    const rows = await bounded(async (tx) =>
      rowsOf(
        await tx.execute(sql`
          select
            route_prefix,
            count(*) as requests,
            count(*) filter (where status_code >= 500) as failed,
            count(*) filter (where rate_limited) as limited,
            percentile_cont(0.95) within group (order by latency_ms) filter (where upstream_called) as p95
          from request_logs
          where tenant_id = ${tenantId} and created_at >= ${since}::timestamptz
          group by route_prefix
          order by failed desc, requests desc, route_prefix
          limit ${TOP_ROUTES}
        `),
      ),
    );
    return {
      range,
      routes: rows.map((row) => ({
        routePrefix: row.route_prefix as string,
        requests: Number(row.requests),
        failed: Number(row.failed),
        limited: Number(row.limited),
        p95LatencyMs: row.p95 === null ? null : Number(row.p95),
      })),
    };
  });

/**
 * Totals for the period just before the one the overview shows. Null unless the logs reach
 * back past its start: compared with part of a period, any traffic would look like growth.
 * Logs are kept for 7 days, so the 7-day range never has one.
 */
export const getPreviousTotals = (tenantId: string, range: AnalyticsRange) =>
  cached(`fluxgate:requests:previous:${tenantId}:${range}`, PREVIOUS_CACHE_SECONDS, async () => {
    const { ms } = ANALYTICS_RANGES[range];
    const now = Date.now();
    const from = new Date(now - 2 * ms).toISOString();
    const to = new Date(now - ms).toISOString();
    const previous = await bounded(async (tx) => {
      const [oldest] = rowsOf(
        await tx.execute(sql`
          select 1 from request_logs
          where tenant_id = ${tenantId} and created_at < ${from}::timestamptz
          limit 1
        `),
      );
      if (!oldest) return null;
      const [totals] = rowsOf(
        await tx.execute(sql`
          select
            count(*) as requests,
            count(*) filter (where status_code >= 500) as failed,
            count(*) filter (where rate_limited) as limited,
            percentile_cont(0.95) within group (order by latency_ms) filter (where upstream_called) as p95
          from request_logs
          where tenant_id = ${tenantId}
            and created_at >= ${from}::timestamptz
            and created_at < ${to}::timestamptz
        `),
      );
      return {
        requests: Number(totals.requests),
        failed: Number(totals.failed),
        limited: Number(totals.limited),
        p95LatencyMs: totals.p95 === null ? null : Number(totals.p95),
      };
    });
    return { range, previous };
  });
