"use client";

import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { CheckCircle2, SearchX, ShieldCheck, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { InlineSelect } from "@/components/ui/field";
import {
  Badge,
  EmptyState,
  ErrorState,
  PageHeader,
  Panel,
  StaleBanner,
  TableSkeleton,
} from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { formatClock, formatDay } from "@/lib/format";
import { DETECTION_DOWN } from "@/lib/health";
import {
  describeEnding,
  describeIncident,
  incidentDuration,
  incidentPeriod,
  KNOWN_SIGNALS,
  readIncidentFilters,
  signalLabel,
  STATUS,
  STATUS_FILTERS,
  writeIncidentFilters,
  type IncidentFilters,
} from "@/lib/incidents";
import { queryKeys, useHealth, useRoutes } from "@/lib/queries";
import { setSearchParams } from "@/lib/search-params";
import type { Incident, IncidentPage } from "@/lib/types";
import { FlaggedBeforeIncidents } from "./flagged-requests";

const PAGE_SIZE = 25;

const useIncidentList = (status: string, { signal: about, route }: IncidentFilters, enabled: boolean) =>
  useInfiniteQuery({
    enabled,
    queryKey: [...queryKeys.incidents, "list", { status, about, route }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), status });
      if (about) params.set("signal", about);
      if (route) params.set("routePrefix", route);
      if (pageParam) params.set("cursor", pageParam);
      return api<IncidentPage>(`/incidents?${params}`, { signal });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: 15_000,
    placeholderData: keepPreviousData,
  });

type IncidentList = ReturnType<typeof useIncidentList>;
const rowsOf = (query: IncidentList) => query.data?.pages.flatMap((page) => page.incidents) ?? [];

function Filters({
  filters,
  seen,
  onChange,
}: {
  filters: IncidentFilters;
  /** What is on screen can have a signal or a route that this page has no list of. */
  seen: Incident[];
  onChange: (next: IncidentFilters) => void;
}) {
  const { data: routes } = useRoutes();
  const select = "w-full min-w-0 sm:w-auto sm:max-w-56";
  const options = (known: string[], others: (string | null | undefined)[]) => [
    ...new Set([...known, ...others.filter((value) => typeof value === "string")]),
  ];
  const set = (change: IncidentFilters) => onChange({ ...filters, ...change });
  return (
    <div className="mb-3 grid grid-cols-2 items-center gap-2 sm:flex sm:flex-wrap" role="search" aria-label="Filter incidents">
      <InlineSelect
        label="Status"
        className={`${select} col-span-2`}
        value={filters.status ?? ""}
        onChange={(event) =>
          set({ status: STATUS_FILTERS.find(({ value }) => value === event.target.value)?.value })
        }
      >
        <option value="">Any status</option>
        {STATUS_FILTERS.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </InlineSelect>
      <InlineSelect
        label="Signal"
        className={select}
        value={filters.signal ?? ""}
        onChange={(event) => set({ signal: event.target.value || undefined })}
      >
        <option value="">Any signal</option>
        {options(KNOWN_SIGNALS, [...seen.map((incident) => incident.signal), filters.signal]).map((signal) => (
          <option key={signal} value={signal}>
            {signalLabel(signal)}
          </option>
        ))}
      </InlineSelect>
      <InlineSelect
        label="Route"
        className={select}
        value={filters.route ?? ""}
        onChange={(event) => set({ route: event.target.value || undefined })}
      >
        <option value="">Any route</option>
        {options(
          routes?.map((route) => route.pathPrefix) ?? [],
          [...seen.map((incident) => incident.routePrefix), filters.route],
        ).map((route) => (
          <option key={route} value={route}>
            {route}
          </option>
        ))}
      </InlineSelect>
      {(filters.status || filters.signal || filters.route) && (
        <Button size="sm" variant="ghost" className="col-span-2" onClick={() => onChange({})}>
          Clear filters
        </Button>
      )}
    </div>
  );
}

/** The title is the link, stretched over the row, so that the whole row opens the incident. */
function TitleLink({ incident, className }: { incident: Incident; className: string }) {
  return (
    <Link
      href={`/anomalies/${incident.id}`}
      prefetch={false}
      aria-describedby={`incident-${incident.id}`}
      className={`min-w-0 break-words after:absolute after:inset-0 focus-visible:outline-none! focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent ${className}`}
    >
      {describeIncident(incident).title}
    </Link>
  );
}

const row = "relative px-4 transition-colors hover:bg-hover";

function ActiveRow({ incident }: { incident: Incident }) {
  const status = STATUS[incident.status];
  return (
    <li data-testid="incident-row" className={`${row} py-3.5`}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <TitleLink incident={incident} className="text-lg font-semibold" />
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      <div id={`incident-${incident.id}`} className="mt-0.5">
        <p className="text-sm break-words text-fg-2">{describeIncident(incident).detail}</p>
        <p className="mt-1 text-xs break-words text-fg-3">
          {incidentPeriod(incident)}
          {incident.acknowledgedBy && ` · Acknowledged by ${incident.acknowledgedBy}`}
        </p>
      </div>
    </li>
  );
}

function ResolvedRow({ incident }: { incident: Incident }) {
  const ending = describeEnding(incident);
  return (
    <li
      data-testid="incident-row"
      className={`${row} grid gap-x-4 gap-y-0.5 py-3 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto]`}
    >
      <p className="text-xs text-fg-2">
        <time dateTime={incident.startedAt} className="font-medium tabular-nums">
          {formatClock(incident.startedAt)}
        </time>
        <span className="text-fg-3 sm:block">
          <span className="sm:hidden"> · </span>
          {incidentDuration(incident)}
        </span>
      </p>
      <div className="min-w-0">
        <TitleLink incident={incident} className="block text-sm font-medium" />
        <p id={`incident-${incident.id}`} className="text-xs break-words text-fg-2">
          {describeIncident(incident).detail}
        </p>
      </div>
      <div className="mt-1 sm:mt-0">
        <Badge tone={ending.recovered ? "ok" : "neutral"}>{ending.label}</Badge>
      </div>
    </li>
  );
}

const byDay = (incidents: Incident[]) => {
  const days: { day: string; incidents: Incident[] }[] = [];
  for (const incident of incidents) {
    const day = formatDay(incident.startedAt);
    if (days.at(-1)?.day === day) days.at(-1)!.incidents.push(incident);
    else days.push({ day, incidents: [incident] });
  }
  return days;
};

function Section({
  title,
  description,
  query,
  empty,
  children,
}: {
  title: string;
  description: string;
  query: IncidentList;
  empty: ReactNode;
  children: (incidents: Incident[]) => ReactNode;
}) {
  const incidents = rowsOf(query);
  return (
    <Panel title={title} description={description} flush>
      <div className={`transition-opacity ${query.isPlaceholderData ? "opacity-50" : ""}`}>
        {query.isPending ? (
          <TableSkeleton rows={2} />
        ) : query.isError && incidents.length === 0 ? (
          <ErrorState error={query.error} onRetry={() => query.refetch()} />
        ) : incidents.length === 0 ? (
          empty
        ) : (
          children(incidents)
        )}
      </div>
      {query.hasNextPage && incidents.length > 0 && (
        <div className="flex justify-center border-t border-line p-3">
          <Button loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
            Load older incidents
          </Button>
        </div>
      )}
    </Panel>
  );
}

export function IncidentsView() {
  const filters = readIncidentFilters(useSearchParams());
  const setFilters = (next: IncidentFilters) => setSearchParams(writeIncidentFilters(next));
  const filtered = Boolean(filters.status || filters.signal || filters.route);
  const { data: readiness } = useHealth();

  const showActive = filters.status !== "resolved";
  const showResolved = !filters.status || filters.status === "resolved";
  const active = useIncidentList(showActive && filters.status ? filters.status : "active", filters, showActive);
  const resolved = useIncidentList("resolved", filters, showResolved);

  const shown = [...(showActive ? [active] : []), ...(showResolved ? [resolved] : [])];
  const none = shown.every((query) => query.isSuccess && rowsOf(query).length === 0);
  const stale = shown.find((query) => query.isError && rowsOf(query).length > 0);

  return (
    <>
      <PageHeader
        title="Anomalies"
        description="What went out of the ordinary, since when, and how far from usual it was."
      />
      <Filters filters={filters} seen={shown.flatMap(rowsOf)} onChange={setFilters} />
      <div className="flex flex-col gap-3">
        {readiness?.checks.kafka === "down" && (
          <p className="flex items-start gap-2 rounded-md bg-warn-soft px-3 py-2 text-sm text-warn">
            <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
            {DETECTION_DOWN}
          </p>
        )}
        {stale && <StaleBanner error={stale.error} updatedAt={stale.dataUpdatedAt} />}
        {none ? (
          <Panel flush>
            {filtered ? (
              <EmptyState
                icon={SearchX}
                title="No incidents match"
                action={<Button onClick={() => setFilters({})}>Clear filters</Button>}
              >
                Nothing in the last 90 days fits these filters.
              </EmptyState>
            ) : (
              <EmptyState icon={ShieldCheck} title="No incidents so far">
                When a route fails, slows down or gets far more traffic than usual, it appears here with
                what changed and which requests were affected. A new route is compared with itself, so it
                is watched after its first 15 minutes with traffic.
              </EmptyState>
            )}
          </Panel>
        ) : (
          <>
            {showActive && (
              <Section
                title="Active"
                description="Still going on, newest first"
                query={active}
                empty={
                  <p className="flex items-center gap-2 px-4 py-5 text-sm text-fg-2">
                    <CheckCircle2 aria-hidden className="size-4 shrink-0 text-fg-3" />
                    No incident is active{filtered && " that fits these filters"}.
                  </p>
                }
              >
                {(incidents) => (
                  <ul className="divide-y divide-line">
                    {incidents.map((incident) => (
                      <ActiveRow key={incident.id} incident={incident} />
                    ))}
                  </ul>
                )}
              </Section>
            )}
            {showResolved && (
              <Section
                title="Resolved"
                description="By the day they started. Kept for 90 days."
                query={resolved}
                empty={
                  <p className="px-4 py-5 text-sm text-fg-2">
                    No incident has been resolved{filtered && " that fits these filters"}.
                  </p>
                }
              >
                {(incidents) =>
                  byDay(incidents).map(({ day, incidents: entries }) => (
                    <section key={day} aria-label={day} className="border-b border-line last:border-b-0">
                      <h3 className="border-b border-line bg-sunken px-4 py-1.5 text-xs font-medium text-fg-2">{day}</h3>
                      <ol className="divide-y divide-line">
                        {entries.map((incident) => (
                          <ResolvedRow key={incident.id} incident={incident} />
                        ))}
                      </ol>
                    </section>
                  ))
                }
              </Section>
            )}
          </>
        )}
        {!filtered && <FlaggedBeforeIncidents />}
      </div>
    </>
  );
}
