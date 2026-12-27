import { and, desc, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { analyticsDb, db } from "../db/index.js";
import { anomalies, incidents, requestLogs } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { createChildLogger } from "../lib/logger.js";
import { incidentTransitions } from "../monitoring/metrics.js";
import { recordAudit, type Actor, type Tx } from "./audit.service.js";
import { createDeliveries, enqueueDeliveries } from "./webhook.service.js";

const log = createChildLogger("incident-service");

const MINUTE_MS = 60_000;
/** Flagged requests: this long without another one, and the incident is over. */
export const REQUEST_QUIET_MS = 10 * MINUTE_MS;
/**
 * A window detector says itself when its incident ends, and reports every 5 minutes until
 * then. This only covers a consumer that is gone, so it is longer than a deployment.
 */
export const REPORT_SILENCE_MS = 30 * MINUTE_MS;

const SWEEP_INTERVAL_MS = 30_000;
const SWEEP_BATCH = 100;
const MAX_REQUEST_IDS = 10;
const REQUESTS_TIMEOUT_MS = 5_000;

export type Incident = typeof incidents.$inferSelect;
export type IncidentStatus = Incident["status"];

export interface IncidentKey {
  tenantId: string;
  routePrefix: string;
  signal: string;
}

/** What a window detector reports. Times are event time, in the consumer's words. */
export interface IncidentReport {
  state: "firing" | "resolved";
  startedAt: Date;
  windowEnd: Date;
  endedAt: Date;
  observed: number;
  peak: number;
  baseline: number;
  threshold: number;
  statistic: string;
  requestIds: string[];
  resolution?: string;
}

/** One flagged request. */
export interface Evidence {
  requestId: string;
  occurredAt: Date;
  detector: string;
  summary: string;
  statistic: string;
  value: number;
  baseline?: number;
  threshold?: number;
  occurrences: number;
}

export interface Change {
  incident: Incident;
  /** Set when webhooks have to go out: the first report and the last one, not those between. */
  event?: "incident.opened" | "incident.resolved";
  deliveries: { id: string; tenantId: string }[];
}

const KNOWN_SIGNALS = new Set(["error_rate", "auth_failures", "latency", "volume", "payload"]);

/** One incident can be fed by a window and by single requests, which measure different things. */
const highest = (incident: Incident, statistic: string, value: number) =>
  incident.statistic === statistic ? Math.max(incident.peak, value) : incident.peak;
const fromNow = (ms: number) => new Date(Date.now() + ms);
const later = (a: Date, b: Date) => (a > b ? a : b);
const mergeIds = (known: string[], more: string[]) =>
  [...new Set([...known, ...more])].slice(0, MAX_REQUEST_IDS);

const publicIncident = (row: Incident) => ({
  id: row.id,
  signal: row.signal,
  routePrefix: row.routePrefix || null,
  status: row.status,
  detector: row.detector,
  summary: row.summary,
  statistic: row.statistic,
  baseline: row.baseline,
  threshold: row.threshold,
  observed: row.observed,
  peak: row.peak,
  eventCount: row.eventCount,
  startedAt: row.startedAt,
  lastSeenAt: row.lastSeenAt,
  endedAt: row.endedAt,
  resolution: row.resolution,
  acknowledgedAt: row.acknowledgedAt,
  acknowledgedBy: row.acknowledgedBy,
  resolvedAt: row.resolvedAt,
  resolvedBy: row.resolvedBy,
  createdAt: row.createdAt,
});

const deliver = (tx: Tx, incident: Incident, event: "incident.opened" | "incident.resolved") => {
  const { id, acknowledgedBy: _, resolvedBy: __, createdAt: ___, ...rest } = publicIncident(incident);
  return createDeliveries(tx, incident.tenantId, event, {
    incidentId: id,
    ...rest,
    requestIds: incident.requestIds,
  });
};

/**
 * Serialises everything about one tenant, route and signal, and returns its newest
 * incident. The unique index alone would stop a second open incident, but not a late
 * report from reopening one that has just been resolved.
 */
const lockNewest = async (tx: Tx, key: IncidentKey): Promise<Incident | undefined> => {
  const name = JSON.stringify([key.tenantId, key.routePrefix, key.signal]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${name}, 0))`);
  const [newest] = await tx
    .select()
    .from(incidents)
    .where(
      and(
        eq(incidents.tenantId, key.tenantId),
        eq(incidents.routePrefix, key.routePrefix),
        eq(incidents.signal, key.signal),
      ),
    )
    .orderBy(desc(incidents.createdAt))
    .limit(1)
    // A person or the sweeper can resolve it without holding the lock above.
    .for("update");
  return newest;
};

const update = async (tx: Tx, incident: Incident, changes: Partial<Incident>) => {
  const [row] = await tx
    .update(incidents)
    .set({ ...changes, updatedAt: new Date() })
    .where(and(eq(incidents.id, incident.id), eq(incidents.tenantId, incident.tenantId)))
    .returning();
  return row;
};

const open = async (tx: Tx, values: Omit<typeof incidents.$inferInsert, "createdAt">): Promise<Change> => {
  // Not the default now(), which is when the transaction began: it may have waited for the
  // lock since, and lockNewest sorts by this.
  const [incident] = await tx.insert(incidents).values({ ...values, createdAt: new Date() }).returning();
  return { incident, event: "incident.opened", deliveries: await deliver(tx, incident, "incident.opened") };
};

/**
 * Applies a window detector's report. Reports can arrive twice, or again after a replay:
 * each says up to when it has seen traffic, so an old one is recognised and changes nothing.
 */
export const applyReport = async (
  tx: Tx,
  key: IncidentKey,
  summary: string,
  report: IncidentReport,
): Promise<Change | null> => {
  const newest = await lockNewest(tx, key);
  const active = newest && newest.status !== "resolved" ? newest : undefined;

  if (report.state === "resolved") {
    if (!active || report.windowEnd < active.lastSeenAt) return null;
    const incident = await update(tx, active, {
      status: "resolved",
      resolution: report.resolution ?? "recovered",
      resolvedAt: new Date(),
      endedAt: report.endedAt,
      lastSeenAt: report.windowEnd,
      observed: active.statistic === report.statistic ? report.observed : active.observed,
      peak: highest(active, report.statistic, report.peak),
    });
    return { incident, event: "incident.resolved", deliveries: await deliver(tx, incident, "incident.resolved") };
  }

  if (active) {
    const isNews = report.windowEnd > active.lastSeenAt && active.statistic === report.statistic;
    const incident = await update(tx, active, {
      observed: isNews ? report.observed : active.observed,
      lastSeenAt: later(active.lastSeenAt, report.windowEnd),
      expiresAt: later(active.expiresAt, fromNow(REPORT_SILENCE_MS)),
      peak: highest(active, report.statistic, report.peak),
      requestIds: mergeIds(active.requestIds, report.requestIds),
    });
    return { incident, deliveries: [] };
  }

  if (newest) {
    // Resolved by a person while the problem goes on: they know, so the rest of this
    // episode stays quiet. The next one counts again.
    const dismissed = newest.resolution === "manual" && report.startedAt <= newest.resolvedAt!;
    if (dismissed || report.windowEnd <= newest.lastSeenAt) return null;
  }
  return open(tx, {
    ...key,
    // The alert names one that a gateway from before incidents accepts. See docs/adr/0005.
    detector: "window",
    summary,
    statistic: report.statistic,
    baseline: report.baseline,
    threshold: report.threshold,
    observed: report.observed,
    peak: report.peak,
    requestIds: mergeIds([], report.requestIds),
    startedAt: report.startedAt,
    lastSeenAt: report.windowEnd,
    expiresAt: fromNow(REPORT_SILENCE_MS),
  });
};

/** Adds a flagged request to the open incident, or opens one. Duplicates never get here. */
export const attachEvidence = async (tx: Tx, key: IncidentKey, evidence: Evidence): Promise<Change> => {
  const newest = await lockNewest(tx, key);
  if (newest) {
    const active = newest.status !== "resolved";
    const justDismissed =
      newest.resolution === "manual" && newest.resolvedAt!.getTime() > Date.now() - REQUEST_QUIET_MS;
    // The last case is a backlog: this request is from before that incident ended.
    if (active || justDismissed || evidence.occurredAt <= newest.lastSeenAt) {
      const incident = await update(tx, newest, {
        eventCount: newest.eventCount + evidence.occurrences,
        peak: highest(newest, evidence.statistic, evidence.value),
        requestIds: mergeIds(newest.requestIds, [evidence.requestId]),
        ...(active
          ? {
              lastSeenAt: later(newest.lastSeenAt, evidence.occurredAt),
              expiresAt: later(newest.expiresAt, fromNow(REQUEST_QUIET_MS)),
            }
          : {}),
      });
      return { incident, deliveries: [] };
    }
  }
  return open(tx, {
    ...key,
    detector: evidence.detector,
    summary: evidence.summary,
    statistic: evidence.statistic,
    baseline: evidence.baseline,
    threshold: evidence.threshold,
    observed: evidence.value,
    peak: evidence.value,
    eventCount: evidence.occurrences,
    requestIds: [evidence.requestId],
    startedAt: evidence.occurredAt,
    lastSeenAt: evidence.occurredAt,
    expiresAt: fromNow(REQUEST_QUIET_MS),
  });
};

/** Call after commit. */
export const announce = async ({ incident, event, deliveries }: Change) => {
  if (!event) return;
  const transition = event === "incident.opened" ? "opened" : "resolved";
  // The signal comes from another service, and a metric label must stay bounded.
  incidentTransitions.inc({ signal: KNOWN_SIGNALS.has(incident.signal) ? incident.signal : "other", transition });
  log.info(
    {
      tenantId: incident.tenantId,
      incidentId: incident.id,
      signal: incident.signal,
      route: incident.routePrefix,
      resolution: incident.resolution,
    },
    `Incident ${transition}`,
  );
  await enqueueDeliveries(deliveries);
};

/**
 * Ends incidents nothing has been heard of for too long: flagged requests that stopped,
 * or a consumer that is gone. Safe on several gateways at once, because the update only
 * matches a row that is still open, and so only one of them sends the webhook.
 */
export const expireIncidents = async (now = new Date()) => {
  const changes = await db.transaction(async (tx) => {
    const due = await tx
      .select({ id: incidents.id })
      .from(incidents)
      .where(and(ne(incidents.status, "resolved"), lt(incidents.expiresAt, now)))
      .orderBy(incidents.expiresAt)
      .limit(SWEEP_BATCH)
      .for("update", { skipLocked: true });
    if (due.length === 0) return [];
    const rows = await tx
      .update(incidents)
      .set({
        status: "resolved",
        resolution: "quiet",
        resolvedAt: now,
        endedAt: sql`${incidents.lastSeenAt}`,
        updatedAt: now,
      })
      .where(inArray(incidents.id, due.map(({ id }) => id)))
      .returning();
    const result: Change[] = [];
    for (const incident of rows) {
      result.push({ incident, event: "incident.resolved", deliveries: await deliver(tx, incident, "incident.resolved") });
    }
    return result;
  });
  for (const change of changes) await announce(change);
  return changes.length;
};

let timer: NodeJS.Timeout | undefined;

export const startIncidentSweeper = () => {
  let running = false;
  const sweep = async () => {
    if (running) return;
    running = true;
    await expireIncidents().catch((err) => log.warn({ err }, "Incident sweep failed"));
    running = false;
  };
  void sweep();
  timer = setInterval(() => void sweep(), SWEEP_INTERVAL_MS);
  timer.unref();
};

export const stopIncidentSweeper = () => clearInterval(timer);

export interface TimeCursor {
  at: Date;
  id: string;
}

export interface IncidentFilter {
  status?: IncidentStatus | "active";
  signal?: string;
  routePrefix?: string;
  cursor?: TimeCursor;
  limit: number;
}

export const listIncidents = async (tenantId: string, filter: IncidentFilter) => {
  const conditions = [eq(incidents.tenantId, tenantId)];
  if (filter.status === "active") conditions.push(ne(incidents.status, "resolved"));
  else if (filter.status) conditions.push(eq(incidents.status, filter.status));
  if (filter.signal) conditions.push(eq(incidents.signal, filter.signal));
  if (filter.routePrefix) conditions.push(eq(incidents.routePrefix, filter.routePrefix));
  if (filter.cursor) {
    conditions.push(
      sql`(${incidents.startedAt}, ${incidents.id}) < (${filter.cursor.at.toISOString()}::timestamptz, ${filter.cursor.id}::uuid)`,
    );
  }
  const [rows, activeCount] = await Promise.all([
    db
      .select()
      .from(incidents)
      .where(and(...conditions))
      .orderBy(desc(incidents.startedAt), desc(incidents.id))
      .limit(filter.limit),
    db.$count(incidents, and(eq(incidents.tenantId, tenantId), ne(incidents.status, "resolved"))),
  ]);
  return { incidents: rows.map(publicIncident), activeCount };
};

const findIncident = async (tenantId: string, id: string, from: Tx | typeof db = db) => {
  const [row] = await from
    .select()
    .from(incidents)
    .where(and(eq(incidents.id, id), eq(incidents.tenantId, tenantId)))
    .limit(1);
  if (!row) throw AppError.notFound("Incident not found");
  return row;
};

/**
 * Which logged requests belong to an incident, in the terms of a request filter. Null for
 * what does not apply. The request log is kept for 7 days, incidents for 90.
 */
const affectedRequests = (row: Incident) => ({
  routePrefix: row.routePrefix || null,
  from: row.startedAt,
  to: row.endedAt,
  statusCodes: row.signal === "auth_failures" ? [401, 403] : null,
  minStatusCode: row.signal === "error_rate" ? 500 : null,
  minLatencyMs: row.signal === "latency" ? row.threshold : null,
  minBytes: row.signal === "payload" ? row.threshold : null,
});

export const getIncident = async (tenantId: string, id: string) => {
  const row = await findIncident(tenantId, id);
  return { ...publicIncident(row), requestIds: row.requestIds, affectedRequests: affectedRequests(row) };
};

export const listIncidentRequests = async (
  tenantId: string,
  id: string,
  options: { cursor?: TimeCursor; limit: number },
) => {
  const row = await findIncident(tenantId, id);
  const { routePrefix, statusCodes, minStatusCode, minLatencyMs, minBytes, ...range } = affectedRequests(row);
  // A second to spare on both sides, because times and latencies are rounded.
  const from = new Date(range.from.getTime() - 1_000).toISOString();
  const to = new Date((range.to?.getTime() ?? Date.now()) + 1_000).toISOString();
  const conditions = [
    eq(requestLogs.tenantId, tenantId),
    // Logged with the time it arrived, while detectors use the time it was answered. This
    // line is for the index, and the one below is exact.
    sql`${requestLogs.createdAt} between ${from}::timestamptz - interval '10 minutes' and ${to}::timestamptz`,
  ];
  if (routePrefix) conditions.push(eq(requestLogs.routePrefix, routePrefix));
  if (row.signal !== "volume") conditions.push(eq(requestLogs.upstreamCalled, true));
  if (statusCodes) conditions.push(inArray(requestLogs.statusCode, statusCodes));
  if (minStatusCode) conditions.push(sql`${requestLogs.statusCode} >= ${minStatusCode}`);
  // Thresholds are computed, so they have fractions, and without the cast Postgres reads the
  // parameter as the type of the column and refuses it.
  if (minLatencyMs) conditions.push(sql`${requestLogs.latencyMs} >= ${minLatencyMs}::float8`);
  if (minBytes) conditions.push(sql`greatest(${requestLogs.requestBytes}, ${requestLogs.responseBytes}) >= ${minBytes}::float8`);
  if (row.threshold === null) {
    // From an older consumer, which says neither what it compared with nor when the request
    // was made: only the requests it named.
    const named = db
      .select({ id: anomalies.requestId })
      .from(anomalies)
      .where(and(eq(anomalies.tenantId, tenantId), eq(anomalies.incidentId, id)));
    conditions.push(inArray(sql`${requestLogs.requestId}::text`, named));
  } else {
    conditions.push(
      sql`${requestLogs.createdAt} + ${requestLogs.latencyMs} * interval '1 millisecond' between ${from}::timestamptz and ${to}::timestamptz`,
    );
  }
  if (options.cursor) {
    conditions.push(
      sql`(${requestLogs.createdAt}, ${requestLogs.requestId}) < (${options.cursor.at.toISOString()}::timestamptz, ${options.cursor.id}::uuid)`,
    );
  }
  // The analytics pool and its timeout: a busy tenant can have many rows in the window, and
  // this must not take a connection that proxying needs.
  return analyticsDb.transaction(async (tx) => {
    await tx.execute(sql.raw(`set local statement_timeout = ${REQUESTS_TIMEOUT_MS}`));
    return tx
      .select({
        requestId: requestLogs.requestId,
        apiKeyId: requestLogs.apiKeyId,
        method: requestLogs.method,
        routePrefix: requestLogs.routePrefix,
        statusCode: requestLogs.statusCode,
        latencyMs: requestLogs.latencyMs,
        requestBytes: requestLogs.requestBytes,
        responseBytes: requestLogs.responseBytes,
        rateLimited: requestLogs.rateLimited,
        createdAt: requestLogs.createdAt,
      })
      .from(requestLogs)
      .where(and(...conditions))
      .orderBy(desc(requestLogs.createdAt), desc(requestLogs.requestId))
      .limit(options.limit);
  });
};

/** A person acknowledging or resolving. Resolving is final: a new episode is a new incident. */
export const changeIncidentStatus = async (
  actor: Actor,
  id: string,
  status: Exclude<IncidentStatus, "open">,
) => {
  const change = await db.transaction(async (tx): Promise<Change> => {
    const now = new Date();
    const [incident] = await tx
      .update(incidents)
      .set({
        status,
        updatedAt: now,
        ...(status === "acknowledged"
          ? { acknowledgedAt: now, acknowledgedBy: actor.email }
          : { resolution: "manual", resolvedAt: now, resolvedBy: actor.email, endedAt: sql`${incidents.lastSeenAt}` }),
      })
      .where(
        and(
          eq(incidents.id, id),
          eq(incidents.tenantId, actor.tenantId),
          status === "acknowledged" ? eq(incidents.status, "open") : ne(incidents.status, "resolved"),
        ),
      )
      .returning();
    if (!incident) {
      const current = await findIncident(actor.tenantId, id, tx);
      throw AppError.conflict(`Incident is already ${current.status}`, "INCIDENT_NOT_OPEN");
    }
    await recordAudit(tx, actor, "incident.status_changed", id, { status });
    return status === "resolved"
      ? { incident, event: "incident.resolved", deliveries: await deliver(tx, incident, "incident.resolved") }
      : { incident, deliveries: [] };
  });
  await announce(change);
  return publicIncident(change.incident);
};
