import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { rateLimitConfigs } from "../db/schema.js";
import { createChildLogger } from "../lib/logger.js";
import { DEFAULT_RATE_LIMIT, type RateLimitConfig } from "../middleware/rateLimiter.js";
import { lookupCache } from "../redis/lookupCache.js";
import { recordAudit, type Actor } from "./audit.service.js";

const log = createChildLogger("rate-limit-config");

const readFromDb = async (tenantId: string): Promise<RateLimitConfig> => {
  const [row] = await db
    .select()
    .from(rateLimitConfigs)
    .where(eq(rateLimitConfigs.tenantId, tenantId))
    .limit(1);
  if (!row) return DEFAULT_RATE_LIMIT;
  return {
    strategy: row.strategy,
    capacity: row.capacity,
    refillRate: row.refillRate,
    windowMs: row.windowMs,
  };
};

const limits = lookupCache<RateLimitConfig>({
  name: "limit",
  load: readFromDb,
  // An old limit is still a better guess than the default one.
  keepSeconds: 60 * 60,
  maxStaleMs: 60 * 60 * 1000,
});

/** Used on the hot path. Tenants without a saved config get the defaults. */
export const resolveRateLimitConfig = async (tenantId: string): Promise<RateLimitConfig> => {
  try {
    return (await limits.get(tenantId)) ?? DEFAULT_RATE_LIMIT;
  } catch (err) {
    // Redis may still be up, so enforcing the default limit beats enforcing none.
    log.warn({ err, tenantId }, "Could not load rate limit config, using defaults");
    return DEFAULT_RATE_LIMIT;
  }
};

export const getRateLimitConfig = (tenantId: string) => readFromDb(tenantId);

export const saveRateLimitConfig = async (actor: Actor, config: RateLimitConfig) => {
  const { tenantId } = actor;
  await db.transaction(async (tx) => {
    await tx
      .insert(rateLimitConfigs)
      .values({ tenantId, ...config })
      .onConflictDoUpdate({
        target: rateLimitConfigs.tenantId,
        set: { ...config, updatedAt: new Date() },
      });
    await recordAudit(tx, actor, "rate_limit.updated", null, { ...config });
  });
  await limits.invalidate(tenantId);
  log.info({ tenantId, strategy: config.strategy, capacity: config.capacity }, "Rate limit updated");
  return config;
};
