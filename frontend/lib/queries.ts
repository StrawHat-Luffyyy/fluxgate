"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { api, API_BASE_URL, ApiError } from "./api";
import type {
  AccountSession,
  AnalyticsOverview,
  AnalyticsRange,
  ApiKey,
  GatewayRoute,
  IncidentDetail,
  Invite,
  Me,
  PreviousTotals,
  Pulse,
  RateLimitConfig,
  Readiness,
  RequestDetail,
  RouteOutcomes,
  TeamMember,
  WebhookDelivery,
  WebhookEndpoint,
} from "./types";

export const queryKeys = {
  me: ["me"] as const,
  overview: (range: AnalyticsRange) => ["overview", range] as const,
  requests: ["requests"] as const,
  request: (id: string) => ["requests", "detail", id] as const,
  pulse: ["requests", "pulse"] as const,
  previous: (range: AnalyticsRange) => ["requests", "previous", range] as const,
  routeOutcomes: (range: AnalyticsRange) => ["requests", "routes", range] as const,
  audit: ["audit"] as const,
  routes: ["routes"] as const,
  keys: ["keys"] as const,
  rateLimit: ["rate-limit"] as const,
  anomalies: ["anomalies"] as const,
  incidents: ["incidents"] as const,
  incident: (id: string) => ["incidents", "detail", id] as const,
  endpoints: ["webhooks", "endpoints"] as const,
  deliveries: ["webhooks", "deliveries"] as const,
  team: ["team"] as const,
  invites: ["team", "invites"] as const,
  sessions: ["sessions"] as const,
  health: ["health"] as const,
};

export const useMe = () =>
  useQuery({
    queryKey: queryKeys.me,
    queryFn: ({ signal }) => api<{ user: Me }>("/auth/me", { signal }).then((r) => r.user),
    staleTime: 30_000,
    // A role can change while this page is open. A 403 also triggers a refresh.
    refetchInterval: 60_000,
  });

export const useOverview = (range: AnalyticsRange) =>
  useQuery({
    queryKey: queryKeys.overview(range),
    queryFn: ({ signal }) =>
      api<AnalyticsOverview>(`/analytics/overview?range=${range}`, { signal }),
    // The gateway caches this for 10 seconds, so polling faster would not show more.
    refetchInterval: 15_000,
    // Switching range keeps the old charts on screen rather than collapsing to skeletons.
    placeholderData: keepPreviousData,
  });

export const useRoutes = (enabled = true) =>
  useQuery({
    enabled,
    queryKey: queryKeys.routes,
    queryFn: ({ signal }) =>
      api<{ routes: GatewayRoute[] }>("/admin/routes", { signal }).then((r) => r.routes),
  });

export const useKeys = (enabled = true, refetchInterval?: number) =>
  useQuery({
    enabled,
    refetchInterval,
    queryKey: queryKeys.keys,
    queryFn: ({ signal }) => api<{ keys: ApiKey[] }>("/keys", { signal }).then((r) => r.keys),
  });

export const useRateLimit = () =>
  useQuery({
    queryKey: queryKeys.rateLimit,
    queryFn: ({ signal }) =>
      api<{ config: RateLimitConfig }>("/admin/rate-limit", { signal }).then((r) => r.config),
  });

export const useEndpoints = () =>
  useQuery({
    queryKey: queryKeys.endpoints,
    queryFn: ({ signal }) =>
      api<{ endpoints: WebhookEndpoint[] }>("/webhooks", { signal }).then((r) => r.endpoints),
  });

export const useDeliveries = () =>
  useQuery({
    queryKey: queryKeys.deliveries,
    queryFn: ({ signal }) =>
      api<{ deliveries: WebhookDelivery[] }>("/webhooks/deliveries", { signal }).then(
        (r) => r.deliveries,
      ),
    // Deliveries change on the worker's schedule: watch closely while any is in flight.
    refetchInterval: (query) =>
      query.state.data?.some((delivery) => delivery.status === "pending") ? 2_000 : 15_000,
  });

export const useTeam = () =>
  useQuery({
    queryKey: queryKeys.team,
    queryFn: ({ signal }) =>
      api<{ members: TeamMember[] }>("/team", { signal }).then((r) => r.members),
  });

/** The gateway lists these for admins only, so a viewer must not ask. */
export const useInvites = (enabled: boolean) =>
  useQuery({
    queryKey: queryKeys.invites,
    queryFn: ({ signal }) =>
      api<{ invites: Invite[] }>("/team/invites", { signal }).then((r) => r.invites),
    enabled,
  });

export const useSessions = () =>
  useQuery({
    queryKey: queryKeys.sessions,
    queryFn: ({ signal }) =>
      api<{ sessions: AccountSession[] }>("/auth/sessions", { signal }).then((r) => r.sessions),
  });

/** On every page, for the active incident count and the setup checklist. */
export const usePulse = () =>
  useQuery({
    queryKey: queryKeys.pulse,
    queryFn: ({ signal }) => api<Pulse>("/requests/pulse", { signal }),
    // Someone setting up is waiting to see their first request arrive.
    refetchInterval: (query) => (query.state.data?.hasProxied === false ? 3_000 : 15_000),
  });

export const usePreviousTotals = (range: AnalyticsRange) =>
  useQuery({
    queryKey: queryKeys.previous(range),
    queryFn: ({ signal }) =>
      api<PreviousTotals>(`/requests/previous?range=${range}`, { signal }).then((r) => r.previous),
    refetchInterval: 60_000,
  });

export const useRouteOutcomes = (range: AnalyticsRange) =>
  useQuery({
    queryKey: queryKeys.routeOutcomes(range),
    queryFn: ({ signal }) =>
      api<{ routes: RouteOutcomes[] }>(`/requests/routes?range=${range}`, { signal }).then(
        (r) => r.routes,
      ),
    refetchInterval: 15_000,
  });

export const useRequest = (id: string) =>
  useQuery({
    queryKey: queryKeys.request(id),
    queryFn: ({ signal }) => api<RequestDetail>(`/requests/${id}`, { signal }),
  });

export const useIncident = (id: string) =>
  useQuery({
    queryKey: queryKeys.incident(id),
    queryFn: ({ signal }) =>
      api<{ incident: IncidentDetail }>(`/incidents/${encodeURIComponent(id)}`, { signal }).then((r) => r.incident),
    // Nothing more is measured once it has ended.
    refetchInterval: (query) =>
      query.state.data && query.state.data.status !== "resolved" ? 15_000 : false,
  });

/** /health/ready answers 503 with the same body when not ready, so that is data too. */
export const useHealth = () =>
  useQuery({
    queryKey: queryKeys.health,
    queryFn: async ({ signal }) => {
      try {
        const res = await fetch(`${API_BASE_URL}/health/ready`, { signal });
        return (await res.json()) as Readiness;
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") throw err;
        throw new ApiError("Unreachable", 0, "NETWORK_ERROR");
      }
    },
    refetchInterval: 30_000,
    retry: false,
  });
