"""Precision and recall on SYNTHETIC labelled scenarios (see synthetic.py). Not real-world accuracy:
no real labelled traffic exists.

    python evaluate.py                            # what runs in production, on the tuning set
    python evaluate.py --detector ungrouped       # every flagged request alerts, as before Phase 3
    python evaluate.py --set held-out             # the reported result; never tune against it

Counting, per incident:
  hit         the first incident on the labelled tenant, route and signal that opens while the
              labelled one is happening, or up to 5 minutes after (GRACE)
  related     another signal that the same event really causes, such as the volume of a login attack.
              Neither a hit nor a false alarm, and listed so that it can be judged
  false alarm everything else, including a second incident for one event
"""

from __future__ import annotations

import argparse
import json
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass

import numpy as np

from detection import Detector, RequestAlert
from model_store import load_model
from scoring import FEATURE_NAMES, Scorer, parse_event, to_model_space
from settings import DEFAULT_MODEL_DIR
from synthetic import DEV, HELD_OUT, KINDS, Label, Stream, generate_traffic, incident_scenario, normal_traffic
from windows import LATENESS

GRACE = 300.0
QUIET = 600.0  # the gateway closes an incident of flagged requests after this long without another
NORMAL_PER_CLASS = {"low": 24, "medium": 12, "high": 3}
SETS = {"dev": DEV, "held-out": HELD_OUT}
SIGNAL_OF_FEATURE = {"latencyMs": "latency", "requestByteSize": "payload", "responseByteSize": "payload"}


@dataclass
class Detection:
    tenant: str
    route: str
    signal: str
    opened: float
    closed: float
    alerts: int = 1


def judge(detections: list[Detection], labels: list[Label], repeats_count: bool = False) -> dict:
    """Which detections were right. Each label can be hit once, unless repeats count as right."""
    hits: dict[int, float] = {}
    related, false_alarms = [], []
    for d in sorted(detections, key=lambda d: d.opened):
        verdict = false_alarms
        for i, label in enumerate(labels):
            if (d.tenant, d.route) != (label.tenant, label.route):
                continue
            if not label.start <= d.opened <= label.end + GRACE:
                continue
            if d.signal == label.signal and i not in hits:
                hits[i] = d.opened - label.start
                verdict = None
            elif d.signal in label.related or (repeats_count and d.signal == label.signal):
                verdict = related
            break
        if verdict is not None:
            verdict.append(d)
    return {"hits": hits, "related": related, "false": false_alarms}


def group(flags: list[tuple[str, str, str, float]]) -> list[Detection]:
    """Flagged requests to incidents, as the gateway groups them."""
    current: dict[tuple, Detection] = {}
    out = []
    for tenant, route, signal, at in flags:
        key = (tenant, route, signal)
        d = current.get(key)
        if d and at - d.closed <= QUIET:
            d.closed, d.alerts = max(d.closed, at), d.alerts + 1
        else:
            current[key] = d = Detection(tenant, route, signal, at, at)
            out.append(d)
    return out


_scorer: Scorer | None = None


def _get_scorer() -> Scorer:
    global _scorer
    if _scorer is None:
        loaded = load_model(DEFAULT_MODEL_DIR)
        _scorer = Scorer(loaded.model, loaded.baseline, loaded.version, loaded.metadata.get("featureMax"))
    return _scorer


def _old_threshold(scorer: Scorer) -> float:
    """The former model called 1% of its training data abnormal. The current one is stricter."""
    training = to_model_space(generate_traffic(20_000, 42))
    return float(np.quantile(scorer.model.decision_function(training), 0.01))


def flag_requests(stream: Stream) -> list[tuple[str, str, str, float]]:
    """Each request alone: the forest at its own threshold, or the range guard."""
    scorer = _get_scorer()
    threshold = _old_threshold(scorer)
    X = np.column_stack([stream.request_bytes, stream.response_bytes, stream.latency])
    limits = np.array([scorer.guard_multiplier * scorer.feature_max[n] for n in FEATURE_NAMES])
    over = X / limits
    seen = stream.called & ~stream.limited
    forest = np.zeros(len(X), bool)
    forest[seen] = scorer.model.decision_function(to_model_space(X[seen])) < threshold
    flagged = np.where(seen & (forest | (over > 1).any(axis=1)))[0]
    flags = []
    explained: Counter = Counter()
    for i in flagged:
        tenant, route = stream.sources[stream.source[i]]
        at = float(stream.start[i] + stream.latency[i] / 1000)
        if (over[i] > 1).any():
            feature = FEATURE_NAMES[int(np.argmax(over[i]))]
        else:
            # SHAP costs about 40 ms a row, and the name only matters inside a labelled incident.
            label = next((x for x in stream.labels if route == x.route and x.start <= at <= x.end + GRACE), None)
            feature = "latencyMs"
            if label and explained[label] < 25:
                explained[label] += 1
                feature = scorer.explain(to_model_space(X[i : i + 1]))[1]
        flags.append((tenant, route, SIGNAL_OF_FEATURE[feature], at))
    return flags


def detect_per_request(stream: Stream) -> list[Detection]:
    return group(flag_requests(stream))


def detect_ungrouped(stream: Stream) -> list[Detection]:
    """As shipped until December 2026: one alert, and one webhook, for every flagged request."""
    return [Detection(*flag, flag[3]) for flag in flag_requests(stream)]


def detect_incidents(stream: Stream) -> list[Detection]:
    """What runs in production, fed in batches as from Kafka, and grouped as the gateway does."""
    detector = Detector(_get_scorer())
    events, open_, out = [], {}, []
    flags: list[tuple[str, str, str, float]] = []

    def handle(alerts):
        for a in alerts:
            if isinstance(a, RequestAlert):
                flags.append((a.event.tenant_id, a.event.route, a.signal, a.event.at))
                continue
            key = (a.tenant_id, a.route, a.signal)
            d = open_.get(key)
            if d is None and a.state == "firing":
                # Opened when the minute closes, not when it began.
                d = open_[key] = Detection(*key, a.window_end + LATENESS, a.window_end)
                out.append(d)
            elif d is not None:
                d.closed, d.alerts = a.window_end, d.alerts + 1
                if a.state == "resolved":
                    del open_[key]

    for message in stream.messages():
        events.append(parse_event(message))
        if len(events) == 1000:
            handle(detector.process(events))
            events = []
    handle(detector.process(events))
    handle(detector.windows.advance(float(stream.start[-1]) + 1800))
    return out + group(flags)


DETECTORS = {"incidents": detect_incidents, "ungrouped": detect_ungrouped, "per-request": detect_per_request}


def _run(job) -> dict:
    detector, which, kind, index = job
    ranges = SETS[which]
    stream = incident_scenario(kind, index, ranges) if kind in KINDS else normal_traffic(index, kind, ranges)
    detections = DETECTORS[detector](stream)
    verdict = judge(detections, stream.labels, repeats_count=detector == "ungrouped")
    return {
        "kind": kind,
        "index": index,
        "requests": len(stream),
        "hours": (stream.start[-1] - stream.start[0]) / 3600,
        "alerts": sum(d.alerts for d in detections),
        "incidents": len(detections),
        "delay": verdict["hits"].get(0),
        "related": Counter(d.signal for d in verdict["related"]),
        "false": Counter(d.signal for d in verdict["false"]),
        "false_at": [(d.route, d.signal, round(d.opened)) for d in verdict["false"]],
    }


def evaluate(detector: str, which: str, per_kind: int, workers: int, normal: bool = True) -> dict:
    jobs = [(detector, which, kind, i) for kind in KINDS for i in range(per_kind)]
    if normal:
        jobs += [(detector, which, size, i) for size, n in NORMAL_PER_CLASS.items() for i in range(n)]
    with ProcessPoolExecutor(workers) as pool:
        results = list(pool.map(_run, jobs))

    by_kind = defaultdict(list)
    for r in results:
        by_kind[r["kind"]].append(r)
    summary: dict = {"detector": detector, "set": which, "incidents": {}, "normal": {}}
    hits = false = labelled = 0
    for kind in KINDS:
        rows = by_kind[kind]
        found = [r["delay"] for r in rows if r["delay"] is not None]
        wrong = sum((r["false"] for r in rows), Counter())
        hits, false, labelled = hits + len(found), false + wrong.total(), labelled + len(rows)
        summary["incidents"][kind] = {
            "labelled": len(rows),
            "found": len(found),
            "recall": round(len(found) / len(rows), 3),
            "falseAlarms": dict(wrong),
            "related": dict(sum((r["related"] for r in rows), Counter())),
            "medianDelayMinutes": round(float(np.median(found)) / 60, 1) if found else None,
            "missed": [r["index"] for r in rows if r["delay"] is None],
        }
    summary["recall"] = round(hits / labelled, 3)
    # Ungrouped, every further alert about a real incident is a right one.
    right = hits
    if detector == "ungrouped":
        right += sum(sum(r["related"].values()) for kind in KINDS for r in by_kind[kind])
    summary["precision"] = round(right / (right + false), 3) if right + false else None
    if normal:
        requests = total = alerts = 0
        for size in NORMAL_PER_CLASS:
            rows = by_kind[size]
            n, wrong = sum(r["requests"] for r in rows), sum((r["false"] for r in rows), Counter())
            requests, total, alerts = requests + n, total + wrong.total(), alerts + sum(r["alerts"] for r in rows)
            summary["normal"][size] = {
                "tenantDays": len(rows),
                "requests": n,
                "incidents": dict(wrong),
                "where": [(size, r["index"], *f) for r in rows for f in r["false_at"]][:12],
            }
        summary["normal"]["requests"] = requests
        summary["normal"]["incidentsPer100k"] = round(total / requests * 1e5, 3)
        summary["normal"]["alertsPer10k"] = round(alerts / requests * 1e4, 3)
    return summary


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--detector", choices=DETECTORS, default="incidents")
    p.add_argument("--set", choices=SETS, default="dev")
    p.add_argument("--per-kind", type=int, default=40)
    p.add_argument("--workers", type=int, default=4)
    p.add_argument("--no-normal", action="store_true")
    a = p.parse_args()
    summary = evaluate(a.detector, a.set, a.per_kind, a.workers, not a.no_normal)
    print(f"SYNTHETIC scenarios, set {a.set}, detector {a.detector}")
    for kind, row in summary["incidents"].items():
        print(f"  {kind:20s} {json.dumps(row)}")
    print(f"  recall {summary['recall']}, precision {summary['precision']}")
    for size, row in summary["normal"].items():
        print(f"  normal {size}: {json.dumps(row)}")


if __name__ == "__main__":
    main()
