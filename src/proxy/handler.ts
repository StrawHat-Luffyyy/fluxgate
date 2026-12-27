import type { IncomingHttpHeaders } from "node:http";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { Context } from "hono";
import { context as otelContext, propagation, trace } from "@opentelemetry/api";
import { currentTraceHeaders } from "../lib/requestContext.js";
import { errors as undiciErrors, type Dispatcher } from "undici";
import { env } from "../config/env.js";
import type { Env } from "../middleware/auth.js";
import { AppError } from "../lib/AppError.js";
import { BlockedTargetError, guardedRequest } from "../lib/ssrf.js";
import { clientIpOf } from "../lib/clientIp.js";
import { SESSION_COOKIE_NAMES } from "../middleware/dashBoardAuth.js";
import { concurrencyRejections, upstreamLatencyHistogram } from "../monitoring/metrics.js";
import { captureException } from "../monitoring/sentry.js";
import { takeSlot } from "./concurrency.js";
import { countingStream } from "./countingStream.js";
import { buildUpstreamUrl, remainingPathOf, routePrefixOf } from "./path.js";
import { relayBody } from "./relayBody.js";
import { resolveTarget } from "./target.js";

const CLIENT_CLOSED_REQUEST = 499;

// These address the connection or echo the request, credentials included.
const REFUSED_METHODS = new Set(["CONNECT", "TRACE", "TRACK"]);
const NO_REQUEST_BODY = new Set(["GET", "HEAD"]);
const NO_RESPONSE_BODY = new Set([204, 205, 304]);

// A body up to this size is sent in one piece, which costs far less than a stream.
const MAX_BUFFERED_BYTES = 64 * 1024;

// Hop-by-hop headers apply to one connection only (RFC 9110 section 7.6.1).
const HOP_BY_HOP = [
  "connection",
  "expect", // Node has already answered 100 Continue; undici refuses the header.
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** A sender can name further headers that apply to its connection only. */
const dropHopByHop = (headers: Headers, keep: string[] = []) => {
  const nominated = (headers.get("connection") ?? "").split(",").map((name) => name.trim());
  for (const name of [...HOP_BY_HOP, ...nominated]) {
    if (keep.includes(name.toLowerCase())) continue;
    // Anything that is not a token would make delete() throw.
    if (/^[\w!#$%&'*+.^`|~-]+$/.test(name)) headers.delete(name);
  }
};

/**
 * Whether a cookie would arrive back as the dashboard session. Browsers send a cookie
 * without a name as its bare value, so "=Fluxgate_session=x" counts too.
 */
const isSessionCookie = (cookie: string) => {
  const name = cookie.replace(/^[\s=]+/, "").split(/[=;]/, 1)[0].trim();
  return SESSION_COOKIE_NAMES.includes(name);
};

const buildUpstreamHeaders = (c: Context<Env>, tenantId: string): Headers => {
  const headers = new Headers(c.req.raw.headers);
  dropHopByHop(headers);
  headers.delete("host");

  // The FluxGate API key authenticates the caller to the gateway and must not
  // leak to the upstream. Clients that need upstream auth send it separately.
  const upstreamAuth = headers.get("x-upstream-authorization");
  headers.delete("authorization");
  headers.delete("x-upstream-authorization");
  if (upstreamAuth) headers.set("authorization", upstreamAuth);

  // The dashboard session is host-wide, so a browser on the same site sends it here.
  const cookie = headers.get("cookie");
  if (cookie) {
    const kept = cookie
      .split(";")
      .map((part) => part.trim())
      .filter((part) => !isSessionCookie(part));
    if (kept.length > 0) headers.set("cookie", kept.join("; "));
    else headers.delete("cookie");
  }

  // Set rather than passed through: a client-supplied value could spoof an
  // upstream that trusts this header.
  const clientIp = clientIpOf(c);
  if (clientIp === "unknown") headers.delete("x-forwarded-for");
  else headers.set("x-forwarded-for", clientIp);

  headers.set("x-forwarded-by", "FluxGate-Core");
  headers.set("x-fluxgate-tenant", tenantId);
  headers.set("x-request-id", c.get("requestId"));

  // Kept for telemetry, which is emitted after this span has ended. The inject adds
  // nothing when OpenTelemetry is off, which leaves the request's own trace context.
  const carrier: Record<string, string> = currentTraceHeaders();
  propagation.inject(otelContext.active(), carrier);
  c.set("traceCarrier", carrier);
  // The client's trace headers are copied above, and may not belong to this trace.
  headers.delete("traceparent");
  headers.delete("tracestate");
  for (const [key, value] of Object.entries(carrier)) headers.set(key, value);
  return headers;
};

const buildResponseHeaders = (upstream: IncomingHttpHeaders, status: number): Headers => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(upstream)) {
    for (const item of [value ?? []].flat()) headers.append(name, item);
  }
  // These have no body, so a client that believed this would take what comes next for it.
  if (status === 204 || status === 205) headers.delete("content-length");
  // The body is passed on as it is, and undici holds it to its length, so these stay true.
  // An upstream cannot withdraw them.
  dropHopByHop(headers, ["content-encoding", "content-length"]);
  // The dashboard API is on this origin too, so an upstream must not be able to replace
  // or clear its session, or decide how browsers may reach this host.
  const cookies = headers.getSetCookie();
  headers.delete("set-cookie");
  for (const cookie of cookies) {
    if (!isSessionCookie(cookie)) headers.append("set-cookie", cookie);
  }
  headers.delete("clear-site-data");
  headers.delete("strict-transport-security");
  headers.delete("x-powered-by");
  headers.delete("server");
  return headers;
};

const isTimeout = (err: unknown): boolean =>
  err instanceof undiciErrors.HeadersTimeoutError ||
  err instanceof undiciErrors.BodyTimeoutError ||
  err instanceof undiciErrors.ConnectTimeoutError;

/** Measures the wait for one upstream. The rest of the request's time is the gateway's own. */
const upstreamTimer = (c: Context<Env>) => {
  const startedAt = performance.now();
  return (outcome: string) => {
    const seconds = (performance.now() - startedAt) / 1_000;
    upstreamLatencyHistogram.observe({ outcome }, seconds);
    c.set("upstreamSeconds", seconds);
  };
};

type UpstreamResponse = Awaited<ReturnType<typeof guardedRequest>>;

/** Turns an upstream's answer into ours. `release` is called once its body has been dealt with. */
const respond = async (
  c: Context<Env>,
  upstream: UpstreamResponse,
  release: () => void,
): Promise<Response> => {
  const { statusCode: status, body } = upstream;
  const headers = buildResponseHeaders(upstream.headers, status);

  if (c.req.method === "HEAD" || NO_RESPONSE_BODY.has(status)) {
    void body.dump().catch(() => {}).finally(release);
    c.set("responseBytes", 0);
    return new Response(null, { status, headers });
  }

  if (Number(headers.get("content-length") ?? Infinity) <= MAX_BUFFERED_BYTES) {
    const bytes = new Uint8Array(await body.arrayBuffer());
    release();
    c.set("responseBytes", bytes.byteLength);
    return new Response(bytes, { status, headers });
  }

  let sent!: (bytes: number) => void;
  c.set("responseBytes", new Promise<number>((resolve) => (sent = resolve)));
  const stream = relayBody(body, {
    stallTimeoutMs: env.CLIENT_STALL_TIMEOUT_MS,
    onDone: (bytes) => {
      release();
      sent(bytes);
    },
  });
  return new Response(stream, { status, headers });
};

export const proxyHandler = async (c: Context<Env>) => {
  const tenantId = c.get("tenantId");
  const tracer = trace.getTracer("fluxgate-proxy");

  return tracer.startActiveSpan("gateway.proxy_handler", async (span) => {
    let upstreamUrl: string | undefined;
    let upstream: UpstreamResponse | undefined;
    let release: (() => void) | undefined;
    let upstreamDone: ((outcome: string) => void) | undefined;

    try {
      span.setAttribute("tenant.id", tenantId);
      span.setAttribute("http.method", c.req.method);

      const pathPrefix = routePrefixOf(c.req.path);
      const targetBaseUrl = await resolveTarget(tenantId, pathPrefix);
      if (!targetBaseUrl) {
        span.setAttribute("http.status_code", 404);
        return c.json(
          {
            error: "Not Found",
            message: `No upstream route configured for ${pathPrefix}`,
          },
          404,
        );
      }

      upstreamUrl = buildUpstreamUrl(
        targetBaseUrl,
        remainingPathOf(c.req.path),
        new URL(c.req.url).search,
      );
      // Path only: query strings can carry tokens, and this goes to external tools.
      span.setAttribute("upstream.target_url", upstreamUrl.split("?")[0]);

      if (REFUSED_METHODS.has(c.req.method)) {
        span.setAttribute("http.status_code", 405);
        return c.json(
          { error: "Method Not Allowed", message: `${c.req.method} requests are not proxied` },
          405,
        );
      }

      release = takeSlot(tenantId);
      if (!release) {
        span.setAttribute("http.status_code", 429);
        concurrencyRejections.inc();
        c.set("rateLimited", true);
        return c.json(
          {
            error: "CONCURRENCY_LIMIT",
            message: "Too many requests are waiting for this tenant's upstreams. Please retry later.",
          },
          429,
          { "Retry-After": "1" },
        );
      }

      const headers = buildUpstreamHeaders(c, tenantId);
      const requestBody = NO_REQUEST_BODY.has(c.req.method) ? null : c.req.raw.body;
      // Set before the call, so timeouts and failures count as upstream requests:
      // those are exactly the requests that latency figures must not hide.
      c.set("upstreamCalled", true);
      upstreamDone = upstreamTimer(c);
      upstream = await guardedRequest(upstreamUrl, {
        method: c.req.method as Dispatcher.HttpMethod,
        headers: Object.fromEntries(headers),
        body:
          requestBody &&
          Readable.fromWeb(countingStream(requestBody, (bytes) => c.set("requestBytes", bytes)) as NodeReadableStream),
        signal: c.req.raw.signal,
      });
      const response = await respond(c, upstream, release);
      upstreamDone(`${Math.floor(upstream.statusCode / 100)}xx`);
      span.setAttribute("http.status_code", upstream.statusCode);
      return response;
    } catch (err) {
      release?.();
      // Nobody will read it, and nobody listens for the error that destroying it raises.
      upstream?.body.on("error", () => {}).destroy();
      if (err instanceof AppError) throw err;

      // The client went away, which is nobody's failure: not a 5xx in the tenant's error
      // rate, and not an exception to report. Nobody receives this response; the status
      // is for telemetry, and 499 is what nginx logs for the same thing. Checked first
      // because the rejection is the abort reason, which can be any value at all.
      if (c.req.raw.signal.aborted) {
        upstreamDone?.("client_closed");
        span.setAttribute("http.status_code", CLIENT_CLOSED_REQUEST);
        return new Response(null, { status: CLIENT_CLOSED_REQUEST });
      }

      span.recordException(err as Error);
      if (err instanceof BlockedTargetError) {
        c.set("upstreamCalled", false);
        return c.json(
          { error: "Bad Gateway", message: "Upstream target is not allowed" },
          502,
        );
      }
      if (isTimeout(err)) {
        upstreamDone?.("timeout");
        return c.json(
          { error: "Gateway Timeout", message: "Upstream service timed out" },
          504,
        );
      }
      upstreamDone?.("error");
      captureException(err, { tenantId, path: c.req.path, upstream: upstreamUrl?.split("?")[0] });
      return c.json(
        { error: "Bad Gateway", message: "Upstream service unreachable" },
        502,
      );
    } finally {
      span.end();
    }
  });
};
