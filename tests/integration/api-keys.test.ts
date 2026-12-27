import { eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../src/app.js";
import { db } from "../../src/db/index.js";
import { apiKeys, auditEvents } from "../../src/db/schema.js";
import { flushKeyUsage, recordKeyUse } from "../../src/services/keyUsage.service.js";
import {
  createApiKey,
  createTenant,
  createViewer,
  resetState,
  startTestServer,
  type Session,
  type TestServer,
} from "./helpers.js";

interface PublicKey {
  id: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  rateLimit: unknown;
  replacedBy: string | null;
}

const MINUTE = 60_000;
const limitOf = (capacity: number) => ({
  strategy: "sliding_window",
  capacity,
  refillRate: 1,
  windowMs: 60_000,
});

describe("API keys", () => {
  let tenant: Session;
  let upstream: TestServer;

  beforeEach(async () => {
    await resetState();
    await flushKeyUsage(); // What earlier tests used.
    tenant = await createTenant();
    upstream = await startTestServer((_, res) => res.end("served"));
    await tenant.request("POST", "/admin/routes", { pathPrefix: "/svc", targetUrl: upstream.url });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await upstream.close();
  });

  const call = (rawKey: string) =>
    app.request("/gateway/svc", { headers: { Authorization: `Bearer ${rawKey}` } });
  const statusOf = async (rawKey: string) => (await call(rawKey)).status;
  const jumpTo = (time: number) => vi.useFakeTimers({ toFake: ["Date"], now: time });
  const listed = async (id: string) => {
    const { keys } = (await (await tenant.request("GET", "/keys")).json()) as { keys: PublicKey[] };
    return keys.find((key) => key.id === id)!;
  };
  const rotate = async (id: string, body?: unknown) => {
    const res = await tenant.request("POST", `/keys/${id}/rotate`, body);
    return { status: res.status, ...((await res.json()) as { apiKey: string; key: PublicKey; error?: string }) };
  };

  describe("rotation", () => {
    it("lets both keys work during the grace period, and only the new one after it", async () => {
      const old = await createApiKey(tenant);
      expect(await statusOf(old.rawKey)).toBe(200);
      const rotatedAt = Date.now();
      const { status, apiKey, key } = await rotate(old.id, { gracePeriodMinutes: 60 });
      expect(status).toBe(201);
      expect(await statusOf(old.rawKey)).toBe(200);
      expect(await statusOf(apiKey)).toBe(200);

      const { replacedBy, revokedAt, expiresAt } = await listed(old.id);
      expect({ replacedBy, revokedAt }).toEqual({ replacedBy: key.id, revokedAt: null });
      expect(Math.abs(Date.parse(expiresAt!) - rotatedAt - 60 * MINUTE)).toBeLessThan(5_000);
      expect(key.expiresAt).toBeNull();

      jumpTo(rotatedAt + 59 * MINUTE);
      expect(await statusOf(old.rawKey)).toBe(200);
      vi.setSystemTime(rotatedAt + 61 * MINUTE);
      expect(await statusOf(old.rawKey)).toBe(401);
      expect(await statusOf(apiKey)).toBe(200);
    });

    it("can be cut short by revoking the old key, which leaves the new one alone", async () => {
      const old = await createApiKey(tenant);
      const { apiKey } = await rotate(old.id, { gracePeriodMinutes: 60 });
      expect(await statusOf(old.rawKey)).toBe(200);
      expect((await tenant.request("DELETE", `/keys/${old.id}`)).status).toBe(200);
      expect(await statusOf(old.rawKey)).toBe(401);
      expect(await statusOf(apiKey)).toBe(200);
    });

    it("does not let the grace period extend the old key's life", async () => {
      const old = await createApiKey(tenant, { expiresInDays: 1 });
      const before = (await listed(old.id)).expiresAt;
      const { key } = await rotate(old.id, { gracePeriodMinutes: 7 * 24 * 60 });
      expect((await listed(old.id)).expiresAt).toBe(before);
      expect(key.expiresAt).toBe(before);
    });

    it.each([undefined, {}, { gracePeriodMinutes: 0 }])("stops the old key at once with body %j", async (body) => {
      const old = await createApiKey(tenant);
      expect(await statusOf(old.rawKey)).toBe(200);
      expect((await rotate(old.id, body)).status).toBe(201);
      expect(await statusOf(old.rawKey)).toBe(401);
      expect((await listed(old.id)).revokedAt).not.toBeNull();
    });

    it("replaces a key only once, also when asked twice at the same time", async () => {
      const old = await createApiKey(tenant);
      let rotations: ReturnType<typeof rotate>[] = [];
      // Holds the row until both are waiting for it, so that they do overlap.
      await db.transaction(async (tx) => {
        await tx.select().from(apiKeys).where(eq(apiKeys.id, old.id)).for("update");
        rotations = [1, 2].map(() => rotate(old.id, { gracePeriodMinutes: 60 }));
        await vi.waitFor(async () => {
          const [{ waiting }] = await db.execute<{ waiting: number }>(sql`
            select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
          `);
          expect(waiting).toBe(2);
        });
      });
      const results = await Promise.all(rotations);
      expect(results.map(({ status }) => status).sort()).toEqual([201, 404]);
      expect((await rotate(old.id)).status).toBe(404);
      const { keys } = (await (await tenant.request("GET", "/keys")).json()) as { keys: PublicKey[] };
      expect(keys).toHaveLength(2);
    });

    it("does not rotate a key that has expired", async () => {
      const old = await createApiKey(tenant);
      await db.update(apiKeys).set({ expiresAt: new Date(Date.now() - 1_000) }).where(eq(apiKeys.id, old.id));
      expect((await rotate(old.id)).status).toBe(404);
    });

    it.each([{ gracePeriodMinutes: -1 }, { gracePeriodMinutes: 10_081 }, { gracePeriodMinutes: "60" }])(
      "refuses %j",
      async (body) => {
        const old = await createApiKey(tenant);
        expect(await rotate(old.id, body)).toMatchObject({ status: 400, error: "VALIDATION_ERROR" });
        expect(await statusOf(old.rawKey)).toBe(200);
      },
    );
  });

  describe("a key's own rate limit", () => {
    it("applies on top of the tenant's, without using up what other keys share", async () => {
      await tenant.request("PUT", "/admin/rate-limit", limitOf(5));
      const limited = await createApiKey(tenant, { rateLimit: limitOf(2) });
      const other = await createApiKey(tenant);

      const first = await call(limited.rawKey);
      expect(first.headers.get("x-ratelimit-limit")).toBe("2");
      expect(first.headers.get("x-ratelimit-remaining")).toBe("1");
      expect(await statusOf(limited.rawKey)).toBe(200);
      for (let i = 0; i < 10; i++) {
        const refused = await call(limited.rawKey);
        expect(refused.status).toBe(429);
        expect(refused.headers.get("x-ratelimit-limit")).toBe("2");
        expect(refused.headers.get("retry-after")).toBeTruthy();
      }

      // Two of the tenant's five are gone, and not twelve.
      expect(await Promise.all([1, 2, 3, 4].map(() => statusOf(other.rawKey)))).toEqual(
        expect.arrayContaining([200, 200, 200, 429]),
      );
      const last = await call(other.rawKey);
      expect(last.headers.get("x-ratelimit-limit")).toBe("5");
    });

    it("cannot raise the tenant's limit", async () => {
      await tenant.request("PUT", "/admin/rate-limit", limitOf(1));
      const key = await createApiKey(tenant, { rateLimit: limitOf(100) });
      const first = await call(key.rawKey);
      expect(first.headers.get("x-ratelimit-limit")).toBe("1"); // The one it reaches first.
      expect(await statusOf(key.rawKey)).toBe(429);
    });

    it("can be set, changed and removed, which takes effect at once and is audited", async () => {
      const key = await createApiKey(tenant);
      expect(await statusOf(key.rawKey)).toBe(200);

      const set = await tenant.request("PATCH", `/keys/${key.id}`, { rateLimit: limitOf(1) });
      expect(set.status).toBe(200);
      const body = (await set.json()) as { key: PublicKey };
      expect(body.key.rateLimit).toEqual(limitOf(1));
      expect(JSON.stringify(body)).not.toMatch(/hash/i);
      expect(await statusOf(key.rawKey)).toBe(200);
      expect(await statusOf(key.rawKey)).toBe(429);

      await tenant.request("PATCH", `/keys/${key.id}`, { rateLimit: null });
      expect(await statusOf(key.rawKey)).toBe(200);
      expect((await listed(key.id)).rateLimit).toBeNull();

      const rows = await db.select().from(auditEvents).where(eq(auditEvents.action, "key.updated"));
      expect(rows.map((row) => (row.details as { rateLimit: unknown }).rateLimit)).toEqual(
        expect.arrayContaining([limitOf(1), null]),
      );
    });

    it("moves to the new key on rotation", async () => {
      const old = await createApiKey(tenant, { rateLimit: limitOf(3) });
      expect((await rotate(old.id)).key.rateLimit).toEqual(limitOf(3));
    });

    it("can be set by an admin only, on a key that is not revoked, to a valid limit", async () => {
      const key = await createApiKey(tenant);
      const viewer = await createViewer(tenant);
      const path = `/keys/${key.id}`;
      expect((await viewer.request("PATCH", path, { rateLimit: null })).status).toBe(403);
      for (const invalid of [{}, { rateLimit: {} }, { rateLimit: { ...limitOf(1), refillRate: 0 } }]) {
        expect((await tenant.request("PATCH", path, invalid)).status).toBe(400);
      }
      await tenant.request("DELETE", path);
      expect((await tenant.request("PATCH", path, { rateLimit: null })).status).toBe(404);
    });
  });

  describe("when a key was last used", () => {
    const usageUpdates = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.length;

    it("is written for all requests together, not for each", async () => {
      const [used, unused] = [await createApiKey(tenant), await createApiKey(tenant)];
      const execute = vi.spyOn(db, "execute");
      const before = Date.now();
      for (let i = 0; i < 20; i++) expect(await statusOf(used.rawKey)).toBe(200);
      expect(usageUpdates(execute)).toBe(0);
      await flushKeyUsage();
      await flushKeyUsage();
      expect(usageUpdates(execute)).toBe(1);

      expect(Date.parse((await listed(used.id)).lastUsedAt!)).toBeGreaterThanOrEqual(before);
      expect((await listed(unused.id)).lastUsedAt).toBeNull();
    });

    it("is not noted for a key that is refused", async () => {
      const key = await createApiKey(tenant);
      await tenant.request("DELETE", `/keys/${key.id}`);
      expect(await statusOf(key.rawKey)).toBe(401);
      await flushKeyUsage();
      expect((await listed(key.id)).lastUsedAt).toBeNull();
    });

    it("is kept until Postgres is back", async () => {
      const key = await createApiKey(tenant);
      await call(key.rawKey);
      vi.spyOn(db, "execute").mockRejectedValueOnce(new Error("connection refused"));
      await flushKeyUsage();
      expect((await listed(key.id)).lastUsedAt).toBeNull();
      await flushKeyUsage();
      expect((await listed(key.id)).lastUsedAt).not.toBeNull();
    });

    it("never goes back, whichever instance writes last", async () => {
      const [a, b] = [await createApiKey(tenant), await createApiKey(tenant)];
      const seenElsewhere = new Date("2030-01-01T00:00:00Z");
      await db.update(apiKeys).set({ lastUsedAt: seenElsewhere }).where(eq(apiKeys.id, a.id));
      recordKeyUse(a.id);
      recordKeyUse(b.id);
      await flushKeyUsage();
      const rows = await db.select().from(apiKeys).where(inArray(apiKeys.id, [a.id, b.id]));
      expect(rows.find((row) => row.id === a.id)!.lastUsedAt).toEqual(seenElsewhere);
      expect(rows.find((row) => row.id === b.id)!.lastUsedAt).not.toBeNull();
    });

    it("does not take more memory for more than 10,000 keys at a time", async () => {
      const execute = vi.spyOn(db, "execute").mockRejectedValue(new Error("connection refused"));
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 12_000; i++) recordKeyUse(crypto.randomUUID());
        await flushKeyUsage();
      }
      execute.mockRestore();
      const sent = vi.spyOn(db, "execute");
      await flushKeyUsage();
      const query = JSON.stringify(sent.mock.calls[0]);
      expect(query.match(/used_at\\*":/g)!.length).toBeLessThanOrEqual(10_000);
    });
  });
});
