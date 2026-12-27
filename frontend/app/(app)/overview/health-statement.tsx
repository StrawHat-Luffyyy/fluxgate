"use client";

import { AlertCircle, CheckCircle2, CircleHelp, TriangleAlert, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { Skeleton } from "@/components/ui/primitives";
import { errorMessage } from "@/lib/api";
import { formatCount } from "@/lib/format";
import {
  DEGRADED_SHARE,
  dependencyWarnings,
  FAILING_SHARE,
  judgeHealth,
  LIMITED_SHARE,
  MIN_REQUESTS_TO_JUDGE,
  type Health,
  type HealthTone,
} from "@/lib/health";
import { describeIncident, incidentPeriod } from "@/lib/incidents";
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
    health = judgeHealth(pulse.data);
  } else if (pulse.error) {
    const last = pulse.data && judgeHealth(pulse.data);
    health = {
      tone: "unknown",
      title: "Health unknown",
      detail: `The latest figures could not be loaded: ${errorMessage(pulse.error)}${
        last ? ` At ${new Date(pulse.dataUpdatedAt).toLocaleTimeString()} it was: ${last.title.charAt(0).toLowerCase()}${last.title.slice(1)}.` : ""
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
  // Not while the figures are old: an incident may have ended since.
  const { incidents = [], activeIncidents = 0 } = (!pulse.error && pulse.data) || {};
  const more = activeIncidents - incidents.length;
  const warnings = dependencyWarnings(readiness);
  return (
    <section aria-labelledby="health-title" data-testid="health" data-tone={health.tone} className="pb-3">
      <div className="flex items-start gap-2.5">
        <Icon aria-hidden className={`mt-1 size-6 shrink-0 ${color}`} />
        <div className="min-w-0 flex-1">
          <h2 id="health-title" className="text-2xl font-semibold tracking-tight text-balance">
            {health.title}
          </h2>
          {incidents.length > 0 && (
            <ul className="mt-1 mb-3 flex flex-col gap-2.5" aria-label="Active incidents">
              {incidents.map((incident) => {
                const { title, detail } = describeIncident(incident);
                return (
                  <li key={incident.id} className="max-w-[70ch] text-sm">
                    <Link href={`/anomalies/${incident.id}`} className={`${link} text-base break-words`}>
                      {/* With one, the heading above already has the sentence. */}
                      {health.title === title ? "See what is affected" : title}
                    </Link>
                    <span className="block break-words text-fg-2">{detail}</span>
                    <span className="block text-xs text-fg-3">
                      {incidentPeriod(incident)}
                      {incident.status === "acknowledged" && " · Acknowledged"}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="mt-1 max-w-[70ch] text-base text-fg-2">{health.detail}</p>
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
            {more > 0 && (
              <Link href="/anomalies?status=active" className={link}>
                See {formatCount(more)} more {more === 1 ? "incident" : "incidents"}
              </Link>
            )}
            <details className="text-xs text-fg-3">
              <summary className="inline-flex min-h-6 items-center touch:min-h-11">How this is judged</summary>
              <p className="max-w-[60ch] pb-1">
                While an incident is active, it says so. An incident compares a route with its own
                recent traffic. Otherwise it judges the last 15 minutes, and only with{" "}
                {MIN_REQUESTS_TO_JUDGE} requests or more. It says “some are failing” from{" "}
                {percent(DEGRADED_SHARE)} answered 5xx and “failing” from {percent(FAILING_SHARE)}. It
                mentions rate limits from {percent(LIMITED_SHARE)} turned away.
              </p>
            </details>
          </div>
        </div>
      </div>
    </section>
  );
}
