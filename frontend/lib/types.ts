// The gateway's response shapes, from src/routes and src/services. Timestamps cross
// the wire as ISO strings.

export type Role = "admin" | "viewer";

export interface Me {
  id: string;
  email: string;
  role: Role;
  tenantId: string;
  tenantName: string;
  plan: string;
}

export type AnalyticsRange = "1h" | "24h" | "7d";

export interface OverviewBucket {
  time: string;
  requests: number;
  errors: number;
  rateLimited: number;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  p99LatencyMs: number | null;
  anomalies: number;
  incidentsStarted: number;
}

export interface AnalyticsOverview {
  success: boolean;
  range: AnalyticsRange;
  summary: {
    totalRequests: number;
    errorCount: number;
    errorRate: number;
    rateLimitedCount: number;
    avgLatencyMs: number | null;
    p50LatencyMs: number | null;
    p95LatencyMs: number | null;
    p99LatencyMs: number | null;
    totalAnomalies: number;
    openAnomalies: number;
  };
  timeSeries: OverviewBucket[];
  topRoutes: {
    routePrefix: string;
    requests: number;
    errors: number;
    p95LatencyMs: number | null;
  }[];
  topConsumers: {
    apiKeyId: string;
    name: string;
    hint: string;
    requests: number;
    rateLimited: number;
  }[];
}

/** What is happening now, whatever range a page shows. */
export interface Pulse {
  windowMinutes: number;
  recent: {
    requests: number;
    failed: number;
    limited: number;
    worstRoute: { routePrefix: string; failed: number } | null;
  };
  /** Null when no request is in the logs, which are kept for 7 days. */
  lastRequestAt: string | null;
  /** Whether any of those reached an upstream. */
  hasProxied: boolean;
  /** Flagged requests that nobody has triaged, counted up to 100. */
  openAnomalies: number;
  /** Open and acknowledged, whenever they started. */
  activeIncidents: number;
  /** The three of those that started last. */
  incidents: Incident[];
}

export interface PreviousTotals {
  range: AnalyticsRange;
  /** Null when the logs do not cover the whole of the earlier period. */
  previous: {
    requests: number;
    failed: number;
    limited: number;
    p95LatencyMs: number | null;
  } | null;
}

export interface RouteOutcomes {
  routePrefix: string;
  requests: number;
  failed: number;
  limited: number;
  p95LatencyMs: number | null;
}

export interface LoggedRequest {
  requestId: string;
  createdAt: string;
  method: string;
  routePrefix: string;
  statusCode: number;
  latencyMs: number;
  requestBytes: number;
  responseBytes: number;
  rateLimited: boolean;
  upstreamCalled: boolean;
  apiKeyId: string;
  keyName: string | null;
  keyHint: string | null;
}

export interface RequestPage {
  requests: LoggedRequest[];
  nextCursor: string | null;
  from: string;
}

export interface RequestDetail {
  request: LoggedRequest;
  anomaly: { id: string; status: AnomalyStatus; message: string } | null;
}

export interface AuditEvent {
  id: string;
  actorId: string;
  actorEmail: string;
  action: string;
  targetId: string | null;
  details: Record<string, unknown>;
  ip: string | null;
  requestId: string;
  createdAt: string;
}

export interface AuditPage {
  events: AuditEvent[];
  nextCursor: string | null;
}

export interface GatewayRoute {
  id: string;
  tenantId: string;
  pathPrefix: string;
  targetUrl: string;
  createdAt: string;
  updatedAt: string;
}

export interface ApiKey {
  id: string;
  name: string;
  hint: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  /** Up to a minute behind, and null if no use was recorded. See keyUsage.service.ts. */
  lastUsedAt: string | null;
  /** On top of the workspace's limit. */
  rateLimit: RateLimitConfig | null;
  /** The key that this one was rotated to. Both work until expiresAt, unless this one was revoked. */
  replacedBy: string | null;
}

export type RateLimitStrategy = "token_bucket" | "leaky_bucket" | "sliding_window";

export interface RateLimitConfig {
  strategy: RateLimitStrategy;
  capacity: number;
  refillRate: number;
  windowMs: number;
}

export type IncidentStatus = "open" | "acknowledged" | "resolved";

export interface Incident {
  id: string;
  /** What went out of range. The dashboard can meet names it does not know. */
  signal: string;
  /** Null when the alert did not name a route, as from an older consumer. */
  routePrefix: string | null;
  status: IncidentStatus;
  /** "window" judges minutes of traffic. Anything else judged single requests. */
  detector: string;
  /** The detector's own sentence, from when the incident opened. */
  summary: string;
  /** What the four numbers below measure. */
  statistic: string;
  /** Usual for the route. For single requests, the largest in the hour before. */
  baseline: number | null;
  threshold: number | null;
  /** The latest value. For single requests, the first one flagged. */
  observed: number;
  peak: number;
  /** Flagged requests. 0 for a window detector. */
  eventCount: number;
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
  resolution: string | null;
  acknowledgedAt: string | null;
  acknowledgedBy: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  createdAt: string;
}

export interface IncidentDetail extends Incident {
  requestIds: string[];
  /** A filter for the request log. Null is "does not apply". */
  affectedRequests: {
    routePrefix: string | null;
    from: string;
    to: string | null;
    statusCodes: number[] | null;
    minStatusCode: number | null;
    minLatencyMs: number | null;
    minBytes: number | null;
  };
}

export interface IncidentPage {
  incidents: Incident[];
  activeCount: number;
  nextCursor: string | null;
}

export type AffectedRequest = Omit<LoggedRequest, "upstreamCalled" | "keyName" | "keyHint">;

export interface AffectedRequestPage {
  requests: AffectedRequest[];
  nextCursor: string | null;
}

export type AnomalyStatus = "open" | "acknowledged" | "resolved";

export interface Anomaly {
  id: string;
  tenantId: string;
  /** Null for what was flagged before incidents existed. */
  incidentId: string | null;
  requestId: string;
  status: AnomalyStatus;
  detector: string;
  score: number;
  modelVersion: string;
  topFeature: string;
  topFeatureValue: number;
  attribution: Record<string, number>;
  features: Record<string, number>;
  message: string;
  detectedAt: string;
  updatedAt: string;
}

export interface AnomalyPage {
  anomalies: Anomaly[];
  nextCursor: string | null;
}

export interface WebhookEndpoint {
  id: string;
  url: string;
  enabledAt: string | null;
  /** After a rotation, the old secret also signs until then. */
  previousSecretExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type DeliveryStatus = "pending" | "delivered" | "dead";

export interface WebhookDelivery {
  id: string;
  endpointId: string;
  eventType: string;
  status: DeliveryStatus;
  attempts: number;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
}

export interface TeamMember {
  id: string;
  email: string;
  role: Role;
  createdAt: string;
}

export interface Invite {
  id: string;
  email: string;
  role: Role;
  createdAt: string;
  expiresAt: string;
}

/** What an invite or reset link is for, shown to whoever opens it. */
export interface AccountLink {
  kind: "invite" | "password_reset";
  email: string;
  tenantName: string;
}

export interface AccountSession {
  id: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

export interface Readiness {
  status: "ok" | "degraded" | "unavailable";
  draining: boolean;
  checks: { postgres: "up" | "down"; redis: "up" | "down"; kafka: "up" | "down" };
  telemetryBuffered: number;
}
