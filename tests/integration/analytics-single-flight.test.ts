import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyticsDb, db } from "../../src/db/index.js";
import { requestLogs } from "../../src/db/schema.js";
import { redis } from "../../src/redis/client.js";
import { getAnalyticsOverview, type AnalyticsOverview, type AnalyticsRange } from "../../src/services/analytics.service.js";
import { createTenant, resetState, type Session } from "./helpers.js";

const HOUR_MS = 60 * 60 * 1000;

const addLogs = (tenantId: string, count: number, routePrefix: string, ageMs = 1_000) =>
  db.insert(requestLogs).values(
    Array.from({ length: count }, () => ({
      requestId: crypto.randomUUID(),
      tenantId,
      apiKeyId: crypto.randomUUID(),
      method: "GET",
      routePrefix,
      statusCode: 200,
      latencyMs: 5,
      requestBytes: 0,
      responseBytes: 0,
      rateLimited: false,
      upstreamCalled: true,
      createdAt: new Date(Date.now() - ageMs),
    })),
  );

describe("concurrent analytics requests", () => {
  let a: Session;
  let b: Session;
  const executions = () => vi.spyOn(analyticsDb, "transaction");

  beforeEach(async () => {
    await resetState();
    a = await createTenant("Tenant A");
    b = await createTenant("Tenant B");
    await addLogs(a.tenantId, 3, "/a");
    await addLogs(a.tenantId, 4, "/a", 2 * HOUR_MS);
    await addLogs(b.tenantId, 5, "/b");
    await addLogs(b.tenantId, 6, "/b", 2 * HOUR_MS);
  });

  afterEach(() => vi.restoreAllMocks());

  it("never share a result between tenants or ranges", async () => {
    const spy = executions();
    const expected = [
      [a, "1h", 3, "/a"],
      [a, "24h", 7, "/a"],
      [b, "1h", 5, "/b"],
      [b, "24h", 11, "/b"],
    ] as const;
    // Interleaved, through the real route, so that every pair is in progress at once.
    const calls = Array.from({ length: 5 }, () => expected).flat();
    const responses = await Promise.all(
      calls.map(([session, range]) => session.request("GET", `/analytics/overview?range=${range}`)),
    );
    for (const [i, response] of responses.entries()) {
      const [, range, total, route] = calls[i];
      const body = (await response.json()) as AnalyticsOverview;
      expect(body.range).toBe(range);
      expect(body.summary.totalRequests).toBe(total);
      expect(body.topRoutes.map((r) => r.routePrefix)).toEqual([route]);
    }
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it("run one query for identical requests", async () => {
    const spy = executions();
    const results = await Promise.all(Array.from({ length: 20 }, () => getAnalyticsOverview(a.tenantId, "1h")));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(results.every((r) => r.summary.totalRequests === 3)).toBe(true);
  });

  it("fail together, and the next request tries again", async () => {
    const spy = executions().mockRejectedValueOnce(new Error("connection lost"));
    const attempts = await Promise.allSettled(
      Array.from({ length: 5 }, () => getAnalyticsOverview(a.tenantId, "1h")),
    );
    expect(attempts.every((attempt) => attempt.status === "rejected")).toBe(true);
    expect(await redis.keys("fluxgate:analytics:*")).toEqual([]);

    expect((await getAnalyticsOverview(a.tenantId, "1h")).summary.totalRequests).toBe(3);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it.each(["1h", "24h", "7d"] satisfies AnalyticsRange[])("are cached for %s under the tenant's own key", async (range) => {
    await getAnalyticsOverview(a.tenantId, range);
    expect(await redis.keys("fluxgate:analytics:*")).toEqual([`fluxgate:analytics:${a.tenantId}:${range}`]);
  });
});
