"use client";

import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge, ErrorState, ReadOnlyNote, TableSkeleton } from "@/components/ui/primitives";
import { CopyIconButton } from "@/components/ui/secret-dialog";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime, formatRelative } from "@/lib/format";
import { formatStatistic, STATUS, statisticLabel } from "@/lib/incidents";
import { queryKeys, useMe } from "@/lib/queries";
import type { Anomaly, AnomalyPage, AnomalyStatus } from "@/lib/types";

const PAGE_SIZE = 25;

const DETECTORS: Record<string, string> = {
  forest: "Isolation Forest",
  range_guard: "Range guard",
};

/**
 * Values are in isolation-tree path length: the splits a feature added to or removed
 * from the average path. A shorter path means easier to isolate, so a negative value
 * is a push toward anomalous. Bars grow out from a central zero, and each row also
 * says which way it pushed.
 */
function Attribution({ attribution }: { attribution: Record<string, number> }) {
  const rows = Object.entries(attribution).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const max = Math.max(...rows.map(([, value]) => Math.abs(value)), Number.EPSILON);
  return (
    <ul className="flex flex-col gap-2" aria-label="SHAP attribution by feature">
      {rows.map(([name, value]) => {
        const width = `${(Math.abs(value) / max) * 50}%`;
        const anomalous = value < 0;
        return (
          <li key={name} className="grid grid-cols-[6.5rem_1fr_auto] items-center gap-3 sm:grid-cols-[7.5rem_1fr_11rem]">
            <span className="text-xs text-fg-2">{statisticLabel(name)}</span>
            <div aria-hidden className="relative h-3">
              <span className="absolute inset-y-0 left-1/2 w-px bg-line-strong" />
              <span
                className="absolute inset-y-0.5 rounded-[2px]"
                style={{
                  width,
                  background: anomalous ? "var(--chart-2)" : "var(--chart-1)",
                  ...(anomalous ? { right: "50%" } : { left: "50%" }),
                }}
              />
            </div>
            <span className="text-right text-xs tabular-nums sm:text-left">
              <span className="font-medium">
                {value > 0 ? "+" : ""}
                {value.toFixed(3)}
              </span>
              <span className="hidden text-fg-3 sm:inline">
                {" "}
                {anomalous ? "toward anomalous" : "toward normal"}
              </span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function Fact({
  label,
  detail,
  children,
}: {
  label: string;
  detail?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <dt className="text-xs text-fg-3">{label}</dt>
      <dd className="text-sm break-words tabular-nums">{children}</dd>
      {detail && <dd className="text-xs text-fg-3">{detail}</dd>}
    </div>
  );
}

const SHAP_UNITS =
  "Each value is how many splits this feature added to or removed from the average isolation-tree path for this request, not bytes or milliseconds. Fewer splits (negative) means the request is easier to isolate, which pushes it toward anomalous. More splits (positive) pushes it toward normal.";

/**
 * A forest decision below zero is what the model itself calls an outlier. A range
 * guard alert fires regardless, so its bars are not the reason for the alert: often
 * the forest considered the same request normal.
 */
function WhyFlagged({ anomaly }: { anomaly: Anomaly }) {
  if (anomaly.detector !== "range_guard") {
    return (
      <section aria-label="Why this was flagged">
        <h3 className="text-sm font-semibold">Why this was flagged</h3>
        <p className="mt-0.5 mb-3 max-w-[70ch] text-xs text-fg-2">{SHAP_UNITS}</p>
        <Attribution attribution={anomaly.attribution} />
      </section>
    );
  }
  return (
    <>
      <section aria-label="Why this was flagged">
        <h3 className="text-sm font-semibold">Why this was flagged</h3>
        <p className="mt-0.5 max-w-[70ch] text-sm text-fg-2">
          A feature went over the range guard&apos;s limit, which is set from the largest values
          in the training data. The limit applies whatever the model thinks of the request.
        </p>
        <p className="mt-2 max-w-[70ch] text-sm">{anomaly.message}</p>
      </section>
      <section aria-label="What the Isolation Forest saw" className="border-t border-line pt-4">
        <h3 className="text-sm font-semibold">What the Isolation Forest saw</h3>
        <p className="mt-0.5 mb-3 max-w-[70ch] text-xs text-fg-2">
          This is the model&apos;s view, not the reason for this alert. The model{" "}
          {anomaly.score < 0 ? "also flagged" : "did not flag"} this request. {SHAP_UNITS}
        </p>
        <Attribution attribution={anomaly.attribution} />
      </section>
    </>
  );
}

function AnomalyDetail({
  anomaly,
  onSetStatus,
}: {
  anomaly: Anomaly;
  onSetStatus?: (status: AnomalyStatus) => void;
}) {
  return (
    <div className="flex flex-col gap-4 border-t border-line bg-sunken px-4 py-4">
      <WhyFlagged anomaly={anomaly} />

      <dl className="grid grid-cols-2 gap-3 border-t border-line pt-4 sm:grid-cols-3 lg:grid-cols-6">
        {Object.entries(anomaly.features).map(([name, value]) => (
          <Fact key={name} label={statisticLabel(name)}>
            {formatStatistic(name, value)}
          </Fact>
        ))}
        <Fact label="Detector">{DETECTORS[anomaly.detector] ?? anomaly.detector}</Fact>
        <Fact
          label="Model score"
          detail={anomaly.score < 0 ? "Below 0: anomalous to the model" : "0 or above: normal to the model"}
        >
          {anomaly.score.toFixed(3)}
        </Fact>
        <Fact label="Model version">
          <span className="font-mono text-xs">{anomaly.modelVersion}</span>
        </Fact>
      </dl>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
        <div className="flex min-w-0 items-center gap-1 text-xs text-fg-3">
          <span className="min-w-0 break-all">
            Request <span className="font-mono">{anomaly.requestId}</span>
          </span>
          <CopyIconButton value={anomaly.requestId} label="Copy request ID" />
        </div>
        {onSetStatus && (
          <div className="flex gap-2">
            {anomaly.status === "open" && (
              <Button size="sm" onClick={() => onSetStatus("acknowledged")}>
                Acknowledge
              </Button>
            )}
            {anomaly.status !== "resolved" && (
              <Button size="sm" onClick={() => onSetStatus("resolved")}>
                Resolve
              </Button>
            )}
            {anomaly.status !== "open" && (
              <Button size="sm" onClick={() => onSetStatus("open")}>
                Reopen
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function AnomalyRow({
  anomaly,
  showStatus = false,
  defaultOpen = false,
  onSetStatus,
}: {
  anomaly: Anomaly;
  /** Only where the row is triaged by itself. Otherwise its incident has the status. */
  showStatus?: boolean;
  defaultOpen?: boolean;
  onSetStatus?: (status: AnomalyStatus) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const status = STATUS[anomaly.status];
  return (
    <li data-testid="anomaly-row">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex w-full items-start gap-2 px-4 py-3 text-left transition-colors hover:bg-hover"
      >
        <ChevronRight
          aria-hidden
          className={`mt-0.5 size-4 shrink-0 text-fg-3 transition-transform duration-150 ${open ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-sm break-words">{anomaly.message}</span>
          <span className="mt-0.5 block text-xs text-fg-3">
            {statisticLabel(anomaly.topFeature)}{" "}
            <span className="tabular-nums">
              {formatStatistic(anomaly.topFeature, anomaly.topFeatureValue)}
            </span>{" "}
            · {DETECTORS[anomaly.detector] ?? anomaly.detector}
            {" · "}
            <time dateTime={anomaly.detectedAt} title={formatDateTime(anomaly.detectedAt)}>
              {formatRelative(anomaly.detectedAt)}
            </time>
          </span>
        </span>
        {showStatus && (
          <span className="shrink-0">
            <Badge tone={status.tone}>{status.label}</Badge>
          </span>
        )}
      </button>
      {open && <AnomalyDetail anomaly={anomaly} onSetStatus={onSetStatus} />}
    </li>
  );
}

/** `of` is an incident's id, or "none" for what was flagged before incidents existed. */
const useFlagged = (of: string, enabled = true) =>
  useInfiniteQuery({
    enabled,
    queryKey: [...queryKeys.anomalies, of] as const,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), incidentId: of });
      if (pageParam) params.set("cursor", pageParam);
      return api<AnomalyPage>(`/anomalies?${params}`, { signal });
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });

const disclosure = "rounded-lg border border-line bg-surface";
const summary = "rounded-lg px-4 py-3 text-sm font-medium";

function LoadMore({ query }: { query: ReturnType<typeof useFlagged> }) {
  if (!query.hasNextPage) return null;
  return (
    <div className="flex flex-col items-center gap-2 border-t border-line p-3">
      {query.isFetchNextPageError && (
        <p role="alert" className="text-sm text-bad">
          {errorMessage(query.error)}
        </p>
      )}
      <Button loading={query.isFetchingNextPage} onClick={() => query.fetchNextPage()}>
        Load older flagged requests
      </Button>
    </div>
  );
}

/** The model's reasons, for whoever wants them. An operator can handle an incident without. */
export function ModelDetails({ incidentId }: { incidentId: string }) {
  const [open, setOpen] = useState(false);
  const query = useFlagged(incidentId, open);
  const anomalies = query.data?.pages.flatMap((page) => page.anomalies) ?? [];
  return (
    <details className={disclosure} onToggle={(event) => setOpen(event.currentTarget.open)} data-testid="model-details">
      <summary className={summary}>Model details: why each request was flagged</summary>
      <div className="border-t border-line">
        {query.isPending ? (
          <TableSkeleton rows={2} />
        ) : query.isError && anomalies.length === 0 ? (
          <ErrorState error={query.error} onRetry={() => query.refetch()} />
        ) : anomalies.length === 0 ? (
          <p className="px-4 py-6 text-sm text-fg-3">
            The flagged requests of this incident are no longer stored. They are kept for 90 days.
          </p>
        ) : (
          <>
            <ul className="divide-y divide-line">
              {anomalies.map((anomaly) => (
                <AnomalyRow key={anomaly.id} anomaly={anomaly} defaultOpen={anomalies.length === 1} />
              ))}
            </ul>
            <LoadMore query={query} />
          </>
        )}
      </div>
    </details>
  );
}

type Pages = InfiniteData<AnomalyPage, string | undefined>;
const WITHOUT_INCIDENT = "none";

/**
 * What was flagged before requests were grouped into incidents. These rows are triaged one
 * by one, as they always were. Nothing new is added, so the section goes away by itself when
 * the last of them is 90 days old.
 */
export function FlaggedBeforeIncidents() {
  const client = useQueryClient();
  const { data: me } = useMe();
  const query = useFlagged(WITHOUT_INCIDENT);

  const setStatus = useMutation({
    mutationFn: ({ id, status }: { id: string; status: AnomalyStatus }) =>
      api(`/anomalies/${id}`, { method: "PATCH", body: { status } }),
    // Optimistic: triage should feel instant, and a failure restores exactly what was there.
    onMutate: async ({ id, status }) => {
      const key = [...queryKeys.anomalies, WITHOUT_INCIDENT];
      await client.cancelQueries({ queryKey: key });
      const previous = client.getQueryData<Pages>(key);
      client.setQueryData<Pages>(key, (data) =>
        data && {
          ...data,
          pages: data.pages.map((page) => ({
            ...page,
            anomalies: page.anomalies.map((row) => (row.id === id ? { ...row, status } : row)),
          })),
        },
      );
      return { key, previous };
    },
    onError: (err, _vars, context) => {
      if (context) client.setQueryData(context.key, context.previous);
      toast.error(errorMessage(err));
    },
    onSettled: () => client.invalidateQueries({ queryKey: queryKeys.anomalies }),
  });

  const anomalies = query.data?.pages.flatMap((page) => page.anomalies) ?? [];
  // Most workspaces have none, so nothing is shown until it is known that this one does.
  if (query.isPending || (query.isSuccess && anomalies.length === 0)) return null;
  return (
    <details className={disclosure} data-testid="before-incidents">
      <summary className={summary}>Flagged requests from before incidents</summary>
      <div className="border-t border-line">
        {anomalies.length === 0 ? (
          <ErrorState error={query.error} onRetry={() => query.refetch()} />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-b border-line px-4 py-3">
              <p className="max-w-[70ch] text-xs text-fg-2">
                These were flagged one by one, before FluxGate grouped requests into incidents. They are
                not counted as active.
              </p>
              {me?.role === "viewer" && <ReadOnlyNote />}
            </div>
            <ul className="divide-y divide-line">
              {anomalies.map((anomaly) => (
                <AnomalyRow
                  key={anomaly.id}
                  anomaly={anomaly}
                  showStatus
                  onSetStatus={
                    me?.role === "admin" ? (status) => setStatus.mutate({ id: anomaly.id, status }) : undefined
                  }
                />
              ))}
            </ul>
            <LoadMore query={query} />
          </>
        )}
      </div>
    </details>
  );
}
