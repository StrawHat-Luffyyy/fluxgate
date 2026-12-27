"use client";

import { useInfiniteQuery } from "@tanstack/react-query";
import { History, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  ErrorState,
  PageHeader,
  Panel,
  StaleBanner,
  TableSkeleton,
} from "@/components/ui/primitives";
import { api } from "@/lib/api";
import { describeEvent } from "@/lib/audit";
import { formatClock, formatDay } from "@/lib/format";
import { queryKeys, useMe } from "@/lib/queries";
import type { AuditEvent, AuditPage } from "@/lib/types";

const PAGE_SIZE = 50;

const byDay = (events: AuditEvent[]) => {
  const days: { day: string; events: AuditEvent[] }[] = [];
  for (const event of events) {
    const day = formatDay(event.createdAt);
    if (days.at(-1)?.day === day) days.at(-1)!.events.push(event);
    else days.push({ day, events: [event] });
  }
  return days;
};

function Log() {
  const query = useInfiniteQuery({
    queryKey: queryKeys.audit,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (pageParam) params.set("cursor", pageParam);
      return api<AuditPage>(`/audit?${params}`, { signal });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: 30_000,
  });
  const events = query.data?.pages.flatMap((page) => page.events) ?? [];

  if (query.isPending) {
    return (
      <Panel flush>
        <TableSkeleton rows={6} />
      </Panel>
    );
  }
  if (events.length === 0) {
    return (
      <Panel flush>
        {query.isError ? (
          <ErrorState error={query.error} onRetry={() => query.refetch()} />
        ) : (
          <EmptyState icon={History} title="Nothing recorded yet">
            Sign-ins and changes to routes, keys, limits, webhooks and the team appear here.
          </EmptyState>
        )}
      </Panel>
    );
  }
  return (
    <div className="flex flex-col gap-3">
      {query.isError && <StaleBanner error={query.error} updatedAt={query.dataUpdatedAt} />}
      {byDay(events).map(({ day, events: entries }) => (
        <Panel key={day} title={day} flush>
          <ol className="divide-y divide-line">
            {entries.map((event) => (
              <li
                key={event.id}
                data-testid="audit-event"
                className="flex flex-wrap items-baseline gap-x-6 gap-y-0.5 px-4 py-3"
              >
                <div className="min-w-0 flex-1 basis-64">
                  <p className="text-sm break-words">{describeEvent(event)}</p>
                  <p className="text-xs break-words text-fg-3">
                    {event.actorEmail}
                    {event.ip && ` from ${event.ip}`}
                  </p>
                </div>
                <time dateTime={event.createdAt} className="shrink-0 text-xs text-fg-2 tabular-nums">
                  {formatClock(event.createdAt)}
                </time>
              </li>
            ))}
          </ol>
        </Panel>
      ))}
      {query.hasNextPage && (
        <div className="flex justify-center">
          <Button loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
            Load older activity
          </Button>
        </div>
      )}
    </div>
  );
}

export function ActivityView() {
  const { data: me } = useMe();
  return (
    <>
      <PageHeader title="Activity" description="Who signed in and who changed what in this workspace." />
      {!me ? (
        <Panel flush>
          <TableSkeleton rows={6} />
        </Panel>
      ) : me.role === "admin" ? (
        <Log />
      ) : (
        <Panel flush>
          <EmptyState icon={Lock} title="Only admins can see this">
            It has the IP address and actions of everyone in the workspace. An admin can change
            your role on the Team page.
          </EmptyState>
        </Panel>
      )}
    </>
  );
}
