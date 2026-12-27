import { Queue } from "bullmq";
import { env } from "../config/env.js";
import { createChildLogger } from "../lib/logger.js";
import { currentRequestContext } from "../lib/requestContext.js";
import { redis } from "../redis/client.js";
import { producerConnection } from "./connection.js";

const log = createChildLogger("webhook-queue");

export const WEBHOOK_QUEUE = "webhooks";
const ENQUEUE_TIMEOUT_MS = 1_000;
const RETRY_REMOVE_ATTEMPTS = 10;
const RETRY_REMOVE_DELAY_MS = 100;
const PRIORITY_WINDOW_SECONDS = 60;
const LOWEST_PRIORITY = 2_000_000; // BullMQ allows a little more than this.

export interface WebhookJob {
  deliveryId: string;
  /** Absent on jobs enqueued by the sweeper, which runs outside any request. */
  requestId?: string;
  traceparent?: string;
}

let queue: Queue<WebhookJob> | undefined;

/** Lazy so that importing the app, as tests do, opens no Redis connection. */
export const getWebhookQueue = (): Queue<WebhookJob> => {
  if (!queue) {
    queue = new Queue<WebhookJob>(WEBHOOK_QUEUE, {
      connection: producerConnection(),
      defaultJobOptions: {
        attempts: env.WEBHOOK_MAX_ATTEMPTS,
        backoff: { type: "exponential", delay: env.WEBHOOK_BACKOFF_MS, jitter: 0.5 },
        removeOnComplete: true,
        // State lives in webhook_deliveries, so Redis needs no copy, and removing
        // the job allows a manual retry to reuse the same job id.
        removeOnFail: true,
      },
    });
    queue.on("error", (err) => log.warn({ err }, "Webhook queue connection error"));
  }
  return queue;
};

/**
 * How many deliveries this tenant has queued in the current minute, this one included. As a
 * priority, where a lower number goes first, it lets a tenant with one delivery pass the
 * thousandth of another, even when a whole backlog is queued at once.
 */
const priorityFor = async (tenantId: string | undefined): Promise<number> => {
  if (!tenantId) return 1;
  try {
    const key = `fluxgate:webhook:queued:${tenantId}`;
    const results = await redis.multi().set(key, "0", "EX", PRIORITY_WINDOW_SECONDS, "NX").incr(key).exec();
    return Math.min(Number(results?.[1]?.[1]) || 1, LOWEST_PRIORITY);
  } catch {
    return 1; // The order is an optimisation. If Redis is down, adding the job fails anyway.
  }
};

/**
 * The delivery row is already committed when this runs, so a failure here is not
 * lost: the sweeper in webhookWorker.ts picks up rows left pending. Using the
 * delivery id as job id makes that re-enqueue idempotent.
 */
export const enqueueDelivery = async (deliveryId: string, tenantId?: string): Promise<boolean> => {
  try {
    const context = currentRequestContext();
    const job: WebhookJob = {
      deliveryId,
      ...(context ? { requestId: context.requestId, traceparent: context.traceparent } : {}),
    };
    await Promise.race([
      priorityFor(tenantId).then((priority) =>
        getWebhookQueue().add("deliver", job, { jobId: deliveryId, priority }),
      ),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Enqueue timed out")), ENQUEUE_TIMEOUT_MS).unref(),
      ),
    ]);
    return true;
  } catch (err) {
    log.warn({ err, deliveryId }, "Could not enqueue delivery, the sweeper will retry");
    return false;
  }
};

/**
 * The worker marks a row dead just before its job fails, so the job can still be
 * active here, and adding a job whose id still exists is silently ignored. It ends
 * within moments, so wait briefly. If it does not, the row is pending anyway and
 * the sweeper enqueues it.
 */
export const enqueueRetry = async (deliveryId: string, tenantId?: string) => {
  for (let attempt = 0; attempt < RETRY_REMOVE_ATTEMPTS; attempt++) {
    try {
      await (await getWebhookQueue().getJob(deliveryId))?.remove();
      break;
    } catch (err) {
      log.debug({ err, deliveryId }, "Previous job not removable yet");
      await new Promise((resolve) => setTimeout(resolve, RETRY_REMOVE_DELAY_MS));
    }
  }
  await enqueueDelivery(deliveryId, tenantId);
};

const QUEUE_DEPTH_STATES = ["waiting", "prioritized", "active", "delayed", "failed"] as const;

export const queueDepths = async (): Promise<Record<string, number>> => {
  const { prioritized = 0, ...counts } = await getWebhookQueue().getJobCounts(...QUEUE_DEPTH_STATES);
  // Two lists inside BullMQ, but both hold jobs that are ready and wait for a worker.
  return { ...counts, waiting: (counts.waiting ?? 0) + prioritized };
};

export const closeWebhookQueue = async () => {
  await queue?.close();
  queue = undefined;
};
