"""How many messages a second one consumer handles, through a real Kafka broker.

    python benchmark.py --brokers localhost:19092 [--messages 300000]

Writes generated traffic to a topic of its own, starts consumer.py as a separate process against a
stand-in for the gateway, and reads the consumer's own metrics. Then it does the same with a second
consumer that has to rebuild its windows, as after a restart. The topics are deleted at the end.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from confluent_kafka import Producer
from confluent_kafka.admin import AdminClient, NewTopic

from metrics import PREFIX
from synthetic import DEV, normal_traffic


class Gateway(BaseHTTPRequestHandler):
    received = 0

    def do_POST(self):  # noqa: N802 (stdlib naming)
        self.rfile.read(int(self.headers["Content-Length"]))
        Gateway.received += 1
        self.send_response(202)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, format, *args):
        pass


def fill(brokers: str, topic: str, count: int) -> None:
    """`count` requests of several tenants, all of them ending about now."""
    producer = Producer({"bootstrap.servers": brokers, "linger.ms": 50, "compression.type": "lz4",
                         "queue.buffering.max.messages": 200_000})
    messages: list[dict] = []
    index = 0
    while len(messages) < count:
        messages += normal_traffic(index, "medium", DEV).messages()
        index += 1
    messages.sort(key=lambda m: m["timestamp"] % 86_400_000)  # one day, shared by all tenants
    messages = messages[:count]
    shift = time.time() * 1000 - messages[-1]["timestamp"] % 86_400_000 - 60_000
    for message in messages:
        message["timestamp"] = int(message["timestamp"] % 86_400_000 + shift)
        while True:
            try:
                producer.produce(topic, json.dumps(message), key=message["tenantId"], timestamp=message["timestamp"])
                break
            except BufferError:
                producer.poll(0.5)
        producer.poll(0)
    producer.flush()


def read(port: int) -> dict[str, float]:
    with urllib.request.urlopen(f"http://127.0.0.1:{port}/metrics", timeout=5) as response:
        lines = response.read().decode().splitlines()
    return {line.rsplit(" ", 1)[0].removeprefix(PREFIX): float(line.rsplit(" ", 1)[1])
            for line in lines if not line.startswith("#")}


def run(env: dict[str, str], port: int, outcome: str, count: int) -> tuple[float, dict[str, float]]:
    """Seconds from the first message to the last, and the metrics at the end."""
    consumer = subprocess.Popen([sys.executable, "consumer.py"], cwd=Path(__file__).parent, env={**os.environ, **env},
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    key, began = f'messages_total{{outcome="{outcome}"}}', None
    first = 0.0
    try:
        while consumer.poll() is None:
            time.sleep(0.05)
            try:
                values = read(port)
            except OSError:
                continue
            if began is None and values[key] > 0:
                began, first = time.monotonic(), values[key]
            if values[key] >= count:
                seconds = time.monotonic() - began
                return seconds * count / max(1.0, count - first), values
        raise SystemExit("the consumer stopped")
    finally:
        consumer.terminate()
        consumer.wait()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--brokers", default="localhost:19092")
    parser.add_argument("--messages", type=int, default=300_000)
    parser.add_argument("--port", type=int, default=18095, help="of the consumer's health server")
    args = parser.parse_args()

    topic = f"benchmark.{uuid.uuid4().hex[:8]}"
    admin = AdminClient({"bootstrap.servers": args.brokers})
    for future in admin.create_topics([NewTopic(topic, 1, 1), NewTopic(f"{topic}.dlq", 1, 1)]).values():
        future.result()
    gateway = ThreadingHTTPServer(("127.0.0.1", 0), Gateway)
    threading.Thread(target=gateway.serve_forever, daemon=True).start()
    env = {
        "KAFKA_BROKERS": args.brokers, "KAFKA_TOPIC": topic, "KAFKA_DLQ_TOPIC": f"{topic}.dlq",
        "KAFKA_GROUP_ID": topic, "INTERNAL_ALERT_SECRET": "benchmark-only", "HEALTH_PORT": str(args.port),
        "ALERT_ENDPOINT": f"http://127.0.0.1:{gateway.server_port}/internal/alerts",
    }
    try:
        print("writing", args.messages, "messages", flush=True)
        fill(args.brokers, topic, args.messages)
        seconds, values = run(env, args.port, "processed", args.messages)
        batch = 1000 * values["batch_seconds_sum"] / values["batch_seconds_count"]
        print(f"processed: {args.messages / seconds:,.0f} messages/s ({seconds:.1f} s, {batch:.1f} ms a batch, "
              f"{values['tracked_routes']:.0f} routes, {Gateway.received} alerts)", flush=True)
        env["REPLAY_MINUTES"] = "1440"
        seconds, _ = run(env, args.port, "replayed", args.messages)
        print(f"replayed after a restart: {args.messages / seconds:,.0f} messages/s ({seconds:.1f} s)", flush=True)
    finally:
        gateway.shutdown()
        for future in admin.delete_topics([topic, f"{topic}.dlq"]).values():
            future.result()
    return 0


if __name__ == "__main__":
    sys.exit(main())
