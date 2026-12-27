"use client";

import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { useMemo, type ReactNode } from "react";
import { CHART_HEIGHT, ChartMessage, TimeChart, type ChartSeries } from "@/components/charts";
import { Flow, FlowBar, type FlowOutcome, type FlowPoint } from "@/components/flow";
import { SetupChecklist } from "@/components/setup";
import { Button } from "@/components/ui/button";
import { ErrorState, PageHeader, Panel, StaleBanner, TableSkeleton } from "@/components/ui/primitives";
import { Segmented } from "@/components/ui/switch";
import { TableWrap } from "@/components/ui/table";
import {
  BUCKET_LABEL,
  formatBucket,
  formatBucketTick,
  formatCount,
  formatLatency,
  formatPercent,
  formatRelative,
  isOlderThan,
  RANGE_LABEL,
} from "@/lib/format";
import { useOverview, usePreviousTotals, usePulse, useRouteOutcomes } from "@/lib/queries";
import { REQUEST_RANGES, requestsHref } from "@/lib/request-filters";
import { setSearchParams } from "@/lib/search-params";
import type { AnalyticsOverview, AnalyticsRange, OverviewBucket, PreviousTotals } from "@/lib/types";
import { HealthStatement } from "./health-statement";

const RANGES = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
] as const;

const parseRange = (raw: string | null): AnalyticsRange =>
  raw === "1h" || raw === "7d" ? raw : "24h";

const LATENCY: ChartSeries<OverviewBucket>[] = [
  { key: "p50LatencyMs", label: "p50", color: "var(--chart-1)" },
  { key: "p95LatencyMs", label: "p95", color: "var(--chart-2)" },
  { key: "p99LatencyMs", label: "p99", color: "var(--chart-3)" },
];

const STATUS_OF: Record<FlowOutcome, string | undefined> = {
  all: undefined,
  limited: "limited",
  failed: "5xx",
};

const toFlow = (buckets: OverviewBucket[]): FlowPoint[] =>
  buckets.map(({ time, requests, errors, rateLimited }) => ({
    time,
    passed: Math.max(0, requests - errors - rateLimited),
    limited: rateLimited,
    failed: errors,
  }));

function Metric({
  label,
  value,
  detail,
  change,
}: {
  label: string;
  value: string;
  detail: string;
  change: string | null;
}) {
  return (
    <div className="min-w-0" data-testid={`stat-${label}`}>
      <dt className="text-xs text-fg-3">{label}</dt>
      <dd className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
        <span className="text-base font-semibold">{value}</span>
        <span className="text-xs text-fg-2">{detail}</span>
      </dd>
      {change && <dd className="text-xs text-fg-3">{change}</dd>}
    </div>
  );
}

const PREVIOUS_LABEL: Record<AnalyticsRange, string> = {
  "1h": "the hour before",
  "24h": "the 24 hours before",
  "7d": "the 7 days before",
};

const share = (part: number, whole: number) => (whole > 0 ? part / whole : null);

const compareCount = (now: number, before: number) => {
  if (now === before) return "same as before";
  if (before === 0) return "none before";
  const ratio = now / before - 1;
  // "4,120% more" is harder to read than the figure it came from.
  if (ratio >= 2) return `was ${formatCount(before)}`;
  return `${formatPercent(Math.abs(ratio))} ${ratio > 0 ? "more" : "fewer"}`;
};
const compareShare = (before: number | null) => (before === null ? null : `was ${formatPercent(before)}`);

/** The figures behind the chart, each with what it was in the period before. */
function Metrics({
  summary,
  range,
  previous,
}: {
  summary: AnalyticsOverview["summary"];
  range: AnalyticsRange;
  /** Undefined while loading or when it could not be loaded. */
  previous: PreviousTotals["previous"] | undefined;
}) {
  const { totalRequests, errorCount, rateLimitedCount } = summary;
  return (
    <div className="mt-4 border-t border-line pt-4">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 lg:grid-cols-4">
        <Metric
          label="Requests"
          value={formatCount(totalRequests)}
          detail={`in the ${RANGE_LABEL[range]}`}
          change={previous ? compareCount(totalRequests, previous.requests) : null}
        />
        <Metric
          label="Failed"
          value={formatPercent(share(errorCount, totalRequests))}
          detail={`${formatCount(errorCount)} answered 5xx`}
          change={previous ? compareShare(share(previous.failed, previous.requests)) : null}
        />
        <Metric
          label="Rate limited"
          value={formatPercent(share(rateLimitedCount, totalRequests))}
          detail={`${formatCount(rateLimitedCount)} turned away`}
          change={previous ? compareShare(share(previous.limited, previous.requests)) : null}
        />
        <Metric
          label="p95 latency"
          value={formatLatency(summary.p95LatencyMs)}
          detail={`p50 ${formatLatency(summary.p50LatencyMs)}`}
          change={
            previous && previous.p95LatencyMs !== null ? `was ${formatLatency(previous.p95LatencyMs)}` : null
          }
        />
      </dl>
      <p className="mt-3 min-h-[18px] text-xs text-fg-3" data-testid="comparison-note">
        {previous
          ? `Compared with ${PREVIOUS_LABEL[range]}.`
          : previous === null &&
            (range === "7d"
              ? "Nothing to compare with: logs are kept for 7 days."
              : `Nothing to compare with yet: the logs do not cover ${PREVIOUS_LABEL[range]}.`)}
      </p>
    </div>
  );
}

function Traffic({ overview }: { overview: AnalyticsOverview }) {
  const { range, summary, timeSeries } = overview;
  const previous = usePreviousTotals(range);
  const points = useMemo(() => toFlow(timeSeries), [timeSeries]);
  const markers = useMemo(
    () => timeSeries.filter((b) => b.incidentsStarted > 0).map((b) => ({ time: b.time, count: b.incidentsStarted })),
    [timeSeries],
  );
  const hrefFor = (outcome: FlowOutcome, point: FlowPoint | null) => {
    const status = STATUS_OF[outcome];
    if (!point) return requestsHref({ range, status });
    const next = points[points.indexOf(point) + 1];
    return requestsHref({ from: point.time, to: next?.time, status });
  };
  return (
    <Panel
      title="Traffic"
      description={`Requests ${BUCKET_LABEL[range]}. Choose a time to see its figures, then open them. The first and last points cover less time.`}
    >
      <Flow
        label={`Requests ${BUCKET_LABEL[range]}: ${formatCount(summary.totalRequests)} in the ${RANGE_LABEL[range]}, ${formatCount(summary.errorCount)} failed and ${formatCount(summary.rateLimitedCount)} rate limited`}
        period={`The ${RANGE_LABEL[range]}`}
        points={points}
        markers={markers}
        markerName="Incidents started"
        markerHref="/anomalies"
        formatTime={formatBucket}
        formatTick={(iso) => formatBucketTick(iso, range)}
        hrefFor={hrefFor}
      />
      <Metrics summary={summary} range={range} previous={previous.data} />
    </Panel>
  );
}

const cellLink = "underline decoration-line-strong hover:decoration-fg touch:inline-flex touch:min-h-11 touch:items-center";

function RoutesTable({ range }: { range: AnalyticsRange }) {
  const { data: routes, error, refetch } = useRouteOutcomes(range);
  const max = Math.max(...(routes ?? []).map((route) => route.requests), 0);
  return (
    <Panel title="Routes" description="Most failures first, then most requests" flush>
      {!routes ? (
        error ? <ErrorState error={error} onRetry={() => refetch()} /> : <TableSkeleton />
      ) : routes.length === 0 ? (
        <p className="px-4 py-6 text-sm text-fg-3">No requests in the {RANGE_LABEL[range]}.</p>
      ) : (
        <TableWrap label="Routes by failures">
          <thead>
            <tr>
              <th scope="col" className="w-full">Route</th>
              <th scope="col" className="num">Failed</th>
              <th scope="col" className="num">Limited</th>
              <th scope="col" className="num">Requests</th>
              <th scope="col" className="num hidden sm:table-cell">p95</th>
            </tr>
          </thead>
          <tbody>
            {routes.map((route) => (
              <tr key={route.routePrefix}>
                <td>
                  <Link
                    href={requestsHref({ range, route: route.routePrefix })}
                    className={`font-mono text-xs break-all ${cellLink}`}
                  >
                    {route.routePrefix}
                  </Link>
                  <span className="pointer-events-none mt-1 block touch:-mt-2">
                    <FlowBar
                      passed={route.requests - route.failed - route.limited}
                      limited={route.limited}
                      failed={route.failed}
                      max={max}
                    />
                  </span>
                </td>
                <td className="num">
                  {route.failed > 0 ? (
                    <Link
                      href={requestsHref({ range, route: route.routePrefix, status: "5xx" })}
                      className={`${cellLink} touch:min-w-11 touch:justify-end`}
                    >
                      {formatCount(route.failed)}
                      <span className="sr-only"> failed on {route.routePrefix}</span>
                    </Link>
                  ) : (
                    "0"
                  )}
                </td>
                <td className="num">{formatCount(route.limited)}</td>
                <td className="num">{formatCount(route.requests)}</td>
                <td className="num hidden whitespace-nowrap sm:table-cell">{formatLatency(route.p95LatencyMs)}</td>
              </tr>
            ))}
          </tbody>
        </TableWrap>
      )}
    </Panel>
  );
}

function ConsumersTable({ overview }: { overview: AnalyticsOverview }) {
  const { range, topConsumers } = overview;
  return (
    <Panel title="API keys" description="The keys that sent the most requests" flush>
      {topConsumers.length === 0 ? (
        <p className="px-4 py-6 text-sm text-fg-3">No authenticated traffic in the {RANGE_LABEL[range]}.</p>
      ) : (
        <TableWrap label="Top consumers">
          <thead>
            <tr>
              <th scope="col" className="w-full">Key</th>
              <th scope="col" className="num">Limited</th>
              <th scope="col" className="num">Requests</th>
            </tr>
          </thead>
          <tbody>
            {topConsumers.map((consumer) => (
              <tr key={consumer.apiKeyId}>
                <td>
                  <Link href={requestsHref({ range, key: consumer.apiKeyId })} className={cellLink}>
                    {consumer.name}
                  </Link>
                  {consumer.hint && (
                    <span className="pointer-events-none block font-mono text-xs text-fg-3 touch:-mt-3">{consumer.hint}</span>
                  )}
                </td>
                <td className="num">{formatCount(consumer.rateLimited)}</td>
                <td className="num">{formatCount(consumer.requests)}</td>
              </tr>
            ))}
          </tbody>
        </TableWrap>
      )}
    </Panel>
  );
}

function Latency({ overview }: { overview: AnalyticsOverview }) {
  const { range, summary, timeSeries } = overview;
  return (
    <Panel
      title="Latency"
      description={`Gateway latency of upstream requests, ${BUCKET_LABEL[range]}`}
      aside={
        <ul className="flex items-center gap-3 text-xs text-fg-2">
          {LATENCY.map((series) => (
            <li key={series.key} className="flex items-center gap-1.5">
              <span aria-hidden className="h-0.5 w-3 rounded" style={{ background: series.color }} />
              {series.label}
            </li>
          ))}
        </ul>
      }
    >
      {summary.p50LatencyMs === null ? (
        <ChartMessage>
          No request reached an upstream in the {RANGE_LABEL[range]}, so there is no latency to show.
        </ChartMessage>
      ) : (
        <TimeChart
          label={`Latency percentiles ${BUCKET_LABEL[range]}. Overall p50 ${formatLatency(summary.p50LatencyMs)}, p95 ${formatLatency(summary.p95LatencyMs)}, p99 ${formatLatency(summary.p99LatencyMs)}`}
          data={timeSeries}
          series={LATENCY}
          range={range}
          formatValue={formatLatency}
          formatTick={(value) =>
            value >= 1000 ? `${Number((value / 1000).toFixed(1))} s` : `${value} ms`
          }
        />
      )}
    </Panel>
  );
}

function BucketTable({ rows }: { rows: OverviewBucket[] }) {
  return (
    <details className="rounded-lg border border-line bg-surface">
      <summary className="rounded-lg px-4 py-3 text-sm font-medium">
        Chart data as a table
      </summary>
      <TableWrap label="Traffic per time bucket" className="max-h-96 overflow-y-auto border-t border-line">
        <thead>
          <tr>
            <th scope="col">Time</th>
            <th scope="col" className="num">Requests</th>
            <th scope="col" className="num">Failed</th>
            <th scope="col" className="num">Failed share</th>
            <th scope="col" className="num">Limited</th>
            <th scope="col" className="num">p50</th>
            <th scope="col" className="num">p95</th>
            <th scope="col" className="num">p99</th>
            <th scope="col" className="num">Incidents started</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.time}>
              <td className="whitespace-nowrap">{formatBucket(row.time)}</td>
              <td className="num">{formatCount(row.requests)}</td>
              <td className="num">{formatCount(row.errors)}</td>
              <td className="num">{formatPercent(row.requests > 0 ? row.errors / row.requests : null)}</td>
              <td className="num">{formatCount(row.rateLimited)}</td>
              <td className="num whitespace-nowrap">{formatLatency(row.p50LatencyMs)}</td>
              <td className="num whitespace-nowrap">{formatLatency(row.p95LatencyMs)}</td>
              <td className="num whitespace-nowrap">{formatLatency(row.p99LatencyMs)}</td>
              {/* An overview cached just before an upgrade of the gateway does not have it. */}
              <td className="num">{formatCount(row.incidentsStarted ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </TableWrap>
    </details>
  );
}

function Loading() {
  return (
    <div role="status" aria-label="Loading charts" className="flex flex-col gap-3">
      <Panel title="Traffic" description="Loading">
        <div className="fg-skeleton h-[26rem] sm:h-[24rem]" />
      </Panel>
      <Panel title="Latency" description="Loading">
        <div style={{ height: CHART_HEIGHT }} className="fg-skeleton" />
      </Panel>
    </div>
  );
}

/** There has been traffic, but not in this range. */
function EmptyRange({
  range,
  lastRequestAt,
  onWiden,
}: {
  range: AnalyticsRange;
  lastRequestAt: string;
  onWiden: () => void;
}) {
  return (
    <Panel title="Traffic">
      <div className="flex flex-col items-center gap-3 py-8 text-center">
        <p className="max-w-[52ch] text-sm text-fg-2">
          No requests in the {RANGE_LABEL[range]}.
          {` The last one came ${formatRelative(lastRequestAt)}.`}
        </p>
        {range !== "7d" && <Button onClick={onWiden}>Show 7 days</Button>}
      </div>
    </Panel>
  );
}

export function OverviewView() {
  const params = useSearchParams();
  const range = parseRange(params.get("range"));
  const setRange = (next: AnalyticsRange) => setSearchParams(new URLSearchParams({ range: next }));
  const { data, dataUpdatedAt, error, isPlaceholderData, refetch } = useOverview(range);
  const pulse = usePulse().data;

  let body: ReactNode;
  if (!data) {
    body = error ? (
      <Panel flush>
        <ErrorState error={error} onRetry={() => refetch()} />
      </Panel>
    ) : (
      <Loading />
    );
  } else if (data.summary.totalRequests === 0) {
    // An empty range, a workspace nobody has set up, or a first request the charts have yet
    // to catch up with. Only the pulse can tell these apart.
    body = !pulse ? (
      <Loading />
    ) : pulse.lastRequestAt && isOlderThan(pulse.lastRequestAt, REQUEST_RANGES[data.range]) ? (
      <EmptyRange range={data.range} lastRequestAt={pulse.lastRequestAt} onWiden={() => setRange("7d")} />
    ) : (
      <SetupChecklist />
    );
  } else {
    body = (
      <>
        {pulse?.hasProxied === false && <SetupChecklist />}
        <Traffic overview={data} />
        <div className="grid gap-3 lg:grid-cols-2">
          <RoutesTable range={data.range} />
          <ConsumersTable overview={data} />
        </div>
        <Latency overview={data} />
        <BucketTable rows={data.timeSeries} />
      </>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <PageHeader
        title="Overview"
        description="Measured from this workspace's gateway request logs."
        actions={<Segmented label="Time range" value={range} options={RANGES} onChange={setRange} />}
      />
      <HealthStatement />
      {error && data && <StaleBanner error={error} updatedAt={dataUpdatedAt} />}
      <div
        className={`flex flex-col gap-3 transition-opacity ${isPlaceholderData ? "opacity-50" : ""}`}
        aria-busy={isPlaceholderData || undefined}
      >
        {body}
      </div>
    </div>
  );
}
