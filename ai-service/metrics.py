"""Counters and gauges in the Prometheus text format. A dozen numbers do not need a dependency.

No tenant or route labels: their number is not bounded, and /metrics is not per tenant.
"""

from __future__ import annotations

import threading

PREFIX = "fluxgate_consumer_"

# name: (type, help, label values that exist from the start, so that a rate has a zero to rise from)
METRICS: dict[str, tuple[str, str, list[dict[str, str]]]] = {
    "messages_total": ("counter", "Messages read, by what became of them",
                       [{"outcome": o} for o in ("processed", "replayed", "dead_lettered")]),
    "lag": ("gauge", "Messages waiting, by partition", []),
    "batch_seconds_sum": ("counter", "Time spent on batches, including the delivery of alerts", [{}]),
    "batch_seconds_count": ("counter", "Batches", [{}]),
    "alerts_total": ("counter", "Alerts to the gateway: sent, failed (will be retried) or rejected (dead-lettered)",
                     [{"outcome": o} for o in ("sent", "failed", "rejected")]),
    "alerts_failing": ("gauge", "1 while alerts cannot be delivered, which holds up their partition", [{}]),
    "detections_total": ("counter", "Findings, by detector: window (episodes opened), range_guard or forest (requests)",
                         [{"detector": "window", "signal": s}
                          for s in ("error_rate", "auth_failures", "latency", "volume")]
                         + [{"detector": d, "signal": "payload"} for d in ("range_guard", "forest")]
                         + [{"detector": "range_guard", "signal": "latency"}]),
    "suppressed_requests_total": ("counter", "Flagged requests counted in another alert instead of sent", [{}]),
    "open_episodes": ("gauge", "Window detectors out of range now, by signal",
                      [{"signal": s} for s in ("error_rate", "auth_failures", "latency", "volume")]),
    "tracked_routes": ("gauge", "Routes held in memory", [{}]),
    "untracked_events_total": ("counter", "Events left out of the windows: late, skewed (from the future) or over a limit",
                               [{"reason": r} for r in ("late", "skewed", "limit")]),
    "evicted_routes_total": ("counter", "Routes forgotten early because the limit was reached", [{}]),
    "last_message_timestamp_seconds": ("gauge", "When the last message was read", [{}]),
    "kafka_connected": ("gauge", "1 while the broker can be reached", [{}]),
    "model_info": ("gauge", "Always 1. The label is the version of the model", []),
}


class Metrics:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._values: dict[str, dict[tuple, float]] = {
            name: {tuple(labels.items()): 0.0 for labels in known} for name, (_, _, known) in METRICS.items()
        }

    def inc(self, name: str, amount: float = 1, **labels: str) -> None:
        with self._lock:
            series = self._values[name]
            key = tuple(labels.items())
            series[key] = series.get(key, 0.0) + amount

    def set(self, name: str, value: float, **labels: str) -> None:
        with self._lock:
            self._values[name][tuple(labels.items())] = float(value)

    def get(self, name: str, **labels: str) -> float:
        with self._lock:
            return self._values[name].get(tuple(labels.items()), 0.0)

    def remove(self, name: str, **labels: str) -> None:
        with self._lock:
            self._values[name].pop(tuple(labels.items()), None)

    def render(self) -> str:
        lines = []
        with self._lock:
            for name, (kind, text, _) in METRICS.items():
                lines += [f"# HELP {PREFIX}{name} {text}", f"# TYPE {PREFIX}{name} {kind}"]
                for labels, value in self._values[name].items():
                    inside = ",".join(f'{k}="{_escape(v)}"' for k, v in labels)
                    lines.append(f"{PREFIX}{name}{f'{{{inside}}}' if inside else ''} {value:.17g}")
        return "\n".join(lines) + "\n"


def _escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
