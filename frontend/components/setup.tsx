"use client";

import { CheckCircle2, Circle, X } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { CurlSnippet } from "@/components/curl-snippet";
import { ButtonLink, IconButton } from "@/components/ui/button";
import { ErrorState, Panel, TableSkeleton } from "@/components/ui/primitives";
import { isWorking, stateOf } from "@/lib/keys";
import { useKeys, useMe, usePulse, useRoutes } from "@/lib/queries";
import { requestsHref } from "@/lib/request-filters";

/**
 * Setting up a workspace, from its real state: nothing here is ticked because a button was
 * pressed. Done means a request got through to an upstream.
 */
const useSetup = () => {
  const pulse = usePulse();
  const complete = pulse.data?.hasProxied;
  const routes = useRoutes(complete === false);
  const keys = useKeys(complete === false);
  const route = routes.data?.[0];
  return {
    complete,
    pulse: pulse.data,
    route,
    hasKey: keys.data?.some((key) => isWorking(stateOf(key))) ?? false,
    ready: Boolean(routes.data && keys.data),
    error: routes.error ?? keys.error,
    retry: () => {
      void routes.refetch();
      void keys.refetch();
    },
  };
};

function Step({
  done,
  title,
  children,
  action,
}: {
  done: boolean;
  title: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  const Icon = done ? CheckCircle2 : Circle;
  return (
    <li className="flex items-start gap-3 px-4 py-4" data-done={done}>
      {/* The key replays the arrival when the step is completed, and only then. */}
      <Icon
        key={String(done)}
        aria-hidden
        className={`mt-0.5 size-4 shrink-0 ${done ? "fg-arrive text-ok" : "text-fg-3"}`}
      />
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold">
          {title}
          {done && <span className="sr-only"> (done)</span>}
        </h3>
        <div className="mt-0.5 max-w-[65ch] text-sm text-fg-2">{children}</div>
        {action && <div className="mt-3">{action}</div>}
      </div>
    </li>
  );
}

/** The whole checklist, in place of charts that would have nothing to show. */
export function SetupChecklist() {
  const { data: me } = useMe();
  const setup = useSetup();
  const canEdit = me?.role === "admin";
  const { route, hasKey, complete, pulse } = setup;

  if (setup.error && !setup.ready) {
    return (
      <Panel title="Set up this workspace" flush>
        <ErrorState error={setup.error} onRetry={setup.retry} />
      </Panel>
    );
  }
  if (!me || (!complete && !setup.ready)) {
    return (
      <Panel title="Set up this workspace" flush>
        <TableSkeleton rows={3} />
      </Panel>
    );
  }

  const next = complete ? null : !route ? "route" : !hasKey ? "key" : "request";
  // Something came in, but the gateway answered it without calling the upstream.
  const strayRequest = !complete && Boolean(pulse?.lastRequestAt);
  return (
    <Panel
      title={complete ? "This workspace is set up" : "Set up this workspace"}
      description={
        complete
          ? "A request went through to your service."
          : canEdit
            ? "Three steps to the first request through the gateway."
            : "An admin of this workspace does the first two steps."
      }
      flush
    >
      <ol className="divide-y divide-line" data-testid="setup-checklist">
        <Step
          done={Boolean(route) || complete === true}
          title="Create a route"
          action={
            next === "route" &&
            canEdit && (
              <ButtonLink variant="primary" href="/routes?new=1">
                Create a route
              </ButtonLink>
            )
          }
        >
          {route ? (
            <>
              <code className="font-mono text-xs">{route.pathPrefix}</code> forwards to{" "}
              <code className="font-mono text-xs break-all">{route.targetUrl}</code>.
            </>
          ) : (
            "A route sends every request under a path prefix, like /orders, to one of your services."
          )}
        </Step>
        <Step
          done={hasKey || complete === true}
          title="Create an API key"
          action={
            next === "key" &&
            canEdit && (
              <ButtonLink variant="primary" href="/keys?new=1">
                Create an API key
              </ButtonLink>
            )
          }
        >
          {hasKey
            ? "At least one key works."
            : "Clients send a key with every request, so the gateway knows whose traffic it is."}
        </Step>
        <Step
          done={complete === true}
          title="Send a request through the gateway"
          action={
            complete ? (
              <ButtonLink variant="primary" href={requestsHref({ range: "1h" })}>
                See the request
              </ButtonLink>
            ) : (
              next === "request" && <CurlSnippet prefix={route?.pathPrefix} />
            )
          }
        >
          {complete ? (
            "It is in the request log. Charts appear on this page within half a minute."
          ) : next === "request" ? (
            <>
              Put your key in this command and run it. This page notices when the request arrives.
              {strayRequest ? (
                <span role="status" className="mt-2 block text-warn">
                  A request arrived, but the gateway answered it without calling your service.{" "}
                  <Link href={requestsHref({ range: "1h" })} className="underline">
                    See why
                  </Link>
                </span>
              ) : (
                <span className="mt-1 block text-xs text-fg-3">
                  If the answer is 401, the key is wrong. Those requests are not logged.
                </span>
              )}
            </>
          ) : (
            "Use the key and the route from the steps above."
          )}
        </Step>
      </ol>
    </Panel>
  );
}

const storageKey = (tenantId: string) => `fluxgate-setup-hidden:${tenantId}`;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const hide = (tenantId: string) => {
  window.localStorage.setItem(storageKey(tenantId), "1");
  listeners.forEach((listener) => listener());
};

/** Keeps the next step in reach on every other page, until setup is done or it is hidden. */
export function SetupStrip() {
  const pathname = usePathname();
  const { data: me } = useMe();
  const { complete, ready, route, hasKey } = useSetup();
  const tenantId = me?.tenantId;
  const hidden = useSyncExternalStore(
    subscribe,
    () => tenantId !== undefined && window.localStorage.getItem(storageKey(tenantId)) !== null,
    () => true,
  );

  // Logs are kept for 7 days, so a workspace that went quiet looks new again. It is not.
  useEffect(() => {
    if (tenantId && complete) hide(tenantId);
  }, [tenantId, complete]);

  if (me?.role !== "admin" || complete !== false || !ready || hidden || pathname === "/overview") {
    return null;
  }
  const done = Number(Boolean(route)) + Number(hasKey);
  const next = !route
    ? { text: "create a route", label: "Create a route", href: "/routes?new=1" }
    : !hasKey
      ? { text: "create an API key", label: "Create an API key", href: "/keys?new=1" }
      : { text: "send a request through the gateway", label: "See how", href: "/overview" };
  return (
    <section
      aria-label="Setup progress"
      className="mb-5 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-line bg-surface py-2 pr-2 pl-4"
    >
      <p className="min-w-0 flex-1 basis-48 text-sm">
        <span className="font-medium">Setup: {done} of 3 done.</span>{" "}
        <span className="text-fg-2">Next, {next.text}.</span>
      </p>
      <ButtonLink size="sm" href={next.href}>
        {next.label}
      </ButtonLink>
      <IconButton label="Hide setup progress" onClick={() => hide(me.tenantId)}>
        <X aria-hidden className="size-4" />
      </IconButton>
    </section>
  );
}
