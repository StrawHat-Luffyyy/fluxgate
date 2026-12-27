"use client";

import { SearchX, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, type ReactNode } from "react";
import { IconButton } from "@/components/ui/button";
import { Badge, EmptyState, ErrorState, Skeleton } from "@/components/ui/primitives";
import { CopyIconButton } from "@/components/ui/secret-dialog";
import { ApiError } from "@/lib/api";
import { formatBytes, formatLatency, formatPreciseTime } from "@/lib/format";
import { useMediaQuery } from "@/lib/media";
import { useRequest } from "@/lib/queries";
import { requestsHref } from "@/lib/request-filters";
import type { LoggedRequest } from "@/lib/types";

const MINUTE = 60_000;

export function RequestStatus({ request }: { request: Pick<LoggedRequest, "statusCode" | "rateLimited"> }) {
  const { statusCode, rateLimited } = request;
  if (rateLimited) return <Badge tone="warn">{statusCode} Limited</Badge>;
  if (statusCode >= 500) return <Badge tone="bad">{statusCode} Failed</Badge>;
  // Plain on purpose: most rows are fine, and the ones that are not should stand out.
  return <Badge>{statusCode}</Badge>;
}

/**
 * Who answered, and what that points to. The log has the status and whether an upstream was
 * called, so where one status has two possible causes, both are named.
 */
const explain = ({ statusCode, rateLimited, upstreamCalled, routePrefix }: LoggedRequest) => {
  if (rateLimited) {
    return "A rate limit turned this request away, either the workspace's or this key's own. It did not reach your service.";
  }
  if (!upstreamCalled) {
    if (statusCode === 404) {
      return `No route matched ${routePrefix}, so the gateway answered by itself.`;
    }
    if (statusCode === 502) {
      return "The gateway refused to call this route's target, because it resolves to a private or reserved address.";
    }
    if (statusCode === 503) {
      return "The gateway could not look up its routes, so it did not call your service. This is a fault in the gateway.";
    }
    return "The gateway answered by itself, without calling your service.";
  }
  if (statusCode === 499) return "The client disconnected before the answer was ready.";
  if (statusCode === 502) {
    return "The gateway could not reach your service, or your service answered 502 itself.";
  }
  if (statusCode === 504) {
    return "Your service did not answer in time, or it answered 504 itself.";
  }
  if (statusCode >= 500) return "Your service answered with an error.";
  if (statusCode >= 400) {
    return "Your service refused the request. This counts as passed, because the service answered.";
  }
  return "Your service answered normally.";
};

// A div around each pair is all that <dl> allows, so layout goes on this one.
function Fact({ label, className = "", children }: { label: string; className?: string; children: ReactNode }) {
  return (
    <div className={`min-w-0 ${className}`}>
      <dt className="text-xs text-fg-3">{label}</dt>
      <dd className="text-sm break-words">{children}</dd>
    </div>
  );
}

function Details({ id }: { id: string }) {
  const { data, error, isPending, refetch } = useRequest(id);
  if (isPending) {
    return (
      <div role="status" aria-label="Loading the request" className="flex flex-col gap-3 p-4">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-1/2" />
      </div>
    );
  }
  if (!data) {
    return error instanceof ApiError && error.status === 404 ? (
      <EmptyState icon={SearchX} title="This request is not in the log">
        Requests are kept for 7 days. It may be older than that, belong to another workspace, or
        have been sent without a valid API key.
      </EmptyState>
    ) : (
      <ErrorState error={error} onRetry={() => refetch()} />
    );
  }

  const { request, anomaly } = data;
  const at = Date.parse(request.createdAt);
  const around = {
    from: new Date(at - 5 * MINUTE).toISOString(),
    to: new Date(at + 5 * MINUTE).toISOString(),
  };
  const link = "inline-flex min-h-6 items-center text-sm underline decoration-line-strong hover:decoration-fg touch:min-h-11";
  return (
    <div className="flex flex-col gap-4 p-4">
      <div>
        <p className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-sm font-medium break-all">
            {request.method} {request.routePrefix}
          </span>
          <RequestStatus request={request} />
        </p>
        <p className="mt-2 text-sm text-fg-2">{explain(request)}</p>
      </div>

      {anomaly && (
        <div className="rounded-md bg-sunken px-3 py-2.5 text-sm">
          <p className="font-medium">Flagged as an anomaly</p>
          <p className="mt-0.5 break-words text-fg-2">{anomaly.message}</p>
          <Link href="/anomalies" className={link}>
            Open anomalies
          </Link>
        </div>
      )}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 border-t border-line pt-4">
        <Fact label="Time">
          <time dateTime={request.createdAt}>{formatPreciseTime(request.createdAt)}</time>
        </Fact>
        <Fact label="Latency">{formatLatency(request.latencyMs)}</Fact>
        <Fact label="Request size">{formatBytes(request.requestBytes)}</Fact>
        <Fact label="Response size">{formatBytes(request.responseBytes)}</Fact>
        <Fact label="API key" className="col-span-2">
          {request.keyName ?? "No longer exists"}
          {request.keyHint && (
            <span className="block font-mono text-xs text-fg-3">{request.keyHint}</span>
          )}
        </Fact>
        <Fact label="Request ID" className="col-span-2">
          <span className="flex items-center justify-between gap-2">
            <span className="font-mono text-xs break-all">{request.requestId}</span>
            <CopyIconButton value={request.requestId} label="Copy request ID" />
          </span>
        </Fact>
      </dl>

      <nav aria-label="Related requests" className="border-t border-line pt-3">
        <h3 className="text-xs font-medium text-fg-3">Related requests</h3>
        <ul className="mt-1 flex flex-col items-start">
          <li>
            <Link className={link} href={requestsHref(around)}>
              Within 5 minutes of this one
            </Link>
          </li>
          <li>
            <Link className={link} href={requestsHref({ range: "7d", route: request.routePrefix })}>
              On the same route
            </Link>
          </li>
          <li>
            <Link className={link} href={requestsHref({ range: "7d", key: request.apiKeyId })}>
              From the same key
            </Link>
          </li>
        </ul>
      </nav>

      <p className="border-t border-line pt-3 text-xs text-fg-3">
        The log does not have the full path, query, headers or body, because those can hold secrets.
      </p>
    </div>
  );
}

const TITLE_ID = "request-detail-title";

function Content({ id, onClose }: { id: string; onClose: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  // Without this, someone using a keyboard would have to pass every row to get here.
  useEffect(() => heading.current?.focus({ preventScroll: true }), [id]);
  return (
    <>
      <div className="flex items-center justify-between gap-2 border-b border-line py-2 pr-2 pl-4">
        <h2 id={TITLE_ID} ref={heading} tabIndex={-1} className="text-sm font-semibold outline-none!">
          Request details
        </h2>
        <IconButton label="Close request details" onClick={onClose}>
          <X aria-hidden className="size-4" />
        </IconButton>
      </div>
      <Details id={id} />
    </>
  );
}

function DetailDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={TITLE_ID}
      className="fg-modal mx-auto mt-auto mb-0 max-h-[85dvh] w-full max-w-[34rem] overflow-y-auto rounded-t-xl border border-line-strong bg-surface p-0 shadow-pop"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onMouseDown={(event) => {
        if (event.target === ref.current) onClose();
      }}
    >
      <Content id={id} onClose={onClose} />
    </dialog>
  );
}

/** Beside the list where there is room for both, and over it where there is not. */
export function RequestDetailPanel({ id, onClose }: { id: string; onClose: () => void }) {
  const wide = useMediaQuery("(min-width: 64rem)");
  if (!wide) return <DetailDrawer id={id} onClose={onClose} />;
  return (
    <aside
      aria-labelledby={TITLE_ID}
      className="fg-arrive sticky top-6 max-h-[calc(100dvh-3rem)] self-start overflow-y-auto rounded-lg border border-line bg-surface"
      onKeyDown={(event) => event.key === "Escape" && onClose()}
    >
      <Content id={id} onClose={onClose} />
    </aside>
  );
}
