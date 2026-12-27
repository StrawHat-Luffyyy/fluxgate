import pytest

from detection import MAX_PER_MINUTE, Detector, RequestAlert
from scoring import parse_event
from tests.conftest import good_message
from windows import COOLDOWN, MIN_BASELINE

START = 1_700_000_040_000  # a whole minute, in ms
HUGE = 500_000_000


def traffic(first, last, per_minute=6, **over):
    return [parse_event(good_message(requestId=f"{m}-{i}", timestamp=START + m * 60_000 + i * 5_000, **over))
            for m in range(first, last) for i in range(per_minute)]


def requests(alerts):
    return [a for a in alerts if isinstance(a, RequestAlert)]


@pytest.fixture
def detector(scorer):
    return Detector(scorer)


def test_ordinary_requests_raise_nothing(detector):
    assert detector.process(traffic(0, 120)) == []


def test_a_body_far_beyond_its_route_and_the_training_data(detector):
    detector.process(traffic(0, 3))
    [alert] = detector.process(traffic(3, 4, 1, responseByteSize=HUGE))
    assert (alert.signal, alert.feature, alert.detector) == ("payload", "responseByteSize", "range_guard")
    assert alert.usual == 3000 and alert.threshold == 100_000


def test_a_large_body_is_ordinary_on_a_route_that_serves_them(detector):
    detector.process(traffic(0, 3, responseByteSize=HUGE))
    assert detector.process(traffic(3, 180, responseByteSize=HUGE * 2)) == []


def test_what_is_usual_does_not_fade_while_nothing_sets_a_record(detector):
    """Bodies below the largest one count too, or an hour later the route has no usual size."""
    detector.process(traffic(0, 1, 1, responseByteSize=2_000_000) + traffic(0, 5, responseByteSize=1_500_000))
    assert detector.process(traffic(5, 200, responseByteSize=1_500_000)) == []


def test_the_first_requests_of_a_route_are_not_judged(detector):
    assert detector.process(traffic(0, 1, 1, responseByteSize=HUGE)) == []


def test_an_outlier_is_not_learned_while_it_lasts_but_is_afterwards(detector):
    detector.process(traffic(0, 3))
    assert len(requests(detector.process(traffic(3, 8, 1, responseByteSize=HUGE)))) == 5
    detector.process(traffic(8, 8 + COOLDOWN + 3))
    assert detector.process(traffic(30, 31, 1, responseByteSize=HUGE)) == []


def test_many_outliers_are_counted_in_a_few_alerts(detector):
    detector.process(traffic(0, 3))
    burst = [parse_event(good_message(requestId=str(i), timestamp=START + 180_000, responseByteSize=HUGE)) for i in range(100)]
    assert len(detector.process(burst)) == MAX_PER_MINUTE
    [later] = detector.process(traffic(4, 5, 1, responseByteSize=HUGE))
    assert later.occurrences == 101 - MAX_PER_MINUTE and detector.suppressed == 100 - MAX_PER_MINUTE


def test_the_forest_decides_below_the_range_guard(scorer):
    size = scorer.guard_limit("responseByteSize") * 0.9
    for verdict, expected in ((-0.1, 1), (0.1, 0)):
        detector = Detector(scorer)
        detector.process(traffic(0, 3))
        detector.scorer = type("Forest", (), {"forest": staticmethod(lambda rows, v=verdict: [v] * len(rows))})
        assert len(detector.process(traffic(3, 4, 1, responseByteSize=size))) == expected


def test_a_quiet_route_that_hangs_is_found_by_the_range_guard(detector):
    detector.process(traffic(0, MIN_BASELINE + 10, 2))
    alerts = requests(detector.process(traffic(25, 30, 2, latencyMs=30_000)))
    assert alerts and {(a.signal, a.detector) for a in alerts} == {("latency", "range_guard")}


def test_one_slow_request_is_not_an_incident(detector):
    detector.process(traffic(0, 30))
    assert detector.process(traffic(30, 31, 1, latencyMs=30_000)) == []


def test_a_failure_on_one_message_does_not_cost_its_neighbours(detector):
    events = traffic(0, 1, 5)
    events[2].features = {"broken": 1.0}
    detector.process(events)
    assert [e.request_id for e, _ in detector.failures] == ["0-2"]
    assert detector.windows.series[("t-1", "/x")].prior == 4


def test_the_result_does_not_depend_on_the_size_of_the_batches(scorer):
    events = traffic(0, 40, 30) + traffic(40, 50, 30, statusCode=500) + traffic(50, 65, 30)
    events[1300].features = {**events[1300].features, "responseByteSize": float(HUGE)}
    results = []
    for size in (1, 7, 1000):
        detector = Detector(scorer)
        found = [a for i in range(0, len(events), size) for a in detector.process(events[i:i + size])]
        results.append([(type(a).__name__, a.signal, getattr(a, "state", ""), getattr(a, "window_end", 0)) for a in found])
    assert results[0] == results[1] == results[2] and len(results[0]) >= 3
