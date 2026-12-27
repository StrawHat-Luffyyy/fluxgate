import json

import pytest

import consumer
from alerts import PermanentAlertError, TransientAlertError
from consumer import DeadLetterQueue, Processor
from health import HealthState
from tests.conftest import good_message

START = 1_700_000_040_000
HUGE = 500_000_000


class FakeMsg:
    def __init__(self, value, offset=0, headers=None, partition=0, error=None):
        self._v, self._h, self._o, self._p, self._e = value, headers, offset, partition, error

    def value(self): return self._v
    def key(self): return b"k"
    def headers(self): return self._h
    def topic(self): return "logs"
    def partition(self): return self._p
    def offset(self): return self._o
    def error(self): return self._e


class FakeProducer:
    def __init__(self, fail=False, remaining=0):
        self.records, self.fail, self.remaining, self.flushes = [], fail, remaining, 0

    def produce(self, topic, value=None, key=None, headers=None, on_delivery=None):
        self.records.append((topic, value, key, dict(headers)))
        on_delivery("boom" if self.fail else None, None)

    def flush(self, timeout=None):
        self.flushes += 1
        return self.remaining


class FakeAlerts:
    """Raises the given errors first, one for each call, and then accepts."""

    def __init__(self, *errors):
        self.errors, self.sent = list(errors), []

    def send(self, payload, request_id, trace=None):
        if self.errors:
            raise self.errors.pop(0)
        json.dumps(payload, allow_nan=False)
        self.sent.append((payload, request_id, trace))


def make(scorer, alerts=None, producer=None, **kw):
    producer = producer or FakeProducer()
    return Processor(scorer, alerts or FakeAlerts(), DeadLetterQueue(producer, "dlq"), HealthState("vtest"), **kw)


def enc(minute=0, second=0, **over):
    return json.dumps(good_message(**{"timestamp": START + minute * 60_000 + second * 1000, **over})).encode()


def ordinary(first, last, per_minute=30, start=0, **over):
    values = [enc(m, i * 60 / per_minute, requestId=f"{m}-{i}", **over) for m in range(first, last) for i in range(per_minute)]
    return [FakeMsg(value, start + i) for i, value in enumerate(values)]


def outlier(offset, minute=1, **over):
    return FakeMsg(enc(minute, 59, requestId="big", responseByteSize=HUGE, **over), offset)


def test_ordinary_traffic_is_counted_and_nothing_is_sent(scorer):
    p = make(scorer)
    part = p.partition()
    p.process(part, ordinary(0, 2))
    assert p.deliver(part) and part.position == 60 and p.alerts.sent == [] and p.health.processed == 60


def test_an_outlier_is_sent_with_the_trace_of_its_request(scorer):
    p = make(scorer)
    part = p.partition()
    tp = "00-" + "a" * 32 + "-" + "b" * 16 + "-01"
    big = outlier(60)
    big._h = [("traceparent", tp.encode())]
    p.process(part, ordinary(0, 2) + [big])
    assert p.deliver(part)
    [(payload, request_id, trace)] = p.alerts.sent
    assert payload["topFeature"] == "responseByteSize" and set(payload["attribution"]) == set(payload["features"])
    assert request_id == "big" and trace.traceparent == tp and p.health.anomalies == 1


BAD = [b"not json", b"\xff\xfe", b"[]", None, b'{"requestId": "x"}', b"[" * 100_000,
       enc(latencyMs=10).replace(b'"latencyMs": 10', b'"latencyMs": 1' + b"0" * 400)]


def test_poison_messages_go_to_the_dlq_together_and_their_neighbours_are_processed(scorer):
    p = make(scorer)
    part = p.partition()
    messages = ordinary(0, 2)
    for i, raw in enumerate(BAD):
        messages.insert(5 * i + 1, FakeMsg(raw))
    messages = [FakeMsg(m.value(), offset) for offset, m in enumerate(messages)] + [outlier(60 + len(BAD))]
    p.process(part, messages)
    assert p.deliver(part)
    producer = p.dlq.producer
    assert [record[1] for record in producer.records] == BAD and producer.flushes == 1
    assert all(record[0] == "dlq" and record[3]["x-dlq-error"] for record in producer.records)
    assert producer.records[0][3]["x-dlq-source"] == b"logs[0]@1"
    assert p.health.dlq == len(BAD) and p.health.processed == 61 and len(p.alerts.sent) == 1
    assert part.position == 61 + len(BAD)


def test_a_message_that_breaks_the_detector_goes_to_the_dlq_alone(scorer, monkeypatch):
    p = make(scorer)
    part = p.partition()
    count = part.detector._count
    monkeypatch.setattr(part.detector, "_count",
                        lambda e, *a: 1 / 0 if e.request_id == "0-3" else count(e, *a))
    p.process(part, ordinary(0, 1) + [outlier(30)])
    assert p.deliver(part)
    assert [r[3]["x-dlq-error"] for r in p.dlq.producer.records] == [b"unexpected error: ZeroDivisionError: division by zero"]
    assert len(p.alerts.sent) == 1


def test_a_rejected_alert_goes_to_the_dlq_and_the_next_is_sent(scorer):
    p = make(scorer, FakeAlerts(PermanentAlertError("400")))
    part = p.partition()
    p.process(part, ordinary(0, 2) + [outlier(60), outlier(61, 2)])
    assert p.deliver(part)
    [(_, value, _, headers)] = p.dlq.producer.records
    assert json.loads(value)["requestId"] == "big" and headers["x-dlq-error"].startswith(b"alert rejected")
    assert len(p.alerts.sent) == 1 and p.health.alert_failures == 1


def test_a_rejected_window_alert_goes_to_the_dlq_as_itself(scorer):
    p = make(scorer, FakeAlerts(PermanentAlertError("404")))
    part = p.partition()
    p.process(part, ordinary(0, 60) + ordinary(60, 65, start=1800, statusCode=500))
    assert p.deliver(part)
    assert json.loads(p.dlq.producer.records[0][1])["window"]["state"] == "firing"


def test_a_gateway_that_is_down_keeps_the_alert_and_does_not_count_twice(scorer):
    p = make(scorer, FakeAlerts(TransientAlertError("503"), TransientAlertError("503")))
    p.health.update(started=True, kafka_connected=True)
    part = p.partition()
    p.process(part, ordinary(0, 2) + [outlier(60), outlier(61, 2)])
    assert not p.deliver(part) and not p.deliver(part)
    code, body = p.health.snapshot()
    assert code == 200 and body["status"] == "degraded" and body["alertFailures"] == 2 and part.undelivered
    assert p.deliver(part) and len(p.alerts.sent) == 2
    assert p.health.snapshot()[1]["status"] == "ok" and p.health.processed == 62


@pytest.mark.parametrize("producer", [FakeProducer(fail=True), FakeProducer(remaining=1)])
def test_a_dlq_that_does_not_acknowledge_holds_the_partition(scorer, producer):
    p = make(scorer, producer=producer)
    part = p.partition()
    p.process(part, [FakeMsg(b"garbage")])
    assert not p.deliver(part) and part.undelivered and p.health.dlq == 0


def test_delivery_gives_way_to_polling_after_a_while(scorer, monkeypatch):
    monkeypatch.setattr(consumer, "DELIVERY_SECONDS", -1)
    p = make(scorer)
    part = p.partition()
    p.process(part, ordinary(0, 2) + [outlier(60)])
    assert not p.deliver(part) and part.retry_at == 0 and part.undelivered


def test_a_replay_rebuilds_the_windows_without_alerting(scorer):
    """The consumer is killed in the middle of an incident, and another one carries on."""
    before = ordinary(0, 60) + ordinary(60, 66, start=1800, statusCode=500)
    after = ordinary(66, 72, start=1980, statusCode=500) + ordinary(72, 90, start=2160)

    def states(processor):
        return [s[0]["window"]["state"] for s in processor.alerts.sent]

    first = make(scorer)
    part = first.partition()
    first.process(part, before)
    assert first.deliver(part) and states(first) == ["firing"]

    second = make(scorer)
    part = second.partition(replay_until=len(before))
    bad = FakeMsg(b"garbage", 0)
    second.process(part, [bad] + before[1:1000])
    second.process(part, before[1000:] + after[:5])
    assert second.deliver(part) and second.alerts.sent == [] and second.dlq.producer.records == []
    assert second.health.processed == 5 and second.metrics.get("messages_total", outcome="replayed") == len(before)
    second.process(part, after[5:])
    assert second.deliver(part)
    assert states(second)[0] == "firing" and states(second)[-1] == "resolved"
    # At the first minute that closes, not at the next heartbeat: the gateway may have given up.
    assert second.alerts.sent[0][0]["window"]["windowEnd"] == "2023-11-14T23:20:00.000Z"
    starts = {s[0]["window"]["startedAt"] for p in (first, second) for s in p.alerts.sent}
    assert len(starts) == 1
    assert second.metrics.get("detections_total", detector="window", signal="error_rate") == 0


def test_a_silent_partition_ends_its_incident_by_the_clock(scorer):
    p = make(scorer)
    part = p.partition()
    p.process(part, ordinary(0, 60) + ordinary(60, 65, start=1800, statusCode=500))
    p.close_by_clock(part, START / 1000 + 80 * 60)
    assert p.deliver(part)
    assert [(s[0]["window"]["state"], s[0]["window"].get("resolution")) for s in p.alerts.sent] == [
        ("firing", None), ("resolved", "no_traffic")]
