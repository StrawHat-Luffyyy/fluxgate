"use client";

import { AlertCircle, CheckCircle2, CircleHelp, TriangleAlert, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { Skeleton } from "@/components/ui/primitives";
import { errorMessage } from "@/lib/api";
import {
  DEGRADED_SHARE,
  dependencyWarnings,
  FAILING_SHARE,
  judgeTraffic,
  LIMITED_SHARE,
  MIN_REQUESTS_TO_JUDGE,
  type Health,
  type HealthTone,
} from "@/lib/health";
import { useHealth, usePulse } from "@/lib/queries";
import { requestsHref } from "@/lib/request-filters";

const ICONS: Record<HealthTone, { icon: LucideIcon; color: string }> = {
  ok: { icon: CheckCircle2, color: "text-ok" },
  warn: { icon: TriangleAlert, color: "text-warn" },
  bad: { icon: AlertCircle, color: "text-bad" },
  unknown: { icon: CircleHelp, color: "text-fg-3" },
};

const link =
  "inline-flex min-h-6 items-center font-medium underline decoration-line-strong hover:decoration-fg touch:min-h-11";
const percent = (share: number) => `${share * 100}%`;

/**
 * The answer to "is it healthy?", for now rather than for the range on screen. It has its own
 * data and its own failure: when that is missing or old, this says so and judges nothing.
 */
export function HealthStatement() {
  const pulse = usePulse();
  const { data: readiness } = useHealth();

  let health: Health;
  if (pulse.data && !pulse.error) {
    health = judgeTraffic(pulse.data);
  } else if (pulse.error) {
    const last = pulse.data && judgeTraffic(pulse.data);
    health = {
      tone: "unknown",
      title: "Health unknown",
      detail: `The latest figures could not be loaded: ${errorMessage(pulse.error)}${
        last ? ` At ${new Date(pulse.dataUpdatedAt).toLocaleTimeString()} it was: ${last.title.toLowerCase()}.` : ""
      }`,
    };
  } else if (pulse.errorUpdateCount > 0) {
    // Trying again clears the error while there is no data. The answer is still "unknown".
    health = {
      tone: "unknown",
      title: "Health unknown",
      detail: "The latest figures could not be loaded. Trying again.",
    };
  } else {
    return (
      <div role="status" aria-label="Checking traffic" className="pb-3">
        <Skeleton className="my-1 h-6 w-56" />
        <Skeleton className="mt-2 h-4 w-80 max-w-full" />
      </div>
    );
  }

  const { icon: Icon, color } = ICONS[health.tone];
  const open = pulse.error ? 0 : (pulse.data?.openAnomalies ?? 0);
  const warnings = dependencyWarnings(readiness);
  return (
    <section aria-labelledby="health-title" data-testid="health" data-tone={health.tone} className="pb-3">
      <div className="flex items-start gap-2.5">
        <Icon aria-hidden className={`mt-1 size-6 shrink-0 ${color}`} />
        <div className="min-w-0 flex-1">
          <h2 id="health-title" className="text-2xl font-semibold tracking-tight text-balance">
            {health.title}
          </h2>
          <p className="mt-0.5 max-w-[70ch] text-base text-fg-2">{health.detail}</p>
          {warnings.map((warning) => (
            <p key={warning} className="mt-1 flex max-w-[70ch] items-start gap-1.5 text-sm text-warn">
              <TriangleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              {warning}
            </p>
          ))}
          <div className="mt-1 flex flex-wrap items-center gap-x-5 text-sm">
            {health.look && (
              <Link
                href={requestsHref({ range: "1h", status: health.look === "failed" ? "5xx" : "limited" })}
                className={link}
              >
                {health.look === "failed" ? "See failed requests" : "See limited requests"}
              </Link>
            )}
            {open > 0 && (
              <Link href="/anomalies" className={link}>
                {open >= 100 ? "99+" : open} open {open === 1 ? "anomaly" : "anomalies"}
              </Link>
            )}
            <details className="text-xs text-fg-3">
              <summary className="inline-flex min-h-6 items-center touch:min-h-11">How this is judged</summary>
              <p className="max-w-[60ch] pb-1">
                From the last 15 minutes, and only with {MIN_REQUESTS_TO_JUDGE} requests or more. It says
                “some are failing” from {percent(DEGRADED_SHARE)} answered 5xx and “failing” from{" "}
                {percent(FAILING_SHARE)}. It mentions the rate limit from {percent(LIMITED_SHARE)} turned away.
              </p>
            </details>
          </div>
        </div>
      </div>
    </section>
  );
}
