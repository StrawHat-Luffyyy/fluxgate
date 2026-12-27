"""FluxGate AI anomaly consumer (entry point: `python consumer.py`).

Reads gateway telemetry from Kafka in batches, compares each route with its own recent past
(windows.py, detection.py) and POSTs signed alerts to the gateway, which groups them into incidents.

Delivery is at-least-once. A partition's offset is committed only when everything found up to it has
been delivered:

  * its alerts are accepted by the gateway, or rejected for good and copied to the DLQ topic
  * its malformed messages are copied to the DLQ topic

Until then the partition is paused and delivery is retried. It is never rewound, because its messages
are already counted in the windows. After a crash the next owner reads them again, and the gateway
recognises the repeated alerts.

The windows live in memory only. When a partition is assigned, the messages of the last REPLAY_MINUTES
before the committed offset are read again to rebuild them, without alerting: what they led to was
delivered before the offset was committed.
"""

from __future__ import annotations

import json
import logging
import signal
import sys
import threading
import time
from collections import deque
from dataclasses import dataclass
from typing import Any, Callable, Optional

from alerts import AlertClient, PermanentAlertError, TransientAlertError, request_payload, serialize, window_payload
from detection import Alert, Detector, RequestAlert
from health import HealthState, start_health_server
from jsonlog import configure_logging
from metrics import Metrics
from model_store import ModelStoreError, load_model
from scoring import InvalidMessage, Scorer, parse_event
from settings import Settings, SettingsError
from tracing import TraceContext, extract_trace_context

logger = logging.getLogger("fluxgate.consumer")

BATCH_SIZE = 1000
BATCH_WAIT_SECONDS = 0.5
RETRY_PAUSE_SECONDS = 5.0
# Delivery stops after this and goes on in the next round, because a consumer that does not poll
# for five minutes loses its partitions.
DELIVERY_SECONDS = 60.0
# A partition silent for this long is checked, and if nothing is waiting, its minutes are closed by
# the clock. Otherwise an incident could not end when traffic stops.
IDLE_SECONDS = 10.0
# Nothing read for this long, and the broker is asked whether it is still there.
SILENCE_SECONDS = 15.0
# Bounds the time a restart takes on a busy topic, to about three minutes. The baseline is then shorter.
MAX_REPLAY_MESSAGES = 5_000_000


class DeadLetterQueue:
    """Copies the original bytes plus error headers to a real Kafka DLQ topic."""

    def __init__(self, producer: Any, topic: str, flush_timeout: float = 10.0):
        self.producer = producer
        self.topic = topic
        self.flush_timeout = flush_timeout

    def send(self, letters: list[tuple[Any, str]], value: Optional[bytes] = None) -> bool:
        """True only when the broker acknowledged every record. `value` replaces the original bytes,
        for an alert that no single message stands for."""
        errors: list = []

        def on_delivery(err, _m):
            if err is not None:
                errors.append(err)

        try:
            for msg, reason in letters:
                headers = [(k, v) for k, v in (msg.headers() or []) if isinstance(k, str) and isinstance(v, (bytes, str))]
                headers += [
                    ("x-dlq-error", reason[:500].encode("utf-8", "replace")),
                    ("x-dlq-source", f"{msg.topic()}[{msg.partition()}]@{msg.offset()}".encode()),
                ]
                self.producer.produce(self.topic, value=msg.value() if value is None else value, key=msg.key(),
                                      headers=headers, on_delivery=on_delivery)
            remaining = self.producer.flush(self.flush_timeout)
        except Exception:
            logger.exception("DLQ produce failed")
            return False
        return remaining == 0 and not errors


@dataclass
class Outgoing:
    alert: Alert
    source: Any  # the message it is about, or for a window the one that closed it. For the DLQ
    trace: TraceContext


class Partition:
    """One assigned partition: its windows, and what must be delivered before its offset may move."""

    def __init__(self, detector: Detector, replay_until: Optional[int] = None):
        self.detector = detector
        self.replay_until = replay_until
        self.position: Optional[int] = None  # the next offset to read
        self.committed: Optional[int] = None
        self.inbox: list[Any] = []
        self.outbox: deque[Outgoing] = deque()
        self.dead: list[tuple[Any, str]] = []
        self.last_message: Any = None
        self.retry_at = 0.0
        self.alert_failing = False  # the gateway has not taken the first alert in the outbox
        self.paused = False
        self.active_at = time.monotonic()  # last message or idle check

    @property
    def undelivered(self) -> bool:
        return bool(self.outbox or self.dead)


class Processor:
    """What happens to the messages of a partition. Free of the consumer, so testable without one."""

    def __init__(self, scorer: Scorer, alerts: AlertClient, dlq: DeadLetterQueue, health: HealthState,
                 stopping: Callable[[], bool] = lambda: False):
        self.scorer = scorer
        self.alerts = alerts
        self.dlq = dlq
        self.health = health
        self.metrics: Metrics = health.metrics
        self.stopping = stopping

    def partition(self, replay_until: Optional[int] = None) -> Partition:
        return Partition(Detector(self.scorer), replay_until)

    def process(self, p: Partition, messages: list[Any], now: Optional[float] = None) -> None:
        """Counts the messages, in offset order, and queues what they lead to."""
        now = time.time() if now is None else now
        if not messages:
            return
        p.position, p.last_message = messages[-1].offset() + 1, messages[-1]
        if p.replay_until is not None:
            replayed = [m for m in messages if m.offset() < p.replay_until]
            messages = messages[len(replayed):]
            events, _ = self._parse(replayed)
            p.detector.process([event for event, _ in events], now)
            p.detector.failures.clear()
            self.metrics.inc("messages_total", len(replayed), outcome="replayed")
            if p.position < p.replay_until:
                return
            p.replay_until = None
            p.detector.windows.report_again()
            logger.info("windows rebuilt", extra={"routes": len(p.detector.windows.series), "offset": p.position})

        events, dead = self._parse(messages)
        source = {id(event): message for event, message in events}
        found = p.detector.process([event for event, _ in events], now)
        for event, exc in p.detector.failures:
            logger.error("unexpected error handling message", exc_info=exc, extra={"requestId": event.request_id})
            dead.append((source[id(event)], f"unexpected error: {type(exc).__name__}: {exc}"))
        p.detector.failures.clear()
        p.dead += dead
        self._queue(p, found, source)
        self.health.incr(processed=len(messages) - len(dead))
        self.metrics.inc("messages_total", len(messages) - len(dead), outcome="processed")

    def close_by_clock(self, p: Partition, now: Optional[float] = None) -> None:
        """For a silent partition. Only when it is certain that no message is waiting."""
        self._queue(p, p.detector.windows.advance(time.time() if now is None else now), {})

    @staticmethod
    def _parse(messages: list[Any]) -> tuple[list[tuple[Any, Any]], list[tuple[Any, str]]]:
        events, dead = [], []
        for message in messages:
            try:
                raw = message.value()
                if raw is None:
                    raise InvalidMessage("empty message value")
                events.append((parse_event(json.loads(raw.decode("utf-8"))), message))
            except (UnicodeDecodeError, json.JSONDecodeError, InvalidMessage) as exc:
                dead.append((message, f"invalid message: {exc}"))
            except Exception as exc:  # such as a number too large for a float
                dead.append((message, f"unexpected error: {type(exc).__name__}: {exc}"))
        return events, dead

    def _queue(self, p: Partition, found: list[Alert], source: dict[int, Any]) -> None:
        for alert in found:
            if isinstance(alert, RequestAlert):
                message = source[id(alert.event)]
                trace = extract_trace_context(message.headers())
                logger.warning("anomaly detected", extra={
                    "requestId": alert.event.request_id, "tenantId": alert.event.tenant_id, "traceId": trace.trace_id,
                    "route": alert.event.route, "signal": alert.signal, "detector": alert.detector})
                self.metrics.inc("detections_total", detector=alert.detector, signal=alert.signal)
                p.outbox.append(Outgoing(alert, message, trace))
                continue
            logger.log(logging.INFO if alert.state == "resolved" else logging.WARNING, "window %s", alert.state, extra={
                "tenantId": alert.tenant_id, "route": alert.route, "signal": alert.signal,
                "observed": alert.observed, "baseline": alert.baseline, "resolution": alert.resolution})
            if alert.opened:
                self.metrics.inc("detections_total", detector="window", signal=alert.signal)
            p.outbox.append(Outgoing(alert, p.last_message, TraceContext()))

    def deliver(self, p: Partition) -> bool:
        """True when nothing is left. Otherwise call it again: what was delivered is not repeated."""
        if p.dead:
            if not self.dlq.send(p.dead):
                logger.error("DLQ write failed, will retry", extra={"messages": len(p.dead)})
                return self._later(p)
            logger.error("messages sent to DLQ", extra={"messages": len(p.dead), "error": p.dead[0][1]})
            self._count_dead(len(p.dead))
            p.dead.clear()
        deadline = time.monotonic() + DELIVERY_SECONDS
        while p.outbox:
            if self.stopping() or time.monotonic() > deadline:
                return False
            item = p.outbox[0]
            payload = None
            try:
                payload = self._payload(item.alert)
                self.alerts.send(payload, payload["requestId"], item.trace)
            except TransientAlertError as exc:
                logger.error("alert not delivered, will retry: %s", exc, extra={"requestId": payload["requestId"]})
                p.alert_failing = True
                self.health.incr(alert_failures=1)
                self.metrics.inc("alerts_total", outcome="failed")
                return self._later(p)
            except Exception as exc:  # rejected for good, or a bug in building it: either way, not again
                logger.error("alert rejected: %s", exc, exc_info=not isinstance(exc, PermanentAlertError))
                original = payload is None or isinstance(item.alert, RequestAlert)
                if not self.dlq.send([(item.source, f"alert rejected: {exc}")], None if original else serialize(payload)):
                    return self._later(p)
                self.health.incr(alert_failures=1)
                self.metrics.inc("alerts_total", outcome="rejected")
                self._count_dead(1)
            else:
                self.health.incr(anomalies=1)
                self.metrics.inc("alerts_total", outcome="sent")
            p.alert_failing = False
            p.outbox.popleft()
        return True

    def _payload(self, alert: Alert) -> dict:
        if isinstance(alert, RequestAlert):
            return request_payload(alert, self.scorer.score(alert.event.features), self.scorer.version)
        return window_payload(alert, self.scorer.version)

    def _count_dead(self, count: int) -> None:
        self.health.incr(dlq=count)
        self.metrics.inc("messages_total", count, outcome="dead_lettered")

    @staticmethod
    def _later(p: Partition) -> bool:
        p.retry_at = time.monotonic() + RETRY_PAUSE_SECONDS
        return False


def read_times(config: dict, positions: list[Any], timeout: float = 10.0) -> dict[int, float]:
    """When the message at each of these positions was written, by partition, in seconds. (The time
    could be kept with the committed offset, but the client adds a NUL to it that Redpanda refuses.)"""
    from confluent_kafka import Consumer

    times: dict[int, float] = {}
    reader = Consumer(config)
    try:
        reader.assign(positions)
        deadline = time.monotonic() + timeout
        while len(times) < len(positions) and time.monotonic() < deadline:
            message = reader.poll(0.5)
            if message is not None and not message.error():
                times.setdefault(message.partition(), message.timestamp()[1] / 1000)
    finally:
        reader.close()
    return times


class Worker:
    """The poll loop, and the partitions this consumer owns."""

    def __init__(self, consumer: Any, processor: Processor, topic: str, stop: threading.Event,
                 times_of: Callable[[list[Any]], dict[int, float]], replay_minutes: int = 180):
        self.consumer = consumer
        self.processor = processor
        self.health = processor.health
        self.metrics = processor.metrics
        self.topic = topic
        self.stop = stop
        self.times_of = times_of
        self.replay_minutes = replay_minutes
        self.partitions: dict[int, Partition] = {}
        self.heard_at = float("-inf")  # when the broker last sent something, or was asked
        self.gone = {"late": 0, "skewed": 0, "limit": 0, "evicted": 0, "suppressed": 0}

    # --- Assignment (called by librdkafka from within consume) ---

    def on_assign(self, consumer: Any, assigned: list[Any]) -> None:
        from confluent_kafka import TopicPartition

        committed = consumer.committed(assigned, timeout=15)
        for tp in committed:
            if tp.error:
                raise RuntimeError(f"cannot read the committed offset: {tp.error}")
        start_of: dict[int, int] = {}
        last = [TopicPartition(tp.topic, tp.partition, tp.offset - 1) for tp in committed if tp.offset > 0]
        if last and self.replay_minutes > 0:
            # Counted back from the last message handled, and not from now: after a long outage,
            # the hours before that message are what matters.
            times = self.times_of(last)
            since = [TopicPartition(tp.topic, tp.partition,
                                    int((times.get(tp.partition, time.time()) - self.replay_minutes * 60) * 1000))
                     for tp in last]
            start_of = {tp.partition: tp.offset for tp in consumer.offsets_for_times(since, timeout=15) if not tp.error}

        for tp, done in zip(assigned, committed):
            if done.offset < 0:  # a new consumer group: from the oldest message, with nothing to rebuild
                self.partitions[tp.partition] = self.processor.partition()
                continue
            start = start_of.get(tp.partition, -1)
            start = done.offset if start < 0 else max(min(start, done.offset), done.offset - MAX_REPLAY_MESSAGES)
            p = self.processor.partition(done.offset if start < done.offset else None)
            p.committed = done.offset
            self.partitions[tp.partition] = p
            tp.offset = start
        consumer.assign(assigned)
        logger.info("partitions assigned", extra={"partitions": {
            tp.partition: {"from": tp.offset, "replayUntil": self.partitions[tp.partition].replay_until}
            for tp in assigned}})

    def on_revoke(self, _consumer: Any, revoked: list[Any]) -> None:
        """What is not delivered was not committed either, so the next owner finds it again."""
        for tp in revoked:
            p = self.partitions.pop(tp.partition, None)
            if p:
                for name, value in _totals(p).items():
                    self.gone[name] += value
            self.metrics.remove("lag", partition=str(tp.partition))
        logger.info("partitions revoked", extra={"partitions": [tp.partition for tp in revoked]})

    # --- The loop ---

    def run(self) -> int:
        """Returns a process exit code."""
        self.health.update(started=True)
        while not self.stop.is_set():
            messages = self.consumer.consume(BATCH_SIZE, BATCH_WAIT_SECONDS)
            started = time.monotonic()
            good = 0
            for message in messages:
                error = message.error()
                if error:
                    if self._is_fatal(error):
                        return 1
                    continue
                p = self.partitions.get(message.partition())
                if p:
                    p.inbox.append(message)
                    good += 1
            if good:
                self.health.message_seen()
                self.health.update(kafka_connected=True)
                self.heard_at = time.monotonic()
            elif time.monotonic() - self.heard_at > SILENCE_SECONDS:
                self._ask_broker()

            for number, p in list(self.partitions.items()):
                self._advance(number, p)
            if not self._commit():
                return 1
            self._measure()
            if good:
                self.metrics.inc("batch_seconds_sum", time.monotonic() - started)
                self.metrics.inc("batch_seconds_count")
        return 0

    def _ask_broker(self) -> None:
        """An unreachable broker and a quiet topic look the same: `consume` returns nothing for both."""
        from confluent_kafka import KafkaException

        try:
            self.consumer.list_topics(self.topic, timeout=5)
            self.health.update(kafka_connected=True)
        except KafkaException as exc:
            logger.error("cannot reach Kafka (will keep polling): %s", exc)
            self.health.update(kafka_connected=False)
        self.heard_at = time.monotonic()

    def _advance(self, number: int, p: Partition) -> None:
        if p.undelivered:
            if time.monotonic() < p.retry_at or not self.processor.deliver(p):
                return
        if p.inbox:
            messages, p.inbox = p.inbox, []
            p.active_at = time.monotonic()
            self.processor.process(p, messages)
        elif time.monotonic() - p.active_at > IDLE_SECONDS:
            p.active_at = time.monotonic()
            if p.replay_until is None and self._is_drained(number, p):
                self.processor.close_by_clock(p)
        blocked = not self.processor.deliver(p)
        if blocked != p.paused:
            self._set_paused(number, p, blocked)

    def _is_drained(self, number: int, p: Partition) -> bool:
        """Asks the broker, because silence can also mean that it cannot be reached."""
        from confluent_kafka import KafkaException, TopicPartition

        if p.position is None:
            return False
        try:
            _, high = self.consumer.get_watermark_offsets(TopicPartition(self.topic, number), timeout=5)
        except KafkaException as exc:
            logger.warning("cannot read the end of the partition: %s", exc)
            return False
        return high <= p.position

    def _set_paused(self, number: int, p: Partition, paused: bool) -> None:
        """Messages that still arrive afterwards wait in the inbox."""
        from confluent_kafka import TopicPartition

        (self.consumer.pause if paused else self.consumer.resume)([TopicPartition(self.topic, number)])
        p.paused = paused

    def _commit(self) -> bool:
        from confluent_kafka import KafkaException, TopicPartition

        ready = [
            (number, p) for number, p in self.partitions.items()
            if p.position is not None and not p.undelivered and p.replay_until is None and p.position != p.committed
        ]
        if not ready:
            return True
        offsets = [TopicPartition(self.topic, number, p.position) for number, p in ready]
        try:
            self.consumer.commit(offsets=offsets, asynchronous=False)
        except KafkaException as exc:
            # The next batch commits past it. If the partitions have moved, a revocation follows.
            logger.error("offset commit failed: %s", exc)
            if exc.args and hasattr(exc.args[0], "fatal") and exc.args[0].fatal():
                self.health.update(fatal=True)
                return False
            return True
        for _, p in ready:
            p.committed = p.position
        return True

    def _is_fatal(self, error: Any) -> bool:
        if error.fatal():
            logger.critical("fatal Kafka error: %s", error)
            self.health.update(fatal=True, kafka_connected=False)
            return True
        # Retriable (e.g. brokers down): librdkafka reconnects on its own.
        logger.error("Kafka error (will keep polling): %s", error)
        self.heard_at = time.monotonic()
        self.health.update(kafka_connected=False)
        return False

    def _measure(self) -> None:
        from confluent_kafka import KafkaException, TopicPartition

        self.health.update(alerts_failing=any(p.alert_failing for p in self.partitions.values()))
        totals = dict(self.gone)
        routes, firing = 0, {}
        for number, p in self.partitions.items():
            windows = p.detector.windows
            routes += len(windows.series)
            for name, value in _totals(p).items():
                totals[name] += value
            for name, count in windows.firing().items():
                firing[name] = firing.get(name, 0) + count
            if p.position is None:
                continue
            try:
                # The cached value comes with fetched messages, so a paused partition has to ask.
                _, high = self.consumer.get_watermark_offsets(
                    TopicPartition(self.topic, number), timeout=5, cached=not p.paused)
            except KafkaException:
                continue
            if high >= 0:
                self.metrics.set("lag", max(0, high - p.position), partition=str(number))
        self.metrics.set("tracked_routes", routes)
        for name, count in firing.items():
            self.metrics.set("open_episodes", count, signal=name)
        for reason in ("late", "skewed", "limit"):
            self.metrics.set("untracked_events_total", totals[reason], reason=reason)
        self.metrics.set("evicted_routes_total", totals["evicted"])
        self.metrics.set("suppressed_requests_total", totals["suppressed"])


def _totals(p: Partition) -> dict[str, int]:
    windows = p.detector.windows
    return {"late": windows.late, "skewed": windows.skewed, "limit": windows.refused,
            "evicted": windows.evicted, "suppressed": p.detector.suppressed}


def install_signal_handlers(stop: threading.Event) -> None:
    def handler(signum, _frame):
        logger.info("shutdown signal received", extra={"signal": signum})
        stop.set()

    # SIGTERM exists on Windows but is only delivered via os.kill; SIGBREAK is Ctrl+Break there.
    for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is None:
            continue
        try:
            signal.signal(sig, handler)
        except (ValueError, OSError):  # not main thread / unsupported on this platform
            logger.debug("could not install handler for %s", name)


def main() -> int:
    try:
        settings = Settings.from_env()
    except SettingsError as exc:
        print(f"configuration error: {exc}", file=sys.stderr)
        return 2
    configure_logging(settings.log_level)

    try:
        loaded = load_model(settings.model_dir, settings.model_version)
    except ModelStoreError as exc:
        logger.critical("cannot load model: %s", exc)
        return 2

    from confluent_kafka import Consumer, Producer

    scorer = Scorer(loaded.model, loaded.baseline, loaded.version, loaded.metadata.get("featureMax"),
                    settings.range_guard_multiplier)
    health = HealthState(model_version=loaded.version)
    start_health_server(health, settings.health_port)
    scorer.warm_up()

    config = {
        "bootstrap.servers": settings.kafka_brokers,
        "group.id": settings.kafka_group_id,
        "auto.offset.reset": "earliest",
        "enable.auto.commit": False,
        "enable.partition.eof": False,
    }
    consumer = Consumer(config)
    producer = Producer({"bootstrap.servers": settings.kafka_brokers, "enable.idempotence": True})
    alerts = AlertClient(settings.alert_endpoint, settings.internal_alert_secret)
    stop = threading.Event()
    alerts.sleep = stop.wait  # backoff sleeps wake up on shutdown
    processor = Processor(scorer, alerts, DeadLetterQueue(producer, settings.kafka_dlq_topic), health, stop.is_set)
    worker = Worker(consumer, processor, settings.kafka_topic, stop, lambda positions: read_times(config, positions),
                    settings.replay_minutes)
    install_signal_handlers(stop)

    consumer.subscribe([settings.kafka_topic], on_assign=worker.on_assign, on_revoke=worker.on_revoke,
                       on_lost=worker.on_revoke)
    logger.info("consumer started", extra={"topic": settings.kafka_topic, "group": settings.kafka_group_id,
                                           "modelVersion": loaded.version})
    code = 1
    try:
        code = worker.run()
    finally:
        logger.info("shutting down")
        health.update(started=False)
        consumer.close()
        producer.flush(10)
        logger.info("consumer closed")
    return code


if __name__ == "__main__":
    sys.exit(main())
