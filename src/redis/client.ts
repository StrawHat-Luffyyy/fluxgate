import type { Redis } from "ioredis";
import { env } from "../config/env.js";
import { createChildLogger } from "../lib/logger.js";
import { redisAvailable, redisTimeouts } from "../monitoring/metrics.js";
import { BreakerRedis } from "./breaker.js";
import { tokenBucketLua } from "./scripts/tokenBucket.js";
import { leakyBucketLua } from "./scripts/leakyBucket.js";
import { slidingWindowLua } from "./scripts/slidingWindow.js";
import { setUnlessChangedLua } from "./scripts/setUnlessChanged.js";

const log = createChildLogger("redis");

export type RateLimitResult = [allowed: number, remaining: number, retryAfter: number];

type Commands = {
  rlTokenBucket(key: string, capacity: string, refillRate: string, requested: string): Promise<RateLimitResult>;
  rlLeakyBucket(key: string, capacity: string, leakRate: string, requested: string): Promise<RateLimitResult>;
  rlSlidingWindow(key: string, windowMs: string, limit: string, requestId: string): Promise<RateLimitResult>;
  setUnlessChanged(key: string, changed: string, value: string, ttlSeconds: number): Promise<number>;
};

const client = new BreakerRedis(env.REDIS_URL, env.REDIS_COMMAND_TIMEOUT_MS);

// defineCommand uses EVALSHA and falls back to EVAL when the script is unknown.
client.defineCommand("rlTokenBucket", { numberOfKeys: 1, lua: tokenBucketLua });
client.defineCommand("rlLeakyBucket", { numberOfKeys: 1, lua: leakyBucketLua });
client.defineCommand("rlSlidingWindow", { numberOfKeys: 1, lua: slidingWindowLua });
client.defineCommand("setUnlessChanged", { numberOfKeys: 1, lua: setUnlessChangedLua });

let lastErrorLoggedAt = 0;
client.on("error", (err) => {
  // ioredis emits on every failed reconnect; one line every 30s is enough.
  if (Date.now() - lastErrorLoggedAt > 30_000) {
    lastErrorLoggedAt = Date.now();
    log.error({ err }, "Redis connection error");
  }
});

let available = true;
client.on("trip", () => {
  redisTimeouts.inc();
  if (available) log.error("Redis stopped answering. Going on without it until it does");
});
client.on("close", () => {
  available = false;
  redisAvailable.set(0);
});
client.on("ready", () => {
  if (!available) log.info("Redis is available again");
  available = true;
  redisAvailable.set(1);
});

export const redis = client as unknown as Redis & Commands;
