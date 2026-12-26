import { and, eq, sql } from "drizzle-orm";
import { sign } from "hono/jwt";
import { beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import { env } from "../../src/config/env.js";
import { db } from "../../src/db/index.js";
import { accountLinks, sessions, users } from "../../src/db/schema.js";
import { apiKeyCacheKey } from "../../src/middleware/auth.js";
import { redis } from "../../src/redis/client.js";
import { hashPassword } from "../../src/services/auth.service.js";
import { hashKey } from "../../src/utils/crypto.js";
import {
  createApiKey,
  createMember,
  createTenant,
  createViewer,
  invite,
  PASSWORD,
  post,
  resetState,
  signIn,
  type Session,
} from "./helpers.js";

const NEW_PASSWORD = "a-different-password";
const statusOf = async (session: Pick<Session, "request">) =>
  (await session.request("GET", "/keys")).status;

/** Until a query waits for a lock that the calling test holds. */
const someoneWaits = () =>
  vi.waitFor(async () => {
    const [row] = await db.execute<{ waiting: number }>(
      sql`select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`,
    );
    expect(row.waiting).toBe(1);
  }, 5_000);

beforeEach(resetState);

describe("sessions", () => {
  it("ends on logout, even for someone holding a copy of the cookie", async () => {
    const admin = await createTenant();
    expect((await admin.request("POST", "/auth/logout")).status).toBe(200);
    expect(await statusOf(admin)).toBe(401);
  });

  it("lists sessions without anything that could be used as one", async () => {
    const admin = await createTenant();
    await signIn(admin.email);
    const res = await admin.request("GET", "/auth/sessions");
    const text = await res.text();
    const { sessions: rows } = JSON.parse(text) as { sessions: { current: boolean }[] };
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.current)).toHaveLength(1);
    expect(text).not.toContain(admin.cookie.split("=")[1]);
  });

  it("signs out everywhere else, and only for that person", async () => {
    const admin = await createTenant();
    const viewer = await createViewer(admin);
    const other = await signIn(admin.email);
    const res = await admin.request("DELETE", "/auth/sessions");
    expect(await res.json()).toEqual({ ended: 1 });
    expect(await statusOf(other)).toBe(401);
    expect(await statusOf(admin)).toBe(200);
    expect(await statusOf(viewer)).toBe(200);
  });

  it("rejects an expired session and a cookie from before sessions could be revoked", async () => {
    const admin = await createTenant();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const old = await sign({ userId: admin.userId, exp }, env.JWT_SECRET);
    const res = await app.request("/keys", { headers: { Cookie: `Fluxgate_session=${old}` } });
    expect(res.status).toBe(401);

    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1) });
    expect(await statusOf(admin)).toBe(401);
  });
});

describe("changing a password", () => {
  const change = (session: Session, currentPassword: string) =>
    session.request("POST", "/auth/password", { currentPassword, newPassword: NEW_PASSWORD });

  it("needs the current one", async () => {
    const admin = await createTenant();
    const res = await change(admin, "wrong-password-here");
    // A 401 would tell the dashboard that the session has ended.
    expect(res.status).toBe(400);
    await signIn(admin.email, PASSWORD);
  });

  it("ends every other session and keeps this one", async () => {
    const admin = await createTenant();
    const other = await signIn(admin.email);
    expect((await change(admin, PASSWORD)).status).toBe(204);
    expect(await statusOf(other)).toBe(401);
    expect(await statusOf(admin)).toBe(200);
    expect((await post("/auth/login", { email: admin.email, password: PASSWORD })).status).toBe(401);
    await signIn(admin.email, NEW_PASSWORD);
  });

  it("refuses a sign-in that checked the old password before the change", async () => {
    const admin = await createTenant();
    const passwordHash = await hashPassword(NEW_PASSWORD);
    let login: Promise<Response> | undefined;
    await db.transaction(async (tx) => {
      await tx.update(users).set({ passwordHash }).where(eq(users.id, admin.userId));
      login = Promise.resolve(post("/auth/login", { email: admin.email, password: PASSWORD }));
      // It read the old hash, which this transaction has not replaced yet, and now waits.
      await someoneWaits();
      await tx.delete(sessions).where(eq(sessions.userId, admin.userId));
    });
    expect((await login!).status).toBe(401);
    expect(await db.select().from(sessions)).toEqual([]);
  });
});

describe("invites", () => {
  const accept = (token: string, extra = {}) =>
    post("/auth/link/accept", { token, password: PASSWORD, ...extra });

  it("lets the person set their own password, with the role the admin chose", async () => {
    const admin = await createTenant("Acme");
    const { token } = await invite(admin, "New@Example.com");
    const preview = await post("/auth/link/preview", { token });
    expect(await preview.json()).toEqual({
      link: { kind: "invite", email: "new@example.com", tenantName: "Acme" },
    });

    const res = await accept(token, { role: "admin", email: "other@example.com" });
    expect(res.status).toBe(200);
    const me = await (await signIn("new@example.com")).request("GET", "/auth/me");
    expect((await me.json()) as object).toMatchObject({
      user: { email: "new@example.com", role: "viewer", tenantId: admin.tenantId },
    });
  });

  it("works once, even for two attempts at the same time", async () => {
    const admin = await createTenant();
    const { token } = await invite(admin, "new@example.com");
    const statuses = (await Promise.all([accept(token), accept(token)])).map((res) => res.status);
    expect(statuses.sort()).toEqual([200, 404]);
    expect((await accept(token)).status).toBe(404);
  });

  it("stops working when expired, revoked or replaced by a newer one", async () => {
    const admin = await createTenant();
    const expired = await invite(admin, "expired@example.com");
    await db.update(accountLinks).set({ expiresAt: new Date(Date.now() - 1) });
    const revoked = await invite(admin, "revoked@example.com");
    expect((await admin.request("DELETE", `/team/invites/${revoked.invite.id}`)).status).toBe(204);
    const replaced = await invite(admin, "new@example.com");
    const latest = await invite(admin, "new@example.com");

    for (const { token } of [expired, revoked, replaced]) {
      expect((await post("/auth/link/preview", { token })).status).toBe(404);
      expect((await accept(token)).status).toBe(404);
    }
    expect((await accept(latest.token)).status).toBe(200);
  });

  it("shows the token once and stores only its hash", async () => {
    const admin = await createTenant();
    const { token } = await invite(admin, "new@example.com");
    expect(await (await admin.request("GET", "/team/invites")).text()).not.toMatch(/token/i);
    const [row] = await db.select().from(accountLinks);
    expect(row.tokenHash).toBe(hashKey(token));
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it("refuses an email that already has an account, at either end", async () => {
    const admin = await createTenant();
    const other = await createTenant();
    const body = { email: other.email, role: "viewer" };
    expect((await admin.request("POST", "/team/invites", body)).status).toBe(409);

    const { token } = await invite(admin, "new@example.com");
    const signup = { tenantName: "Own", email: "new@example.com", password: PASSWORD };
    expect((await post("/auth/signup", signup)).status).toBe(201);
    expect((await accept(token)).status).toBe(409);
  });

  it.each(["demoted", "removed"])("dies with the access of an admin who is %s", async (how) => {
    const owner = await createTenant();
    const admin = await createMember(owner, "admin");
    const { token } = await invite(admin, "way-back-in@example.com", "admin");
    const res =
      how === "demoted"
        ? await owner.request("PATCH", `/team/${admin.userId}`, { role: "viewer" })
        : await owner.request("DELETE", `/team/${admin.userId}`);
    expect(res.ok).toBe(true);
    expect((await accept(token)).status).toBe(404);
  });

  it("is refused to an admin who is demoted while creating it", async () => {
    const admin = await createTenant();
    let creating: Promise<Response> | undefined;
    await db.transaction(async (tx) => {
      await tx.update(users).set({ role: "viewer" }).where(eq(users.id, admin.userId));
      // Still an admin to the role check at the door, because this has not been committed.
      creating = Promise.resolve(
        admin.request("POST", "/team/invites", { email: "way-back-in@example.com", role: "admin" }),
      );
      await someoneWaits();
    });
    expect((await creating!).status).toBe(403);
    expect(await db.select().from(accountLinks)).toEqual([]);
  });
});

describe("password reset links", () => {
  it("sets a new password and ends the account's sessions", async () => {
    const admin = await createTenant();
    const viewer = await createViewer(admin);
    const res = await admin.request("POST", `/team/${viewer.userId}/reset-link`);
    expect(res.status).toBe(201);
    const { token } = (await res.json()) as { token: string };
    expect(await statusOf(viewer)).toBe(200); // Making a link changes nothing yet.

    const accepted = await post("/auth/link/accept", { token, password: NEW_PASSWORD });
    expect(accepted.status).toBe(200);
    expect(await statusOf(viewer)).toBe(401);
    const again = await signIn(viewer.email, NEW_PASSWORD);
    const me = (await (await again.request("GET", "/auth/me")).json()) as { user: { id: string } };
    expect(me.user.id).toBe(viewer.userId);
    expect((await post("/auth/link/accept", { token, password: PASSWORD })).status).toBe(404);
  });

  it.each([
    ["POST", "/auth/password", { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }],
    ["DELETE", "/auth/sessions", undefined],
  ])("stops working when its owner secures the account: %s %s", async (method, path, body) => {
    const admin = await createTenant();
    const member = await createViewer(admin);
    const res = await admin.request("POST", `/team/${member.userId}/reset-link`);
    const { token } = await res.json();
    expect((await member.request(method, path, body)).ok).toBe(true);
    expect((await post("/auth/link/accept", { token, password: NEW_PASSWORD })).status).toBe(404);
  });

  it("cannot be made for oneself, which would skip the current password", async () => {
    const admin = await createTenant();
    const res = await admin.request("POST", `/team/${admin.userId}/reset-link`);
    expect(res.status).toBe(400);
    expect(await db.select().from(accountLinks)).toEqual([]);
  });

  it("is not listed as an invite", async () => {
    const admin = await createTenant();
    const viewer = await createViewer(admin);
    expect((await admin.request("POST", `/team/${viewer.userId}/reset-link`)).status).toBe(201);
    expect(await (await admin.request("GET", "/team/invites")).json()).toEqual({ invites: [] });
  });
});

describe("API key attempts", () => {
  const call = (key: string, ip = "192.0.2.1") =>
    app.request(
      "/gateway/none",
      { headers: { Authorization: `Bearer ${key}` } },
      { incoming: { socket: { remoteAddress: ip } } },
    );
  const statuses = async (calls: (Response | Promise<Response>)[]) => {
    const counts: Record<number, number> = {};
    for (const res of await Promise.all(calls)) counts[res.status] = (counts[res.status] ?? 0) + 1;
    return counts;
  };

  it("looks one bad key up once for 1,000 requests", async () => {
    const select = vi.spyOn(db, "select");
    const counts = await statuses(Array.from({ length: 500 }, () => call("fg_live_bad")));
    for (let i = 0; i < 500; i++) await call("fg_live_bad");
    expect(select).toHaveBeenCalledTimes(1);
    expect(counts[401]).toBe(500);
  });

  it("throttles an address trying many keys, before they reach the database", async () => {
    const select = vi.spyOn(db, "select");
    const counts = await statuses(Array.from({ length: 300 }, (_, i) => call(`fg_live_${i}`)));
    expect(counts).toEqual({ 401: 100, 429: 200 });
    expect(select).toHaveBeenCalledTimes(100);

    const refused = await call("fg_live_more");
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await call("fg_live_more", "192.0.2.2")).status).toBe(401);
  });

  it("does not shut out a real key behind the same address", async () => {
    const admin = await createTenant();
    const { rawKey } = await createApiKey(admin);
    expect((await call(rawKey)).status).toBe(404); // Authenticated: only the route is missing.
    await statuses(Array.from({ length: 150 }, (_, i) => call(`fg_live_${i}`)));

    // Due for its next check against the database, a minute later.
    const entry = JSON.parse((await redis.get(apiKeyCacheKey(hashKey(rawKey))))!);
    await redis.set(apiKeyCacheKey(hashKey(rawKey)), JSON.stringify({ ...entry, checkedAt: Date.now() - 61_000 }));
    expect((await call(rawKey)).status).toBe(404);
  });

  it("counts a burst with one new key as one attempt", async () => {
    const admin = await createTenant();
    const { rawKey } = await createApiKey(admin);
    // Out of the way: the tenant's own limit also answers 429.
    const limit = { strategy: "token_bucket", capacity: 1000, refillRate: 1000, windowMs: 60_000 };
    expect((await admin.request("PUT", "/admin/rate-limit", limit)).status).toBe(200);
    expect(await statuses(Array.from({ length: 300 }, () => call(rawKey)))).toEqual({ 404: 300 });
  });

  it("checks a remembered key against the database again after a minute", async () => {
    const admin = await createTenant();
    const { id, rawKey } = await createApiKey(admin);
    await call(rawKey);
    // Revoked by an instance that could not reach Redis to clear the entry.
    await db.execute(sql`update api_keys set revoked_at = now() where id = ${id}`);
    expect((await call(rawKey)).status).toBe(404);
    const cacheKey = apiKeyCacheKey(hashKey(rawKey));
    const entry = JSON.parse((await redis.get(cacheKey))!);
    await redis.set(cacheKey, JSON.stringify({ ...entry, checkedAt: Date.now() - 61_000 }));
    expect((await call(rawKey)).status).toBe(401);
  });
});

describe("sign-in attempts per account", () => {
  const wrong = (email: string, i: number) =>
    post("/auth/login", { email, password: "wrong-password-here" }, `192.0.2.${i}`);

  it("limits guesses spread over many addresses, also when made at once", async () => {
    const admin = await createTenant();
    const attempts = await Promise.all(Array.from({ length: 40 }, (_, i) => wrong(admin.email, i)));
    expect(attempts.filter((res) => res.status === 401)).toHaveLength(20);
    expect(attempts.filter((res) => res.status === 429)).toHaveLength(20);

    expect((await post("/auth/login", { email: admin.email.toUpperCase(), password: PASSWORD })).status).toBe(429);
    expect(await statusOf(admin)).toBe(200); // Locking an account does not sign it out.
    await createTenant(); // Other accounts are not affected.
  });

  it("treats an email without an account the same way", async () => {
    const attempts = await Promise.all(
      Array.from({ length: 21 }, (_, i) => wrong("nobody@example.com", i)),
    );
    expect(attempts.filter((res) => res.status === 429)).toHaveLength(1);
  });

  it("starts again after a successful sign-in", async () => {
    const admin = await createTenant();
    for (let i = 0; i < 19; i++) await wrong(admin.email, i);
    await signIn(admin.email);
    expect((await wrong(admin.email, 20)).status).toBe(401);
    expect((await wrong(admin.email, 21)).status).toBe(401);
  });

  it("covers the current password on the change form too", async () => {
    const admin = await createTenant();
    const body = { currentPassword: "wrong-password-here", newPassword: NEW_PASSWORD };
    for (let i = 0; i < 20; i++) await admin.request("POST", "/auth/password", body);
    expect((await admin.request("POST", "/auth/password", body)).status).toBe(429);
  });
});

describe("retention", () => {
  it("removes sessions and links once they have expired", async () => {
    const { runRetention } = await import("../../src/telemetry/requestLogWriter.js");
    const admin = await createTenant();
    await invite(admin, "new@example.com");
    await signIn(admin.email);
    const past = new Date(Date.now() - 1_000);
    await db.update(accountLinks).set({ expiresAt: past });
    await db.execute(sql`update sessions set expires_at = ${past.toISOString()}::timestamptz
      where id = (select id from sessions order by created_at desc limit 1)`);
    await runRetention();
    expect(await db.select().from(accountLinks)).toEqual([]);
    expect(await db.select().from(sessions).where(and(eq(sessions.userId, admin.userId)))).toHaveLength(1);
    expect(await statusOf(admin)).toBe(200);
  });
});
