import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import app from "../../src/app.js";
import { db } from "../../src/db/index.js";
import { anomalies, auditEvents, incidents, webhookDeliveries } from "../../src/db/schema.js";
import { createTenant, createViewer, invite, PASSWORD, resetState, signIn, type Session } from "./helpers.js";

const NEW_PASSWORD = "a-different-password";
const HOOK = "https://example.com/T000/path-token?key=query-token";

let admin: Session;
beforeEach(async () => {
  await resetState();
  admin = await createTenant();
});

const idFrom = async (res: Response | Promise<Response>, name: string) =>
  ((await (await res).json()) as Record<string, { id: string }>)[name].id;
const createKey = () => idFrom(admin.request("POST", "/keys", { name: "ci" }), "key");
const createRoute = () =>
  idFrom(admin.request("POST", "/admin/routes", { pathPrefix: "/a", targetUrl: HOOK }), "route");
const createHook = () => idFrom(admin.request("POST", "/webhooks", { url: HOOK }), "endpoint");

const createDeadDelivery = async () => {
  const [row] = await db
    .insert(webhookDeliveries)
    .values({
      tenantId: admin.tenantId,
      endpointId: await createHook(),
      eventType: "webhook.test",
      payload: {},
      status: "dead",
    })
    .returning();
  return row.id;
};
const createAnomaly = async () => {
  const [row] = await db
    .insert(anomalies)
    .values({
      tenantId: admin.tenantId,
      requestId: crypto.randomUUID(),
      detector: "forest",
      score: -0.1,
      modelVersion: "test",
      topFeature: "latencyMs",
      topFeatureValue: 1,
      attribution: {},
      features: {},
      message: "test",
      detectedAt: new Date(),
    })
    .returning();
  return row.id;
};

const createIncident = async () => {
  const [row] = await db
    .insert(incidents)
    .values({
      tenantId: admin.tenantId,
      routePrefix: "/a",
      signal: "latency",
      detector: "range_guard",
      summary: "test",
      statistic: "p50",
      observed: 1,
      peak: 1,
      requestIds: [],
      startedAt: new Date(),
      lastSeenAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    .returning();
  return row.id;
};

type Step = [path: string, body?: unknown];
/** Every route that changes something for a signed-in person, and the row it must write. */
const MUTATIONS: Record<string, { action: string; step: () => Promise<Step> }> = {
  "POST /auth/logout": { action: "session.ended", step: async () => ["/auth/logout"] },
  "DELETE /auth/sessions": { action: "session.others_ended", step: async () => ["/auth/sessions"] },
  "DELETE /auth/sessions/:id": {
    action: "session.ended",
    step: async () => {
      const other = await signIn(admin.email);
      const res = await other.request("GET", "/auth/sessions");
      const { sessions } = (await res.json()) as { sessions: { id: string; current: boolean }[] };
      return [`/auth/sessions/${sessions.find((row) => row.current)!.id}`];
    },
  },
  "POST /auth/password": {
    action: "password.changed",
    step: async () => ["/auth/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }],
  },
  "POST /keys": { action: "key.created", step: async () => ["/keys", { name: "x" }] },
  "POST /keys/:id/rotate": { action: "key.rotated", step: async () => [`/keys/${await createKey()}/rotate`] },
  "PATCH /keys/:id": {
    action: "key.updated",
    step: async () => [`/keys/${await createKey()}`, { rateLimit: null }],
  },
  "DELETE /keys/:id": { action: "key.revoked", step: async () => [`/keys/${await createKey()}`] },
  "POST /team/invites": {
    action: "member.invited",
    step: async () => ["/team/invites", { email: "new@example.com", role: "viewer" }],
  },
  "DELETE /team/invites/:id": {
    action: "member.invite_revoked",
    step: async () => [`/team/invites/${(await invite(admin, "new@example.com")).invite.id}`],
  },
  "POST /team/:id/reset-link": {
    action: "password.reset_link_created",
    step: async () => [`/team/${(await createViewer(admin)).userId}/reset-link`],
  },
  "PATCH /team/:id": {
    action: "member.role_changed",
    step: async () => [`/team/${(await createViewer(admin)).userId}`, { role: "admin" }],
  },
  "DELETE /team/:id": { action: "member.removed", step: async () => [`/team/${(await createViewer(admin)).userId}`] },
  "PUT /admin/rate-limit": {
    action: "rate_limit.updated",
    step: async () => [
      "/admin/rate-limit",
      { strategy: "token_bucket", capacity: 5, refillRate: 1, windowMs: 60_000 },
    ],
  },
  "POST /admin/routes": {
    action: "route.created",
    step: async () => ["/admin/routes", { pathPrefix: "/x", targetUrl: HOOK }],
  },
  "PATCH /admin/routes/:id": {
    action: "route.updated",
    step: async () => [`/admin/routes/${await createRoute()}`, { pathPrefix: "/b" }],
  },
  "DELETE /admin/routes/:id": { action: "route.deleted", step: async () => [`/admin/routes/${await createRoute()}`] },
  "POST /webhooks": { action: "webhook.created", step: async () => ["/webhooks", { url: HOOK }] },
  "PATCH /webhooks/:id": {
    action: "webhook.updated",
    step: async () => [`/webhooks/${await createHook()}`, { enabled: false }],
  },
  "DELETE /webhooks/:id": { action: "webhook.deleted", step: async () => [`/webhooks/${await createHook()}`] },
  "POST /webhooks/:id/rotate-secret": {
    action: "webhook.secret_rotated",
    step: async () => [`/webhooks/${await createHook()}/rotate-secret`],
  },
  "POST /webhooks/:id/test": { action: "webhook.tested", step: async () => [`/webhooks/${await createHook()}/test`] },
  "POST /webhooks/deliveries/:id/retry": {
    action: "webhook.delivery_retried",
    step: async () => [`/webhooks/deliveries/${await createDeadDelivery()}/retry`],
  },
  "PATCH /anomalies/:id": {
    action: "anomaly.status_changed",
    step: async () => [`/anomalies/${await createAnomaly()}`, { status: "resolved" }],
  },
  "PATCH /incidents/:id": {
    action: "incident.status_changed",
    step: async () => [`/incidents/${await createIncident()}`, { status: "acknowledged" }],
  },
};

/** These have no session to begin with. Sign-in and links are tested on their own below. */
const WITHOUT_SESSION = [
  "POST /auth/signup",
  "POST /auth/login",
  "POST /auth/link/preview",
  "POST /auth/link/accept",
  "POST /internal/alerts",
];

const allRows = () => db.select().from(auditEvents);

describe("audit log", () => {
  it("has a case here for every route that changes something", () => {
    const routes = app.routes
      .filter((r) => !["ALL", "GET"].includes(r.method) && !r.path.startsWith("/gateway"))
      .map((r) => `${r.method} ${r.path}`);
    expect([...new Set(routes)].sort()).toEqual([...Object.keys(MUTATIONS), ...WITHOUT_SESSION].sort());
  });

  it.each(Object.entries(MUTATIONS))("%s writes one row", async (route, { action, step }) => {
    const [path, body] = await step();
    const before = new Set((await allRows()).map((row) => row.id));
    const res = await admin.request(route.split(" ")[0], path, body);
    expect(res.ok, `${res.status}`).toBe(true);

    const written = (await allRows()).filter((row) => !before.has(row.id));
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      action,
      tenantId: admin.tenantId,
      actorId: admin.userId,
      actorEmail: admin.email,
      requestId: res.headers.get("x-request-id"),
    });
    expect(JSON.stringify(written[0].details)).not.toMatch(/path-token|query-token|whsec_|fg_live_[0-9a-f]{48}/);
  });

  it("records signing in, joining and resetting as the person who did it", async () => {
    const viewer = await createViewer(admin);
    const res = await admin.request("POST", `/team/${viewer.userId}/reset-link`);
    const { token } = (await res.json()) as { token: string };
    await app.request("/auth/link/accept", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, password: NEW_PASSWORD }),
    });
    await signIn(viewer.email, NEW_PASSWORD);
    const rows = await db.select().from(auditEvents).where(eq(auditEvents.actorId, viewer.userId));
    expect(rows.map((row) => row.action).sort()).toEqual([
      "member.joined",
      "password.reset",
      "session.started",
    ]);
  });

  it("records nothing for a change that was refused or found nothing", async () => {
    await createRoute();
    const before = (await allRows()).length;
    const refused = [
      admin.request("POST", "/admin/routes", { pathPrefix: "/a", targetUrl: HOOK }),
      admin.request("PATCH", `/team/${admin.userId}`, { role: "viewer" }),
      admin.request("DELETE", `/keys/${crypto.randomUUID()}`),
    ];
    expect((await Promise.all(refused)).map((res) => res.status)).toEqual([409, 409, 404]);
    expect(await allRows()).toHaveLength(before);
  });

  it("outlives the person it is about", async () => {
    const viewer = await createViewer(admin);
    await admin.request("DELETE", `/team/${viewer.userId}`);
    const res = await admin.request("GET", "/audit");
    const { events } = (await res.json()) as { events: { action: string; actorEmail: string }[] };
    expect(events.find((e) => e.action === "member.joined")?.actorEmail).toBe(viewer.email);
  });

  it("pages through rows written in the same millisecond without losing any", async () => {
    const createdAt = new Date();
    await db.delete(auditEvents);
    await db.insert(auditEvents).values(
      Array.from({ length: 7 }, (_, i) => ({
        tenantId: admin.tenantId,
        actorId: admin.userId,
        actorEmail: admin.email,
        action: `test.${i}`,
        requestId: "r",
        createdAt,
      })),
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
      const res = await admin.request("GET", `/audit?limit=3${query}`);
      expect(res.status).toBe(200);
      const page = (await res.json()) as { events: { action: string }[]; nextCursor: string | null };
      seen.push(...page.events.map((e) => e.action));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it.each(["limit=0", "limit=101", "cursor=x", "cursor=2026-01-01T00:00:00Z_x"])("rejects ?%s", async (query) => {
    expect((await admin.request("GET", `/audit?${query}`)).status).toBe(400);
  });
});
