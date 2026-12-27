"""Synthetic request-traffic generator. THIS IS NOT REAL TRAFFIC.

A hand-designed mixture meant to resemble a typical JSON API, so the model learns that a request
with 0 request bytes (GET) is normal. Every parameter below is an assumption, not a measurement.

`generate_traffic` makes single rows, to train the forest. `incident_scenario` and `normal_traffic`
make labelled streams of requests, to evaluate detection.
"""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np

# Mixture weights (sum to 1) and (median, sigma) of log-normal distributions; bytes and milliseconds.
GET_FRACTION = 0.50
POST_FRACTION = 0.20
EMPTY_FRACTION = 0.15  # 204/304-style: 0-byte response, fast and widely spread latency
ERROR_FRACTION = 0.15  # 4xx/5xx-style: small JSON error body

GET_RESPONSE = (3000.0, 1.0)
GET_LATENCY = (60.0, 0.6)
POST_REQUEST = (800.0, 0.8)
POST_RESPONSE = (400.0, 0.7)
POST_LATENCY = (120.0, 0.6)
EMPTY_LATENCY = (30.0, 1.0)   # roughly 4 ms .. 200 ms within 2 sigma
ERROR_RESPONSE = (150.0, 0.6)
ERROR_LATENCY = (40.0, 1.0)


def _lognormal(rng: np.random.Generator, spec: tuple[float, float], n: int) -> np.ndarray:
    median, sigma = spec
    return rng.lognormal(mean=np.log(median), sigma=sigma, size=n)


def generate_traffic(n: int, seed: int = 42) -> np.ndarray:
    """Return an (n, 3) float array: requestByteSize, responseByteSize, latencyMs."""
    rng = np.random.default_rng(seed)
    u = rng.random(n)
    edges = np.cumsum([GET_FRACTION, POST_FRACTION, EMPTY_FRACTION])
    kind = np.searchsorted(edges, u)  # 0 GET, 1 POST, 2 empty, 3 error
    req = np.zeros(n)
    res = np.zeros(n)
    lat = np.zeros(n)

    def fill(k, request=None, response=None, latency=None):
        m = kind == k
        c = int(m.sum())
        if request:
            req[m] = _lognormal(rng, request, c)
        if response:
            res[m] = _lognormal(rng, response, c)
        lat[m] = _lognormal(rng, latency, c)

    fill(0, response=GET_RESPONSE, latency=GET_LATENCY)
    fill(1, request=POST_REQUEST, response=POST_RESPONSE, latency=POST_LATENCY)
    fill(2, latency=EMPTY_LATENCY)
    fill(3, response=ERROR_RESPONSE, latency=ERROR_LATENCY)
    # some DELETE/PUT-style empty and error responses carry small request bodies
    body = (kind >= 2) & (rng.random(n) < 0.3)
    req[body] = _lognormal(rng, (300.0, 0.8), int(body.sum()))

    X = np.column_stack((np.round(req), np.round(res), np.maximum(1.0, np.round(lat))))
    return X.astype(float)


# --- Labelled scenarios, for evaluate.py -------------------------------------------------------
#
# Streams of whole requests, not single rows: tenants with several routes over hours, with the
# noise that makes a detector cry wolf, and one labelled incident each. Everything here is an
# assumption about traffic. Results on it show that the detectors do what they were designed to do;
# they say nothing about accuracy on real traffic.

MINUTE = 60.0
EPOCH = 1_767_225_600.0  # 2026-01-01T00:00:00Z. Fixed, so that a seed gives the same stream forever.
UPSTREAM_TIMEOUT_MS = 30_000

KINDS = ("error_spike", "latency_regression", "traffic_surge", "credential_stuffing", "payload_outlier")


@dataclass(frozen=True)
class Label:
    """One injected incident, and what a detector should call it."""

    kind: str
    tenant: str
    route: str
    start: float
    end: float
    signal: str
    # Real consequences of the same incident, such as the extra volume of a login attack. An
    # incident for one of these is neither the detection asked for nor a false alarm.
    related: frozenset = frozenset()


@dataclass
class Stream:
    """Requests in the order the consumer receives them."""

    start: np.ndarray  # seconds since the epoch, when the gateway received the request
    latency: np.ndarray  # ms
    status: np.ndarray
    request_bytes: np.ndarray
    response_bytes: np.ndarray
    limited: np.ndarray
    called: np.ndarray
    source: np.ndarray  # index into sources
    sources: list[tuple[str, str]]  # (tenant, route)
    labels: list[Label]

    def __len__(self) -> int:
        return len(self.start)

    def messages(self):
        """The gateway's wire format, src/proxy/extractor.ts."""
        for i in range(len(self.start)):
            tenant, route = self.sources[self.source[i]]
            yield {
                "requestId": f"{tenant}-{i}",
                "tenantId": tenant,
                "apiKeyId": "synthetic",
                "method": "POST" if self.request_bytes[i] else "GET",
                "path": f"/gateway{route}/x",
                "routePrefix": route,
                "clientIp": "192.0.2.1",
                "requestByteSize": int(self.request_bytes[i]),
                "responseByteSize": int(self.response_bytes[i]),
                "statusCode": int(self.status[i]),
                "latencyMs": int(self.latency[i]),
                "rateLimited": bool(self.limited[i]),
                "upstreamCalled": bool(self.called[i]),
                "timestamp": int(self.start[i] * 1000),
            }


@dataclass(frozen=True)
class Ranges:
    """What incidents and noise are drawn from. Two sets exist: detectors are tuned on DEV only."""

    seed_base: int
    # Incidents
    rate: tuple[float, float]  # requests a second on the affected route when the incident starts
    error_share: tuple[float, float]
    error_minutes: tuple[float, float]
    latency_factor: tuple[float, float]
    latency_share: tuple[float, float]  # share of requests that are slow, when it is not all of them
    latency_minutes: tuple[float, float]
    surge_factor: tuple[float, float]
    surge_minutes: tuple[float, float]
    attack_rate: tuple[float, float]  # login attempts a second
    attack_failures: tuple[float, float]
    attack_minutes: tuple[float, float]
    payload_requests: tuple[int, int]
    payload_bytes: tuple[float, float]
    payload_minutes: tuple[float, float]
    ramp_minutes: tuple[float, float]  # how gradually an incident starts
    # Noise in normal traffic
    flaky_errors: tuple[float, float]
    login_failures: tuple[float, float]
    burst_factor: tuple[float, float]
    burst_seconds: tuple[float, float]
    blip_errors: tuple[float, float]
    blip_seconds: tuple[float, float]


DEV = Ranges(
    seed_base=1_000,
    rate=(0.4, 8.0),
    error_share=(0.25, 0.8),
    error_minutes=(5, 20),
    latency_factor=(2.5, 8.0),
    latency_share=(0.4, 0.7),
    latency_minutes=(8, 25),
    surge_factor=(5, 15),
    surge_minutes=(8, 25),
    attack_rate=(1.0, 10.0),
    attack_failures=(0.85, 0.99),
    attack_minutes=(5, 25),
    payload_requests=(3, 40),
    payload_bytes=(2e6, 5e7),
    payload_minutes=(1, 10),
    ramp_minutes=(0, 1),
    flaky_errors=(0.03, 0.12),
    login_failures=(0.03, 0.2),
    burst_factor=(2, 5),
    burst_seconds=(10, 60),
    blip_errors=(0.2, 0.6),
    blip_seconds=(5, 30),
)

# Written before any detector was tuned, and wider than DEV at both ends. Used once, for the
# reported result. Do not tune against it: draw a new set instead.
HELD_OUT = Ranges(
    seed_base=900_000,
    rate=(0.3, 12.0),
    error_share=(0.2, 1.0),
    error_minutes=(4, 35),
    latency_factor=(2.2, 12.0),
    latency_share=(0.35, 0.8),
    latency_minutes=(6, 40),
    surge_factor=(4.5, 20),
    surge_minutes=(6, 35),
    attack_rate=(0.8, 20.0),
    attack_failures=(0.8, 1.0),
    attack_minutes=(4, 40),
    payload_requests=(1, 60),
    payload_bytes=(1.5e6, 1e8),
    payload_minutes=(0.5, 15),
    ramp_minutes=(0, 3),
    flaky_errors=(0.02, 0.15),
    login_failures=(0.02, 0.25),
    burst_factor=(2, 6),
    burst_seconds=(5, 75),
    blip_errors=(0.15, 0.7),
    blip_seconds=(5, 40),
)


@dataclass
class _Profile:
    """The steady behaviour of one route."""

    route: str
    rate: float
    request: tuple[float, float] | None
    response: tuple[float, float] | None
    latency: tuple[float, float]
    errors: float = 0.002
    auth_failures: float = 0.0
    flaky: bool = False
    cycle: str = "flat"
    phase: float = 0.0
    cron: bool = False


def _uniform(rng, bounds):
    return float(rng.uniform(*bounds))


def _log_uniform(rng, bounds):
    return float(np.exp(rng.uniform(np.log(bounds[0]), np.log(bounds[1]))))


def _profile(rng, archetype: str, route: str, rate: float, ranges: Ranges, cycle: str, phase: float) -> _Profile:
    p = _Profile(
        route=route,
        rate=rate,
        request=None,
        response=(_log_uniform(rng, (300, 8000)), _uniform(rng, (0.4, 1.2))),
        latency=(_log_uniform(rng, (20, 300)), _uniform(rng, (0.3, 0.8))),
        errors=_log_uniform(rng, (0.0005, 0.01)),
        auth_failures=_uniform(rng, (0, 0.01)),
        cycle=cycle,
        phase=phase,
        cron=bool(rng.random() < 0.15),
    )
    if archetype == "post":
        p.request = (_log_uniform(rng, (150, 3000)), 0.8)
        p.response = (_log_uniform(rng, (80, 800)), 0.6)
    elif archetype == "login":
        p.request, p.response = (120.0, 0.2), (400.0, 0.3)
        p.auth_failures = _uniform(rng, ranges.login_failures)
    elif archetype == "flaky":
        p.flaky, p.errors = True, _uniform(rng, ranges.flaky_errors)
    elif archetype == "download":
        p.response = (_log_uniform(rng, (5e5, 1e7)), 1.0)
    elif archetype == "upload":
        p.request, p.response = (_log_uniform(rng, (5e5, 1e7)), 1.0), (200.0, 0.4)
    elif archetype == "empty":
        p.response, p.latency = None, (_log_uniform(rng, (5, 40)), 0.7)
    return p


def _cycle(profile: _Profile, t: np.ndarray) -> np.ndarray:
    hour = (t / 3600.0 + profile.phase) % 24
    if profile.cycle == "daily":
        return 0.55 + 0.45 * np.sin((hour - 8) / 24 * 2 * np.pi)
    if profile.cycle == "office":  # near zero at night, and a steep hour each morning and evening
        return 0.04 + 0.96 / (1 + np.exp(-(hour - 8.5) * 5)) / (1 + np.exp((hour - 17.5) * 5))
    return np.ones_like(hour)


def _slow_noise(rng, n: int, sigma: float, memory: float = 0.8) -> np.ndarray:
    """Noise that drifts from minute to minute, as load on shared machines does."""
    steps = rng.normal(0, sigma * np.sqrt(1 - memory**2), n)
    out = np.empty(n)
    value = rng.normal(0, sigma)
    for i in range(n):
        value = memory * value + steps[i]
        out[i] = value
    return out


def _simulate_route(rng, profile: _Profile, begin: float, minutes: int, ranges: Ranges, incident: Label | None):
    """Columns for one route: start, latency, status, request bytes, response bytes."""
    edges = begin + np.arange(minutes) * MINUTE
    expected = profile.rate * MINUTE * _cycle(profile, edges) * np.exp(_slow_noise(rng, minutes, 0.12))
    counts = rng.poisson(expected)
    times = [np.repeat(edges, counts) + rng.random(int(counts.sum())) * MINUTE]

    def extra(start: float, seconds: float, rate: float, ramp: float = 0.0):
        n = rng.poisson(max(0.0, rate * seconds))
        at = start + np.sort(rng.random(n)) * seconds
        if ramp > 0:
            at = at[rng.random(n) < np.clip((at - start) / ramp, 0, 1)]
        return at

    def moments(mean_gap_minutes: float):
        return begin + rng.random(rng.poisson(minutes / mean_gap_minutes)) * minutes * MINUTE

    level = lambda at: profile.rate * float(_cycle(profile, np.array([at]))[0])  # noqa: E731
    for at in moments(150):  # short bursts
        times.append(extra(at, _uniform(rng, ranges.burst_seconds), level(at) * _uniform(rng, ranges.burst_factor)))
    if profile.cron:  # an hourly job of up to two minutes
        offset, factor, seconds = rng.random() * 3600, _uniform(rng, (1, 3)), _uniform(rng, (30, 120))
        for at in np.arange(begin + offset, begin + minutes * MINUTE, 3600):
            times.append(extra(at, seconds, level(at) * factor))

    kind = incident.kind if incident else None
    ramp = _uniform(rng, ranges.ramp_minutes) * MINUTE if incident else 0.0
    if kind == "traffic_surge":
        times.append(extra(incident.start, incident.end - incident.start,
                           level(incident.start) * (_uniform(rng, ranges.surge_factor) - 1), ramp))
    attack = np.empty(0)
    if kind == "credential_stuffing":
        rate = max(_log_uniform(rng, ranges.attack_rate), 2 * level(incident.start))
        attack = extra(incident.start, incident.end - incident.start, rate, ramp)
    payload = np.empty(0)
    if kind == "payload_outlier":
        n = int(rng.integers(ranges.payload_requests[0], ranges.payload_requests[1] + 1))
        payload = incident.start + rng.random(n) * (incident.end - incident.start)

    normal = np.concatenate(times)
    t = np.concatenate([normal, attack, payload])
    n = len(t)
    is_attack = np.zeros(n, bool)
    is_attack[len(normal):len(normal) + len(attack)] = True
    is_payload = np.zeros(n, bool)
    is_payload[len(normal) + len(attack):] = True
    minute = np.clip(((t - begin) // MINUTE).astype(int), 0, minutes - 1)

    def column(spec):
        return np.round(_lognormal(rng, spec, n)) if spec else np.zeros(n)

    request, response = column(profile.request), column(profile.response)
    median, sigma = profile.latency
    latency = _lognormal(rng, (median, sigma), n) * np.exp(_slow_noise(rng, minutes, 0.15))[minute]
    slow = rng.random(n) < 0.03  # cache misses, garbage collection
    latency[slow] *= rng.uniform(3, 10, int(slow.sum()))

    odds = np.log(profile.errors / (1 - profile.errors)) + _slow_noise(rng, minutes, 0.6 if profile.flaky else 0.3)
    p_error = (1 / (1 + np.exp(-odds)))[minute]
    for at in moments(360):  # a deployment or a restarting instance
        inside = (t >= at) & (t < at + _uniform(rng, ranges.blip_seconds))
        p_error[inside] = np.maximum(p_error[inside], _uniform(rng, ranges.blip_errors))

    during = np.zeros(n, bool)
    strength = np.ones(n)
    if incident:
        during = (t >= incident.start) & (t < incident.end)
        if ramp > 0:
            strength = np.clip((t - incident.start) / ramp, 0, 1)
    timeouts = 0.1
    if kind == "error_spike":
        share = _uniform(rng, ranges.error_share)
        p_error[during] = np.maximum(p_error[during], (share * strength)[during])
        timeouts = float(rng.choice([0.0, 0.0, 0.5, 1.0]))
    if kind == "latency_regression":
        factor = _uniform(rng, ranges.latency_factor)
        share = 1.0 if rng.random() < 0.6 else _uniform(rng, ranges.latency_share)
        hit = during & (rng.random(n) < share)
        latency[hit] *= (1 + (factor - 1) * strength)[hit]

    failed = rng.random(n) < p_error
    status = np.where(profile.request is not None, 201, 200) * np.ones(n, int)
    refused = rng.random(n) < profile.auth_failures
    if len(attack):
        refused[is_attack] = rng.random(len(attack)) < _uniform(rng, ranges.attack_failures)
    status[refused] = 401
    response[refused] = np.round(_lognormal(rng, (90, 0.2), int(refused.sum())))
    gone = rng.random(n) < 0.001
    status[gone] = 499
    status[failed] = rng.choice([500, 503], int(failed.sum()))
    response[failed] = np.round(_lognormal(rng, (150, 0.4), int(failed.sum())))
    latency[failed] = _lognormal(rng, (max(5.0, median * 0.6), 0.6), int(failed.sum()))
    timed_out = failed & (rng.random(n) < timeouts)
    status[timed_out] = 504
    latency[timed_out] = UPSTREAM_TIMEOUT_MS + rng.uniform(0, 50, int(timed_out.sum()))
    if len(payload):
        size = np.round([_log_uniform(rng, ranges.payload_bytes) for _ in range(len(payload))])
        if profile.request is not None and rng.random() < 0.5:
            request[is_payload] = size
        else:
            response[is_payload] = size
        status[is_payload] = 200
        latency[is_payload] = np.minimum(latency[is_payload], 5000)
    latency = np.clip(np.round(latency), 1, UPSTREAM_TIMEOUT_MS + 50)
    return t, latency, status, request, response


def _apply_rate_limit(rng, t, capacity: float, refill: float) -> np.ndarray:
    """The gateway's default token bucket, one per tenant. t must be sorted."""
    limited = np.zeros(len(t), bool)
    tokens, last = capacity, t[0] if len(t) else 0.0
    for i, now in enumerate(t.tolist()):
        tokens = min(capacity, tokens + (now - last) * refill)
        last = now
        if tokens >= 1:
            tokens -= 1
        else:
            limited[i] = True
    return limited


def _simulate_tenant(rng, tenant: str, profiles, begin, minutes, ranges, incident: Label | None, scanner=False):
    columns, source = [], []
    for index, profile in enumerate(profiles):
        own = incident if incident and incident.route == profile.route else None
        cols = _simulate_route(rng, profile, begin, minutes, ranges, own)
        columns.append(cols)
        source.append(np.full(len(cols[0]), index))
    names = [(tenant, p.route) for p in profiles]
    t, latency, status, request, response = (np.concatenate(c) for c in zip(*columns))
    src = np.concatenate(source)
    order = np.argsort(t, kind="stable")
    t, latency, status, request, response, src = (a[order] for a in (t, latency, status, request, response, src))

    peak = sum(p.rate for p in profiles)
    limited = _apply_rate_limit(rng, t, max(100.0, 10 * peak), max(20.0, 3 * peak))
    status[limited], latency[limited], response[limited] = 429, 1, 90
    called = ~limited

    if scanner:  # someone trying paths that are not configured: the gateway answers 404 itself
        n = int(rng.integers(50, 300))
        at = begin + rng.random() * minutes * MINUTE + np.sort(rng.random(n)) * 60
        names += [(tenant, f"/scan-{i}") for i in range(n)]
        t = np.concatenate([t, at])
        latency = np.concatenate([latency, np.full(n, 2.0)])
        status = np.concatenate([status, np.full(n, 404)])
        request = np.concatenate([request, np.zeros(n)])
        response = np.concatenate([response, np.full(n, 70.0)])
        limited = np.concatenate([limited, np.zeros(n, bool)])
        called = np.concatenate([called, np.zeros(n, bool)])
        src = np.concatenate([src, len(profiles) + np.arange(n)])
    return (t, latency, status, request, response, limited, called, src), names


def _assemble(parts, labels) -> Stream:
    columns, sources, offset = [], [], 0
    for cols, names in parts:
        columns.append((*cols[:7], cols[7] + offset))
        sources += names
        offset += len(names)
    t, latency, status, request, response, limited, called, src = (np.concatenate(c) for c in zip(*columns))
    # The gateway sends an event when the response has finished, so slow requests arrive late.
    arrival = t + latency / 1000 + np.random.default_rng(0).exponential(0.15, len(t))
    order = np.argsort(arrival, kind="stable")
    t, latency, status, request, response, limited, called, src = (
        a[order] for a in (t, latency, status, request, response, limited, called, src)
    )
    return Stream(t, latency, status, request, response, limited, called, src, sources, labels)


_SIGNALS = {
    "error_spike": ("error_rate", frozenset()),
    "latency_regression": ("latency", frozenset()),
    "traffic_surge": ("volume", frozenset()),
    "credential_stuffing": ("auth_failures", frozenset({"volume"})),
    "payload_outlier": ("payload", frozenset()),
}


def incident_scenario(kind: str, index: int, ranges: Ranges = DEV) -> Stream:
    """One tenant with four routes for about three hours, and one incident of the given kind."""
    seed = ranges.seed_base + index * len(KINDS) + KINDS.index(kind)
    rng = np.random.default_rng(seed)
    tenant = f"{kind}-{index}"
    begin = EPOCH + float(rng.integers(0, 7 * 24 * 60)) * MINUTE
    cycle, phase = str(rng.choice(["flat", "daily"])), float(rng.uniform(0, 24))

    target = "login" if kind == "credential_stuffing" else str(
        rng.choice(["get", "post", "flaky"] if kind != "payload_outlier" else ["get", "post"]))
    rate = _log_uniform(rng, ranges.rate) if target != "login" else _log_uniform(rng, (0.05, 1.0))
    profiles = [_profile(rng, target, "/target", rate, ranges, cycle, phase)]
    others = rng.choice(["get", "post", "flaky", "download", "upload", "empty", "login"], 3, replace=False)
    for archetype in others:
        profiles.append(_profile(rng, str(archetype), f"/{archetype}", _log_uniform(rng, (0.02, 3)), ranges, cycle, phase))

    minutes_range = {
        "error_spike": ranges.error_minutes,
        "latency_regression": ranges.latency_minutes,
        "traffic_surge": ranges.surge_minutes,
        "credential_stuffing": ranges.attack_minutes,
        "payload_outlier": ranges.payload_minutes,
    }[kind]
    start = begin + _uniform(rng, (75, 120)) * MINUTE
    end = start + _uniform(rng, minutes_range) * MINUTE
    profiles[0].rate /= float(_cycle(profiles[0], np.array([start]))[0])
    signal, related = _SIGNALS[kind]
    label = Label(kind, tenant, "/target", start, end, signal, related)
    minutes = int((end - begin) / MINUTE) + 35
    return _assemble([_simulate_tenant(rng, tenant, profiles, begin, minutes, ranges, label)], [label])


TENANT_CLASSES = {"low": (0.003, 0.05), "medium": (0.05, 1.0), "high": (1.0, 8.0)}  # requests a second per route


def normal_traffic(index: int, size: str, ranges: Ranges = DEV, hours: int = 24) -> Stream:
    """One tenant for a day with nothing wrong: cycles, bursts, deployments, flaky routes, scans."""
    seed = ranges.seed_base + 50_000 + index * 3 + list(TENANT_CLASSES).index(size)
    rng = np.random.default_rng(seed)
    begin = EPOCH + float(rng.integers(0, 7 * 24 * 60)) * MINUTE
    cycle, phase = str(rng.choice(["flat", "daily", "office"])), float(rng.uniform(0, 24))
    archetypes = ["get", "post", "flaky", "login", "download", "upload", "empty"]
    chosen = rng.choice(archetypes, 4, replace=False)
    profiles = [
        _profile(rng, str(a), f"/{a}", _log_uniform(rng, TENANT_CLASSES[size]), ranges, cycle, phase) for a in chosen
    ]
    part = _simulate_tenant(rng, f"normal-{size}-{index}", profiles, begin, hours * 60, ranges, None, scanner=True)
    return _assemble([part], [])
