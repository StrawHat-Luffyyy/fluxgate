"""The window detectors, fed with a route that behaves and then does not. Times are minutes."""

import math
import random

import pytest

import windows as w
from scoring import TrafficEvent
from windows import PartitionWindows

T0 = 29_000_000  # a minute, as minutes since the epoch
FEATURES = {"requestByteSize": 0.0, "responseByteSize": 3000.0, "latencyMs": 50.0}


def event(minute, second=30.0, status=200, latency=50.0, route="/a", tenant="t", rid="r", called=True, limited=False):
    return TrafficEvent(rid, tenant, limited, FEATURES if called else None, called, route, status, latency,
                        (T0 + minute) * 60 + second)


def minutes(first, last, n=60, bad=0.0, status=503, seed=0, latency=50.0, **over):
    """`n` requests in each minute from first up to last, a share of them with `status`."""
    rng = random.Random(seed)
    for minute in range(first, last):
        for i in range(n):
            failed = i < round(n * bad)
            yield event(minute, 60 * i / n, status if failed else 200, latency * math.exp(rng.gauss(0, 0.2)),
                        rid=f"{minute}-{i}", **over)


def feed(windows, events):
    return [alert for e in events for alert in windows.add(e)[2]]


def run(*parts, until=None):
    windows = PartitionWindows()
    alerts = [a for part in parts for a in feed(windows, part)]
    if until is not None:
        alerts += windows.advance((T0 + until) * 60)
    return windows, alerts


def brief(alerts):
    return [(a.signal, a.state) for a in alerts if a.opened or a.state == "resolved"]


def test_an_error_spike_opens_and_ends():
    _, alerts = run(minutes(0, 60), minutes(60, 75, bad=0.5), minutes(75, 95))
    assert brief(alerts) == [("error_rate", "firing"), ("error_rate", "resolved")]
    first, last = alerts[0], alerts[-1]
    assert first.started_at == (T0 + 60) * 60 and first.window_end == (T0 + 60 + w.OPEN_AFTER["error_rate"]) * 60
    assert first.observed == 0.5 and first.baseline == 0 and first.request_ids == [f"60-{i}" for i in range(5)]
    assert last.ended_at == (T0 + 75) * 60 and last.resolution == "recovered"


@pytest.mark.parametrize("bad, signal", [
    (dict(status=401, bad=0.8), "auth_failures"),
    (dict(latency=400.0), "latency"),
    (dict(n=600), "volume"),
])
def test_other_signals(bad, signal):
    _, alerts = run(minutes(0, 60), minutes(60, 70, **bad))
    assert brief(alerts) == [(signal, "firing")]


def test_rate_limited_requests_count_as_volume():
    limited = (event(m, 60 * i / 600, 429, 1, rid=f"x{i}", called=False, limited=True) for m in range(60, 70) for i in range(600))
    _, alerts = run(minutes(0, 60), limited)
    assert ("volume", "firing") in brief(alerts)


def test_a_new_route_is_silent_until_it_has_a_baseline():
    _, alerts = run(minutes(0, w.MIN_BASELINE - 1, bad=0.9))
    assert alerts == []


def test_a_route_that_always_fails_a_little_is_not_an_incident():
    _, alerts = run(minutes(0, 200, bad=0.05))
    assert alerts == []


def test_one_bad_minute_is_not_an_incident_and_one_good_minute_does_not_hide_one():
    assert run(minutes(0, 60), minutes(60, 61, bad=0.9), minutes(61, 90))[1] == []
    _, alerts = run(minutes(0, 60), minutes(60, 62, bad=0.9), minutes(62, 63), minutes(63, 66, bad=0.9))
    assert brief(alerts) == [("error_rate", "firing")]


def test_an_incident_does_not_become_its_own_baseline():
    windows, alerts = run(minutes(0, 60), minutes(60, 150, bad=0.5), minutes(150, 170))
    assert sum(windows.series[("t", "/a")].history["errors"].values) == 0, "nor the minutes before it was confirmed"
    assert brief(alerts) == [("error_rate", "firing"), ("error_rate", "resolved")]
    assert {a.baseline for a in alerts} == {0}


def test_a_lasting_change_is_accepted_and_then_is_the_baseline():
    end = 60 + w.MAX_EPISODE + 60
    _, alerts = run(minutes(0, 60), minutes(60, end, bad=0.5))
    assert brief(alerts) == [("error_rate", "firing"), ("error_rate", "resolved")]
    assert alerts[-1].resolution == "new_baseline"


def test_reports_while_it_goes_on_carry_the_same_statistic_and_opening_threshold():
    _, alerts = run(minutes(0, 60, n=200), minutes(60, 90, n=200, latency=300.0))
    assert len(alerts) > 3
    assert len({(a.statistic, a.baseline, a.threshold, a.started_at) for a in alerts}) == 1
    ends = [a.window_end for a in alerts]
    assert ends == sorted(set(ends)) and max(b - a for a, b in zip(ends, ends[1:])) <= w.HEARTBEAT * 60


def test_an_incident_ends_by_the_clock_when_traffic_stops():
    windows, alerts = run(minutes(0, 60), minutes(60, 65, bad=0.5))
    assert brief(alerts) == [("error_rate", "firing")]
    ended = windows.advance((T0 + 65 + w.COOLDOWN + 1) * 60)
    assert [(a.state, a.resolution, a.ended_at) for a in ended] == [("resolved", "no_traffic", (T0 + 65) * 60)]
    assert windows.advance((T0 + 500) * 60) == [] and windows.busy == {}


def test_an_event_within_the_lateness_counts_and_a_later_one_does_not():
    windows, _ = run(minutes(0, 3))
    windows.add(event(3, w.LATENESS - 1))
    assert windows.add(event(2, 59))[1] is not None and windows.late == 0
    windows.add(event(3, w.LATENESS))
    assert windows.add(event(2, 59))[1] is None and windows.late == 1


def test_an_event_from_the_future_cannot_close_minutes():
    windows, _ = run(minutes(0, 3))
    closed = windows.closed
    assert windows.add(event(500), now=(T0 + 3) * 60) == (None, None, [])
    assert windows.closed == closed and windows.skewed == 1


def test_only_routes_that_exist_are_tracked():
    scan = (event(0, i / 100, 404, 1, route=f"/scan{i}", called=False) for i in range(5000))
    windows, _ = run(scan)
    assert not windows.series and not any(windows.open.values())


def test_memory_is_bounded_and_one_tenant_cannot_push_out_another():
    windows = PartitionWindows(max_series=50, max_routes=10)
    feed(windows, [event(0, route="/quiet", tenant="victim")])
    feed(windows, [event(0, route=f"/{i}", tenant="greedy") for i in range(1000)])
    assert len(windows.series) == 11 and windows.refused == 990 and ("victim", "/quiet") in windows.series
    feed(windows, [event(1, tenant=f"t{i}") for i in range(1000)])
    assert len(windows.series) == 50 and windows.evicted > 0
    assert sum(windows.routes_of.values()) == 50


def test_a_route_with_an_open_incident_is_not_evicted():
    windows = PartitionWindows(max_series=3)
    feed(windows, minutes(0, 60))
    assert brief(feed(windows, minutes(60, 65, bad=0.5))) == [("error_rate", "firing")]
    feed(windows, [event(65, tenant=f"t{i}") for i in range(20)])
    assert ("t", "/a") in windows.series


def test_a_route_without_traffic_is_forgotten():
    windows, _ = run(minutes(0, 5))
    feed(windows, [event(5 + w.FORGET_AFTER + 5, tenant="other")])
    windows.advance((T0 + 5 + w.FORGET_AFTER + 10) * 60)
    assert list(windows.series) == [("other", "/a")] and windows.routes_of == {"other": 1}


def test_a_replay_finds_the_same_episode_and_reports_it_again():
    traffic = [*minutes(0, 90), *minutes(90, 100, bad=0.5, seed=1)]
    first, alerts = run(traffic)
    opened = next(a for a in alerts if a.opened)

    again = PartitionWindows()
    feed(again, traffic)  # muted by the consumer
    again.report_again()
    more = list(minutes(100, 102, bad=0.5, seed=2))
    reports = feed(again, more)
    assert [(a.started_at, a.state, a.opened) for a in reports] == [(opened.started_at, "firing", False)]
    assert first.firing() == again.firing()


def test_one_bad_minute_on_a_quiet_route_does_not_count_again_in_the_silence_after_it():
    windows, _ = run(minutes(0, 60, n=25))
    assert feed(windows, minutes(60, 61, n=25, latency=900.0)) == []
    assert windows.advance((T0 + 61 + w.COOLDOWN + 2) * 60) == []
    assert windows.busy == {}, "a suspicion that nothing confirms must not be kept for ever"
