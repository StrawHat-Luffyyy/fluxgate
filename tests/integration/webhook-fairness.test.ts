import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Worker } from "bullmq";
import { eq, sql } from "drizzle-orm";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import { webhookDeliveries, webhookEndpoints } from "../../src/db/schema.js";
import { encryptSecret } from "../../src/lib/secretBox.js";
import { register } from "../../src/monitoring/metrics.js";
import { workerConnection } from "../../src/queue/connection.js";
import { closeWebhookQueue, enqueueDelivery, getWebhookQueue, WEBHOOK_QUEUE } from "../../src/queue/webhookQueue.js";
import { acquireSlot } from "../../src/queue/webhookSlots.js";
import {
  processDelivery,
  refreshOldestPending,
  startWebhookWorker,
  sweepPendingDeliveries,
} from "../../src/queue/webhookWorker.js";
import { redis } from "../../src/redis/client.js";
import { createTenant, resetState, startTestServer, type Session, type TestServer } from "./helpers.js";

// The integration config sets 1 s, which would end a hanging delivery before
// WEBHOOK_TIMEOUT_MS does. This is the production default.
vi.hoisted(() => {
  process.env.UPSTREAM_TIMEOUT_MS = "30000";
});

type Delivery = typeof webhookDeliveries.$inferSelect;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const waitFor = async (condition: () => Promise<boolean>, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(20);
  }
  throw new Error("Timed out waiting for condition");
};

const metric = async (name: string, labels: Record<string, string> = {}) => {
  const { values } = (await register.getSingleMetric(name)!.get()) as {
    values: { value: number; labels: Record<string, string> }[];
  };
  return values.find((v) => Object.entries(labels).every(([k, x]) => v.labels[k] === x))?.value ?? 0;
};

const addEndpoint = async (tenant: Session, url: string, encryptedSecret = encryptSecret("whsec_test")) => {
  const [endpoint] = await db
    .insert(webhookEndpoints)
    .values({ tenantId: tenant.tenantId, url, encryptedSecret })
    .returning();
  return endpoint;
};

const addDeliveries = (
  endpoint: typeof webhookEndpoints.$inferSelect,
  count: number,
  values: (index: number) => Partial<Delivery> = () => ({}),
) =>
  db
    .insert(webhookDeliveries)
    .values(
      Array.from({ length: count }, (_, i) => ({
        tenantId: endpoint.tenantId,
        endpointId: endpoint.id,
        eventType: "anomaly.detected",
        payload: {},
        ...values(i),
      })),
    )
    .returning();

const enqueueAll = (rows: Delivery[]) => Promise.all(rows.map((row) => enqueueDelivery(row.id, row.tenantId)));

const deliveriesOf = (tenant: Session) =>
  db.select().from(webhookDeliveries).where(eq(webhookDeliveries.tenantId, tenant.tenantId));

/** A receiver that answers after `delayMs`, or never, and records how many calls overlap. */
const startReceiver = async (delayMs: number | null) => {
  const seen = { now: 0, max: 0 };
  const server = await startTestServer((_, res) => {
    seen.now += 1;
    seen.max = Math.max(seen.max, seen.now);
    res.on("close", () => (seen.now -= 1));
    if (delayMs !== null) setTimeout(() => res.end(), delayMs);
  });
  return { ...server, seen };
};

let tenantA: Session;
let tenantB: Session;
let servers: TestServer[];
let workers: { close: () => Promise<void> }[];

const receiver = async (delayMs: number | null) => {
  const server = await startReceiver(delayMs);
  servers.push(server);
  return server;
};

beforeEach(async () => {
  await resetState();
  servers = [];
  workers = [];
  tenantA = await createTenant("Slow receiver");
  tenantB = await createTenant("Healthy receiver");
});

afterEach(async () => {
  vi.restoreAllMocks();
  // Receivers first: closing them ends the deliveries that hang.
  await Promise.all(servers.map((server) => server.close()));
  await Promise.all(workers.map((worker) => worker.close()));
});

afterAll(closeWebhookQueue);

describe("one slow receiver", () => {
  it("does not delay another tenant's webhook", async () => {
    const hung = await receiver(null);
    const healthy = await receiver(0);
    await enqueueAll(await addDeliveries(await addEndpoint(tenantA, hung.url), 1_000));
    const deferredBefore = await metric("fluxgate_webhook_deferrals_total", { scope: "endpoint" });
    workers.push(startWebhookWorker());
    await waitFor(async () => hung.requests.length >= env.WEBHOOK_ENDPOINT_CONCURRENCY);

    const endpoint = await addEndpoint(tenantB, healthy.url);
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      const started = Date.now();
      await enqueueAll(await addDeliveries(endpoint, 1));
      await waitFor(async () => healthy.requests.length === i + 1);
      delays.push(Date.now() - started);
      await sleep(100);
    }
    process.stdout.write(`Delay with a hung receiver and 1000 queued deliveries: ${delays.join(", ")} ms\n`);
    // Every one of the hung deliveries holds its slot for WEBHOOK_TIMEOUT_MS, which is 5 s.
    expect(Math.max(...delays)).toBeLessThan(1_000);

    expect(hung.seen.max).toBe(env.WEBHOOK_ENDPOINT_CONCURRENCY);
    expect(await metric("fluxgate_webhook_deferrals_total", { scope: "endpoint" })).toBeGreaterThan(deferredBefore);
    // Being put back is not a failed attempt.
    const sent = new Set(hung.requests.map((request) => request.headers["x-fluxgate-delivery"]));
    const waiting = (await deliveriesOf(tenantA)).filter((row) => !sent.has(row.id));
    expect(waiting.length).toBeGreaterThan(900);
    expect(waiting.filter((row) => row.status !== "pending" || row.attempts > 0)).toEqual([]);
  });

  it("does not put its backlog ahead of another tenant's one delivery", async () => {
    await enqueueAll(await addDeliveries(await addEndpoint(tenantA, "http://127.0.0.1:9"), 50));
    const [only] = await addDeliveries(await addEndpoint(tenantB, "http://127.0.0.1:9"), 1);
    await enqueueAll([only]);
    const queued = (await getWebhookQueue().getPrioritized()).map((job) => job.id);
    expect(queued).toHaveLength(51);
    expect(queued.indexOf(only.id)).toBe(1); // After the first of the other tenant.
  });

  it("does not get more by having several endpoints", async () => {
    const hung = await receiver(null);
    const healthy = await receiver(0);
    for (let i = 0; i < 10; i++) {
      await enqueueAll(await addDeliveries(await addEndpoint(tenantA, `${hung.url}/${i}`), 10));
    }
    workers.push(startWebhookWorker());
    await waitFor(async () => hung.requests.length >= env.WEBHOOK_TENANT_CONCURRENCY);

    const started = Date.now();
    await enqueueAll(await addDeliveries(await addEndpoint(tenantB, healthy.url), 1));
    await waitFor(async () => healthy.requests.length === 1);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(hung.seen.max).toBe(env.WEBHOOK_TENANT_CONCURRENCY);
  });
});

describe("the concurrency limit", () => {
  it("holds across workers, and every delivery still arrives once and on its first attempt", async () => {
    const slow = await receiver(50);
    await enqueueAll(await addDeliveries(await addEndpoint(tenantA, slow.url), 40));
    workers.push(startWebhookWorker(), startWebhookWorker(), startWebhookWorker());

    await waitFor(async () => (await deliveriesOf(tenantA)).every((row) => row.status === "delivered"));
    expect(slow.seen.max).toBe(env.WEBHOOK_ENDPOINT_CONCURRENCY);
    expect(slow.requests).toHaveLength(40);
    expect((await deliveriesOf(tenantA)).every((row) => row.attempts === 1)).toBe(true);
  });

  it("gives back the slots of a process that died holding them", async () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID()] as const;
    for (let i = 0; i < env.WEBHOOK_ENDPOINT_CONCURRENCY; i++) {
      expect((await acquireSlot(...ids)).full).toBeNull(); // Never released.
    }
    expect((await acquireSlot(...ids)).full).toBe("endpoint");

    const keys = [`fluxgate:webhook:slots:t:${ids[0]}`, `fluxgate:webhook:slots:e:${ids[1]}`];
    for (const key of keys) {
      const ttl = await redis.pttl(key);
      expect(ttl).toBeGreaterThan(env.WEBHOOK_TIMEOUT_MS);
      expect(ttl).toBeLessThanOrEqual(env.WEBHOOK_TIMEOUT_MS + 5_000);
      // Instead of waiting that long, move the leases into the past.
      for (const holder of await redis.zrange(key, 0, -1)) await redis.zadd(key, 1, holder);
    }
    expect((await acquireSlot(...ids)).full).toBeNull();
  });

  it("spaces out the refused deliveries of an endpoint, and forgets about them afterwards", async () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID()] as const;
    const held = await Promise.all(
      Array.from({ length: env.WEBHOOK_ENDPOINT_CONCURRENCY }, () => acquireSlot(...ids)),
    );
    const waits: number[] = [];
    for (let i = 0; i < 50; i++) {
      const slot = await acquireSlot(...ids);
      if (slot.full === null) throw new Error("Expected no free slot");
      waits.push(Date.now() + slot.retryInMs);
    }
    // 50 checks at 20 ms each, so the cost for the worker does not depend on the backlog.
    expect(waits[49] - waits[0]).toBeGreaterThan(900);

    for (const slot of held) if (slot.full === null) await slot.release();
    expect((await acquireSlot(...ids)).full).toBeNull();
    expect(await redis.pttl(`fluxgate:webhook:slots:e:${ids[1]}:recheck`)).toBeLessThan(2_000);
  });

  it("lets deliveries through when Redis does not answer", async () => {
    vi.spyOn(redis, "eval").mockRejectedValue(new Error("Command timed out"));
    const slot = await acquireSlot(crypto.randomUUID(), crypto.randomUUID());
    expect(slot.full).toBeNull();
  });
});

describe("the sweeper", () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const jobIds = async () => (await getWebhookQueue().getPrioritized()).map((job) => job.id!);

  it("is not held up by rows that wait for their next attempt", async () => {
    const endpoint = await addEndpoint(tenantA, "http://127.0.0.1:9");
    await addDeliveries(endpoint, 500, () => ({
      attempts: 1,
      updatedAt: minutesAgo(60),
      nextAttemptAt: new Date(Date.now() + 60_000),
    }));
    const [stuck] = await addDeliveries(endpoint, 1, () => ({ nextAttemptAt: minutesAgo(1) }));

    expect(await sweepPendingDeliveries()).toBe(1);
    expect(await jobIds()).toEqual([stuck.id]);
  });

  it("takes the longest overdue rows first", async () => {
    const endpoint = await addEndpoint(tenantA, "http://127.0.0.1:9");
    // Inserted newest first, so that insertion order would give the wrong answer.
    const rows = await addDeliveries(endpoint, 250, (i) => ({ nextAttemptAt: minutesAgo(10 + i) }));
    expect(await sweepPendingDeliveries()).toBe(250);

    // One sweep takes 200 rows at a time.
    const queued = await jobIds();
    const oldest = rows.slice(-200).map((row) => row.id);
    expect(new Set(queued.slice(0, 200))).toEqual(new Set(oldest));
  });

  it("shares the rows between instances that sweep at the same time", async () => {
    const endpoint = await addEndpoint(tenantA, "http://127.0.0.1:9");
    await addDeliveries(endpoint, 1_000, () => ({ nextAttemptAt: minutesAgo(5) }));
    const swept = await Promise.all([sweepPendingDeliveries(), sweepPendingDeliveries(), sweepPendingDeliveries()]);
    expect(swept.reduce((sum, count) => sum + count, 0)).toBe(1_000);
    expect(new Set(await jobIds()).size).toBe(1_000);
  });

  it("does not wait for a row that something else is changing", async () => {
    const endpoint = await addEndpoint(tenantA, "http://127.0.0.1:9");
    const rows = await addDeliveries(endpoint, 3, () => ({ nextAttemptAt: minutesAgo(5) }));
    await db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from webhook_deliveries where id = ${rows[0].id} for update`);
      const sweep = sweepPendingDeliveries();
      expect(await Promise.race([sweep, sleep(3_000).then(() => "blocked")])).toBe(2);
    });
    expect(await sweepPendingDeliveries()).toBe(1);
  });

  it("does not lose rows, or make them wait, when Redis is still away", async () => {
    const endpoint = await addEndpoint(tenantA, "http://127.0.0.1:9");
    await addDeliveries(endpoint, 3, () => ({ nextAttemptAt: minutesAgo(5) }));
    const add = vi.spyOn(getWebhookQueue(), "add").mockRejectedValue(new Error("Connection is closed"));
    expect(await sweepPendingDeliveries()).toBe(0);
    add.mockRestore();
    expect(await sweepPendingDeliveries()).toBe(3);
  });

  it("does not send a delivery twice while its first attempt is running", async () => {
    const slow = await receiver(300);
    const [row] = await addDeliveries(await addEndpoint(tenantA, slow.url), 1, () => ({ nextAttemptAt: minutesAgo(5) }));
    workers.push(startWebhookWorker());
    await enqueueDelivery(row.id);
    await waitFor(async () => slow.requests.length === 1);
    await sweepPendingDeliveries();
    await waitFor(async () => (await deliveriesOf(tenantA))[0].status === "delivered");
    await sleep(200);
    expect(slow.requests).toHaveLength(1);
  });
});

describe("a delivery cannot stay pending for ever", () => {
  it("counts the attempts made before its job was lost", async () => {
    const failing = await startTestServer((_, res) => {
      res.statusCode = 500;
      res.end();
    });
    servers.push(failing);
    await addDeliveries(await addEndpoint(tenantA, failing.url), 1, () => ({ attempts: env.WEBHOOK_MAX_ATTEMPTS - 1 }));
    workers.push(startWebhookWorker());
    await sweepPendingDeliveries(0);
    await waitFor(async () => (await deliveriesOf(tenantA))[0].status === "dead");
    expect(failing.requests).toHaveLength(1);
  });

  it("ends as dead when its secret cannot be read, without saying why", async () => {
    const target = await receiver(0);
    const [row] = await addDeliveries(await addEndpoint(tenantA, target.url, "deadbeef.AAAA"), 1);
    const worker = new Worker(WEBHOOK_QUEUE, processDelivery, { connection: workerConnection() });
    workers.push(worker);
    await enqueueDelivery(row.id);
    await waitFor(async () => (await deliveriesOf(tenantA))[0].status === "dead");
    const [dead] = await deliveriesOf(tenantA);
    expect(dead.attempts).toBe(env.WEBHOOK_MAX_ATTEMPTS);
    expect(dead.lastError).toBe("The signing secret could not be read");
    expect(target.requests).toEqual([]);
  });

  it("reports the age of the oldest one", async () => {
    const endpoint = await addEndpoint(tenantA, "http://127.0.0.1:9");
    await addDeliveries(endpoint, 1, () => ({ status: "delivered", createdAt: minutesAgo(100) }));
    await refreshOldestPending();
    expect(await metric("fluxgate_webhook_oldest_pending_age_seconds")).toBe(0);

    await addDeliveries(endpoint, 3, (i) => ({ createdAt: minutesAgo(10 * (i + 1)) }));
    await refreshOldestPending();
    expect(await metric("fluxgate_webhook_oldest_pending_age_seconds")).toBeCloseTo(1_800, -1);
    await db.execute(sql`delete from webhook_deliveries`);
    await refreshOldestPending();
    expect(await metric("fluxgate_webhook_oldest_pending_age_seconds")).toBe(0);
  });

  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
});
