import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { redis } from "../redis/client.js";
import { clientIpOf } from "../lib/clientIp.js";
import { createChildLogger } from "../lib/logger.js";
import { hashKey } from "../utils/crypto.js";

const log = createChildLogger("throttle");

export const tooManyAttempts = (c: Context, retryAfterMs: number) => {
  c.header("Retry-After", Math.max(1, Math.ceil(retryAfterMs / 1000)).toString());
  return c.json(
    { error: "TOO_MANY_REQUESTS", message: "Too many attempts. Please try again later." },
    429,
  );
};

// Only an existing counter: decrementing an expired one would create it without a TTL.
const GIVE_BACK = "if redis.call('exists', KEYS[1]) == 1 then redis.call('decr', KEYS[1]) end";

/**
 * Limits failures per id, such as an account or an address, in a fixed window. An attempt
 * is taken before the work and given back if it succeeds, so that a burst of parallel
 * attempts cannot all pass a check made before any of them has failed.
 */
export const failureLimiter = (name: string, limit: number, windowMs: number) => {
  // Hashed, so that emails do not end up in Redis.
  const keyOf = (id: string) => `fluxgate:throttle:${name}:${hashKey(id)}`;
  const ignore = (err: unknown) => log.warn({ err, name }, "Throttle unavailable, failing open");
  return {
    /** Returns 0 to go ahead, or how long to wait in milliseconds. */
    take: async (id: string): Promise<number> => {
      const key = keyOf(id);
      try {
        const results = await redis.multi().set(key, "0", "PX", windowMs, "NX").incr(key).pttl(key).exec();
        const count = Number(results?.[1]?.[1] ?? 0);
        return count > limit ? Math.max(1, Number(results?.[2]?.[1] ?? windowMs)) : 0;
      } catch (err) {
        ignore(err);
        return 0;
      }
    },
    giveBack: (id: string) => redis.eval(GIVE_BACK, 1, keyOf(id)).then(() => {}, ignore),
    clear: (id: string) => redis.del(keyOf(id)).then(() => {}, ignore),
  };
};

/** Per-IP limit for unauthenticated endpoints such as login and signup. */
export const throttleByIp = (name: string, limit: number, windowMs: number) =>
  createMiddleware(async (c, next) => {
    const key = `fluxgate:throttle:${name}:${clientIpOf(c)}`;
    let allowed = 1;
    let retryAfterMs = 0;
    try {
      [allowed, , retryAfterMs] = await redis.rlSlidingWindow(
        key,
        windowMs.toString(),
        limit.toString(),
        crypto.randomUUID(),
      );
    } catch (err) {
      // Same availability trade-off as the gateway limiter; bcrypt still bounds
      // the guess rate per core.
      log.warn({ err, name }, "Throttle unavailable, failing open");
    }
    if (!allowed) return tooManyAttempts(c, retryAfterMs);
    await next();
  });
