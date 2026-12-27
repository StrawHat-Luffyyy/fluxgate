import { randomUUID } from "node:crypto";
import { env } from "../config/env.js";
import { createChildLogger } from "../lib/logger.js";
import { redis } from "../redis/client.js";

const log = createChildLogger("webhook-slots");

/** Covers the request, plus time to spare. After it, a slot held by a dead process is free. */
const LEASE_MS = env.WEBHOOK_TIMEOUT_MS + 5_000;
const MIN_RECHECK_MS = 250;
const RECHECK_SPACING_MS = 20;

const SCOPES = ["tenant", "endpoint"] as const;
export type SlotScope = (typeof SCOPES)[number];

/**
 * KEYS[1..2] = sets of slots in use, for the tenant and the endpoint, scored by expiry
 * KEYS[3..4] = when the next refused delivery of that tenant or endpoint may come back
 * ARGV = tenant limit, endpoint limit, holder, lease, minimum recheck, recheck spacing (ms)
 *
 * Returns { 0, 0 } with both slots taken, or { which scope is full, ms to wait }.
 *
 * Refused deliveries are given times a fixed spacing apart. Checking again is work for the
 * shared worker, so its cost per tenant must not grow with the length of the backlog.
 */
const ACQUIRE = `
  local time = redis.call('TIME')
  local now = (tonumber(time[1]) * 1000) + math.floor(tonumber(time[2]) / 1000)

  for i = 1, 2 do
    redis.call('ZREMRANGEBYSCORE', KEYS[i], '-inf', now)
    if redis.call('ZCARD', KEYS[i]) >= tonumber(ARGV[i]) then
      local at = math.max(now + tonumber(ARGV[5]), tonumber(redis.call('GET', KEYS[i + 2]) or '0'))
      local following = at + tonumber(ARGV[6])
      redis.call('SET', KEYS[i + 2], following, 'PX', following - now)
      return { i, at - now }
    end
  end
  for i = 1, 2 do
    redis.call('ZADD', KEYS[i], now + tonumber(ARGV[4]), ARGV[3])
    redis.call('PEXPIRE', KEYS[i], ARGV[4])
  end
  return { 0, 0 }
`;

export type SlotResult =
  | { full: SlotScope; retryInMs: number }
  | { full: null; release: () => Promise<void> };

/**
 * Limits how many deliveries are being sent at once to one endpoint, and for one tenant,
 * across all gateway processes. Never waits: a caller that gets no slot must come back.
 *
 * Without Redis it lets the delivery through, like the rate limiter. The queue is in the
 * same Redis, so that is a brief state, and a limit must not be what stops deliveries.
 */
export const acquireSlot = async (tenantId: string, endpointId: string): Promise<SlotResult> => {
  const slotKeys = [`fluxgate:webhook:slots:t:${tenantId}`, `fluxgate:webhook:slots:e:${endpointId}`];
  const holder = randomUUID();
  try {
    const [scope, retryInMs] = (await redis.eval(
      ACQUIRE,
      4,
      ...slotKeys,
      ...slotKeys.map((key) => `${key}:recheck`),
      env.WEBHOOK_TENANT_CONCURRENCY,
      env.WEBHOOK_ENDPOINT_CONCURRENCY,
      holder,
      LEASE_MS,
      MIN_RECHECK_MS,
      RECHECK_SPACING_MS,
    )) as [number, number];
    if (scope > 0) return { full: SCOPES[scope - 1], retryInMs };
  } catch (err) {
    log.warn({ err, endpointId }, "Webhook concurrency limit unavailable, sending anyway");
  }

  return {
    full: null,
    release: async () => {
      try {
        await Promise.all(slotKeys.map((key) => redis.zrem(key, holder)));
      } catch (err) {
        log.debug({ err, endpointId }, "Could not release a webhook slot, its lease will expire");
      }
    },
  };
};
