import { formatBytes, formatClock, formatCount, formatDateTime, formatLatency, formatPercent, formatRelative } from "./format";
import { REQUEST_RANGES, requestsHref } from "./request-filters";
import type { Incident, IncidentDetail, IncidentStatus } from "./types";

// Signals, statistics and resolutions are named by another service, which can be newer than
// this page. So every lookup here has an answer for a name it does not know.
const known = <T>(table: Record<string, T>, name: string): T | undefined =>
  Object.hasOwn(table, name) ? table[name] : undefined;
const words = (name: string) => name.replaceAll("_", " ");
const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const perMinute = (value: number) => {
  const rounded = value < 10 ? Math.round(value * 10) / 10 : Math.round(value);
  return `${formatCount(rounded)} ${rounded === 1 ? "request" : "requests"} a minute`;
};

/** What a number of an incident or of a flagged request measures, and its unit. */
const STATISTICS: Record<string, { label: string; format: (value: number) => string }> = {
  share: { label: "Share of requests", format: formatPercent },
  p50: { label: "Median latency", format: formatLatency },
  p90: { label: "90th percentile latency", format: formatLatency },
  requests_per_minute: { label: "Requests a minute", format: perMinute },
  latencyMs: { label: "Latency", format: formatLatency },
  requestByteSize: { label: "Request size", format: formatBytes },
  responseByteSize: { label: "Response size", format: formatBytes },
};

export const statisticLabel = (name: string) => known(STATISTICS, name)?.label ?? name;
/** With an unknown statistic its name stands in for the unit. */
export const formatStatistic = (name: string, value: number) =>
  known(STATISTICS, name)?.format(value) ?? `${formatCount(value)} (${name})`;

const SIGNALS: Record<string, { label: string; active: string; ended: string; measures?: string }> = {
  error_rate: {
    label: "Failures",
    active: "is failing far more than usual",
    ended: "failed far more than usual",
    measures: "Share of requests that failed",
  },
  auth_failures: {
    label: "Refused requests",
    active: "is refusing far more requests than usual",
    ended: "refused far more requests than usual",
    measures: "Share of requests answered 401 or 403",
  },
  latency: { label: "Latency", active: "is much slower than usual", ended: "was much slower than usual" },
  volume: {
    label: "Volume",
    active: "is getting far more requests than usual",
    ended: "got far more requests than usual",
  },
  payload: {
    label: "Body size",
    active: "had a body far larger than usual",
    ended: "had a body far larger than usual",
  },
};

export const KNOWN_SIGNALS = Object.keys(SIGNALS);
export const signalLabel = (signal: string) => known(SIGNALS, signal)?.label ?? capitalised(words(signal));

/** Incidents opened by single requests, by what was out of proportion. */
const FLAGGED: Record<string, { one: string; many: string; most: string }> = {
  latencyMs: {
    one: "had a request that took far longer than usual",
    many: "had requests that took far longer than usual",
    most: "slowest",
  },
  requestByteSize: {
    one: "received a request far larger than usual",
    many: "received requests far larger than usual",
    most: "largest",
  },
  responseByteSize: {
    one: "sent a response far larger than usual",
    many: "sent responses far larger than usual",
    most: "largest",
  },
};

/** A window detector judges minutes of traffic. The others judge one request at a time. */
export const isWindowed = (incident: Pick<Incident, "detector">) => incident.detector === "window";
const mostOf = (incident: Incident) => known(FLAGGED, incident.statistic)?.most ?? "highest";

export interface IncidentWords {
  title: string;
  /** The numbers, each with its unit. */
  detail: string;
}

/** What happened, in a sentence that an operator could say to a colleague, and the evidence. */
export const describeIncident = (incident: Incident): IncidentWords => {
  const { signal, statistic, baseline, observed, peak, eventCount } = incident;
  const ended = incident.status === "resolved";
  const route = incident.routePrefix ?? "One route";
  const value = (number: number) => formatStatistic(statistic, number);

  const copy = known(SIGNALS, signal);
  if (!copy) {
    return {
      title: `${route} ${ended ? "had" : "has"} unusual ${words(signal)}`,
      detail: incident.summary || `${value(peak)} at the peak.`,
    };
  }

  if (!isWindowed(incident)) {
    const flagged = known(FLAGGED, statistic);
    const several = eventCount > 1;
    const most = mostOf(incident);
    const usual = baseline === null ? "" : ` The ${most} in the hour before was ${value(baseline)}.`;
    return {
      title: `${route} ${flagged ? flagged[several ? "many" : "one"] : copy.ended}`,
      detail: several
        ? `${formatCount(eventCount)} requests were flagged, the ${most} at ${value(peak)}.${usual}`
        : `It was ${value(peak)}.${usual}`,
    };
  }

  const measured = (number: number) => {
    if (signal === "error_rate") return `${value(number)} of requests failed`;
    if (signal === "auth_failures") return `${value(number)} of requests were answered 401 or 403`;
    if (signal === "volume") return `It got ${value(number)}`;
    return `${statisticLabel(statistic)} was ${value(number)}`;
  };
  const usual = baseline === null ? "" : ` ${capitalised(value(baseline))} is usual.`;
  const numbers =
    ended
      ? `${measured(peak)} at the peak.`
      : value(observed) === value(peak)
        ? `${measured(peak)} at the last check, the most so far.`
        : `${measured(observed)} at the last check, and ${value(peak)} at the peak.`;
  return { title: `${route} ${ended ? copy.ended : copy.active}`, detail: numbers + usual };
};

export interface Figure {
  label: string;
  value: number;
  text: string;
  /** What the others are compared with. */
  usual?: boolean;
}

/** The same numbers one by one, to be drawn against each other. */
export const incidentFigures = (incident: Incident) => {
  const { signal, statistic, baseline, threshold, observed, peak, eventCount } = incident;
  const figure = (label: string, value: number, usual?: boolean): Figure => ({
    label,
    value,
    text: formatStatistic(statistic, value),
    usual,
  });
  const figures: Figure[] = [];
  if (isWindowed(incident)) {
    if (baseline !== null) figures.push(figure("Usual", baseline, true));
    figures.push(figure("At the last check", observed));
    figures.push(figure("At the peak", peak));
  } else {
    const most = mostOf(incident);
    if (baseline !== null) figures.push(figure(`${capitalised(most)} in the hour before`, baseline, true));
    if (eventCount > 1) figures.push(figure("First flagged", observed));
    figures.push(figure(eventCount > 1 ? `${capitalised(most)} flagged` : "Flagged", peak));
  }
  return {
    measures: known(SIGNALS, signal)?.measures ?? statisticLabel(statistic),
    figures,
    threshold: threshold === null ? null : figure("Reported from", threshold),
  };
};

const MINUTE = 60_000;

const duration = (ms: number) => {
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
  return hours % 24 === 0 ? `${Math.floor(hours / 24)} d` : `${Math.floor(hours / 24)} d ${hours % 24} h`;
};

const endOf = (incident: Incident) => incident.endedAt ?? incident.lastSeenAt;
export const incidentDuration = (incident: Incident) =>
  duration(Date.parse(endOf(incident)) - Date.parse(incident.startedAt));

/** Since when, or from when until when. */
export const incidentPeriod = (incident: Incident) => {
  const start = formatDateTime(incident.startedAt);
  if (incident.status !== "resolved") {
    const once = !isWindowed(incident) && incident.eventCount === 1;
    return `${once ? "At" : "Since"} ${start} (${formatRelative(incident.startedAt)})`;
  }
  const end = endOf(incident);
  if (Date.parse(end) - Date.parse(incident.startedAt) < MINUTE) return `At ${start}`;
  const sameDay = new Date(end).toDateString() === new Date(incident.startedAt).toDateString();
  return `From ${start} until ${sameDay ? formatClock(end) : formatDateTime(end)} (${incidentDuration(incident)})`;
};

export const STATUS: Record<IncidentStatus, { label: string; tone: "bad" | "warn" | "ok" }> = {
  open: { label: "Open", tone: "bad" },
  acknowledged: { label: "Acknowledged", tone: "warn" },
  resolved: { label: "Resolved", tone: "ok" },
};

const ENDINGS: Record<string, { label: string; detail: (incident: Incident) => string }> = {
  recovered: { label: "Recovered", detail: () => "It was back to usual for 10 minutes, so it ended by itself." },
  no_traffic: {
    label: "Traffic stopped",
    detail: () => "Requests stopped arriving, so there was nothing left to measure. That does not mean it was fixed.",
  },
  new_baseline: {
    label: "Now counts as usual",
    detail: () =>
      "It went on for two hours, so the new level now counts as usual for this route. It did not go back to what it was before.",
  },
  quiet: {
    label: "Nothing more reported",
    detail: (incident) =>
      isWindowed(incident)
        ? "The detection service sent no more reports for 30 minutes, so the gateway ended it. Whether it recovered is not known."
        : "No more requests like this were flagged for 10 minutes.",
  },
  manual: {
    label: "Resolved by an admin",
    detail: (incident) => `${incident.resolvedBy ?? "An admin"} marked it as resolved.`,
  },
};

/** How it ended. Only "recovered" says that the problem went away. */
export const describeEnding = (incident: Incident) => {
  const resolution = incident.resolution ?? "resolved";
  const copy = known(ENDINGS, resolution);
  return copy
    ? { label: copy.label, detail: copy.detail(incident), recovered: resolution === "recovered" }
    : { label: capitalised(words(resolution)), detail: `It ended with “${words(resolution)}”.`, recovered: false };
};

const LOGS_KEPT = REQUEST_RANGES["7d"];

/**
 * Where the affected requests are in the request explorer. It can filter by one status and
 * by latency, and not by size, so a link says what it opens when that is more than those.
 */
export const affectedInExplorer = (incident: IncidentDetail, now = Date.now()) => {
  const { routePrefix, from, to, statusCodes, minStatusCode, minLatencyMs } = incident.affectedRequests;
  const oldest = now - LOGS_KEPT;
  // The log has when a request arrived, and an incident begins when the first one was answered.
  const start = Date.parse(from) - MINUTE;
  const logs = to && Date.parse(to) < oldest ? "gone" : start < oldest ? "partial" : "kept";
  // Without a threshold the detector only named requests, and no filter finds those.
  if (logs === "gone" || incident.threshold === null) return { logs, links: [] };

  const filters = {
    route: routePrefix ?? undefined,
    from: new Date(Math.max(start, oldest)).toISOString(),
    // The explorer leaves out the last instant, which is when a single request was answered.
    to: to ? new Date(Date.parse(to) + 1_000).toISOString() : undefined,
  };
  const link = (label: string, more = {}) => ({ label, href: requestsHref({ ...filters, ...more }) });
  if (minStatusCode) return { logs, links: [link("Open the failed requests", { status: "5xx" })] };
  if (statusCodes) {
    return { logs, links: statusCodes.map((code) => link(`Open the ${code}s`, { status: String(code) })) };
  }
  if (minLatencyMs) {
    const min = Math.ceil(minLatencyMs);
    return { logs, links: [link(`Open requests of ${formatLatency(min)} or more`, { min: String(min) })] };
  }
  return { logs, links: [link(incident.signal === "volume" ? "Open the requests" : "Open all requests from this time")] };
};

export interface NextStep {
  text: string;
  link?: { label: string; href: string };
}

const NEXT_STEPS: Record<string, NextStep[]> = {
  error_rate: [
    {
      text: "Open a failed request. 502 and 504 usually mean that your service could not be reached or did not answer in time. Any other 5xx usually came from your service.",
    },
    { text: "Check that the route points at the right target.", link: { label: "Routes", href: "/routes" } },
    { text: "See whether something was deployed just before it started." },
  ],
  auth_failures: [
    {
      text: "Your service answered 401 or 403, not the gateway. Open one of the requests and choose “From the same key” to see whether one client sends them all.",
    },
    {
      text: "If it is one client, it may have old credentials for your service, or be guessing them. An admin can revoke its key.",
      link: { label: "API keys", href: "/keys" },
    },
    { text: "If it is all of them, see whether your service changed what it accepts." },
  ],
  latency: [
    {
      text: "Compare the routes. If only this one is slow, look at what it depends on. If all are, look at what they share.",
      link: { label: "Overview", href: "/overview?range=1h" },
    },
    { text: "See whether there were more requests than usual at the same time, or something was deployed just before." },
  ],
  volume: [
    {
      text: "See which API key sends the most requests.",
      link: { label: "Overview", href: "/overview?range=1h" },
    },
    {
      text: "If they are not wanted, an admin can give that key a lower rate limit of its own, or revoke it.",
      link: { label: "API keys", href: "/keys" },
    },
  ],
  payload: [
    { text: "Open the request to see which API key sent it, and when. The log has its size, not its content." },
    { text: "If this route is meant to carry bodies of this size, nothing is wrong." },
  ],
};

export const nextSteps = (signal: string): NextStep[] =>
  known(NEXT_STEPS, signal) ?? [
    { text: "This page does not know this kind of incident yet. Start with the requests from that time, and with what the detector reported." },
  ];

export interface IncidentFilters {
  status?: "active" | IncidentStatus;
  signal?: string;
  route?: string;
}

export const STATUS_FILTERS = [
  { value: "active", label: "Active" },
  { value: "open", label: "Open" },
  { value: "acknowledged", label: "Acknowledged" },
  { value: "resolved", label: "Resolved" },
] as const;

/** An address can be edited or cut short by hand, so anything malformed counts as absent. */
export const readIncidentFilters = (params: URLSearchParams): IncidentFilters => {
  const text = (name: string) => {
    const value = params.get(name);
    return value && value.length <= 256 && !value.includes("\0") ? value : undefined;
  };
  return {
    status: STATUS_FILTERS.find(({ value }) => value === params.get("status"))?.value,
    signal: text("signal"),
    route: text("route"),
  };
};

export const writeIncidentFilters = (filters: IncidentFilters) => {
  const params = new URLSearchParams();
  for (const name of ["status", "signal", "route"] as const) {
    const value = filters[name];
    if (value) params.set(name, value);
  }
  return params;
};
