import { DelayedError, UnrecoverableError, Worker, type Job } from "bullmq";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { env } from "../config/env.js";
import { db } from "../db/index.js";
import { webhookDeliveries, webhookEndpoints } from "../db/schema.js";
import { createChildLogger } from "../lib/logger.js";
import { createRequestContext, runWithRequestContext } from "../lib/requestContext.js";
import { decryptSecret } from "../lib/secretBox.js";
import { signPayload } from "../lib/signature.js";
import { BlockedTargetError, guardedFetch } from "../lib/ssrf.js";
import {
  webhookDeferrals,
  webhookDeliveries as deliveryMetric,
  webhookOldestPending,
  webhookQueueDepth,
} from "../monitoring/metrics.js";
import { workerConnection } from "./connection.js";
import { enqueueDelivery, queueDepths, WEBHOOK_QUEUE, type WebhookJob } from "./webhookQueue.js";
import { acquireSlot } from "./webhookSlots.js";

const log = createChildLogger("webhook-worker");

const SWEEP_INTERVAL_MS = 30_000;
const SWEEP_MIN_AGE_MS = 30_000;
const SWEEP_BATCH = 200;
const SWEEP_MAX_BATCHES = 25;
/** How long the sweeper leaves a row alone after putting it back in the queue. */
const SWEEP_LEASE_MS = 5 * 60_000;
const GAUGE_INTERVAL_MS = 10_000;

/** Postgres' clock, so that instances with different clocks agree on what is due. */
const fromNow = (ms: number) => sql<Date>`now() + ${ms} * interval '1 millisecond'`;

/** A 4xx means the receiver rejected this payload; repeating it will not help. */
const isPermanentStatus = (status: number) =>
  (status >= 300 && status < 400) ||
  (status >= 400 && status < 500 && status !== 408 && status !== 429);

const recordFailure = async (
  deliveryId: string,
  attempts: number,
  /** Null when this was the last attempt. */
  retryInMs: number | null,
  lastError: string,
  lastStatusCode: number | null,
) => {
  deliveryMetric.inc({ outcome: retryInMs === null ? "dead" : "retry" });
  await db
    .update(webhookDeliveries)
    .set({
      attempts,
      lastError,
      lastStatusCode,
      status: retryInMs === null ? "dead" : "pending",
      ...(retryInMs === null ? {} : { nextAttemptAt: fromNow(retryInMs) }),
      updatedAt: new Date(),
    })
    .where(eq(webhookDeliveries.id, deliveryId));
};

export const processDelivery = async (job: Job<WebhookJob>) => {
  const { deliveryId } = job.data;

  const [row] = await db
    .select({
      delivery: webhookDeliveries,
      url: webhookEndpoints.url,
      encryptedSecret: webhookEndpoints.encryptedSecret,
      previousEncryptedSecret: webhookEndpoints.previousEncryptedSecret,
      previousSecretExpiresAt: webhookEndpoints.previousSecretExpiresAt,
      enabledAt: webhookEndpoints.enabledAt,
    })
    .from(webhookDeliveries)
    .innerJoin(webhookEndpoints, eq(webhookDeliveries.endpointId, webhookEndpoints.id))
    .where(eq(webhookDeliveries.id, deliveryId))
    .limit(1);

  // Delivered, dead, or deleted along with its endpoint. Only pending rows are
  // sent, so a stale job cannot revive a dead delivery or send one twice.
  if (!row || row.delivery.status !== "pending") return;

  const attempts = row.delivery.attempts + 1;
  // The row counts too: a job that the sweeper had to create again starts from zero.
  const attempt = Math.max(job.attemptsMade + 1, attempts);
  const retryInMs =
    attempt >= (job.opts.attempts ?? 1) ? null : env.WEBHOOK_BACKOFF_MS * 2 ** job.attemptsMade;

  if (!row.enabledAt) {
    await recordFailure(deliveryId, attempts, null, "Endpoint is disabled", null);
    throw new UnrecoverableError("Endpoint is disabled");
  }

  const secrets: string[] = [];
  try {
    secrets.push(decryptSecret(row.encryptedSecret));
    if (row.previousEncryptedSecret && row.previousSecretExpiresAt && row.previousSecretExpiresAt > new Date()) {
      secrets.push(decryptSecret(row.previousEncryptedSecret));
    }
  } catch (err) {
    // Counts as an attempt, or the row would stay pending for as long as the key is missing.
    await recordFailure(deliveryId, attempts, retryInMs, "The signing secret could not be read", null);
    throw err;
  }

  const slot = await acquireSlot(row.delivery.tenantId, row.delivery.endpointId);
  if (slot.full) {
    webhookDeferrals.inc({ scope: slot.full });
    // Back to the queue without using an attempt, and this worker is free at once.
    await job.moveToDelayed(Date.now() + slot.retryInMs, job.token);
    throw new DelayedError();
  }

  const body = JSON.stringify({
    id: row.delivery.id,
    type: row.delivery.eventType,
    createdAt: row.delivery.createdAt.toISOString(),
    data: row.delivery.payload,
  });

  let status: number;
  try {
    const response = await guardedFetch(row.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "FluxGate-Webhooks/1.0",
        "X-FluxGate-Delivery": row.delivery.id,
        "X-FluxGate-Event": row.delivery.eventType,
        "X-FluxGate-Signature": signPayload(secrets, body),
      },
      body,
      signal: AbortSignal.timeout(env.WEBHOOK_TIMEOUT_MS),
    });
    status = response.status;
    await response.body?.cancel();
  } catch (err) {
    const blocked =
      err instanceof BlockedTargetError ||
      (err as { cause?: unknown }).cause instanceof BlockedTargetError;
    const message = blocked
      ? "Target resolves to a private address"
      : ((err as { cause?: Error }).cause?.message ?? (err as Error).message);
    await recordFailure(deliveryId, attempts, blocked ? null : retryInMs, message, null);
    throw blocked ? new UnrecoverableError(message) : err;
  } finally {
    await slot.release();
  }

  if (status >= 200 && status < 300) {
    deliveryMetric.inc({ outcome: "delivered" });
    await db
      .update(webhookDeliveries)
      .set({
        status: "delivered",
        attempts,
        lastStatusCode: status,
        lastError: null,
        deliveredAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(webhookDeliveries.id, deliveryId));
    log.info({ deliveryId, status, attempts }, "Webhook delivered");
    return;
  }

  const message = `Receiver responded with ${status}`;
  const permanent = isPermanentStatus(status);
  await recordFailure(deliveryId, attempts, permanent ? null : retryInMs, message, status);
  throw permanent ? new UnrecoverableError(message) : new Error(message);
};

/**
 * Takes the rows that have been due the longest and moves their due time ahead, in one
 * statement. So they go to the back of the line, and another instance sweeping at the same
 * time gets different rows.
 */
const claimOverdue = async (minAgeMs: number) => {
  // A CTE runs once. As a plain subquery it could run again per row, ignoring the limit.
  const overdue = db.$with("overdue").as(
    db
      .select({ id: webhookDeliveries.id })
      .from(webhookDeliveries)
      .where(
        and(
          eq(webhookDeliveries.status, "pending"),
          lte(webhookDeliveries.nextAttemptAt, fromNow(-minAgeMs)),
        ),
      )
      .orderBy(asc(webhookDeliveries.nextAttemptAt))
      .limit(SWEEP_BATCH)
      .for("update", { skipLocked: true }),
  );
  return db
    .with(overdue)
    .update(webhookDeliveries)
    .set({ nextAttemptAt: fromNow(SWEEP_LEASE_MS) })
    .where(inArray(webhookDeliveries.id, db.select({ id: overdue.id }).from(overdue)))
    .returning({ id: webhookDeliveries.id, tenantId: webhookDeliveries.tenantId });
};

/**
 * Outbox sweep: re-enqueues deliveries that are committed but that the queue has lost, for
 * example because Redis was down when they were created. A row waiting for its next attempt
 * is not due yet. One that is due but still in a long queue may be picked too, which is a
 * no-op because its job has the same id.
 */
export const sweepPendingDeliveries = async (minAgeMs = SWEEP_MIN_AGE_MS) => {
  let swept = 0;
  for (let batch = 0; batch < SWEEP_MAX_BATCHES; batch++) {
    const claimed = await claimOverdue(minAgeMs);
    const enqueued = await Promise.all(claimed.map(({ id, tenantId }) => enqueueDelivery(id, tenantId)));
    const failed = claimed.filter((_, i) => !enqueued[i]).map(({ id }) => id);
    swept += claimed.length - failed.length;
    if (failed.length > 0) {
      // Redis is still away. Make them due again, so the next sweep does not wait for the lease.
      await db
        .update(webhookDeliveries)
        .set({ nextAttemptAt: fromNow(-minAgeMs) })
        .where(and(inArray(webhookDeliveries.id, failed), eq(webhookDeliveries.status, "pending")));
      break;
    }
    if (claimed.length < SWEEP_BATCH) break;
  }
  return swept;
};

/** A retry or a redelivery logs under the same ids as the request that caused it. */
const processInContext = (job: Job<WebhookJob>) =>
  runWithRequestContext(
    createRequestContext(job.data.requestId ?? job.data.deliveryId, {
      traceparent: job.data.traceparent,
    }),
    async () => {
      try {
        await processDelivery(job);
      } catch (err) {
        if (err instanceof DelayedError) throw err; // Not an attempt.
        // Logged here because the worker's "failed" event runs outside this context.
        log.warn(
          {
            deliveryId: job.data.deliveryId,
            attemptsMade: job.attemptsMade + 1,
            err: (err as Error).message,
          },
          "Webhook attempt failed",
        );
        throw err;
      }
    },
  );

const refreshQueueDepth = async () => {
  for (const [state, count] of Object.entries(await queueDepths())) {
    webhookQueueDepth.set({ state }, count);
  }
};

export const refreshOldestPending = async () => {
  const [oldest] = await db
    .select({ age: sql<number>`extract(epoch from now() - ${webhookDeliveries.createdAt})::float8` })
    .from(webhookDeliveries)
    .where(eq(webhookDeliveries.status, "pending"))
    .orderBy(asc(webhookDeliveries.createdAt))
    .limit(1);
  webhookOldestPending.set(oldest ? Math.max(0, oldest.age) : 0);
};

export const startWebhookWorker = () => {
  const worker = new Worker<WebhookJob>(WEBHOOK_QUEUE, processInContext, {
    connection: workerConnection(),
    concurrency: 10,
  });

  worker.on("error", (err) => {
    log.warn({ err }, "Webhook worker connection error");
  });

  let sweeping: Promise<unknown> | undefined;
  const sweeper = setInterval(() => {
    sweeping ??= sweepPendingDeliveries()
      .catch((err) => log.warn({ err }, "Delivery sweep failed"))
      .finally(() => {
        sweeping = undefined;
      });
  }, SWEEP_INTERVAL_MS);
  sweeper.unref();

  // Polled rather than read at scrape time, so an outage cannot slow /metrics. Separate,
  // because the age of the backlog matters most while Redis is away.
  const gauges = setInterval(() => {
    refreshQueueDepth().catch((err) => log.debug({ err }, "Queue depth refresh failed"));
    refreshOldestPending().catch((err) => log.debug({ err }, "Oldest pending refresh failed"));
  }, GAUGE_INTERVAL_MS);
  gauges.unref();

  log.info("Webhook worker started");
  return {
    close: async () => {
      clearInterval(sweeper);
      clearInterval(gauges);
      await Promise.all([worker.close(), sweeping]);
    },
  };
};
