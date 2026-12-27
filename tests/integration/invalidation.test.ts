import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import { db } from "../../src/db/index.js";
import { apiKeys, gatewayRoutes } from "../../src/db/schema.js";
import { redis } from "../../src/redis/client.js";
import { clearLookupCaches } from "../../src/redis/lookupCache.js";
import {
  createApiKey,
  createTenant,
  resetState,
  startTestServer,
  type Session,
  type TestServer,
} from "./helpers.js";

describe("changes to keys and routes that are in use", () => {
  let tenant: Session;
  let apiKey: { id: string; rawKey: string };
  let routeId: string;
  let upstream: TestServer;

  const callOn = (gateway: typeof app) =>
    gateway.request("/gateway/svc", { headers: { Authorization: `Bearer ${apiKey.rawKey}` } });

  beforeEach(async () => {
    await resetState();
    tenant = await createTenant();
    apiKey = await createApiKey(tenant);
    upstream = await startTestServer((_, res) => res.end("served"));
    const created = await tenant.request("POST", "/admin/routes", {
      pathPrefix: "/svc",
      targetUrl: upstream.url,
    });
    routeId = ((await created.json()) as { route: { id: string } }).route.id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await upstream.close();
  });

  /** Holds up a request that has read the row and is about to write it to Redis. */
  const holdUpWrite = (cacheName: string) => {
    let reached!: () => void;
    let release!: () => void;
    const atWrite = new Promise<void>((resolve) => (reached = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const write = redis.setUnlessChanged.bind(redis);
    vi.spyOn(redis, "setUnlessChanged").mockImplementation(async (key, ...rest) => {
      if (key.startsWith(`fluxgate:cache:${cacheName}:`)) {
        reached();
        await released;
      }
      return write(key, ...rest);
    });
    return { atWrite, release };
  };

  it.each([
    { what: "a revoked key", cacheName: "key", change: () => ["DELETE", `/keys/${apiKey.id}`], status: 401 },
    { what: "a deleted route", cacheName: "route", change: () => ["DELETE", `/admin/routes/${routeId}`], status: 404 },
  ])("a lookup that was in flight does not bring back $what", async ({ cacheName, change, status }) => {
    const { atWrite, release } = holdUpWrite(cacheName);
    const inFlight = callOn(app);
    await atWrite;

    const [method, path] = change();
    expect((await tenant.request(method, path)).ok).toBe(true);
    release();
    expect((await inFlight).status).toBe(200);
    vi.restoreAllMocks();

    expect((await callOn(app)).status).toBe(status);
    clearLookupCaches(); // As on another instance, which only has what is in Redis.
    expect((await callOn(app)).status).toBe(status);
  });

  // The second instance never listens for messages, so every one of them is lost to it.
  it.each([
    { what: "a revoked key", throughApi: true },
    { what: "a key revoked while Redis could not be told either", throughApi: false },
  ])("$what stops working on two instances within 5 seconds, without messages", async ({ throughApi }) => {
    vi.resetModules();
    const { default: otherApp } = await import("../../src/app.js");
    const other = await import("../../src/redis/client.js");
    await vi.waitFor(() => expect(other.redis.status).toBe("ready"));
    expect((await callOn(app)).status).toBe(200);
    expect((await callOn(otherApp)).status).toBe(200);

    if (throughApi) await tenant.request("DELETE", `/keys/${apiKey.id}`);
    else await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, apiKey.id));
    const revokedAt = Date.now();
    if (throughApi) expect((await callOn(app)).status).toBe(401); // At once where it was revoked.

    const stoppedAfter = async (gateway: typeof app) => {
      while ((await callOn(gateway)).status !== 401) {
        expect(Date.now() - revokedAt).toBeLessThan(5_000);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return Date.now() - revokedAt;
    };
    const [here, there] = await Promise.all([stoppedAfter(app), stoppedAfter(otherApp)]);
    expect(here).toBeLessThan(5_000);
    expect(there).toBeLessThan(5_000);

    other.redis.disconnect();
    await (await import("../../src/db/index.js")).closeDb();
  });

  it("does not remember that a route is missing, so that a new one works everywhere at once", async () => {
    await db.delete(gatewayRoutes).where(eq(gatewayRoutes.id, routeId));
    clearLookupCaches();
    await redis.flushdb();
    expect((await callOn(app)).status).toBe(404);
    await db.insert(gatewayRoutes).values({
      tenantId: tenant.tenantId,
      pathPrefix: "/svc",
      targetUrl: upstream.url,
    });
    expect((await callOn(app)).status).toBe(200);
  });
});
