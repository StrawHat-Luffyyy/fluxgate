import { formatCount, formatPercent, formatRelative } from "./format";
import type { Pulse, Readiness } from "./types";

/** Under this many requests one failure moves the rate by 5 points, so a rate says nothing. */
export const MIN_REQUESTS_TO_JUDGE = 20;
export const FAILING_SHARE = 0.05;
export const DEGRADED_SHARE = 0.01;
export const LIMITED_SHARE = 0.1;

export type HealthTone = "ok" | "warn" | "bad" | "unknown";

export interface Health {
  tone: HealthTone;
  title: string;
  detail: string;
  /** Whether there are recent requests worth opening, and which. */
  look?: "failed" | "limited";
}

const requests = (count: number) => `${formatCount(count)} ${count === 1 ? "request" : "requests"}`;

/** What the traffic says, and only that. Never "healthy" without enough requests to know. */
export const judgeTraffic = (pulse: Pulse): Health => {
  const { recent, lastRequestAt, windowMinutes } = pulse;
  const lately = `in the last ${windowMinutes} minutes`;

  if (!lastRequestAt) {
    return {
      tone: "unknown",
      title: "No traffic yet",
      detail: "No request is in this workspace's logs, which go back 7 days, so there is nothing to judge.",
    };
  }
  if (recent.requests === 0) {
    return {
      tone: "unknown",
      title: "No traffic right now",
      detail: `Nothing arrived ${lately}. The last request came ${formatRelative(lastRequestAt)}.`,
    };
  }

  const failedShare = recent.failed / recent.requests;
  const limitedShare = recent.limited / recent.requests;
  const look = recent.failed > 0 ? "failed" : recent.limited > 0 ? "limited" : undefined;

  if (recent.requests < MIN_REQUESTS_TO_JUDGE) {
    const counts = [
      recent.failed > 0 && `${formatCount(recent.failed)} failed`,
      recent.limited > 0 && `${formatCount(recent.limited)} hit the rate limit`,
    ].filter(Boolean);
    return {
      tone: "unknown",
      title: "Too little traffic to judge",
      detail: `${requests(recent.requests)} ${lately}: ${counts.length > 0 ? counts.join(" and ") : "none failed"}.`,
      look,
    };
  }

  const worst = recent.worstRoute;
  const where = !worst
    ? ""
    : worst.failed === recent.failed
      ? `, all on ${worst.routePrefix}`
      : `, most often on ${worst.routePrefix}`;
  if (failedShare >= DEGRADED_SHARE) {
    return {
      tone: failedShare >= FAILING_SHARE ? "bad" : "warn",
      title: failedShare >= FAILING_SHARE ? "Requests are failing" : "Some requests are failing",
      detail: `${formatPercent(failedShare)} of ${requests(recent.requests)} failed ${lately}${where}.`,
      look: "failed",
    };
  }
  if (limitedShare >= LIMITED_SHARE) {
    return {
      tone: "warn",
      title: "Clients are hitting the rate limit",
      detail: `${formatPercent(limitedShare)} of ${requests(recent.requests)} were turned away ${lately}.`,
      look: "limited",
    };
  }
  return {
    tone: "ok",
    title: "Traffic is healthy",
    detail: `${requests(recent.requests)} ${lately}: ${formatPercent(failedShare)} failed and ${formatPercent(limitedShare)} hit the rate limit.`,
    look,
  };
};

/** What a dependency being down means for traffic, in the operator's terms. */
export const dependencyWarnings = (readiness: Readiness | undefined): string[] => {
  if (!readiness) return [];
  const { postgres, redis, kafka } = readiness.checks;
  return [
    postgres === "down" && "Postgres is down, so only recently seen API keys work and nothing here can be updated.",
    redis === "down" && "Redis is down, so rate limits are not being enforced.",
    kafka === "down" && "Kafka is down, so new anomalies are not being detected.",
  ].filter((line) => typeof line === "string");
};
