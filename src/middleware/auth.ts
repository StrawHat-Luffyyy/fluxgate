import { createMiddleware } from "hono/factory";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { apiKeys } from "../db/schema.js";
import { hashKey } from "../utils/crypto.js";
import { cacheGet, cacheSet } from "../redis/cache.js";
import { AppError } from "../lib/AppError.js";
import { clientIpOf } from "../lib/clientIp.js";
import { apiKeyRejections } from "../monitoring/metrics.js";
import { failureLimiter, tooManyAttempts } from "./throttle.js";

export type Env = {
  Variables: {
    tenantId: string;
    apiKeyId: string;
    rateLimited?: boolean;
    upstreamCalled?: boolean;
    requestBytes?: number;
    traceCarrier?: Record<string, string>;
    requestId: string;
  };
};

interface CachedKey {
  id: string;
  tenantId: string;
  expiresAt: string | null;
  revokedAt: string | null;
  checkedAt: number;
}

// An entry is trusted for a minute, then checked again. It is kept for longer so that a
// real key is still recognised as one: only keys never seen before count as attempts, so
// a flood of bad keys cannot shut out clients behind the same address.
const KEY_FRESH_MS = 60_000;
const KEY_REMEMBERED_SECONDS = 24 * 60 * 60;
const UNKNOWN_KEY_CACHE_TTL_SECONDS = 30;
const UNKNOWN_KEY = "unknown";
export const apiKeyCacheKey = (hash: string) => `fluxgate:apikey:${hash}`;

// Per address and minute. Generous, because one address can be a whole office, and a
// proxy in front of the gateway is one address too unless TRUST_PROXY is set.
const MAX_KEY_FAILURES = 100;
const keyFailures = failureLimiter("api-key", MAX_KEY_FAILURES, 60_000);

/** Callers that arrive while the same work is running share its result. */
const sharing = <T>() => {
  const running = new Map<string, Promise<T>>();
  return (id: string, work: () => Promise<T>): Promise<T> => {
    let result = running.get(id);
    if (!result) {
      result = work().finally(() => running.delete(id));
      running.set(id, result);
    }
    return result;
  };
};
const shareQuery = sharing<CachedKey | null>();
const shareAttempt = sharing<{ key: CachedKey | null; retryAfterMs: number }>();

const queryKey = async (hash: string): Promise<CachedKey | null> => {
  let record;
  try {
    [record] = await db
      .select({
        id: apiKeys.id,
        tenantId: apiKeys.tenantId,
        expiresAt: apiKeys.expiresAt,
        revokedAt: apiKeys.revokedAt,
      })
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hash))
      .limit(1);
  } catch {
    // Authentication fails closed: no database and no cache means no access.
    throw AppError.serviceUnavailable("Authentication is temporarily unavailable", "AUTH_UNAVAILABLE");
  }
  if (!record) {
    // Remembering this is safe: keys are random, so a new key never has a hash that
    // someone already tried.
    await cacheSet(apiKeyCacheKey(hash), UNKNOWN_KEY, UNKNOWN_KEY_CACHE_TTL_SECONDS);
    return null;
  }

  const entry: CachedKey = {
    id: record.id,
    tenantId: record.tenantId,
    expiresAt: record.expiresAt?.toISOString() ?? null,
    revokedAt: record.revokedAt?.toISOString() ?? null,
    checkedAt: Date.now(),
  };
  await cacheSet(apiKeyCacheKey(hash), JSON.stringify(entry), KEY_REMEMBERED_SECONDS);
  return entry;
};

const lookupKey = (hash: string) => shareQuery(hash, () => queryKey(hash));

/** A key not seen before. A burst with one new key is one attempt, not one each. */
const attemptKey = (ip: string, hash: string) =>
  shareAttempt(`${ip} ${hash}`, async () => {
    const retryAfterMs = await keyFailures.take(ip);
    if (retryAfterMs > 0) return { key: null, retryAfterMs };
    try {
      const key = await lookupKey(hash);
      if (key) void keyFailures.giveBack(ip);
      return { key, retryAfterMs };
    } catch (err) {
      void keyFailures.giveBack(ip); // Our outage, not a failed attempt.
      throw err;
    }
  });

const authenticate = async (ip: string, hash: string) => {
  const cached = await cacheGet(apiKeyCacheKey(hash));
  if (!cached) return attemptKey(ip, hash);
  if (cached === UNKNOWN_KEY) return { key: null, retryAfterMs: await keyFailures.take(ip) };

  const entry = JSON.parse(cached) as CachedKey;
  const fresh = Date.now() - entry.checkedAt < KEY_FRESH_MS;
  return { key: fresh ? entry : await lookupKey(hash), retryAfterMs: 0 };
};

export const authMiddleware = createMiddleware<Env>(async (c, next) => {
  const refuse = (reason: string, message: string) => {
    apiKeyRejections.inc({ reason });
    return c.json({ error: "Unauthorized", message }, 401);
  };

  const authHeader = c.req.header("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return refuse("missing", "Missing or invalid Authorization header");
  }

  const hash = hashKey(authHeader.slice("Bearer ".length).trim());
  const { key, retryAfterMs } = await authenticate(clientIpOf(c), hash);
  if (retryAfterMs > 0) {
    apiKeyRejections.inc({ reason: "throttled" });
    return tooManyAttempts(c, retryAfterMs);
  }
  if (!key) return refuse("unknown", "Invalid API key");
  if (key.revokedAt) return refuse("revoked", "Invalid API key");
  if (key.expiresAt && new Date() > new Date(key.expiresAt)) {
    return refuse("expired", "API key has expired");
  }

  c.set("tenantId", key.tenantId);
  c.set("apiKeyId", key.id);
  await next();
});
