"""Window detectors: error rate, authentication failures, latency and volume, per tenant and route.

Traffic is counted in one-minute buckets of event time. When a minute closes, each signal of each
route is compared with that route's own recent past (median and MAD, "the baseline"). A signal that
stays out of range for a few minutes becomes an episode, which ends after COOLDOWN quiet minutes.

What keeps this correct:

* Event time is when the response was ready. A minute closes once the partition has seen an event
  LATENESS seconds past its end, so the result depends on the messages and not on how fast they are
  read. Replaying the same offsets rebuilds the same state.
* Minutes of a suspected or confirmed episode are not learned, so an incident cannot become its own
  baseline. After MAX_EPISODE the new level is accepted, because the route would otherwise stay
  blind for ever.
* A route is only tracked once an upstream was called for it. Otherwise the prefix is whatever the
  client typed, and a scan would create a route per request.
* Memory is bounded: see MAX_SERIES, MAX_ROUTES_PER_TENANT and the fixed-size rings.

No Kafka or HTTP in here.
"""

from __future__ import annotations

import math
from array import array
from collections import OrderedDict, deque
from dataclasses import dataclass, field
from typing import Iterator, Optional

BUCKET = 60  # seconds
LATENESS = 15.0  # seconds past the end of a minute before it closes
SKEW = 5.0  # an event further in the future than this comes from a wrong clock

BASELINE = 60  # minutes with traffic that make up a baseline
MIN_BASELINE = 15  # below this a route is in its cold start, and no window detector runs
VOLUME_BASELINE = 20  # shorter, to follow a working day that starts within the hour
LEARN_AFTER = 3  # minutes before a normal minute joins the baseline, so a slow start is not learned

MIN_SAMPLES = 20  # requests needed to judge a window
MAX_SPAN = 5  # minutes merged to reach MIN_SAMPLES on a quiet route
COOLDOWN = 10  # quiet minutes that end an episode
HEARTBEAT = 5  # minutes between reports of an episode that goes on
MAX_EPISODE = 120  # minutes after which the new level is the normal one

MAX_SERIES = 10_000  # per partition
MAX_ROUTES_PER_TENANT = 200
FORGET_AFTER = 180  # minutes without traffic. No longer than what a restart can rebuild

SIGNALS = ("error_rate", "auth_failures", "latency", "volume")
# Minutes out of range that open an episode, with at most one good minute between them. Traffic is
# the most erratic by nature.
OPEN_AFTER = {"error_rate": 3, "auth_failures": 3, "latency": 3, "volume": 4}

BINS_PER_E = 20  # latency histogram resolution: about 5%
MAX_IDS = 5  # example requests kept for an episode

PAYLOAD_RATIO = 10.0  # how far above everything usual for its route a body must be
MIN_PRIOR = 5  # requests a route must have had before any body can be called unusual


class Bucket:
    """One route, one minute."""

    __slots__ = ("total", "called", "errors", "refused", "latency", "ids", "slowest", "largest", "over_guard")

    def __init__(self) -> None:
        self.total = self.called = self.errors = self.refused = self.over_guard = 0
        self.latency: dict[int, int] = {}
        self.ids: dict[str, list[str]] = {}
        self.slowest: tuple[float, str] = (0.0, "")
        self.largest = {"requestByteSize": 0.0, "responseByteSize": 0.0}  # leaving out outliers

    def note(self, signal: str, request_id: str) -> None:
        ids = self.ids.setdefault(signal, [])
        if len(ids) < MAX_IDS:
            ids.append(request_id)

    def examples(self, signal: str) -> list[str]:
        if signal == "latency":
            return [self.slowest[1]] if self.slowest[1] else []
        return self.ids.get(signal, [])


_EMPTY = Bucket()


@dataclass
class Reading:
    """One signal in one window, against its baseline."""

    breach: Optional[bool]  # None: too little traffic to tell
    observed: float = 0.0
    baseline: float = 0.0
    threshold: float = 0.0
    samples: int = 0
    statistic: str = ""


@dataclass
class Episode:
    pending: int = 0
    missed: int = 0  # minutes in range while pending
    firing: bool = False
    quiet: int = 0
    saw_traffic: bool = False  # during the quiet minutes: recovered, or merely silent?
    started: int = 0  # first minute out of range
    last_breach: int = 0
    last_report: int = 0
    statistic: str = ""  # the one all its reports are about, or their numbers could not be compared
    peak: float = 0.0
    opened: Optional[Reading] = None  # holds the threshold for opening. The one for closing is lower
    latest: Optional[Reading] = None
    ids: list[str] = field(default_factory=list)


@dataclass
class WindowAlert:
    """An episode opened, still going, or over. Times are seconds since the epoch, in event time."""

    state: str  # "firing" or "resolved"
    tenant_id: str
    route: str
    signal: str
    started_at: float
    window_end: float  # orders the reports of one signal, also after a replay
    ended_at: float  # end of the last minute out of range
    observed: float
    peak: float
    baseline: float
    threshold: float
    samples: int
    statistic: str
    request_ids: list[str]
    resolution: Optional[str] = None  # recovered, no_traffic or new_baseline
    opened: bool = False  # the first report of the episode


class Ring:
    """The last `size` values of one column, without an object per value."""

    __slots__ = ("values", "size", "next")

    def __init__(self, size: int) -> None:
        self.values, self.size, self.next = array("f"), size, 0

    def push(self, value: float) -> None:
        if len(self.values) < self.size:
            self.values.append(value)
        else:
            self.values[self.next] = value
            self.next = (self.next + 1) % self.size


_COLUMNS = ("called", "errors", "refused", "p50", "p90", "slowest", "requestByteSize", "responseByteSize")


class Series:
    """One tenant and route."""

    __slots__ = ("tenant", "route", "last_minute", "prior", "history", "volume", "recent", "waiting", "episodes",
                 "episode_minutes", "usual", "held", "held_at", "sent_minute", "sent", "unsent")

    def __init__(self, tenant: str, route: str, minute: int) -> None:
        self.tenant, self.route = tenant, route
        self.last_minute = minute
        self.prior = 0
        self.history = {name: Ring(BASELINE) for name in _COLUMNS}
        self.volume = Ring(VOLUME_BASELINE)
        self.recent: deque[Bucket] = deque(maxlen=MAX_SPAN)
        self.waiting: deque[Bucket] = deque()
        self.episodes: dict[str, Episode] = {}
        self.episode_minutes: deque[Bucket] = deque(maxlen=BASELINE)
        # Largest body that is usual here, by feature, and the outliers that are not learned yet.
        self.usual = {"requestByteSize": 0.0, "responseByteSize": 0.0}
        self.held: dict[str, float] = {}
        self.held_at = 0
        self.sent_minute = self.sent = self.unsent = 0

    @property
    def busy(self) -> bool:
        return bool(self.episodes)

    def learn(self, bucket: Bucket) -> None:
        self.volume.push(bucket.total)
        if bucket.called == 0:
            return
        h = self.history
        h["called"].push(bucket.called)
        h["errors"].push(bucket.errors)
        h["refused"].push(bucket.refused)
        served = sum(bucket.latency.values())
        # NaN keeps the columns aligned when every request of the minute failed.
        h["p50"].push(quantile(bucket.latency, served, 0.5) if served >= 5 else math.nan)
        h["p90"].push(quantile(bucket.latency, served, 0.9) if served >= 5 else math.nan)
        h["slowest"].push(bucket.slowest[0])
        for name, size in bucket.largest.items():
            h[name].push(size)

    def refresh_usual(self, still_open: list[Bucket]) -> None:
        buckets = (*self.recent, *self.waiting, *still_open)
        for name in self.usual:
            self.usual[name] = max((*self.history[name].values, *(b.largest[name] for b in buckets)))


# --- Statistics ---------------------------------------------------------------------------------


def quantile(histogram: dict[int, int], count: int, q: float) -> float:
    """In log space, interpolated within the bin."""
    target = q * count
    seen = 0
    for key in sorted(histogram):
        n = histogram[key]
        if seen + n >= target:
            return (key + (target - seen) / n) / BINS_PER_E
        seen += n
    return 0.0


def median_mad(values: list[float]) -> tuple[float, float]:
    """The median, and the MAD scaled to match a standard deviation."""
    ordered = sorted(values)
    n = len(ordered)
    middle = (ordered[n // 2] + ordered[(n - 1) // 2]) / 2
    deviations = sorted(abs(v - middle) for v in ordered)
    return middle, 1.4826 * (deviations[n // 2] + deviations[(n - 1) // 2]) / 2


def without_noise(spread: float, noise: float) -> float:
    return math.sqrt(max(0.0, spread * spread - noise * noise))


def surprise(rate: float, expected: float, samples: int) -> float:
    """-ln of a bound on the chance of a share this high by luck (Chernoff). 14 is one in a million."""
    if rate <= expected:
        return 0.0
    result = rate * math.log(rate / expected)
    if rate < 1:
        result += (1 - rate) * math.log((1 - rate) / (1 - expected))
    return samples * result


@dataclass(frozen=True)
class ShareRule:
    """For signals that are a share of requests."""

    column: str
    minimum_rise: float  # above the baseline's upper edge, as a share of requests
    minimum_count: int


SHARE_RULES = {
    "error_rate": ShareRule("errors", 0.10, 5),
    "auth_failures": ShareRule("refused", 0.20, 10),
}
SHARE_FLOOR = 0.02  # an upper edge below this would call two failures in a row an incident
MIN_SURPRISE = 14.0

# Quantile, smallest rise that matters (in log space), and its standard error for n requests as a
# multiple of sigma / sqrt(n), for a log-normal distribution.
LATENCY_QUANTILES = {"p50": (0.5, math.log(1.7), 1.25), "p90": (0.9, math.log(2.2), 1.71)}
MIN_TAIL_SAMPLES = 60  # with fewer, the 90th percentile is whatever the slowest handful did
LATENCY_DEVIATIONS = 5.0
LATENCY_FLOOR = 0.08  # smallest spread assumed, in log space
MIN_LATENCY_RISE_MS = 25.0

VOLUME_RATIO = 3.0
VOLUME_DEVIATIONS = 8.0
MIN_VOLUME = 60  # requests a minute: below this a surge does not matter


def read_share(series: Series, rule: ShareRule, window: list[Bucket], firing: bool) -> Reading:
    called = sum(b.called for b in window)
    failed = sum(getattr(b, rule.column) for b in window)
    past_called, past_failed = series.history["called"].values, series.history[rule.column].values
    counts = [c for c in past_called if c >= 5]
    rates = [f / c for c, f in zip(past_called, past_failed) if c >= 5]
    # The pooled rate covers quiet routes, where most minutes have no failure and the median is 0.
    center = sum(past_failed) / max(1.0, sum(past_called))
    spread = 0.0
    if len(rates) >= MIN_BASELINE:
        middle, spread = median_mad(rates)
        center = max(center, middle)
        # Part of that spread is only the small number of requests in each minute, which the test
        # for luck below accounts for. What remains is how much the route itself varies.
        spread = without_noise(spread, math.sqrt(center * (1 - center) / median_mad(counts)[0]))
    edge = min(0.9, max(SHARE_FLOOR, center + 3 * spread))
    rise = rule.minimum_rise
    threshold = min(0.95, edge + rise)
    if called < (5 if firing else MIN_SAMPLES):
        return Reading(None, baseline=center, threshold=threshold, samples=called)
    rate = failed / called
    if firing:  # easier to stay in than to enter, so an incident at the threshold does not flap
        breach = rate >= edge + rise / 2
    else:
        breach = (
            rate >= threshold
            and failed >= rule.minimum_count
            and surprise(rate, edge, called) >= MIN_SURPRISE
            and sum(1 for b in window if getattr(b, rule.column)) >= min(2, len(window))
        )
    return Reading(breach, rate, center, threshold, called, "share")


def read_latency(series: Series, window: list[Bucket], firing: bool, statistic: str = "") -> Reading:
    """Judged on both quantiles. The numbers are those of `statistic`, or else of the worst one."""
    merged: dict[int, int] = {}
    for bucket in window:
        for key, n in bucket.latency.items():
            merged[key] = merged.get(key, 0) + n
    served = sum(merged.values())
    past = {name: [v for v in series.history[name].values if v == v] for name in LATENCY_QUANTILES}
    if len(past["p50"]) < MIN_BASELINE or served < (5 if firing else MIN_SAMPLES):
        return Reading(None, samples=served)
    typical = median_mad([c for c in series.history["called"].values if c >= 5])[0]
    width = median_mad([high - low for low, high in zip(past["p50"], past["p90"])])[0] / 1.28
    readings: list[tuple[float, Reading]] = []
    for name, (q, minimum, noise) in LATENCY_QUANTILES.items():
        if name == "p90" and served < MIN_TAIL_SAMPLES and name != statistic:
            continue
        value = quantile(merged, served, q)
        middle, spread = median_mad(past[name])
        # As above: remove the sampling noise of the past minutes, add that of this window.
        spread = max(LATENCY_FLOOR, without_noise(spread, noise * width / math.sqrt(typical)))
        spread = math.hypot(spread, noise * width / math.sqrt(served))
        margin = max(minimum, LATENCY_DEVIATIONS * spread)
        if firing:
            margin *= 0.6
        base = math.exp(middle)
        threshold = max(math.exp(middle + margin), base + MIN_LATENCY_RISE_MS)
        observed = math.exp(value)
        excess = value - math.log(threshold)
        breach = excess >= 0 and (name != "p90" or served >= MIN_TAIL_SAMPLES)
        readings.append((excess, Reading(breach, observed, base, threshold, served, name)))
    shown = next((r for _, r in readings if r.statistic == statistic), None) or max(readings, key=lambda r: r[0])[1]
    shown.breach = any(r.breach for _, r in readings)
    return shown


def read_volume(series: Series, bucket: Bucket, firing: bool) -> Reading:
    past = list(series.volume.values)
    if len(past) < MIN_BASELINE:
        return Reading(None, samples=bucket.total)
    middle, spread = median_mad(past)
    margin = VOLUME_DEVIATIONS * max(spread, math.sqrt(middle), 0.1 * middle)
    threshold = max(MIN_VOLUME, VOLUME_RATIO * middle, middle + margin)
    limit = middle + (threshold - middle) / 2 if firing else threshold
    return Reading(bucket.total >= limit, bucket.total, middle, threshold, bucket.total, "requests_per_minute")


# --- State --------------------------------------------------------------------------------------


class PartitionWindows:
    """All windows of one Kafka partition. The gateway keys messages by tenant, so a tenant's
    traffic is in one partition and moves between consumers as a whole."""

    def __init__(self, max_series: int = MAX_SERIES, max_routes: int = MAX_ROUTES_PER_TENANT) -> None:
        self.max_series, self.max_routes = max_series, max_routes
        self.series: OrderedDict[tuple[str, str], Series] = OrderedDict()
        self.routes_of: dict[str, int] = {}
        self.open: dict[int, dict[tuple[str, str], Bucket]] = {}
        self.busy: dict[tuple[str, str], Series] = {}
        self.closed: Optional[int] = None  # last minute closed
        self.next_close = -math.inf  # event time at which the oldest open minute closes
        self.late = self.skewed = self.evicted = self.refused = 0

    def add(self, event, now: float = math.inf) -> tuple[Optional[Series], Optional[Bucket], list[WindowAlert]]:
        """Counts one request. Closing a minute first may produce alerts."""
        at = event.at
        if at > now + SKEW:
            self.skewed += 1
            return None, None, []
        alerts = self.advance(at) if at >= self.next_close else []
        minute = int(at // BUCKET)
        if self.closed is None:
            self.closed = minute - 1
            self._schedule()
        elif minute <= self.closed:
            self.late += 1
            return self.series.get((event.tenant_id, event.route)), None, alerts

        key = (event.tenant_id, event.route)
        buckets = self.open.get(minute)
        if buckets is None:
            buckets = self.open[minute] = {}
        bucket = buckets.get(key)
        if bucket is None:
            series = self.series.get(key)
            if series is None:
                if not event.upstream_called or (series := self._create(key, minute)) is None:
                    return None, None, alerts
            else:
                self.series.move_to_end(key)
            bucket = buckets[key] = Bucket()
        else:
            series = self.series[key]

        bucket.total += 1
        if len(bucket.ids) == 0 or event.rate_limited:
            bucket.note("volume", event.request_id)
        if event.upstream_called:
            bucket.called += 1
            status = event.status
            if status >= 500:
                bucket.errors += 1
                bucket.note("error_rate", event.request_id)
            else:
                # Failures have their own signal: a timeout would otherwise count twice.
                slot = int(math.log(event.latency if event.latency > 1 else 1) * BINS_PER_E)
                bucket.latency[slot] = bucket.latency.get(slot, 0) + 1
                if event.latency > bucket.slowest[0]:
                    bucket.slowest = (event.latency, event.request_id)
                if status == 401 or status == 403:
                    bucket.refused += 1
                    bucket.note("auth_failures", event.request_id)
        return series, bucket, alerts

    def _create(self, key: tuple[str, str], minute: int) -> Optional[Series]:
        tenant = key[0]
        if self.routes_of.get(tenant, 0) >= self.max_routes:
            self.refused += 1  # one tenant must not push out the others
            return None
        if len(self.series) >= self.max_series:
            oldest = next((k for k, s in self.series.items() if not s.busy), None)
            if oldest is None:
                self.refused += 1
                return None
            self._forget(oldest)
            self.evicted += 1
        self.routes_of[tenant] = self.routes_of.get(tenant, 0) + 1
        series = self.series[key] = Series(*key, minute)
        return series

    def _forget(self, key: tuple[str, str]) -> None:
        del self.series[key]
        self.busy.pop(key, None)
        for buckets in self.open.values():
            buckets.pop(key, None)
        tenant = key[0]
        if self.routes_of[tenant] == 1:
            del self.routes_of[tenant]
        else:
            self.routes_of[tenant] -= 1

    def _schedule(self) -> None:
        self.next_close = (self.closed + 2) * BUCKET + LATENESS

    def advance(self, to: float) -> list[WindowAlert]:
        """Closes every minute that ended LATENESS before `to`. Also called with the clock when a
        partition is silent, because its last minutes would otherwise never close."""
        if self.closed is None or to < self.next_close:
            return []
        last = int((to - LATENESS) // BUCKET) - 1
        alerts: list[WindowAlert] = []
        while self.closed < last:
            # After a long gap, only minutes that hold traffic or an open episode are worth a visit.
            if not self.busy and not self.open:
                self.closed = last
                break
            minute = self.closed + 1
            if not self.busy:
                minute = min(min(self.open), last + 1)
                if minute > last:
                    self.closed = last
                    break
            alerts.extend(self._close(minute))
            self.closed = minute
        self._expire(last)
        self._schedule()
        return alerts

    def _expire(self, minute: int) -> None:
        while self.series:
            key, series = next(iter(self.series.items()))
            if series.busy or minute - series.last_minute <= FORGET_AFTER:
                return
            self._forget(key)

    def _close(self, minute: int) -> Iterator[WindowAlert]:
        buckets = self.open.pop(minute, {})
        for key, bucket in buckets.items():
            yield from self._evaluate(self.series[key], bucket, minute)
        for key, series in list(self.busy.items()):
            if key not in buckets:
                yield from self._evaluate(series, _EMPTY, minute)

    def _evaluate(self, series: Series, bucket: Bucket, minute: int) -> Iterator[WindowAlert]:
        # Minutes without traffic since the last visit: nothing to judge, but zero is a volume.
        gap = minute - series.last_minute - 1
        if gap > 0 and not series.busy:
            for _ in range(min(gap, MAX_SPAN)):
                series.recent.append(_EMPTY)
            for _ in range(min(gap, VOLUME_BASELINE)):
                series.waiting.append(_EMPTY)
        series.last_minute = minute
        if series.held and minute - series.held_at > COOLDOWN:
            # Once an outlier is over, it is part of what this route does.
            if bucket is _EMPTY:
                bucket = Bucket()
            for name, size in series.held.items():
                bucket.largest[name] = max(bucket.largest[name], size)
            series.held = {}
        series.recent.append(bucket)

        if len(series.history["called"].values) >= MIN_BASELINE or series.busy:
            yield from self._judge(series, bucket, minute)

        if any(e.firing for e in series.episodes.values()):
            series.waiting.clear()
            series.episode_minutes.append(bucket)
        else:
            series.episode_minutes.clear()
            series.waiting.append(bucket)
            if not series.busy:
                while len(series.waiting) > LEARN_AFTER:
                    series.learn(series.waiting.popleft())
        key = (series.tenant, series.route)
        series.refresh_usual([buckets[key] for buckets in self.open.values() if key in buckets])

    def _judge(self, series: Series, bucket: Bucket, minute: int) -> Iterator[WindowAlert]:
        window: list[Bucket] = []
        called = 0
        for past in reversed(series.recent):
            window.append(past)
            called += past.called
            if called >= MIN_SAMPLES:
                break
        accepted = False
        for signal in SIGNALS:
            episode = series.episodes.get(signal)
            firing = episode is not None and episode.firing
            if signal == "volume":
                reading = read_volume(series, bucket, firing)
            elif bucket.called == 0:  # the older minutes of the window have been judged already
                reading = Reading(None)
            elif signal == "latency":
                reading = read_latency(series, window, firing, episode.statistic if episode else "")
            else:
                reading = read_share(series, SHARE_RULES[signal], window, firing)
            if reading.breach:
                if episode is None:
                    first = minute - (len(window) - 1 if signal != "volume" else 0)
                    episode = series.episodes[signal] = Episode(started=first, statistic=reading.statistic)
                alert = self._breach(series, signal, episode, reading, bucket, minute)
                if alert and alert.resolution:
                    accepted = True
            else:
                alert = self._quiet(series, signal, episode, reading, minute) if episode else None
            if alert:
                yield alert
        if accepted:
            # Start again from what has been normal for the last hour.
            series.history = {name: Ring(BASELINE) for name in _COLUMNS}
            series.volume = Ring(VOLUME_BASELINE)
            for past in series.episode_minutes:
                series.learn(past)
        key = (series.tenant, series.route)
        if series.busy:
            self.busy[key] = series
        else:
            self.busy.pop(key, None)

    def _breach(self, series, signal, episode: Episode, reading, bucket, minute) -> Optional[WindowAlert]:
        episode.quiet, episode.saw_traffic = 0, False
        episode.last_breach, episode.latest = minute, reading
        episode.peak = max(episode.peak, reading.observed)
        for request_id in bucket.examples(signal):
            if len(episode.ids) < MAX_IDS and request_id not in episode.ids:
                episode.ids.append(request_id)
        if not episode.firing:
            episode.pending += 1
            if episode.pending < OPEN_AFTER[signal]:
                return None
            episode.firing, episode.last_report, episode.opened = True, minute, reading
            alert = self._report(series, signal, episode, "firing", minute)
            alert.opened = True
            return alert
        if minute - episode.started >= MAX_EPISODE:
            del series.episodes[signal]
            return self._report(series, signal, episode, "resolved", minute, "new_baseline")
        if minute - episode.last_report >= HEARTBEAT:
            episode.last_report = minute
            return self._report(series, signal, episode, "firing", minute)
        return None

    def _quiet(self, series, signal, episode: Episode, reading, minute) -> Optional[WindowAlert]:
        if not episode.firing:
            episode.missed += reading.breach is not None
            # One good minute does not clear a suspicion, and minutes without traffic say nothing.
            if episode.missed > 1 or minute - episode.last_breach >= COOLDOWN:
                del series.episodes[signal]
            return None
        episode.quiet += 1
        if reading.breach is False and reading.samples > 0:
            episode.saw_traffic = True
        if episode.quiet < COOLDOWN:
            return None
        del series.episodes[signal]
        if reading.breach is not None:
            episode.latest = reading
        return self._report(series, signal, episode, "resolved", minute,
                            "recovered" if episode.saw_traffic else "no_traffic")

    @staticmethod
    def _report(series, signal, episode: Episode, state, minute, resolution=None) -> WindowAlert:
        reading, opened = episode.latest, episode.opened
        return WindowAlert(
            state=state,
            tenant_id=series.tenant,
            route=series.route,
            signal=signal,
            started_at=float(episode.started * BUCKET),
            window_end=float((minute + 1) * BUCKET),
            ended_at=float((episode.last_breach + 1) * BUCKET),
            observed=reading.observed,
            peak=episode.peak,
            baseline=opened.baseline,
            threshold=opened.threshold,
            samples=reading.samples,
            statistic=episode.statistic,
            request_ids=list(episode.ids),
            resolution=resolution,
        )

    def report_again(self) -> None:
        """After a replay: the next minute reports every episode still open, whatever its last
        heartbeat, so the gateway hears of it even if it has given up on the incident."""
        for series in self.busy.values():
            for episode in series.episodes.values():
                episode.last_report = -HEARTBEAT

    def firing(self) -> dict[str, int]:
        counts = dict.fromkeys(SIGNALS, 0)
        for series in self.busy.values():
            for signal, episode in series.episodes.items():
                counts[signal] += episode.firing
        return counts
