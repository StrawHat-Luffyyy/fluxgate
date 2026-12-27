import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { anomalies, tenants } from "../db/schema.js";
import { AppError } from "../lib/AppError.js";
import { createChildLogger } from "../lib/logger.js";
import { anomaliesRecorded } from "../monitoring/metrics.js";
import { recordAudit, type Actor } from "./audit.service.js";
import { announce, applyReport, attachEvidence, type IncidentKey } from "./incident.service.js";

const log = createChildLogger("anomaly-service");

export type AnomalyStatus = "open" | "acknowledged" | "resolved";

export interface AlertInput {
  tenantId: string;
  alertType: string;
  requestId: string;
  detector: string;
  score: number;
  modelVersion: string;
  topFeature: string;
  topFeatureValue: number;
  attribution: Record<string, number>;
  features: Record<string, number>;
  message: string;
  detectedAt: string;
  signal?: string;
  routePrefix?: string;
  occurredAt?: string;
  occurrences?: number;
  baseline?: number;
  threshold?: number;
  window?: {
    state: "firing" | "resolved";
    startedAt: string;
    windowEnd: string;
    endedAt: string;
    observed: number;
    peak: number;
    statistic: string;
    requestIds: string[];
    resolution?: string;
  };
}

/** `signal` came with incidents. For an older consumer it follows from the feature. */
const incidentKey = (alert: AlertInput): IncidentKey => ({
  tenantId: alert.tenantId,
  routePrefix: alert.routePrefix ?? "",
  signal: alert.signal ?? (alert.topFeature === "latencyMs" ? "latency" : "payload"),
});

/**
 * Stores what ai-service found, and groups it into incidents. Everything is in one
 * transaction with the webhook deliveries (an outbox), so a crash cannot leave an
 * incident whose webhook is never sent. Kafka is at-least-once, so the same alert can
 * arrive again: the unique (tenant, requestId) recognises a request, and applyReport a
 * window.
 */
export async function recordAlert(alert: AlertInput) {
  const [tenant] = await db
    .select({ id: tenants.id })
    .from(tenants)
    .where(eq(tenants.id, alert.tenantId))
    .limit(1);
  // A 404 is a permanent failure to ai-service, which sends the message to its DLQ.
  if (!tenant) throw AppError.notFound("Tenant not found", "TENANT_NOT_FOUND");

  const key = incidentKey(alert);
  if (alert.window) {
    const { startedAt, windowEnd, endedAt, ...rest } = alert.window;
    const report = {
      ...rest,
      startedAt: new Date(startedAt),
      windowEnd: new Date(windowEnd),
      endedAt: new Date(endedAt),
      baseline: alert.baseline ?? 0,
      threshold: alert.threshold ?? 0,
    };
    const change = await db.transaction((tx) => applyReport(tx, key, alert.message, report));
    if (change) await announce(change);
    return { created: change?.event !== undefined, deliveries: change?.deliveries.length ?? 0 };
  }

  const change = await db.transaction(async (tx) => {
    const [anomaly] = await tx
      .insert(anomalies)
      .values({
        tenantId: alert.tenantId,
        requestId: alert.requestId,
        detector: alert.detector,
        score: alert.score,
        modelVersion: alert.modelVersion,
        topFeature: alert.topFeature,
        topFeatureValue: alert.topFeatureValue,
        attribution: alert.attribution,
        features: alert.features,
        message: alert.message,
        detectedAt: new Date(alert.detectedAt),
      })
      .onConflictDoNothing({ target: [anomalies.tenantId, anomalies.requestId] })
      .returning();
    if (!anomaly) return null;

    const attached = await attachEvidence(tx, key, {
      requestId: alert.requestId,
      occurredAt: new Date(alert.occurredAt ?? alert.detectedAt),
      detector: alert.detector,
      summary: alert.message,
      statistic: alert.topFeature,
      value: alert.topFeatureValue,
      baseline: alert.baseline,
      threshold: alert.threshold,
      occurrences: alert.occurrences ?? 1,
    });
    await tx
      .update(anomalies)
      .set({ incidentId: attached.incident.id })
      .where(and(eq(anomalies.id, anomaly.id), eq(anomalies.tenantId, alert.tenantId)));
    return attached;
  });

  if (!change) {
    log.debug({ requestId: alert.requestId }, "Duplicate alert ignored");
    return { created: false, deliveries: 0 };
  }
  // The name comes from another service, and a metric label must stay bounded.
  const { detector } = alert;
  anomaliesRecorded.inc({ detector: detector === "forest" || detector === "range_guard" ? detector : "other" });
  await announce(change);
  return { created: true, deliveries: change.deliveries.length };
}

export interface AnomalyCursor {
  detectedAt: Date;
  id: string;
}

export async function listAnomalies(
  tenantId: string,
  options: {
    status?: AnomalyStatus;
    /** "none" is what was flagged before incidents existed. */
    incidentId?: string;
    cursor?: AnomalyCursor;
    limit: number;
  },
) {
  const conditions = [eq(anomalies.tenantId, tenantId)];
  if (options.status) conditions.push(eq(anomalies.status, options.status));
  if (options.incidentId === "none") conditions.push(isNull(anomalies.incidentId));
  else if (options.incidentId) conditions.push(eq(anomalies.incidentId, options.incidentId));
  if (options.cursor) {
    // Compared as a pair: rows sharing a timestamp at a page boundary are not skipped.
    conditions.push(
      sql`(${anomalies.detectedAt}, ${anomalies.id}) < (${options.cursor.detectedAt.toISOString()}::timestamptz, ${options.cursor.id}::uuid)`,
    );
  }
  return db
    .select()
    .from(anomalies)
    .where(and(...conditions))
    .orderBy(desc(anomalies.detectedAt), desc(anomalies.id))
    .limit(options.limit);
}

export const updateAnomalyStatus = (actor: Actor, anomalyId: string, status: AnomalyStatus) =>
  db.transaction(async (tx) => {
    const [anomaly] = await tx
      .update(anomalies)
      .set({ status, updatedAt: new Date() })
      .where(and(eq(anomalies.id, anomalyId), eq(anomalies.tenantId, actor.tenantId)))
      .returning();
    if (!anomaly) throw AppError.notFound("Anomaly not found");
    await recordAudit(tx, actor, "anomaly.status_changed", anomalyId, { status });
    return anomaly;
  });
