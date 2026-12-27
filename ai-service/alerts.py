"""Alert construction, HMAC signing and delivery with retries."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import random
import time
from datetime import datetime, timezone
from typing import Callable, Optional

import requests

from detection import RequestAlert
from scoring import FEATURE_NAMES, ScoreResult
from tracing import TraceContext
from windows import BUCKET, WindowAlert

logger = logging.getLogger("fluxgate.alerts")

PERMANENT_STATUS = {400, 422}


def _is_permanent(resp) -> bool:
    if resp.status_code in PERMANENT_STATUS:
        return True
    if resp.status_code == 404:  # a deleted tenant is the one permanent 404
        try:
            body = resp.json()
        except Exception:
            return False
        return isinstance(body, dict) and body.get("error") == "TENANT_NOT_FOUND"
    return False


class AlertError(Exception):
    pass


class PermanentAlertError(AlertError):
    """The gateway rejected the alert; retrying cannot help (send to DLQ)."""


class TransientAlertError(AlertError):
    """Delivery failed after all retries; the message must be reprocessed later."""


def sign(secret: str, timestamp: int, body: bytes) -> str:
    """Header value `t=<ts>,v1=<hex>`; HMAC-SHA256 over `"<ts>." + body`."""
    mac = hmac.new(secret.encode("utf-8"), f"{timestamp}.".encode("ascii") + body, hashlib.sha256)
    return f"t={timestamp},v1={mac.hexdigest()}"


# Alert messages are shown to people, who should not need the wire names.
FEATURE_LABELS = {
    "requestByteSize": ("Request size", "bytes"),
    "responseByteSize": ("Response size", "bytes"),
    "latencyMs": ("Latency", "ms"),
}


def _iso(seconds: float) -> str:
    moment = datetime.fromtimestamp(seconds, timezone.utc)
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _on(route: str) -> str:
    return route or "an unnamed route"


def _request_message(alert: RequestAlert, result: ScoreResult) -> str:
    label, unit = FEATURE_LABELS[alert.feature]
    message = (
        f"{label} {alert.event.features[alert.feature]:,.0f} {unit} on {_on(alert.event.route)}, "
        f"where the largest in the last hour was {alert.usual:,.0f} {unit}. "
    )
    if alert.detector == "forest":
        return message + "The Isolation Forest finds it abnormal"
    forest = "also finds it abnormal" if result.forest_flagged else "does not"
    return message + f"It is over the range guard limit; the Isolation Forest {forest}"


def request_payload(alert: RequestAlert, result: ScoreResult, model_version: str, now: Optional[float] = None) -> dict:
    event = alert.event
    attribution = result.attribution or {}
    payload = {
        "tenantId": event.tenant_id,
        "alertType": "anomaly_detected",
        "requestId": event.request_id,
        "score": result.score,
        "modelVersion": model_version,
        "topFeature": alert.feature,
        "topFeatureValue": event.features[alert.feature],
        "attribution": {n: attribution[n] for n in FEATURE_NAMES if n in attribution},
        "features": {n: event.features[n] for n in FEATURE_NAMES},
        "detector": alert.detector,
        "message": _request_message(alert, result),
        "detectedAt": _iso(time.time() if now is None else now),
        "signal": alert.signal,
        "occurredAt": _iso(event.at),
        "occurrences": alert.occurrences,
        "baseline": alert.usual,
        "threshold": alert.threshold,
    }
    if event.route:
        payload["routePrefix"] = event.route
    return payload


def _window_message(alert: WindowAlert) -> str:
    route, observed, usual = _on(alert.route), alert.observed, alert.baseline
    if alert.signal == "volume":
        return f"{observed:,.0f} requests a minute to {route}, where {usual:,.0f} is usual"
    if alert.signal == "latency":
        name = "Median latency" if alert.statistic == "p50" else "90th percentile latency"
        return f"{name} of {route} is {observed:,.0f} ms, where {usual:,.0f} ms is usual"
    what = "failed with a server error" if alert.signal == "error_rate" else "were refused (401 or 403)"
    return f"{observed:.1%} of requests to {route} {what}, where {usual:.1%} is usual"


def window_payload(alert: WindowAlert, model_version: str, now: Optional[float] = None) -> dict:
    """The fields of a request alert are filled in as well, because a gateway from before incidents
    requires them. It stores one anomaly per requestId, so all reports of an episode share one."""
    episode = f"{alert.signal}:{int(alert.started_at // BUCKET)}:{alert.route}"[:128]
    payload = {
        "tenantId": alert.tenant_id,
        "alertType": "anomaly_detected",
        "requestId": episode,
        "score": 0.0,
        "modelVersion": model_version,
        "topFeature": alert.signal,
        "topFeatureValue": alert.observed,
        "attribution": {},
        "features": {},
        "detector": "range_guard",  # the closest name that an old gateway accepts
        "message": _window_message(alert),
        "detectedAt": _iso(time.time() if now is None else now),
        "signal": alert.signal,
        "baseline": alert.baseline,
        "threshold": alert.threshold,
        "window": {
            "state": alert.state,
            "startedAt": _iso(alert.started_at),
            "windowEnd": _iso(alert.window_end),
            "endedAt": _iso(alert.ended_at),
            "observed": alert.observed,
            "peak": alert.peak,
            "statistic": alert.statistic,
            "requestIds": alert.request_ids,
        },
    }
    if alert.resolution:
        payload["window"]["resolution"] = alert.resolution
    if alert.route:
        payload["routePrefix"] = alert.route
    return payload


def serialize(payload: dict) -> bytes:
    return json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf-8")


class AlertClient:
    def __init__(
        self,
        endpoint: str,
        secret: str,
        max_attempts: int = 5,
        base_delay: float = 0.5,
        max_delay: float = 8.0,
        timeout: float = 5.0,
        session: Optional[requests.Session] = None,
        sleep: Callable[[float], object] = time.sleep,
        clock: Callable[[], float] = time.time,
    ):
        self.endpoint = endpoint
        self.secret = secret
        self.max_attempts = max_attempts
        self.base_delay = base_delay
        self.max_delay = max_delay
        self.timeout = timeout
        self.session = session or requests.Session()
        self.sleep = sleep
        self.clock = clock

    def _backoff(self, attempt: int) -> float:
        ceiling = min(self.max_delay, self.base_delay * (2**attempt))
        return ceiling / 2 + random.uniform(0, ceiling / 2)  # equal jitter

    def send(self, payload: dict, request_id: str, trace: Optional[TraceContext] = None) -> None:
        """Returns on 2xx. Raises PermanentAlertError (non-retryable 4xx) or TransientAlertError."""
        body = serialize(payload)  # serialized once; the signed bytes are the bytes on the wire
        last_error = "unknown"
        for attempt in range(self.max_attempts):
            headers = {
                "Content-Type": "application/json",
                # Fresh timestamp per attempt so retries do not fall outside the receiver's replay window.
                "X-FluxGate-Signature": sign(self.secret, int(self.clock()), body),
                "X-Request-Id": request_id,
            }
            if trace and trace.traceparent:
                headers["traceparent"] = trace.traceparent
                if trace.tracestate:
                    headers["tracestate"] = trace.tracestate
            try:
                resp = self.session.post(
                    self.endpoint, data=body, headers=headers, timeout=self.timeout, allow_redirects=False
                )
            except requests.RequestException as exc:
                last_error = f"{type(exc).__name__}: {exc}"
            else:
                status = resp.status_code
                if 200 <= status < 300:
                    return
                if _is_permanent(resp):
                    raise PermanentAlertError(f"gateway rejected alert with HTTP {status}")
                # Everything else (5xx, 408, 429, and 401/403/404 which mean a rotated secret, clock
                # skew or a wrong endpoint) is operational: retry, never DLQ, surface via health.
                last_error = f"HTTP {status}"

            if attempt < self.max_attempts - 1:
                delay = self._backoff(attempt)
                logger.warning(
                    "alert delivery failed, retrying",
                    extra={"requestId": request_id, "attempt": attempt + 1, "error": last_error, "delaySec": round(delay, 2)},
                )
                self.sleep(delay)
        raise TransientAlertError(f"alert delivery failed after {self.max_attempts} attempts: {last_error}")
