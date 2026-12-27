import { createMiddleware } from "hono/factory";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { apiKeys } from "../db/schema.js";
import { hashKey } from "../utils/crypto.js";
import { Flights, lookupCache, type Found } from "../redis/lookupCache.js";
import { AppError } from "../lib/AppError.js";
import { clientIpOf } from "../lib/clientIp.js";
import { apiKeyRejections } from "../monitoring/metrics.js";
import { recordKeyUse } from "../services/keyUsage.service.js";
import type { RateLimitConfig } from "./rateLimiter.js";
import { failureLimiter, tooManyAttempts } from "./throttle.js";

export type Env = {
  Variables: {
    tenantId: string;
    apiKeyId: string;
    /** A limit for this key alone, if it has one. */
    keyRateLimit?: RateLimitConfig | null;
    rateLimited?: boolean;
    upstreamCalled?: boolean;
    upstreamSeconds?: number;
    requestBytes?: number;
    /** Set by the proxy, which counts what it passes on. Settles when the body has ended. */
    responseBytes?: number | Promise<number>;
    traceCarrier?: Record<string, string>;
    requestId: string;
  };
};

interface CachedKey {
  id: string;
  tenantId: string;
  expiresAt: string | null;
  revokedAt: string | null;
  rateLimit: RateLimitConfig | null;
}

/** Keys by hash. */
export const apiKeyCache = lookupCache<CachedKey>({
  name: "key",
  load: async (hash) => {
    const [record] = await db
      .select({
        id: apiKeys.id,
        tenantId: apiKeys.tenantId,
        expiresAt: apiKeys.expiresAt,
        revokedAt: apiKeys.revokedAt,
        rateLimit: apiKeys.rateLimit,
      })
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, hash))
      .limit(1);
    if (!record) return null;
    return {
      id: record.id,
      tenantId: record.tenantId,
      expiresAt: record.expiresAt?.toISOString() ?? null,
      revokedAt: record.revokedAt?.toISOString() ?? null,
      rateLimit: record.rateLimit,
    };
  },
  // Much longer than an answer is used, so that a real key is still recognised as one: only
  // keys never seen before count as attempts, so a flood of bad keys cannot shut out clients
  // behind the same address.
  keepSeconds: 24 * 60 * 60,
  // Without a database, a key that was checked in the last minute still works.
  maxStaleMs: 60_000,
  // Remembering this is safe: keys are random, so a new key never has a hash that someone
  // already tried.
  missingForMs: 30_000,
});

// Per address and minute. Generous, because one address can be a whole office, and a
// proxy in front of the gateway is one address too unless TRUST_PROXY is set.
const MAX_KEY_FAILURES = 100;
const keyFailures = failureLimiter("api-key", MAX_KEY_FAILURES, 60_000);

const lookupKey = async (hash: string, found: Found<CachedKey>) => {
  try {
    return await apiKeyCache.resolve(hash, found);
  } catch {
    // Authentication fails closed: no database and no recent answer means no access.
    throw AppError.serviceUnavailable("Authentication is temporarily unavailable", "AUTH_UNAVAILABLE");
  }
};

const attempts = new Flights<{ key: CachedKey | null; retryAfterMs: number }>();

/** A key not seen before. A burst with one new key is one attempt, not one each. */
const attemptKey = (ip: string, hash: string, found: Found<CachedKey>) =>
  attempts.run(`${ip} ${hash}`, async () => {
    const retryAfterMs = await keyFailures.take(ip);
    if (retryAfterMs > 0) return { key: null, retryAfterMs };
    try {
      const key = await lookupKey(hash, found);
      if (key) void keyFailures.giveBack(ip);
      return { key, retryAfterMs };
    } catch (err) {
      void keyFailures.giveBack(ip); // Our outage, not a failed attempt.
      throw err;
    }
  }).result;

const authenticate = async (ip: string, hash: string) => {
  const found = await apiKeyCache.peek(hash);
  if (!found.known) return attemptKey(ip, hash, found);
  if (found.entry?.value === null) return { key: null, retryAfterMs: await keyFailures.take(ip) };
  return { key: await lookupKey(hash, found), retryAfterMs: 0 };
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
  c.set("keyRateLimit", key.rateLimit);
  recordKeyUse(key.id);
  await next();
});
