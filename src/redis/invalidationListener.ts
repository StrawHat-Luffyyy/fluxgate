import { Redis } from "ioredis";
import { env, invalidationChannel } from "../config/env.js";
import { createChildLogger } from "../lib/logger.js";
import { onInvalidation } from "./lookupCache.js";

const log = createChildLogger("cache-invalidation");

let subscriber: Redis | undefined;

/**
 * Makes a change on one instance take effect on the others at once. Nothing depends on it:
 * without it, or if a message is lost, they notice when their own entry expires.
 */
export const startInvalidationListener = () => {
  subscriber = new Redis(env.REDIS_URL, {
    // Waits for Redis for as long as it takes, and subscribes again after a reconnect.
    maxRetriesPerRequest: null,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
  });
  // The other client reports the same outage.
  subscriber.on("error", (err) => log.debug({ err }, "Invalidation listener lost Redis"));
  subscriber.on("message", (_channel, message) => onInvalidation(message));
  subscriber
    .subscribe(invalidationChannel)
    .catch((err) => log.warn({ err }, "Could not listen for cache invalidations"));
};

export const stopInvalidationListener = () => {
  subscriber?.disconnect();
  subscriber = undefined;
};
