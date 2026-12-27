"use client";

import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, SearchX } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Button, ButtonLink } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import {
  Badge,
  EmptyState,
  ErrorState,
  PageHeader,
  Panel,
  ReadOnlyNote,
  Skeleton,
  StaleBanner,
  TableSkeleton,
} from "@/components/ui/primitives";
import { TableWrap } from "@/components/ui/table";
import { api, ApiError, errorMessage } from "@/lib/api";
import { formatBytes, formatDateTime, formatLatency, formatLogTime } from "@/lib/format";
import {
  affectedInExplorer,
  describeEnding,
  describeIncident,
  incidentFigures,
  incidentPeriod,
  isWindowed,
  nextSteps,
  signalLabel,
  STATUS,
} from "@/lib/incidents";
import { queryKeys, useIncident, useMe } from "@/lib/queries";
import { requestsHref } from "@/lib/request-filters";
import type { AffectedRequestPage, Incident, IncidentDetail } from "@/lib/types";
import { RequestStatus } from "../../requests/request-detail";
import { ModelDetails } from "../flagged-requests";

const PAGE_SIZE = 10;
const link =
  "inline-flex min-h-6 items-center text-sm underline decoration-line-strong hover:decoration-fg touch:min-h-11 touch:min-w-11";

/**
 * Bars from zero on one scale, with the number beside each, so that the difference is seen
 * and read. Ink only: the colours of the traffic chart mean outcomes.
 */
function HowFar({ incident }: { incident: Incident }) {
  const { measures, figures, threshold } = incidentFigures(incident);
  const top = Math.max(...figures.map(({ value }) => value), threshold?.value ?? 0, Number.EPSILON);
  const across = (value: number) => `${Math.max(0, (100 * value) / top)}%`;
  return (
    <Panel
      title="How far from usual"
      description={
        incident.baseline === null
          ? `${measures}. The alert did not say what is usual.`
          : `${measures}, against this route's own ${isWindowed(incident) ? "recent traffic" : "last hour"}`
      }
    >
      <dl className="flex flex-col gap-3" data-testid="incident-figures">
        {figures.map(({ label, value, text, usual }) => (
          <div
            key={label}
            className="grid grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1.5 sm:grid-cols-[11rem_minmax(0,1fr)_10rem]"
          >
            <dt className="text-sm text-fg-2">{label}</dt>
            <dd className={`text-sm tabular-nums sm:order-last ${usual ? "" : "font-semibold"}`}>{text}</dd>
            <dd aria-hidden className="relative col-span-2 h-2.5 rounded-sm bg-neutral-soft sm:col-span-1">
              <span
                className={`absolute inset-y-0 left-0 min-w-[3px] rounded-sm ${usual ? "bg-fg-3" : "bg-fg"}`}
                style={{ width: across(value) }}
              />
              {threshold && (
                <span
                  className="absolute -inset-y-1 w-0.5 -translate-x-1/2 bg-accent outline-2 outline-surface"
                  style={{ left: across(threshold.value) }}
                />
              )}
            </dd>
          </div>
        ))}
        {threshold && (
          <div className="flex items-center gap-2 border-t border-line pt-3 text-sm">
            <span aria-hidden className="h-3.5 w-0.5 bg-accent" />
            <dt className="text-fg-2">{threshold.label}</dt>
            <dd className="tabular-nums">{threshold.text}</dd>
          </div>
        )}
      </dl>
    </Panel>
  );
}

function Fact({ label, detail, half, children }: { label: string; detail?: string; half?: boolean; children: ReactNode }) {
  return (
    <div className={`min-w-0 ${half ? "" : "col-span-2"}`}>
      <dt className="text-xs text-fg-3">{label}</dt>
      <dd className="text-sm break-words">{children}</dd>
      {detail && <dd className="mt-0.5 max-w-[60ch] text-xs text-fg-2">{detail}</dd>}
    </div>
  );
}

const At = ({ iso }: { iso: string }) => <time dateTime={iso}>{formatDateTime(iso)}</time>;

function Course({ incident }: { incident: Incident }) {
  const { acknowledgedAt, acknowledgedBy, resolvedAt, status } = incident;
  const ending = status === "resolved" ? describeEnding(incident) : null;
  return (
    <Panel title="What happened when">
      <dl className="grid grid-cols-2 gap-3">
        <Fact half label="Started">
          <At iso={incident.startedAt} />
        </Fact>
        <Fact half label={ending ? "Ended" : "Last seen"}>
          <At iso={ending ? (incident.endedAt ?? incident.lastSeenAt) : incident.lastSeenAt} />
        </Fact>
        {acknowledgedAt && (
          <Fact label="Acknowledged">
            <At iso={acknowledgedAt} /> by {acknowledgedBy ?? "an admin"}
          </Fact>
        )}
        {ending && (
          <Fact label="How it ended" detail={ending.detail}>
            {ending.label}
            {resolvedAt && (
              <>
                , <At iso={resolvedAt} />
              </>
            )}
          </Fact>
        )}
        <Fact label="Signal">
          {signalLabel(incident.signal)}
          {incident.routePrefix && (
            <>
              {" "}
              on <span className="font-mono text-xs break-all">{incident.routePrefix}</span>
            </>
          )}
        </Fact>
      </dl>
    </Panel>
  );
}

function AffectedRequests({ incident }: { incident: IncidentDetail }) {
  const { logs, links } = affectedInExplorer(incident);
  const query = useInfiniteQuery({
    enabled: logs !== "gone",
    queryKey: [...queryKeys.incident(incident.id), "requests"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (pageParam) params.set("cursor", pageParam);
      return api<AffectedRequestPage>(`/incidents/${incident.id}/requests?${params}`, { signal });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // Rows must not move under someone who is reading them. Refresh is a button.
    refetchOnWindowFocus: false,
  });
  const requests = query.data?.pages.flatMap((page) => page.requests) ?? [];
  const sized = incident.signal === "payload";

  return (
    <Panel
      title="Affected requests"
      description={logs === "gone" ? undefined : "From the request log, newest first"}
      actions={
        logs !== "gone" && incident.status !== "resolved" ? (
          <Button size="sm" loading={query.isFetching && !query.isFetchingNextPage} onClick={() => query.refetch()}>
            Refresh
          </Button>
        ) : undefined
      }
      flush
    >
      {logs === "gone" ? (
        <p className="max-w-[70ch] px-4 py-5 text-sm text-fg-2">
          These requests are no longer in the log. Requests are kept for 7 days, and incidents for 90.
        </p>
      ) : (
        <>
          {(links.length > 0 || logs === "partial") && (
            <div className="flex flex-wrap items-center gap-x-5 border-b border-line px-4 py-2">
              {links.map(({ label, href }) => (
                <Link key={href} href={href} className={`${link} font-medium`}>
                  {label}
                </Link>
              ))}
              {logs === "partial" && (
                <p className="text-xs text-fg-2">
                  Only the last 7 days are in the log. This incident started before that.
                </p>
              )}
            </div>
          )}
          {query.isError && requests.length > 0 && (
            <div className="p-3">
              <StaleBanner error={query.error} updatedAt={query.dataUpdatedAt} retrying={false} />
            </div>
          )}
          {query.isPending ? (
            <TableSkeleton />
          ) : query.isError && requests.length === 0 ? (
            <ErrorState error={query.error} onRetry={() => query.refetch()} />
          ) : requests.length === 0 ? (
            <p className="max-w-[70ch] px-4 py-5 text-sm text-fg-2">
              No request in the log fits this incident.
              {incident.status !== "resolved" && " New ones take a few seconds to arrive."} Under heavy load
              some are not logged.
            </p>
          ) : (
            <TableWrap label="Affected requests">
              <thead>
                <tr>
                  <th scope="col">Status</th>
                  <th scope="col" className="w-full">Request</th>
                  {sized && <th scope="col" className="num">Sent</th>}
                  {sized && <th scope="col" className="num">Answered</th>}
                  <th scope="col" className="num">Latency</th>
                  <th scope="col" className="num hidden sm:table-cell">Time</th>
                </tr>
              </thead>
              <tbody>
                {requests.map((request) => {
                  const time = formatLogTime(request.createdAt);
                  return (
                    <tr key={request.requestId} data-testid="affected-request">
                      <td className="whitespace-nowrap">
                        <RequestStatus request={request} />
                      </td>
                      <td>
                        <Link
                          prefetch={false}
                          href={requestsHref({ range: "7d", route: request.routePrefix }, request.requestId)}
                          className="font-mono text-xs underline decoration-line-strong hover:decoration-fg touch:inline-flex touch:min-h-11 touch:min-w-11 touch:items-center"
                        >
                          <span className="break-all">
                            {request.method} {request.routePrefix}
                          </span>
                          <span className="sr-only">, {time}</span>
                        </Link>
                        <span aria-hidden className="block text-xs whitespace-nowrap text-fg-3 sm:hidden">
                          {time}
                        </span>
                      </td>
                      {sized && <td className="num whitespace-nowrap">{formatBytes(request.requestBytes)}</td>}
                      {sized && <td className="num whitespace-nowrap">{formatBytes(request.responseBytes)}</td>}
                      <td className="num whitespace-nowrap">{formatLatency(request.latencyMs)}</td>
                      <td className="num hidden whitespace-nowrap text-fg-2 sm:table-cell">{time}</td>
                    </tr>
                  );
                })}
              </tbody>
            </TableWrap>
          )}
          {query.hasNextPage && requests.length > 0 && (
            <div className="flex justify-center border-t border-line p-3">
              <Button loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
                Load older requests
              </Button>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

function NextSteps({ signal }: { signal: string }) {
  return (
    <Panel title="What to look at next">
      <ol className="flex list-decimal flex-col gap-2 pl-4 text-sm marker:text-fg-3">
        {nextSteps(signal).map(({ text, link: to }) => (
          <li key={text}>
            <span className="block max-w-[70ch]">{text}</span>
            {to && (
              <Link href={to.href} className={link}>
                {to.label}
              </Link>
            )}
          </li>
        ))}
      </ol>
    </Panel>
  );
}

function Actions({ incident }: { incident: IncidentDetail }) {
  const client = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const change = useMutation({
    mutationFn: (status: "acknowledged" | "resolved") =>
      api<{ incident: Incident }>(`/incidents/${incident.id}`, { method: "PATCH", body: { status } }),
    onSuccess: ({ incident: changed }) =>
      client.setQueryData<IncidentDetail>(queryKeys.incident(incident.id), (old) => old && { ...old, ...changed }),
    onError: (err) => {
      if (err instanceof ApiError && err.code === "INCIDENT_NOT_OPEN") {
        toast.info(`${err.message}. This page now shows who did it, or how it ended.`);
      } else {
        toast.error(errorMessage(err));
      }
    },
    onSettled: () => {
      setConfirming(false);
      void client.invalidateQueries({ queryKey: queryKeys.pulse });
      // Not waited for: the button should stop at once, and this includes the request log.
      void client.invalidateQueries({ queryKey: queryKeys.incidents });
    },
  });
  return (
    <>
      {incident.status === "open" && (
        <Button
          loading={change.isPending && change.variables === "acknowledged"}
          disabled={change.isPending}
          onClick={() => change.mutate("acknowledged")}
        >
          Acknowledge
        </Button>
      )}
      <Button variant="primary" disabled={change.isPending} onClick={() => setConfirming(true)}>
        Resolve
      </Button>
      <ConfirmDialog
        open={confirming}
        title="Resolve this incident?"
        body={
          <>
            This is final, and webhook endpoints are told that it is over.{" "}
            {isWindowed(incident)
              ? "If the problem is still going on, you hear nothing more about it until it has stopped and started again."
              : "If more requests like this are flagged after 10 minutes, a new incident opens."}
          </>
        }
        confirmLabel="Resolve"
        pending={change.isPending}
        onConfirm={() => change.mutate("resolved")}
        onClose={() => setConfirming(false)}
      />
    </>
  );
}

const AllIncidents = () => (
  <Link
    href="/anomalies"
    className="mb-2 inline-flex min-h-6 items-center gap-1.5 text-sm text-fg-2 hover:text-fg touch:min-h-11"
  >
    <ArrowLeft aria-hidden className="size-3.5" />
    All incidents
  </Link>
);

export function IncidentView({ id }: { id: string }) {
  const { data: me } = useMe();
  const { data: incident, error, isPending, dataUpdatedAt, refetch } = useIncident(id);

  if (isPending) {
    return (
      <>
        <AllIncidents />
        <div role="status" aria-label="Loading the incident" className="flex flex-col gap-3">
          <Skeleton className="h-6 w-80 max-w-full" />
          <Skeleton className="h-4 w-60 max-w-full" />
          <Panel flush className="mt-3">
            <TableSkeleton />
          </Panel>
        </div>
      </>
    );
  }
  if (!incident) {
    return (
      <>
        <AllIncidents />
        <PageHeader title="Incident" description="" />
        <Panel flush>
          {error instanceof ApiError && error.status === 404 ? (
            <EmptyState
              icon={SearchX}
              title="This incident is not here"
              action={<ButtonLink href="/anomalies">See all incidents</ButtonLink>}
            >
              Incidents are kept for 90 days after they end. It may be older than that, belong to another
              workspace, or the address may be incomplete.
            </EmptyState>
          ) : (
            <ErrorState error={error} onRetry={() => refetch()} />
          )}
        </Panel>
      </>
    );
  }

  const { title, detail } = describeIncident(incident);
  const status = STATUS[incident.status];
  const active = incident.status !== "resolved";
  // Resolved can mean that nobody is measuring any more, so green is kept for a recovery.
  const tone = active || describeEnding(incident).recovered ? status.tone : "neutral";
  return (
    <>
      <AllIncidents />
      <PageHeader
        title={title}
        description={
          <span className="flex flex-col items-start gap-1.5">
            <span>{detail}</span>
            <span className="flex flex-wrap items-center gap-2">
              <Badge tone={tone}>{status.label}</Badge>
              {incidentPeriod(incident)}
            </span>
          </span>
        }
        // Once it has ended there is nothing left that an admin could do either.
        actions={!active || !me ? undefined : me.role === "admin" ? <Actions incident={incident} /> : <ReadOnlyNote />}
      />
      <div className="flex flex-col gap-3">
        {error && <StaleBanner error={error} updatedAt={dataUpdatedAt} retrying={active} />}
        <div className="grid items-start gap-3 lg:grid-cols-[minmax(0,1fr)_22rem]">
          <HowFar incident={incident} />
          <Course incident={incident} />
        </div>
        <AffectedRequests incident={incident} />
        <NextSteps signal={incident.signal} />
        {incident.eventCount > 0 && <ModelDetails incidentId={incident.id} />}
      </div>
    </>
  );
}
