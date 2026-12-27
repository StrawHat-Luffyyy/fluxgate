import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "../../src/db/index.js";
import { anomalies, requestLogs } from "../../src/db/schema.js";
import { createApiKey, createTenant, createViewer, resetState, type Session } from "./helpers.js";

interface LoggedRequest {
  requestId: string;
  routePrefix: string;
  statusCode: number;
  latencyMs: number;
  keyName: string | null;
  apiKeyId: string;
}
interface Page {
  requests: LoggedRequest[];
  nextCursor: string | null;
  from: string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

let tenant: Session;
beforeEach(async () => {
  await resetState();
  tenant = await createTenant();
});

const insert = async (
  rows: Partial<typeof requestLogs.$inferInsert>[],
  tenantId = tenant.tenantId,
) => {
  const values = rows.map((row) => ({
    requestId: randomUUID(),
    tenantId,
    apiKeyId: randomUUID(),
    method: "GET",
    routePrefix: "/orders",
    statusCode: 200,
    latencyMs: 40,
    requestBytes: 0,
    responseBytes: 10,
    rateLimited: false,
    upstreamCalled: true,
    createdAt: ago(MINUTE),
    ...row,
  }));
  await db.insert(requestLogs).values(values);
  return values.map((row) => row.requestId);
};

const list = async (query: Record<string, string> = {}, session = tenant) => {
  const res = await session.request("GET", `/requests?${new URLSearchParams(query)}`);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Page;
};
const idsOf = (page: Page) => page.requests.map((row) => row.requestId);

describe("GET /requests", () => {
  it("filters by route, status, key, latency and time, alone and together", async () => {
    const key = await createApiKey(tenant);
    const [ok, failed, limited, missing, old] = await insert([
      { apiKeyId: key.id, createdAt: ago(1 * MINUTE) },
      { routePrefix: "/payments", statusCode: 502, latencyMs: 900, createdAt: ago(2 * MINUTE) },
      { statusCode: 429, rateLimited: true, upstreamCalled: false, latencyMs: 1, createdAt: ago(3 * MINUTE) },
      // An upstream's own 429 is not our rate limit.
      { routePrefix: "/nope", statusCode: 429, createdAt: ago(4 * MINUTE) },
      { routePrefix: "/payments", statusCode: 500, createdAt: ago(30 * HOUR) },
    ]);

    expect(idsOf(await list())).toEqual([ok, failed, limited, missing]);
    expect(idsOf(await list({ route: "/payments" }))).toEqual([failed]);
    expect(idsOf(await list({ status: "5xx" }))).toEqual([failed]);
    expect(idsOf(await list({ status: "502" }))).toEqual([failed]);
    expect(idsOf(await list({ status: "limited" }))).toEqual([limited]);
    expect(idsOf(await list({ status: "4xx" }))).toEqual([limited, missing]);
    expect(idsOf(await list({ key: key.id }))).toEqual([ok]);
    expect(idsOf(await list({ minLatencyMs: "40", maxLatencyMs: "40" }))).toEqual([ok, missing]);

    const twoDays = { from: ago(2 * DAY).toISOString() };
    expect(idsOf(await list({ ...twoDays, route: "/payments", status: "5xx" }))).toEqual([failed, old]);
    expect(idsOf(await list({ ...twoDays, to: ago(DAY).toISOString() }))).toEqual([old]);
  });

  it("names the key, and copes with one that no longer exists", async () => {
    const key = await createApiKey(tenant);
    await insert([{ apiKeyId: key.id }, { createdAt: ago(2 * MINUTE) }]);
    const { requests } = await list();
    expect(requests.map((row) => row.keyName)).toEqual(["test", null]);
  });

  it("pages through every row once while new ones arrive, even within one timestamp", async () => {
    const same = ago(5 * MINUTE);
    const original = await insert([
      ...Array.from({ length: 5 }, (_, i) => ({ createdAt: ago((6 + i) * MINUTE) })),
      ...Array.from({ length: 6 }, () => ({ createdAt: same })),
    ]);
    // Three microseconds apart, then three at exactly the same time. Pages of two end inside
    // both groups, so a cursor without microseconds or without the id would lose rows.
    for (const [i, id] of original.slice(5, 8).entries()) {
      await db.execute(sql`
        update request_logs set created_at = created_at + ${100 * (i + 1)} * interval '1 microsecond'
        where request_id = ${id}::uuid`);
    }

    const seen: string[] = [];
    let page = await list({ limit: "2" });
    seen.push(...idsOf(page));
    while (page.nextCursor) {
      await insert([{ createdAt: new Date() }]);
      page = await list({ limit: "2", cursor: page.nextCursor, from: page.from });
      seen.push(...idsOf(page));
    }
    expect(seen).toHaveLength(original.length);
    expect(new Set(seen)).toEqual(new Set(original));
  });

  it.each<Record<string, string>>([
    { limit: "101" },
    { limit: "0" },
    { status: "6xx" },
    { status: "42" },
    { key: "not-a-uuid" },
    { route: "/a\0b" },
    { minLatencyMs: "-1" },
    { from: "yesterday" },
    { cursor: "2026-01-01T00:00:00Z" },
    { cursor: `not-a-date_${randomUUID()}` },
    { from: new Date(Date.now() - 9 * DAY).toISOString() },
    { from: new Date(Date.now() + HOUR).toISOString() },
    { from: "2026-01-02T00:00:00Z", to: "2026-01-01T00:00:00Z" },
    // A valid ISO 8601 year that Postgres does not have.
    { from: "0000-01-01T00:00:00Z", to: "0000-01-02T00:00:00Z" },
    { from: "0001-01-01T00:00:00+14:00", to: "0001-01-02T00:00:00+14:00" },
    { cursor: "0000-01-01T00:00:00Z_3f1c2b7a-1111-4222-8333-444455556666" },
  ])("refuses %j", async (query) => {
    const res = await tenant.request("GET", `/requests?${new URLSearchParams(query)}`);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("VALIDATION_ERROR");
  });

  it("is readable by a viewer and closed without a session", async () => {
    const viewer = await createViewer(tenant);
    for (const path of ["/requests", "/requests/pulse", "/requests/previous", "/requests/routes"]) {
      expect((await viewer.request("GET", path)).status).toBe(200);
    }
    const { default: app } = await import("../../src/app.js");
    expect((await app.request("/requests")).status).toBe(401);
  });
});

describe("GET /requests/:id", () => {
  it("returns the request with the anomaly it caused", async () => {
    const [plain, flagged] = await insert([{}, { statusCode: 500 }]);
    await db.insert(anomalies).values({
      tenantId: tenant.tenantId,
      requestId: flagged,
      detector: "forest",
      score: -0.1,
      modelVersion: "test",
      topFeature: "latencyMs",
      topFeatureValue: 1,
      attribution: {},
      features: {},
      message: "too slow",
      detectedAt: new Date(),
    });
    const detail = async (id: string) =>
      (await (await tenant.request("GET", `/requests/${id}`)).json()) as {
        request: LoggedRequest;
        anomaly: { status: string; message: string } | null;
      };
    expect(await detail(plain)).toMatchObject({ request: { requestId: plain }, anomaly: null });
    expect(await detail(flagged)).toMatchObject({
      request: { requestId: flagged, statusCode: 500 },
      anomaly: { status: "open", message: "too slow" },
    });
  });

  it("answers 404 for an unknown or malformed id", async () => {
    expect((await tenant.request("GET", `/requests/${randomUUID()}`)).status).toBe(404);
    expect((await tenant.request("GET", "/requests/not-a-uuid")).status).toBe(404);
  });
});

describe("GET /requests/pulse", () => {
  const pulse = async () => (await (await tenant.request("GET", "/requests/pulse")).json()) as unknown;

  it("says there has been no traffic rather than reporting zero as healthy", async () => {
    expect(await pulse()).toMatchObject({
      recent: { requests: 0, failed: 0, limited: 0, worstRoute: null },
      lastRequestAt: null,
      hasProxied: false,
      openAnomalies: 0,
    });
  });

  it("does not take a request the gateway answered itself for a proxied one", async () => {
    await insert([{ statusCode: 404, upstreamCalled: false }]);
    expect(await pulse()).toMatchObject({ recent: { requests: 1 }, hasProxied: false });
  });

  it("counts the last 15 minutes only, and names the route that fails most", async () => {
    await insert([
      {},
      { statusCode: 429, rateLimited: true },
      { routePrefix: "/a", statusCode: 500 },
      { routePrefix: "/b", statusCode: 502 },
      { routePrefix: "/b", statusCode: 503 },
      { routePrefix: "/old", statusCode: 500, createdAt: ago(16 * MINUTE) },
    ]);
    const body = (await pulse()) as { lastRequestAt: string };
    expect(body).toMatchObject({
      windowMinutes: 15,
      recent: { requests: 5, failed: 3, limited: 1, worstRoute: { routePrefix: "/b", failed: 2 } },
    });
    expect(body).toMatchObject({ hasProxied: true });
    expect(Date.now() - Date.parse(body.lastRequestAt)).toBeLessThan(2 * MINUTE);
  });
});

describe("GET /requests/routes", () => {
  it("puts a quiet route that is failing before the busy ones", async () => {
    await insert([
      ...Array.from({ length: 6 }, () => ({ routePrefix: "/busy" })),
      { routePrefix: "/busy", statusCode: 429, rateLimited: true, upstreamCalled: false, latencyMs: 1 },
      ...Array.from({ length: 12 }, (_, i) => ({ routePrefix: `/quiet-${i}` })),
      { routePrefix: "/broken", statusCode: 502, latencyMs: 90 },
      { routePrefix: "/old", statusCode: 500, createdAt: ago(2 * HOUR) },
    ]);
    const res = await tenant.request("GET", "/requests/routes?range=1h");
    expect(res.status).toBe(200);
    const { routes } = (await res.json()) as { routes: unknown[] };
    expect(routes).toHaveLength(10);
    expect(routes.slice(0, 2)).toEqual([
      { routePrefix: "/broken", requests: 1, failed: 1, limited: 0, p95LatencyMs: 90 },
      { routePrefix: "/busy", requests: 7, failed: 0, limited: 1, p95LatencyMs: 40 },
    ]);
    expect((await tenant.request("GET", "/requests/routes?range=1y")).status).toBe(400);
  });
});

describe("GET /requests/previous", () => {
  const previous = async (range: string) => {
    const res = await tenant.request("GET", `/requests/previous?range=${range}`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { previous: Record<string, number | null> | null }).previous;
  };

  it("totals the period before the range, and nothing from either side of it", async () => {
    await insert([
      { createdAt: ago(10 * MINUTE), statusCode: 500 },
      { createdAt: ago(70 * MINUTE), latencyMs: 100 },
      { createdAt: ago(80 * MINUTE), statusCode: 500, latencyMs: 100 },
      { createdAt: ago(90 * MINUTE), statusCode: 429, rateLimited: true, upstreamCalled: false, latencyMs: 1 },
      { createdAt: ago(130 * MINUTE) },
    ]);
    expect(await previous("1h")).toEqual({ requests: 3, failed: 1, limited: 1, p95LatencyMs: 100 });
  });

  it("is null when the logs do not reach back past the start of that period", async () => {
    await insert([{ createdAt: ago(10 * MINUTE) }, { createdAt: ago(90 * MINUTE) }]);
    expect(await previous("1h")).toBeNull();
    expect(await previous("7d")).toBeNull();
    expect((await tenant.request("GET", "/requests/previous?range=1y")).status).toBe(400);
  });
});
