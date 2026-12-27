"use client";

import { keepPreviousData, useInfiniteQuery } from "@tanstack/react-query";
import { RefreshCw, Rows3, SearchX, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { Button, ButtonLink } from "@/components/ui/button";
import { InlineSelect } from "@/components/ui/field";
import {
  EmptyState,
  ErrorState,
  PageHeader,
  Panel,
  StaleBanner,
  TableSkeleton,
} from "@/components/ui/primitives";
import { Segmented } from "@/components/ui/switch";
import { TableWrap } from "@/components/ui/table";
import { api } from "@/lib/api";
import { formatDateTime, formatLatency, formatLogTime, RANGE_LABEL } from "@/lib/format";
import { queryKeys, useKeys, useRoutes } from "@/lib/queries";
import {
  hasFilters,
  isUuid,
  readFilters,
  REQUEST_RANGES,
  requestsHref,
  writeFilters,
  type RequestFilters,
} from "@/lib/request-filters";
import { setSearchParams } from "@/lib/search-params";
import type { LoggedRequest, RequestPage } from "@/lib/types";
import { RequestDetailPanel, RequestStatus } from "./request-detail";

const RANGES = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
] as const;

const STATUSES = [
  { value: "5xx", label: "Failed (5xx)" },
  { value: "limited", label: "Rate limited" },
  { value: "4xx", label: "4xx" },
  { value: "3xx", label: "3xx" },
  { value: "2xx", label: "2xx" },
];

const useRequestList = (filters: RequestFilters) =>
  useInfiniteQuery({
    queryKey: [...queryKeys.requests, "list", filters],
    initialPageParam: undefined as { cursor: string; from: string } | undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({
        // Later pages keep the first one's start: "24 hours ago" moves while someone reads.
        from:
          pageParam?.from ??
          filters.from ??
          new Date(Date.now() - REQUEST_RANGES[filters.range]).toISOString(),
      });
      const rest = {
        to: filters.to,
        status: filters.status,
        route: filters.route,
        key: filters.key,
        minLatencyMs: filters.min,
        maxLatencyMs: filters.max,
        cursor: pageParam?.cursor,
      };
      for (const [name, value] of Object.entries(rest)) if (value) params.set(name, value);
      return api<RequestPage>(`/requests?${params}`, { signal });
    },
    getNextPageParam: (last) =>
      last.nextCursor ? { cursor: last.nextCursor, from: last.from } : undefined,
    // Rows must not move under someone who is reading them. Refresh is a button.
    refetchOnWindowFocus: false,
    placeholderData: keepPreviousData,
  });

/** Applied on Enter or on leaving the field, not on each digit: 5, 50 and 500 are different searches. */
function LatencyFilter({
  min,
  max,
  onChange,
}: {
  min?: string;
  max?: string;
  onChange: (next: { min?: string; max?: string }) => void;
}) {
  const [draft, setDraft] = useState({ min: min ?? "", max: max ?? "" });
  const apply = (event?: FormEvent) => {
    event?.preventDefault();
    const clean = (value: string) => (/^\d{1,9}$/.test(value.trim()) ? value.trim() : undefined);
    const next = { min: clean(draft.min), max: clean(draft.max) };
    if (next.min !== min || next.max !== max) onChange(next);
  };
  const input = (name: "min" | "max", label: string, placeholder: string) => (
    <input
      type="number"
      inputMode="numeric"
      min={0}
      aria-label={label}
      placeholder={placeholder}
      value={draft[name]}
      onChange={(event) => setDraft({ ...draft, [name]: event.target.value })}
      onBlur={() => apply()}
      className="h-7 w-full min-w-0 rounded-md border border-line-strong bg-surface px-2 text-xs transition-colors placeholder:text-fg-3 hover:border-fg-3 sm:w-18 touch:h-11"
    />
  );
  return (
    <form
      onSubmit={apply}
      className="col-span-2 flex items-center gap-1.5 text-xs text-fg-2"
      aria-label="Latency in milliseconds"
      noValidate
    >
      <span className="shrink-0">Latency</span>
      {input("min", "Minimum latency in milliseconds", "from")}
      {input("max", "Maximum latency in milliseconds", "to")}
      <span className="shrink-0">ms</span>
      <button type="submit" className="sr-only" tabIndex={-1}>
        Apply latency
      </button>
    </form>
  );
}

function Filters({
  filters,
  onChange,
}: {
  filters: RequestFilters;
  onChange: (next: RequestFilters) => void;
}) {
  const { data: routes } = useRoutes();
  const { data: keys } = useKeys();
  const set = (change: Partial<RequestFilters>) => onChange({ ...filters, ...change });
  // A link can name a status, route or key that is not in the list, such as a deleted route.
  const extra = (value: string | undefined, known: string[], label = value): ReactNode =>
    value && !known.includes(value) && <option value={value}>{label}</option>;
  const select = "w-full min-w-0 sm:w-auto sm:max-w-44";
  return (
    <div className="mb-3 grid grid-cols-2 items-center gap-2 sm:flex sm:flex-wrap" role="search" aria-label="Filter requests">
      <div className="col-span-2 flex flex-wrap items-center gap-2">
        <Segmented
          label="Time range"
          value={filters.from ? null : filters.range}
          options={RANGES}
          onChange={(range) => set({ range, from: undefined, to: undefined })}
        />
        {filters.from && (
          <Button size="sm" onClick={() => set({ from: undefined, to: undefined })}>
            <span>
              {formatDateTime(filters.from)} to {filters.to ? formatDateTime(filters.to) : "now"}
            </span>
            <X aria-hidden className="size-3" />
            <span className="sr-only">Clear this time range</span>
          </Button>
        )}
      </div>
      <InlineSelect
        label="Status"
        className={select}
        value={filters.status ?? ""}
        onChange={(event) => set({ status: event.target.value || undefined })}
      >
        <option value="">Any status</option>
        {STATUSES.map(({ value, label }) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
        {extra(filters.status, STATUSES.map(({ value }) => value))}
      </InlineSelect>
      <InlineSelect
        label="Route"
        className={select}
        value={filters.route ?? ""}
        onChange={(event) => set({ route: event.target.value || undefined })}
      >
        <option value="">Any route</option>
        {routes?.map((route) => (
          <option key={route.id} value={route.pathPrefix}>
            {route.pathPrefix}
          </option>
        ))}
        {extra(filters.route, routes?.map((route) => route.pathPrefix) ?? [])}
      </InlineSelect>
      <InlineSelect
        label="API key"
        className={`${select} col-span-2`}
        value={filters.key ?? ""}
        onChange={(event) => set({ key: event.target.value || undefined })}
      >
        <option value="">Any key</option>
        {keys?.map((key) => (
          <option key={key.id} value={key.id}>
            {key.name} ({key.hint})
          </option>
        ))}
        {extra(filters.key, keys?.map((key) => key.id) ?? [], keys ? "A key that no longer exists" : "Loading")}
      </InlineSelect>
      <LatencyFilter
        key={`${filters.min}-${filters.max}`}
        min={filters.min}
        max={filters.max}
        onChange={set}
      />
      {hasFilters(filters) && (
        <Button size="sm" variant="ghost" className="col-span-2" onClick={() => onChange({ range: filters.range })}>
          Clear filters
        </Button>
      )}
    </div>
  );
}

const rowId = (id: string) => `request-${id}`;

function Row({
  request,
  filters,
  selected,
  onOpen,
}: {
  request: LoggedRequest;
  filters: RequestFilters;
  selected: boolean;
  onOpen: (id: string) => void;
}) {
  const open = (event: MouseEvent) => {
    // The address is real, so opening it in a new tab still works.
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    event.preventDefault();
    onOpen(request.requestId);
  };
  const time = formatLogTime(request.createdAt);
  return (
    <tr data-testid="request-row" className={`relative ${selected ? "bg-neutral-soft" : ""}`}>
      <td className="w-0 whitespace-nowrap">
        <RequestStatus request={request} />
      </td>
      <td className="w-full max-w-0 sm:w-auto sm:max-w-none">
        <Link
          id={rowId(request.requestId)}
          prefetch={false}
          href={requestsHref(filters, request.requestId)}
          onClick={open}
          aria-current={selected ? "true" : undefined}
          className="block truncate font-mono text-xs after:absolute after:inset-0 focus-visible:outline-none! focus-visible:after:rounded-sm focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
        >
          <span className="text-fg-3">{request.method}</span> {request.routePrefix}
          <span className="sr-only">, {time}</span>
        </Link>
        <span aria-hidden className="block text-xs whitespace-nowrap text-fg-3 sm:hidden">
          {time}
        </span>
      </td>
      <td className="num whitespace-nowrap">{formatLatency(request.latencyMs)}</td>
      <td className="hidden max-w-40 truncate md:table-cell">
        {request.keyName ?? <span className="text-fg-3">No longer exists</span>}
      </td>
      <td className="num hidden whitespace-nowrap text-fg-2 sm:table-cell">{time}</td>
    </tr>
  );
}

export function RequestsView() {
  const params = useSearchParams();
  const filters = readFilters(params);
  const rawId = params.get("id");
  const openId = rawId && isUuid(rawId) ? rawId : undefined;
  const query = useRequestList(filters);
  const requests = query.data?.pages.flatMap((page) => page.requests) ?? [];
  const window = filters.from ? "this time range" : `the ${RANGE_LABEL[filters.range]}`;
  const filtered = hasFilters(filters);

  const show = (id: string | undefined) =>
    // A new history entry, so that Back closes the details instead of leaving the page.
    setSearchParams(writeFilters(filters, id), { push: true });
  const close = () => {
    show(undefined);
    if (openId) document.getElementById(rowId(openId))?.focus({ preventScroll: true });
  };

  return (
    <>
      <PageHeader
        title="Requests"
        description="Every request sent with a valid API key in the last 7 days, newest first."
        actions={
          <Button loading={query.isFetching && !query.isFetchingNextPage} onClick={() => query.refetch()}>
            <RefreshCw aria-hidden className="size-3.5" />
            Refresh
          </Button>
        }
      />
      <Filters filters={filters} onChange={(next) => setSearchParams(writeFilters(next, openId))} />
      {query.isError && requests.length > 0 && (
        <div className="mb-3">
          <StaleBanner error={query.error} updatedAt={query.dataUpdatedAt} retrying={false} />
        </div>
      )}
      <div className={openId ? "grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_22rem]" : undefined}>
        <div className="min-w-0">
          <Panel flush>
            {query.isPending ? (
              <TableSkeleton rows={8} />
            ) : query.isError && requests.length === 0 ? (
              <ErrorState error={query.error} onRetry={() => query.refetch()} />
            ) : requests.length === 0 ? (
              filtered ? (
                <EmptyState
                  icon={SearchX}
                  title="No requests match"
                  action={
                    <Button onClick={() => setSearchParams(writeFilters({ range: "7d" }))}>
                      Clear filters and show 7 days
                    </Button>
                  }
                >
                  Nothing in {window} fits these filters.
                </EmptyState>
              ) : (
                <EmptyState
                  icon={Rows3}
                  title={`No requests in ${window}`}
                  action={
                    filters.range === "7d" ? (
                      <ButtonLink href="/overview">Go to the overview</ButtonLink>
                    ) : (
                      <Button onClick={() => setSearchParams(writeFilters({ range: "7d" }))}>
                        Show 7 days
                      </Button>
                    )
                  }
                >
                  Requests appear here within a few seconds of reaching the gateway. Those without a
                  valid API key are not logged.
                </EmptyState>
              )
            ) : (
              <TableWrap
                label="Requests"
                className={`transition-opacity ${query.isPlaceholderData ? "opacity-50" : ""}`}
              >
                <thead>
                  <tr>
                    <th scope="col">Status</th>
                    <th scope="col">Request</th>
                    <th scope="col" className="num">Latency</th>
                    <th scope="col" className="hidden md:table-cell">API key</th>
                    <th scope="col" className="num hidden sm:table-cell">Time</th>
                  </tr>
                </thead>
                <tbody>
                  {requests.map((request) => (
                    <Row
                      key={request.requestId}
                      request={request}
                      filters={filters}
                      selected={request.requestId === openId}
                      onOpen={show}
                    />
                  ))}
                </tbody>
              </TableWrap>
            )}
          </Panel>
          {query.hasNextPage && requests.length > 0 && (
            <div className="mt-3 flex justify-center">
              <Button loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
                Load older requests
              </Button>
            </div>
          )}
        </div>
        {openId && <RequestDetailPanel id={openId} onClose={close} />}
      </div>
    </>
  );
}
