"""From requests to alerts, for one Kafka partition: the window detectors, and single requests whose
body is out of proportion for their route.

A single request is alerted on only when two views agree:

* it is far outside what its own route has done in the last hour, and
* either the range guard or the Isolation Forest also finds it abnormal.

The forest alone never raises an alert. It knows generated traffic, not this route, so on its own it
flagged one ordinary request in a hundred.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Optional, Union

import numpy as np

from scoring import FEATURE_NAMES, Scorer, TrafficEvent
from windows import (
    BUCKET,
    MIN_BASELINE,
    MIN_PRIOR,
    MIN_SAMPLES,
    PAYLOAD_RATIO,
    Bucket,
    PartitionWindows,
    Series,
    WindowAlert,
)

BODIES = ("requestByteSize", "responseByteSize")
MIN_BODY = 100_000.0  # bytes. Below this, no body is worth an incident
MAX_PER_MINUTE = 5  # alerts per route and signal. An attack can be thousands of requests


@dataclass
class RequestAlert:
    """One request, as evidence. The gateway groups these into an incident."""

    event: TrafficEvent
    signal: str  # "payload" or "latency"
    feature: str
    detector: str  # "range_guard" or "forest"
    usual: float  # the largest value this route had in the last hour
    threshold: float
    occurrences: int  # requests this alert stands for, including those left out by MAX_PER_MINUTE


Alert = Union[WindowAlert, RequestAlert]
Candidate = tuple[Series, Optional[Bucket], TrafficEvent, str]


class Detector:
    def __init__(self, scorer: Scorer, windows: Optional[PartitionWindows] = None):
        self.scorer = scorer
        self.windows = windows or PartitionWindows()
        self.limits = {name: scorer.guard_limit(name) for name in FEATURE_NAMES}
        self.suppressed = 0
        self.failures: list[tuple[TrafficEvent, Exception]] = []  # for the caller to take

    def process(self, events: list[TrafficEvent], now: float = math.inf) -> list[Alert]:
        """Counts the requests, in offset order, and returns what is worth telling the gateway."""
        alerts: list[Alert] = []
        undecided: list[Candidate] = []
        for event in events:
            if event.at is None:
                continue
            try:
                self._count(event, now, alerts, undecided)
            except Exception as exc:  # one message must not cost the others in its batch
                self.failures.append((event, exc))

        if undecided:
            rows = np.array([[event.features[n] for n in FEATURE_NAMES] for _, _, event, _ in undecided])
            for (series, bucket, event, name), score in zip(undecided, self.scorer.forest(rows)):
                if score < 0:
                    self._flag(alerts, series, event, "payload", name, "forest", series.usual[name])
                else:
                    _accept(series, bucket, name, event.features[name])
        return alerts

    def _count(self, event: TrafficEvent, now: float, alerts: list[Alert], undecided: list[Candidate]) -> None:
        series, bucket, closed = self.windows.add(event, now)
        if closed:
            alerts.extend(closed)
        features = event.features
        if series is None or features is None:
            return
        for name in BODIES:
            size = features[name]
            usual = series.usual[name]
            if size < MIN_BODY or size <= PAYLOAD_RATIO * usual or series.prior < MIN_PRIOR:
                _accept(series, bucket, name, size)
            elif size > self.limits[name]:
                self._flag(alerts, series, event, "payload", name, "range_guard", usual)
            else:
                undecided.append((series, bucket, event, name))
        series.prior += 1
        slow = self.limits["latencyMs"]
        if features["latencyMs"] > slow and bucket is not None and _slow_for_quiet_route(series, bucket, slow):
            usual = max(series.history["slowest"].values)
            self._flag(alerts, series, event, "latency", "latencyMs", "range_guard", usual)

    def _flag(self, alerts, series: Series, event: TrafficEvent, signal, feature, detector, usual) -> None:
        minute = int(event.at // BUCKET)
        threshold = max(MIN_BODY, PAYLOAD_RATIO * usual) if signal == "payload" else self.limits[feature]
        if signal == "payload":
            series.held[feature] = max(series.held.get(feature, 0.0), event.features[feature])
            series.held_at = max(series.held_at, minute)
        if series.sent_minute != minute:
            series.sent_minute, series.sent = minute, 0
        if series.sent >= MAX_PER_MINUTE:
            series.unsent += 1
            self.suppressed += 1
            return
        series.sent += 1
        alerts.append(RequestAlert(event, signal, feature, detector, usual, threshold, 1 + series.unsent))
        series.unsent = 0


def _accept(series: Series, bucket: Optional[Bucket], name: str, size: float) -> None:
    """Nothing unusual, so it is part of what this route does."""
    if size > series.usual[name]:
        series.usual[name] = size
    if bucket is not None and size > bucket.largest[name]:
        bucket.largest[name] = size


def _slow_for_quiet_route(series: Series, bucket: Bucket, limit: float) -> bool:
    """The latency window needs MIN_SAMPLES requests. With fewer, the range guard stands in for it:
    most requests of the last minutes beyond the guard, on a route that is usually far from it."""
    bucket.over_guard += 1
    recent = (bucket, *series.recent)
    called = sum(b.called for b in recent)
    slow = sum(b.over_guard for b in recent)
    if called >= MIN_SAMPLES or slow < 3 or 2 * slow < called:
        return False
    past = sorted(series.history["slowest"].values)
    return len(past) >= MIN_BASELINE and past[len(past) // 2] * 3 < limit
