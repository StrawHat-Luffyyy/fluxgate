import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from "prom-client";
import { createMiddleware } from "hono/factory";

export const register = new Registry();

collectDefaultMetrics({ register });

const LABELS = ["method", "route", "status_code"];
// Up to 30 s, the default UPSTREAM_TIMEOUT_MS.
const LATENCY_BUCKETS = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30];

export const requestCounter = new Counter({
  name: "fluxgate_http_requests_total",
  help: "Total number of HTTP requests processed",
  labelNames: LABELS,
  registers: [register],
});

export const requestLatencyHistogram = new Histogram({
  name: "fluxgate_http_request_duration_seconds",
  help: "Time until the response headers are ready",
  labelNames: LABELS,
  buckets: LATENCY_BUCKETS,
  registers: [register],
});

export const upstreamLatencyHistogram = new Histogram({
  name: "fluxgate_upstream_duration_seconds",
  help: "Time a proxied request spent waiting for the upstream, by outcome",
  labelNames: ["outcome"],
  buckets: LATENCY_BUCKETS,
  registers: [register],
});

export const gatewayOverheadHistogram = new Histogram({
  name: "fluxgate_gateway_overhead_seconds",
  help: "Time a proxied request took in the gateway itself, without waiting for the upstream",
  buckets: [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 5],
  registers: [register],
});

export const upstreamInFlight = new Gauge({
  name: "fluxgate_upstream_requests_in_flight",
  help: "Proxied requests whose upstream response has not finished yet",
  registers: [register],
});

export const concurrencyRejections = new Counter({
  name: "fluxgate_concurrency_rejections_total",
  help: "Requests rejected with 429 because their tenant had too many in progress",
  registers: [register],
});

export const cacheLookups = new Counter({
  name: "fluxgate_cache_lookups_total",
  help: "Lookups of keys, routes and limits, by where the answer came from",
  labelNames: ["cache", "source"],
  registers: [register],
});

export const redisAvailable = new Gauge({
  name: "fluxgate_redis_available",
  help: "1 while the request path uses Redis, 0 while it goes on without it",
  registers: [register],
});

export const redisTimeouts = new Counter({
  name: "fluxgate_redis_timeouts_total",
  help: "Times Redis stopped answering and its connection was dropped",
  registers: [register],
});

export const rateLimitRejections = new Counter({
  name: "fluxgate_rate_limit_rejections_total",
  help: "Requests rejected with 429 by the rate limiter",
  labelNames: ["strategy"],
  registers: [register],
});

export const rateLimitFailOpen = new Counter({
  name: "fluxgate_rate_limit_fail_open_total",
  help: "Requests let through because the rate limiter was unavailable",
  registers: [register],
});

export const apiKeyRejections = new Counter({
  name: "fluxgate_api_key_rejections_total",
  help: "Gateway requests refused before proxying because of their API key",
  labelNames: ["reason"],
  registers: [register],
});

export const kafkaPublishFailures = new Counter({
  name: "fluxgate_kafka_publish_failures_total",
  help: "Failed Kafka publish attempts (messages are requeued, see fluxgate_telemetry_dropped_total)",
  registers: [register],
});

export const telemetryDropped = new Counter({
  name: "fluxgate_telemetry_dropped_total",
  help: "Telemetry records discarded because a sink buffer was full",
  labelNames: ["sink"],
  registers: [register],
});

export const webhookQueueDepth = new Gauge({
  name: "fluxgate_webhook_queue_depth",
  help: "Webhook jobs in the queue, by state",
  labelNames: ["state"],
  registers: [register],
});

export const webhookDeliveries = new Counter({
  name: "fluxgate_webhook_deliveries_total",
  help: "Webhook delivery attempts, by outcome",
  labelNames: ["outcome"],
  registers: [register],
});

export const webhookDeferrals = new Counter({
  name: "fluxgate_webhook_deferrals_total",
  help: "Times a delivery was put back because its endpoint or tenant had too many in progress. One delivery can count many times",
  labelNames: ["scope"],
  registers: [register],
});

export const webhookOldestPending = new Gauge({
  name: "fluxgate_webhook_oldest_pending_age_seconds",
  help: "Age of the oldest delivery that is neither delivered nor dead, or 0 if there is none",
  registers: [register],
});

export const retentionDeletedRows = new Counter({
  name: "fluxgate_retention_deleted_rows_total",
  help: "Rows deleted because they were past their retention period",
  labelNames: ["table"],
  registers: [register],
});

export const retentionLastSuccess = new Gauge({
  name: "fluxgate_retention_last_success_timestamp_seconds",
  help: "When this process last finished a retention run. Only one process does each run, so use the maximum",
  registers: [register],
});

export const anomaliesRecorded = new Counter({
  name: "fluxgate_anomalies_recorded_total",
  help: "Anomalies stored from ai-service alerts, excluding redelivered duplicates",
  labelNames: ["detector"],
  registers: [register],
});

export const incidentTransitions = new Counter({
  name: "fluxgate_incidents_total",
  help: "Incidents opened and resolved, by signal",
  labelNames: ["signal", "transition"],
  registers: [register],
});

export const metricsMiddleware = createMiddleware<{ Variables: { upstreamSeconds?: number } }>(async (c, next) => {
  const endTimer = requestLatencyHistogram.startTimer();

  await next();

  // routePath is the matched pattern, e.g. "/gateway/*". The raw path would
  // create a new time series for every distinct URL.
  const labels = {
    method: c.req.method,
    route: c.req.routePath || "unmatched",
    status_code: c.res.status,
  };
  requestCounter.inc(labels);
  const seconds = endTimer(labels);
  const upstreamSeconds = c.get("upstreamSeconds");
  if (upstreamSeconds !== undefined) gatewayOverheadHistogram.observe(Math.max(0, seconds - upstreamSeconds));
});
