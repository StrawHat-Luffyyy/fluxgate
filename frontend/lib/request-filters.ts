import type { AnalyticsRange } from "./types";

export const REQUEST_RANGES: Record<AnalyticsRange, number> = {
  "1h": 3_600_000,
  "24h": 86_400_000,
  "7d": 7 * 86_400_000,
};

export interface RequestFilters {
  /** Ignored when `from` is set. */
  range: AnalyticsRange;
  /** An exact window, as a chart links to. */
  from?: string;
  to?: string;
  status?: string;
  route?: string;
  key?: string;
  min?: string;
  max?: string;
}

const STATUS = /^([2-5]xx|limited|[1-5]\d\d)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const isUuid = (value: string) => UUID.test(value);

const matching = (value: string | null, pattern: RegExp) =>
  value !== null && pattern.test(value) ? value : undefined;
const instant = (value: string | null) =>
  value !== null && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : undefined;

/** An address can be edited or cut short by hand, so anything malformed counts as absent. */
export const readFilters = (params: URLSearchParams): RequestFilters => {
  const range = params.get("range");
  const from = instant(params.get("from"));
  return {
    range: range === "1h" || range === "7d" ? range : "24h",
    from,
    to: from && instant(params.get("to")),
    status: matching(params.get("status"), STATUS),
    route: matching(params.get("route"), /^.{1,128}$/),
    key: matching(params.get("key"), UUID),
    min: matching(params.get("min"), /^\d{1,9}$/),
    max: matching(params.get("max"), /^\d{1,9}$/),
  };
};

/** The other direction, leaving out defaults so that a shared link is as short as it can be. */
export const writeFilters = (filters: Partial<RequestFilters>, id?: string) => {
  const { range, from, to, ...rest } = filters;
  const params = new URLSearchParams();
  if (from) {
    params.set("from", from);
    if (to) params.set("to", to);
  } else if (range && range !== "24h") {
    params.set("range", range);
  }
  for (const [name, value] of Object.entries(rest)) if (value) params.set(name, value);
  if (id) params.set("id", id);
  return params;
};

export const requestsHref = (filters: Partial<RequestFilters>, id?: string) => {
  const query = writeFilters(filters, id).toString();
  return query ? `/requests?${query}` : "/requests";
};

export const hasFilters = ({ status, route, key, min, max, from }: RequestFilters) =>
  Boolean(status || route || key || min || max || from);
