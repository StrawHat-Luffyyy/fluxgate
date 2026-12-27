import { formatCount } from "./format";
import type { RateLimitConfig, RateLimitStrategy } from "./types";
import { validateNumber } from "./validate";

// For the workspace's limit and for that of a single key, which take the same settings.

export const STRATEGIES: { value: RateLimitStrategy; label: string; summary: string }[] = [
  {
    value: "token_bucket",
    label: "Token bucket",
    summary: "Allows bursts up to the capacity, then a steady refill rate.",
  },
  {
    value: "leaky_bucket",
    label: "Leaky bucket",
    summary:
      "A meter that fills with each request and drains at a constant rate. Over the capacity, requests are refused at once, never queued.",
  },
  {
    value: "sliding_window",
    label: "Sliding window",
    summary: "Counts requests in a moving window. A hard cap with no burst allowance.",
  },
];

export const strategyOf = (value: RateLimitStrategy) =>
  STRATEGIES.find((option) => option.value === value) ?? STRATEGIES[0];

/** Restates the settings in plain terms. Computed only from what would be saved. */
export const describeRateLimit = ({ strategy, capacity, refillRate, windowMs }: RateLimitConfig) => {
  if (strategy === "sliding_window") {
    return `At most ${formatCount(capacity)} requests in any ${formatCount(windowMs / 1000)} second window.`;
  }
  if (strategy === "leaky_bucket") {
    return `The meter holds ${formatCount(capacity)} requests and drains at ${formatCount(refillRate)} per second. A request that would overflow it gets a 429 straight away.`;
  }
  return `Bursts of up to ${formatCount(capacity)} requests, refilling at ${formatCount(refillRate)} per second.`;
};

/** The same, short enough for a table cell. */
export const summarizeRateLimit = ({ strategy, capacity, refillRate, windowMs }: RateLimitConfig) => {
  if (strategy === "sliding_window") return `${formatCount(capacity)} in ${formatCount(windowMs / 1000)} s`;
  if (strategy === "leaky_bucket") return `Holds ${formatCount(capacity)}, drains ${formatCount(refillRate)}/s`;
  return `Bursts of ${formatCount(capacity)}, then ${formatCount(refillRate)}/s`;
};

/** What the form holds: numbers stay text until they are saved. */
export interface RateLimitDraft {
  strategy: RateLimitStrategy;
  capacity: string;
  refillRate: string;
  windowSeconds: string;
}

export type RateLimitErrors = { capacity?: string; refillRate?: string; windowMs?: string };

export const draftOf = (config: RateLimitConfig): RateLimitDraft => ({
  strategy: config.strategy,
  capacity: String(config.capacity),
  refillRate: String(config.refillRate),
  windowSeconds: String(config.windowMs / 1000),
});

/** The API requires all four settings, so one that the strategy ignores keeps its saved value. */
export const configOf = (
  draft: RateLimitDraft,
  saved: Pick<RateLimitConfig, "refillRate" | "windowMs">,
): RateLimitConfig => {
  const usesWindow = draft.strategy === "sliding_window";
  return {
    strategy: draft.strategy,
    capacity: Number(draft.capacity),
    refillRate: usesWindow ? saved.refillRate : Number(draft.refillRate),
    windowMs: usesWindow ? Math.round(Number(draft.windowSeconds) * 1000) : saved.windowMs,
  };
};

export const validateRateLimit = (draft: RateLimitDraft): RateLimitErrors => {
  const usesWindow = draft.strategy === "sliding_window";
  return {
    capacity: validateNumber(draft.capacity, { min: 1, max: 1_000_000, integer: true, label: "Capacity" }),
    refillRate: usesWindow
      ? undefined
      : validateNumber(draft.refillRate, { min: 0.001, max: 1_000_000, label: "Rate" }),
    windowMs: usesWindow
      ? validateNumber(draft.windowSeconds, { min: 1, max: 86_400, label: "Window" })
      : undefined,
  };
};
