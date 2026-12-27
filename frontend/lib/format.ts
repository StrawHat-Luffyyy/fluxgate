import type { AnalyticsRange } from "./types";

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const whole = new Intl.NumberFormat();

export const formatCount = (value: number) => whole.format(value);
export const formatCompact = (value: number) => compact.format(value);

export const formatPercent = (fraction: number | null) => {
  if (fraction === null) return "—";
  const percent = fraction * 100;
  if (percent === 0) return "0%";
  if (percent < 0.01) return "<0.01%";
  return `${percent.toFixed(percent < 10 ? 2 : 1)}%`;
};

/** Null means no upstream was called in the window, which is not a latency of zero. */
export const formatLatency = (ms: number | null) => {
  if (ms === null) return "—";
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} s`;
  return `${Math.round(ms)} ms`;
};

export const formatBytes = (bytes: number) => {
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
};

export const formatDateTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

/** For times that can be long ago. The year is only there when it is not this one. */
export const formatMinute = (iso: string) =>
  new Date(iso).getFullYear() === new Date().getFullYear()
    ? formatDateTime(iso)
    : new Date(iso).toLocaleString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });

/** For reading down a log: seconds matter, and the year does not within 7 days. */
export const formatLogTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

export const formatPreciseTime = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });

export const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

export const formatDay = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });

export const formatClock = (iso: string) =>
  new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

export const isOlderThan = (iso: string, ms: number) => Date.now() - Date.parse(iso) > ms;

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

export const formatRelative = (iso: string) => {
  const seconds = Math.round((new Date(iso).getTime() - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 60) return relative.format(seconds, "second");
  if (abs < 3600) return relative.format(Math.round(seconds / 60), "minute");
  if (abs < 86_400) return relative.format(Math.round(seconds / 3600), "hour");
  if (abs < 86_400 * 30) return relative.format(Math.round(seconds / 86_400), "day");
  return formatDate(iso);
};

const BROWSERS: [RegExp, string][] = [
  // Before Chrome and Safari, whose names these also contain.
  [/Edg\//, "Edge"],
  [/OPR\//, "Opera"],
  [/Firefox\/|FxiOS\//, "Firefox"],
  [/Chrome\/|CriOS\//, "Chrome"],
  [/Safari\//, "Safari"],
];
const SYSTEMS: [RegExp, string][] = [
  [/iPhone|iPad/, "iOS"],
  [/Android/, "Android"],
  [/Windows/, "Windows"],
  [/Mac OS X/, "macOS"],
  [/Linux/, "Linux"],
];

/** Enough for someone to recognise their own browser. Never used for a decision. */
export const describeDevice = (userAgent: string | null) => {
  const nameIn = (names: [RegExp, string][]) => names.find(([test]) => test.test(userAgent ?? ""))?.[1];
  const browser = nameIn(BROWSERS);
  const system = nameIn(SYSTEMS);
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? system ?? "Unknown browser";
};

/** Always has the date. Minutes stay too: buckets align to UTC, which is :30 in some zones. */
export const formatBucket = (iso: string) => formatDateTime(iso);

/** Within an hour the date only adds noise, and the tooltip still gives it. */
export const formatBucketTick = (iso: string, range: AnalyticsRange) =>
  range === "1h"
    ? new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : formatDateTime(iso);

export const RANGE_LABEL: Record<AnalyticsRange, string> = {
  "1h": "last hour",
  "24h": "last 24 hours",
  "7d": "last 7 days",
};

export const BUCKET_LABEL: Record<AnalyticsRange, string> = {
  "1h": "per minute",
  "24h": "per hour",
  "7d": "per 6 hours",
};
