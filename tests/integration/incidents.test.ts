import { and, eq, ne } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/app.js";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import { anomalies, incidents, requestLogs, webhookDeliveries } from "../../src/db/schema.js";
import { signPayload } from "../../src/lib/signature.js";
import {
  expireIncidents,
  REPORT_SILENCE_MS,
  REQUEST_QUIET_MS,
} from "../../src/services/incident.service.js";
import { INCIDENT_RETENTION_DAYS, runRetention } from "../../src/telemetry/retention.js";
import { createTenant, createViewer, resetState, type Session } from "./helpers.js";

const MINUTE = 60_000;
/** The incident under test began half an hour ago, on a whole minute. */
let start: number;
let tenant: Session;

beforeEach(async () => {
  await resetState();
  start = Math.floor(Date.now() / MINUTE) * MINUTE - 30 * MINUTE;
  tenant = await createTenant();
  await tenant.request("POST", "/webhooks", { url: "https://example.com/hook" });
});

const iso = (ms: number) => new Date(ms).toISOString();

/** What a consumer from before incidents sends. */
const oldAlert = (changes: object = {}) => ({
  tenantId: tenant.tenantId,
  alertType: "anomaly_detected",
  requestId: crypto.randomUUID(),
  detector: "range_guard",
  score: -0.1,
  modelVersion: "test",
  topFeature: "requestByteSize",
  topFeatureValue: 5_000_000,
  attribution: { requestByteSize: -0.4 },
  features: { requestByteSize: 5_000_000 },
  message: "Request size",
  detectedAt: iso(Date.now()),
  ...changes,
});

const evidence = (changes: object = {}) =>
  oldAlert({
    signal: "payload",
    routePrefix: "/upload",
    occurredAt: iso(start),
    occurrences: 1,
    baseline: 100_000,
    threshold: 1_000_000,
    ...changes,
  });

/** A window report, `minute` minutes into the incident. */
const report = (minute: number, window: object = {}, changes: object = {}) =>
  oldAlert({
    requestId: "first-example",
    topFeature: "error_rate",
    signal: "error_rate",
    routePrefix: "/orders",
    baseline: 0.01,
    threshold: 0.12,
    window: {
      state: "firing",
      startedAt: iso(start),
      windowEnd: iso(start + minute * MINUTE),
      endedAt: iso(start + minute * MINUTE),
      observed: 0.5,
      peak: 0.6,
      statistic: "share",
      requestIds: ["first-example"],
      ...window,
    },
    ...changes,
  });
const resolved = (minute: number, window: object = {}) =>
  report(minute, { state: "resolved", resolution: "recovered", endedAt: iso(start + (minute - 10) * MINUTE), ...window });

const send = (alert: object) => {
  const body = JSON.stringify(alert);
  return app.request("/internal/alerts", {
    method: "POST",
    headers: { "X-FluxGate-Signature": signPayload(env.INTERNAL_ALERT_SECRET, body) },
    body,
  });
};
const accept = async (...alerts: object[]) => {
  for (const alert of alerts) {
    const res = await send(alert);
    expect(res.status, await res.clone().text()).toBe(202);
  }
};

const all = () => db.select().from(incidents).orderBy(incidents.createdAt);
const events = async () =>
  (await db.select().from(webhookDeliveries).orderBy(webhookDeliveries.createdAt)).map((row) => row.eventType);
const setIncident = (values: Partial<typeof incidents.$inferInsert>) => db.update(incidents).set(values);

describe("incidents from a window detector", () => {
  it("sends one webhook when it opens and one when it ends, however many reports there are", async () => {
    await accept(report(3), report(8, { observed: 0.7, peak: 0.8 }), report(13), resolved(25, { observed: 0.01, peak: 0.8 }));

    const [incident, ...others] = await all();
    expect(others).toEqual([]);
    expect(incident).toMatchObject({
      status: "resolved",
      resolution: "recovered",
      routePrefix: "/orders",
      signal: "error_rate",
      baseline: 0.01,
      threshold: 0.12,
      observed: 0.01,
      peak: 0.8,
      startedAt: new Date(start),
      endedAt: new Date(start + 15 * MINUTE),
    });
    expect(await events()).toEqual(["incident.opened", "incident.resolved"]);
  });

  it("ignores every repeat, in any order, as after a replay", async () => {
    const reports = [report(3), report(8), resolved(20)];
    await accept(...reports, ...reports, resolved(20), report(8));
    expect(await all()).toHaveLength(1);
    expect(await events()).toEqual(["incident.opened", "incident.resolved"]);
  });

  it("does not let an older end close an incident that went on", async () => {
    await accept(report(3), report(15), resolved(12));
    expect((await all())[0].status).toBe("open");
  });

  it("opens a second incident for a later episode", async () => {
    await accept(report(3), resolved(14), report(24, { startedAt: iso(start + 21 * MINUTE) }));
    expect((await all()).map((row) => row.status)).toEqual(["resolved", "open"]);
    expect(await events()).toEqual(["incident.opened", "incident.resolved", "incident.opened"]);
  });

  it("opens exactly one when the same report arrives many times at once", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => send(report(3 + (i % 4)))));
    expect(results.map((res) => res.status)).toEqual(Array(20).fill(202));
    expect(await all()).toHaveLength(1);
    expect(await events()).toEqual(["incident.opened"]);
  });

  it("keeps routes, signals and tenants apart", async () => {
    const other = await createTenant("Other");
    await accept(
      report(3),
      report(3, {}, { routePrefix: "/users" }),
      report(3, {}, { signal: "latency" }),
      report(3, {}, { tenantId: other.tenantId }),
    );
    expect(await all()).toHaveLength(4);
  });

  it("stays quiet about an episode that a person resolved, but not about the next one", async () => {
    await accept(report(3));
    const [{ id }] = await all();
    expect((await tenant.request("PATCH", `/incidents/${id}`, { status: "resolved" })).status).toBe(200);
    await accept(report(35), resolved(50));
    expect(await all()).toHaveLength(1);
    expect(await events()).toEqual(["incident.opened", "incident.resolved"]);

    await accept(report(65, { startedAt: iso(start + 62 * MINUTE) }));
    expect(await all()).toHaveLength(2);
  });
});

describe("the database constraint", () => {
  it("refuses a second unresolved incident for a tenant, route and signal", async () => {
    await accept(report(3));
    const [{ id: _, ...row }] = await all();
    await expect(db.insert(incidents).values({ ...row, status: "acknowledged" })).rejects.toMatchObject({
      cause: { code: "23505", constraint_name: "incidents_one_open_idx" },
    });
    await db.insert(incidents).values({ ...row, status: "resolved" });
  });
});

describe("incidents from single requests", () => {
  it("groups requests, keeps each as an anomaly, and sends one webhook", async () => {
    await accept(
      evidence(),
      evidence({ occurredAt: iso(start + MINUTE), topFeatureValue: 9_000_000, occurrences: 4 }),
    );
    const [incident, ...others] = await all();
    expect(others).toEqual([]);
    expect(incident).toMatchObject({
      eventCount: 5,
      observed: 5_000_000,
      peak: 9_000_000,
      startedAt: new Date(start),
      lastSeenAt: new Date(start + MINUTE),
    });
    const rows = await db.select().from(anomalies);
    expect(rows.map((row) => row.incidentId)).toEqual([incident.id, incident.id]);
    expect(incident.requestIds).toEqual(rows.map((row) => row.requestId));
    expect(await events()).toEqual(["incident.opened"]);
  });

  it("counts a redelivered request once", async () => {
    const alert = evidence();
    await accept(alert, alert);
    await Promise.all(Array.from({ length: 10 }, () => accept(alert)));
    expect((await all())[0].eventCount).toBe(1);
    expect(await db.$count(anomalies)).toBe(1);
  });

  it("groups many different requests arriving at once into one incident", async () => {
    await Promise.all(Array.from({ length: 20 }, () => accept(evidence())));
    const [incident, ...others] = await all();
    expect(others).toEqual([]);
    expect(incident.eventCount).toBe(20);
    expect(await events()).toEqual(["incident.opened"]);
  });

  it("adds a late request to the incident it belongs to, instead of opening another", async () => {
    await accept(evidence({ occurredAt: iso(start + 5 * MINUTE) }));
    await setIncident({ expiresAt: new Date(0) });
    await expireIncidents();
    await accept(evidence({ occurredAt: iso(start + 4 * MINUTE) }));
    expect(await all()).toMatchObject([{ status: "resolved", eventCount: 2 }]);
  });
});

describe("the alert contract", () => {
  it("accepts an alert from a consumer that does not know incidents", async () => {
    await accept(oldAlert(), oldAlert(), oldAlert({ topFeature: "latencyMs", topFeatureValue: 30_000 }));
    expect(await all()).toMatchObject([
      { signal: "payload", routePrefix: "", eventCount: 2, threshold: null, baseline: null },
      { signal: "latency", routePrefix: "", eventCount: 1 },
    ]);
  });

  it("accepts names from a newer consumer, and fields it does not know", async () => {
    await accept(
      report(3, { statistic: "p99" }, { signal: "tls_failures", extra: { a: 1 } }),
      evidence({ signal: "headers", detector: "a_new_one" }),
    );
    expect(await all()).toMatchObject([
      { signal: "tls_failures", detector: "window", statistic: "p99" },
      { signal: "headers", detector: "a_new_one" },
    ]);
  });

  it.each([
    ["a NUL, which Postgres cannot store", () => evidence({ routePrefix: "/a\0" })],
    ["a NUL inside the attribution", () => evidence({ attribution: { "a\0": 1 } })],
    ["an unknown state", () => report(3, { state: "paused" })],
    ["a window without a start", () => report(3, { startedAt: undefined })],
    ["too many request ids", () => report(3, { requestIds: Array(21).fill("x") })],
  ])("rejects %s for good, with a 400", async (_, alert) => {
    expect((await send(alert())).status).toBe(400);
    expect(await all()).toEqual([]);
  });
});

describe("the sweeper", () => {
  it("ends an incident of single requests that stopped", async () => {
    await accept(evidence());
    const now = Date.now();
    expect(await expireIncidents(new Date(now + REQUEST_QUIET_MS - MINUTE))).toBe(0);
    expect(await expireIncidents(new Date(now + REQUEST_QUIET_MS + MINUTE))).toBe(1);
    expect(await all()).toMatchObject([{ status: "resolved", resolution: "quiet", endedAt: new Date(start) }]);
    expect(await events()).toEqual(["incident.opened", "incident.resolved"]);
  });

  it("waits longer for a window detector, which says itself when it is over", async () => {
    await accept(report(3));
    const now = Date.now();
    expect(await expireIncidents(new Date(now + REPORT_SILENCE_MS - MINUTE))).toBe(0);
    expect(await expireIncidents(new Date(now + REPORT_SILENCE_MS + MINUTE))).toBe(1);
  });

  it("sends one webhook when several gateways sweep at once", async () => {
    await accept(evidence(), report(3));
    await setIncident({ expiresAt: new Date(0) });
    const counts = await Promise.all(Array.from({ length: 5 }, () => expireIncidents()));
    expect(counts.reduce((a, b) => a + b)).toBe(2);
    expect((await events()).filter((type) => type === "incident.resolved")).toHaveLength(2);
  });

  it("deletes resolved incidents after the retention period, and never an open one", async () => {
    await accept(evidence(), report(3));
    const old = new Date(Date.now() - (INCIDENT_RETENTION_DAYS + 1) * 24 * 60 * MINUTE);
    await setIncident({ createdAt: old, startedAt: old });
    await db.update(incidents).set({ status: "resolved", resolvedAt: old }).where(eq(incidents.signal, "payload"));
    expect(await runRetention()).toBe(true);
    expect((await all()).map((row) => row.signal)).toEqual(["error_rate"]);
    expect(await db.$count(anomalies)).toBe(1);
  });
});

describe("the incident API", () => {
  const read = async (path: string, session = tenant) => {
    const res = await session.request("GET", path);
    expect(res.status, await res.clone().text()).toBe(200);
    return res.json();
  };
  const log = (minute: number, changes: Partial<typeof requestLogs.$inferInsert> = {}) => ({
    requestId: crypto.randomUUID(),
    tenantId: tenant.tenantId,
    apiKeyId: crypto.randomUUID(),
    method: "GET",
    routePrefix: "/orders",
    statusCode: 500,
    latencyMs: 20,
    requestBytes: 0,
    responseBytes: 10,
    rateLimited: false,
    upstreamCalled: true,
    createdAt: new Date(start + minute * MINUTE),
    ...changes,
  });

  it("lists newest first, a page at a time, without skipping incidents that began together", async () => {
    const routes = ["/a", "/b", "/c", "/d", "/e"];
    await accept(...routes.map((routePrefix) => report(3, {}, { routePrefix })));
    const seen: string[] = [];
    let cursor: string | null = "";
    let pages = 0;
    while (cursor !== null) {
      const page = await read(`/incidents?limit=2${cursor && `&cursor=${cursor}`}`);
      seen.push(...page.incidents.map((row: { routePrefix: string }) => row.routePrefix));
      cursor = page.nextCursor;
      pages += 1;
    }
    expect(pages).toBe(3);
    expect(seen.sort()).toEqual(routes);
  });

  it("filters by status, signal and route", async () => {
    await accept(report(3), report(3, {}, { routePrefix: "/users" }), evidence());
    const acknowledged = (await read("/incidents?routePrefix=/users")).incidents;
    expect(acknowledged).toHaveLength(1);
    await tenant.request("PATCH", `/incidents/${acknowledged[0].id}`, { status: "acknowledged" });
    const payload = (await read("/incidents?signal=payload")).incidents;
    expect(payload).toHaveLength(1);
    await tenant.request("PATCH", `/incidents/${payload[0].id}`, { status: "resolved" });

    const count = async (status: string) => (await read(`/incidents?status=${status}`)).incidents.length;
    expect([await count("active"), await count("open"), await count("acknowledged"), await count("resolved")]).toEqual([
      2, 1, 1, 1,
    ]);
    expect((await read("/incidents")).activeCount).toBe(2);
    for (const query of ["status=nope", "limit=0", "limit=101", "cursor=nope", "routePrefix=%00"]) {
      expect((await tenant.request("GET", `/incidents?${query}`)).status, query).toBe(400);
    }
  });

  it("shows the baseline against what was observed, and how to find the requests", async () => {
    await accept(report(3));
    const [{ id }] = await all();
    const { incident } = await read(`/incidents/${id}`);
    expect(incident).toMatchObject({
      baseline: 0.01,
      threshold: 0.12,
      observed: 0.5,
      peak: 0.6,
      statistic: "share",
      requestIds: ["first-example"],
      affectedRequests: { routePrefix: "/orders", from: iso(start), to: null, minStatusCode: 500, minLatencyMs: null },
    });
  });

  it("finds the affected requests, and only those", async () => {
    const other = await createTenant("Other");
    const inside = [log(1), log(5, { statusCode: 503 })];
    await db.insert(requestLogs).values([
      ...inside,
      log(2, { statusCode: 200 }),
      log(2, { routePrefix: "/users" }),
      log(2, { tenantId: other.tenantId }),
      log(2, { upstreamCalled: false }),
      log(-1),
      log(14),
    ]);
    await accept(report(3), resolved(20));
    const [{ id }] = await all();
    const { requests } = await read(`/incidents/${id}/requests`);
    expect(requests.map((row: { requestId: string }) => row.requestId)).toEqual(
      inside.reverse().map((row) => row.requestId),
    );
    const first = await read(`/incidents/${id}/requests?limit=1`);
    const second = await read(`/incidents/${id}/requests?limit=1&cursor=${first.nextCursor}`);
    expect([first.requests[0].requestId, second.requests[0].requestId]).toEqual(inside.map((row) => row.requestId));
  });

  it("finds a slow request that began before the incident", async () => {
    const slow = log(0, { statusCode: 200, latencyMs: 40_000, createdAt: new Date(start - 20_000) });
    await db.insert(requestLogs).values([slow, log(1, { statusCode: 200, latencyMs: 50 })]);
    await accept(report(3, { statistic: "p50" }, { signal: "latency", baseline: 50, threshold: 900 }));
    const [{ id }] = await all();
    const { requests } = await read(`/incidents/${id}/requests`);
    expect(requests.map((row: { requestId: string }) => row.requestId)).toEqual([slow.requestId]);
  });

  it("compares with thresholds that are not whole numbers, as computed ones are", async () => {
    const slow = log(1, { statusCode: 200, latencyMs: 901 });
    const large = log(1, { statusCode: 200, routePrefix: "/upload", requestBytes: 2_000_000 });
    await db.insert(requestLogs).values([
      slow,
      large,
      log(1, { statusCode: 200, latencyMs: 900 }),
      log(1, { statusCode: 200, routePrefix: "/upload", requestBytes: 1_000_000 }),
    ]);
    await accept(
      report(3, { statistic: "p50" }, { signal: "latency", baseline: 50, threshold: 900.5 }),
      evidence({ threshold: 1_000_000.5 }),
    );
    for (const { id, signal } of await all()) {
      const { requests } = await read(`/incidents/${id}/requests`);
      expect(requests.map((row: { requestId: string }) => row.requestId), signal).toEqual([
        (signal === "latency" ? slow : large).requestId,
      ]);
    }
    expect(await all()).toHaveLength(2);
  });

  it("finds the requests that an older consumer named", async () => {
    const named = log(0, { requestBytes: 5_000_000, createdAt: new Date() });
    await db.insert(requestLogs).values([named, log(0, { requestBytes: 5_000_000, createdAt: new Date() })]);
    await accept(oldAlert({ requestId: named.requestId }));
    const [{ id }] = await all();
    const { requests } = await read(`/incidents/${id}/requests`);
    expect(requests.map((row: { requestId: string }) => row.requestId)).toEqual([named.requestId]);
  });

  it("lets an admin acknowledge, then resolve, and nothing after that", async () => {
    await accept(report(3));
    const [{ id }] = await all();
    const change = (status: string) => tenant.request("PATCH", `/incidents/${id}`, { status });

    const { incident } = await (await change("acknowledged")).json();
    expect(incident).toMatchObject({ status: "acknowledged", acknowledgedBy: tenant.email });
    expect((await change("acknowledged")).status).toBe(409);
    // Acknowledged is still going on: reports keep updating it and do not open another.
    await accept(report(8, { observed: 0.9, peak: 0.9 }));
    expect(await all()).toMatchObject([{ status: "acknowledged", observed: 0.9 }]);

    expect((await (await change("resolved")).json()).incident).toMatchObject({
      status: "resolved",
      resolution: "manual",
      resolvedBy: tenant.email,
    });
    expect((await change("resolved")).status).toBe(409);
    expect((await change("acknowledged")).status).toBe(409);
    expect((await change("open")).status).toBe(400);
    expect(await events()).toEqual(["incident.opened", "incident.resolved"]);
  });

  it("sends one webhook when a person and the consumer resolve it at the same moment", async () => {
    await accept(report(3));
    const [{ id }] = await all();
    await Promise.all([
      send(resolved(20)),
      tenant.request("PATCH", `/incidents/${id}`, { status: "resolved" }),
      expireIncidents(new Date(Date.now() + REPORT_SILENCE_MS + MINUTE)),
    ]);
    expect(await events()).toEqual(["incident.opened", "incident.resolved"]);
  });

  it("lets a viewer read but not change", async () => {
    await accept(report(3));
    const [{ id }] = await all();
    const viewer = await createViewer(tenant);
    await read("/incidents", viewer);
    await read(`/incidents/${id}`, viewer);
    await read(`/incidents/${id}/requests`, viewer);
    expect((await viewer.request("PATCH", `/incidents/${id}`, { status: "resolved" })).status).toBe(403);
    expect((await app.request("/incidents")).status).toBe(401);
  });

  it("gives the pulse what is active, newest first, and follows a change at once", async () => {
    const other = await createTenant("Other");
    const pulse = async (session = tenant) => {
      const { activeIncidents, incidents: rows } = await read("/requests/pulse", session);
      return [activeIncidents, rows.map((row: { routePrefix: string }) => row.routePrefix)];
    };
    expect(await pulse()).toEqual([0, []]);

    const began = (routePrefix: string, minute: number) =>
      report(8, { startedAt: iso(start + minute * MINUTE) }, { routePrefix });
    await accept(began("/b", 1), began("/d", 3), began("/a", 0), began("/c", 2));
    expect(await pulse()).toEqual([4, ["/d", "/c", "/b"]]);
    expect(await pulse(other)).toEqual([0, []]);

    const idOf = async (routePrefix: string) =>
      (await read(`/incidents?routePrefix=${routePrefix}`)).incidents[0].id as string;
    await tenant.request("PATCH", `/incidents/${await idOf("/c")}`, { status: "acknowledged" });
    await tenant.request("PATCH", `/incidents/${await idOf("/d")}`, { status: "resolved" });
    expect(await pulse()).toEqual([3, ["/c", "/b", "/a"]]);
  });

  it("marks on the overview when incidents started, resolved or not, and only the tenant's", async () => {
    const other = await createTenant("Other");
    await accept(
      report(3),
      resolved(20),
      evidence({ occurredAt: iso(start) }),
      report(9, { startedAt: iso(start + 5 * MINUTE) }, { routePrefix: "/users" }),
      report(3, { startedAt: iso(start - 60 * MINUTE) }, { routePrefix: "/before-the-range" }),
      report(3, {}, { tenantId: other.tenantId }),
    );
    const { timeSeries } = await read("/analytics/overview?range=1h");
    const marked = timeSeries
      .filter((bucket: { incidentsStarted: number }) => bucket.incidentsStarted > 0)
      .map((bucket: { time: string; incidentsStarted: number }) => [bucket.time, bucket.incidentsStarted]);
    expect(marked).toEqual([
      [iso(start), 2],
      [iso(start + 5 * MINUTE), 1],
    ]);
  });

  it("lists the flagged requests of one incident, or those from before incidents", async () => {
    const [first, second, old] = [evidence(), evidence(), evidence({ routePrefix: "/old" })];
    await accept(first, second, old, evidence({ routePrefix: "/other" }));
    await db.update(anomalies).set({ incidentId: null }).where(eq(anomalies.requestId, old.requestId));

    const flagged = async (query: string, session = tenant) =>
      (await read(`/anomalies?${query}`, session)).anomalies.map((row: { requestId: string }) => row.requestId);
    const { id } = (await read("/incidents?routePrefix=/upload")).incidents[0];
    expect((await flagged(`incidentId=${id}`)).sort()).toEqual([first.requestId, second.requestId].sort());
    expect(await flagged("incidentId=none")).toEqual([old.requestId]);
    expect(await flagged("")).toHaveLength(4);
    expect((await tenant.request("GET", "/anomalies?incidentId=nope")).status).toBe(400);

    const other = await createTenant("Other");
    expect(await flagged(`incidentId=${id}`, other)).toEqual([]);
    expect(await flagged("incidentId=none", other)).toEqual([]);
  });

  it("does not put a person's email in a webhook", async () => {
    await accept(report(3));
    const [{ id }] = await all();
    await tenant.request("PATCH", `/incidents/${id}`, { status: "acknowledged" });
    await tenant.request("PATCH", `/incidents/${id}`, { status: "resolved" });
    const rows = await db.select({ payload: webhookDeliveries.payload }).from(webhookDeliveries);
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(tenant.email);
    expect(await db.$count(incidents, and(eq(incidents.id, id), ne(incidents.status, "resolved")))).toBe(0);
  });
});
