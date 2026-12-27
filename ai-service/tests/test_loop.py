"""The poll loop against a consumer that keeps a log per partition, as Kafka does."""

import json
import logging
import threading

import pytest
from confluent_kafka import KafkaError, KafkaException, TopicPartition

import consumer as module
from alerts import TransientAlertError
from consumer import Worker
from jsonlog import JsonFormatter
from tests.test_consumer import FakeAlerts, FakeMsg, FakeProducer, make, ordinary, outlier


class Err:
    def __init__(self, code, fatal=False):
        self._c, self._f = code, fatal

    def code(self): return self._c
    def fatal(self): return self._f
    def __str__(self): return "err"


class FakeKafka:
    """One topic. Reading goes on from `positions`; `script` is what else happens, by round."""

    def __init__(self, logs, committed=None, script=None, rounds=20):
        self.logs = {p: [FakeMsg(m.value(), i, m.headers(), p) for i, m in enumerate(log)] for p, log in logs.items()}
        self.committed_offsets = dict(committed or {})
        self.script, self.rounds, self.round = script or {}, rounds, 0
        self.positions, self.paused, self.commits, self.asked = {}, set(), [], []
        self.commit_error = None
        self.times_known = True
        self.reachable = True

    def start(self, worker):
        self.worker = worker
        worker.on_assign(self, [TopicPartition("logs", p) for p in self.logs])

    def committed(self, tps, timeout):
        return [TopicPartition(t.topic, t.partition, self.committed_offsets.get(t.partition, -1001)) for t in tps]

    def times_of(self, positions):
        times = {t.partition: json.loads(self.logs[t.partition][t.offset].value())["timestamp"] / 1000 for t in positions}
        return times if self.times_known else {}

    def offsets_for_times(self, tps, timeout):
        self.asked += [(t.partition, t.offset) for t in tps]
        result = []
        for t in tps:
            found = [m.offset() for m in self.logs[t.partition]
                     if m.value().startswith(b"{") and json.loads(m.value())["timestamp"] >= t.offset]
            result.append(TopicPartition(t.topic, t.partition, found[0] if found else -1))
        return result

    def assign(self, tps):
        self.positions = {t.partition: max(0, t.offset) for t in tps}

    def consume(self, count, timeout):
        self.round += 1
        if self.round > self.rounds:
            self.worker.stop.set()
            return []
        extra = self.script.get(self.round)
        result = list(extra() or []) if extra else []
        for p, position in self.positions.items():
            if p not in self.paused:
                batch = self.logs[p][position:position + count]
                self.positions[p] += len(batch)
                result += batch
        return result

    def list_topics(self, topic, timeout):
        if not self.reachable:
            raise KafkaException(KafkaError(KafkaError._TRANSPORT))

    def pause(self, tps): self.paused |= {t.partition for t in tps}
    def resume(self, tps): self.paused -= {t.partition for t in tps}

    def get_watermark_offsets(self, tp, timeout=None, cached=False):
        return 0, len(self.logs[tp.partition])

    def commit(self, offsets, asynchronous):
        assert asynchronous is False
        if self.commit_error:
            raise KafkaException(self.commit_error)
        self.commits.append({t.partition: t.offset for t in offsets})
        self.committed_offsets.update({t.partition: t.offset for t in offsets})


@pytest.fixture(autouse=True)
def no_waiting(monkeypatch):
    monkeypatch.setattr(module, "RETRY_PAUSE_SECONDS", 0)


def run(scorer, kafka, alerts=None, producer=None, **kw):
    processor = make(scorer, alerts, producer)
    worker = Worker(kafka, processor, "logs", threading.Event(), kafka.times_of, **kw)
    kafka.start(worker)
    code = worker.run()
    return code, processor, worker


def test_batches_are_committed_as_they_are_done(scorer):
    kafka = FakeKafka({0: ordinary(0, 50)})
    code, p, _ = run(scorer, kafka)
    assert code == 0 and [c[0] for c in kafka.commits] == [1000, 1500]
    assert p.metrics.get("lag", partition="0") == 0 and p.metrics.get("batch_seconds_count") == 2


def test_nothing_is_committed_or_read_past_an_undelivered_alert(scorer):
    log = ordinary(0, 2) + [outlier(60)]
    seen = []
    kafka = FakeKafka({0: log, 1: ordinary(0, 2)})
    kafka.script = {n: (lambda: seen.append((set(kafka.paused), dict(kafka.committed_offsets))) or []) for n in (2, 3)}
    # A message that was already on its way when the partition was paused.
    late = FakeMsg(ordinary(3, 4)[0].value(), 61)
    kafka.script[4] = lambda: [late]
    code, p, _ = run(scorer, kafka, FakeAlerts(*[TransientAlertError("503")] * 4))
    assert code == 0
    for paused, committed in seen:
        assert paused == {0} and committed == {1: 60}, "the other partition goes on"
    assert kafka.paused == set() and kafka.committed_offsets[0] == 62
    assert len(p.alerts.sent) == 1 and p.health.processed == 122


def test_a_gateway_that_is_down_is_not_asked_again_at_once(scorer, monkeypatch):
    monkeypatch.setattr(module, "RETRY_PAUSE_SECONDS", 1000)
    alerts = FakeAlerts(*[TransientAlertError("503")] * 100)
    kafka = FakeKafka({0: ordinary(0, 2) + [outlier(60)]})
    run(scorer, kafka, alerts)
    assert len(alerts.errors) == 99 and kafka.commits == []


def test_one_partition_whose_alert_fails_is_reported_until_it_is_delivered(scorer):
    class OnlyTheOther(FakeAlerts):
        def send(self, payload, request_id, trace):
            if payload["requestId"] == "stuck" and kafka.round < 8:
                raise TransientAlertError("500")
            super().send(payload, request_id, trace)

    stuck = outlier(60)
    body = json.loads(stuck.value())
    stuck = FakeMsg(json.dumps({**body, "requestId": "stuck"}).encode(), 60)
    seen = {}
    kafka = FakeKafka({0: ordinary(0, 2) + [stuck], 1: ordinary(0, 2) + [outlier(60)]}, rounds=12)
    note = lambda: seen.update({kafka.round: kafka.worker.health.snapshot()[1]["status"]})  # noqa: E731
    kafka.script = {n: note for n in range(2, 12)}
    _, p, _ = run(scorer, kafka, OnlyTheOther())
    assert len(p.alerts.sent) == 2, "the other partition's alert went out meanwhile"
    assert [seen[n] for n in range(2, 8)] == ["degraded"] * 6 and seen[11] == "ok"


def test_a_dlq_outage_holds_the_partition_until_it_is_over(scorer):
    producer = FakeProducer(fail=True)
    kafka = FakeKafka({0: [FakeMsg(b"garbage")]})
    kafka.script = {4: lambda: setattr(producer, "fail", False)}
    run(scorer, kafka, producer=producer)
    assert kafka.commits == [{0: 1}]


def test_a_new_consumer_replays_the_time_before_the_commit(scorer):
    kafka = FakeKafka({0: ordinary(0, 300, 2)}, {0: 480})
    _, p, _ = run(scorer, kafka, replay_minutes=60)
    last = 1_700_000_040 + 239 * 60 + 30
    assert kafka.asked == [(0, (last - 3600) * 1000)]
    assert p.metrics.get("messages_total", outcome="replayed") == 121 and p.health.processed == 120
    assert kafka.commits == [{0: 600}], "a replay commits nothing"


@pytest.mark.parametrize("committed, minutes, known", [(480, 60, False), (480, 0, True), (600, 0, True), (0, 60, True)])
def test_without_a_time_or_a_replay_it_carries_on_from_the_commit(scorer, committed, minutes, known):
    kafka = FakeKafka({0: ordinary(0, 300, 2)}, {0: committed})
    kafka.times_known = known
    _, p, _ = run(scorer, kafka, replay_minutes=minutes)
    assert p.metrics.get("messages_total", outcome="replayed") == 0
    assert p.health.processed == 600 - committed


def test_a_replay_is_limited(scorer, monkeypatch):
    monkeypatch.setattr(module, "MAX_REPLAY_MESSAGES", 50)
    kafka = FakeKafka({0: ordinary(0, 300, 2)}, {0: 480})
    _, p, _ = run(scorer, kafka)
    assert p.metrics.get("messages_total", outcome="replayed") == 50


def test_a_crash_before_the_commit_repeats_the_alerts_and_nothing_else(scorer):
    log = ordinary(0, 60) + ordinary(60, 66, statusCode=500)
    crashed = FakeKafka({0: log}, rounds=3)
    crashed.commit_error = KafkaError(KafkaError._TRANSPORT)
    _, first, _ = run(scorer, crashed)
    assert crashed.committed_offsets == {}
    _, second, _ = run(scorer, FakeKafka({0: log}, crashed.committed_offsets))
    windows = [[s[0]["window"] for s in p.alerts.sent] for p in (first, second)]
    assert windows[0] == windows[1] and len(windows[0]) == 1


def test_a_silent_partition_is_closed_only_when_nothing_is_waiting(scorer, monkeypatch):
    monkeypatch.setattr(module, "IDLE_SECONDS", -1)
    log = ordinary(0, 60) + ordinary(60, 65, statusCode=500)
    for waiting, expected in ((0, ["firing", "resolved"]), (5, ["firing"])):
        kafka = FakeKafka({0: log}, rounds=8)
        kafka.get_watermark_offsets = lambda tp, timeout=None, cached=False, n=waiting: (0, len(log) + n)
        _, p, _ = run(scorer, kafka)
        assert [s[0]["window"]["state"] for s in p.alerts.sent] == expected


def test_a_broker_that_does_not_answer_is_not_silence(scorer, monkeypatch):
    monkeypatch.setattr(module, "IDLE_SECONDS", -1)
    kafka = FakeKafka({0: ordinary(0, 60) + ordinary(60, 65, statusCode=500)}, rounds=8)

    def unreachable(tp, timeout=None, cached=False):
        raise KafkaException(KafkaError(KafkaError._TIMED_OUT))

    kafka.get_watermark_offsets = unreachable
    _, p, _ = run(scorer, kafka)
    assert [s[0]["window"]["state"] for s in p.alerts.sent] == ["firing"]


def test_a_revoked_partition_is_dropped_with_what_it_had_not_delivered(scorer):
    kafka = FakeKafka({0: ordinary(0, 2) + [outlier(60)]})

    def revoke():
        kafka.positions.clear()
        kafka.worker.on_revoke(kafka, [TopicPartition("logs", 0)])

    kafka.script = {3: revoke}
    code, p, worker = run(scorer, kafka, FakeAlerts(*[TransientAlertError("503")] * 2))
    assert code == 0 and worker.partitions == {} and kafka.commits == [] and p.alerts.sent == []
    assert p.health.alerts_failing is False, "it is the next owner's to deliver"
    assert 'lag{partition="0"}' not in p.health.render_metrics()


def test_errors_keep_the_loop_going_unless_they_are_fatal(scorer):
    down = lambda: [FakeMsg(None, error=Err(KafkaError._TRANSPORT))]  # noqa: E731
    kafka = FakeKafka({0: []}, script={1: down}, rounds=3)
    code, p, _ = run(scorer, kafka)
    assert code == 0 and p.health.kafka_connected is False and p.health.snapshot()[0] == 200

    kafka = FakeKafka({0: []}, script={1: lambda: [FakeMsg(None, error=Err(KafkaError._FATAL, fatal=True))]})
    code, p, _ = run(scorer, kafka)
    assert code == 1 and p.health.snapshot()[0] == 503


def test_a_broker_that_is_gone_is_noticed_although_the_client_reports_nothing(scorer, monkeypatch):
    monkeypatch.setattr(module, "SILENCE_SECONDS", -1)
    seen = []
    kafka = FakeKafka({0: ordinary(0, 2)}, rounds=6)

    def note(reachable):
        def step():
            seen.append(kafka.worker.health.kafka_connected)
            kafka.reachable = reachable
        return step

    kafka.script = {3: note(False), 5: note(True)}
    code, p, _ = run(scorer, kafka)
    assert code == 0 and seen == [True, False] and p.health.kafka_connected is True


def test_a_consumer_that_never_reached_the_broker_does_not_claim_it_did(scorer):
    kafka = FakeKafka({0: []}, rounds=2)
    kafka.reachable = False
    _, p, _ = run(scorer, kafka)
    assert p.health.kafka_connected is False


def test_a_failed_commit_is_made_up_for_by_the_next_and_a_fatal_one_ends_the_process(scorer):
    kafka = FakeKafka({0: ordinary(0, 50)})
    kafka.commit_error = KafkaError(KafkaError._TRANSPORT)
    kafka.script = {3: lambda: setattr(kafka, "commit_error", None)}
    code, p, _ = run(scorer, kafka)
    assert code == 0 and kafka.commits == [{0: 1500}] and p.health.processed == 1500

    kafka = FakeKafka({0: ordinary(0, 1)})
    kafka.commit_error = Err(KafkaError._FENCED, fatal=True)
    code, p, _ = run(scorer, kafka)
    assert code == 1 and p.health.snapshot()[0] == 503


def test_json_formatter_valid_with_quotes_and_extras():
    rec = logging.LogRecord("n", logging.INFO, "f", 1, 'he said "hi" \\ ok', (), None)
    rec.requestId = "r-1"
    out = json.loads(JsonFormatter().format(rec))
    assert out["message"] == 'he said "hi" \\ ok' and out["requestId"] == "r-1" and out["level"] == "INFO"
