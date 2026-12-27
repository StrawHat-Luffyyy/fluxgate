import json
import re
import urllib.error
import urllib.request

import pytest

from health import HealthState, start_health_server
from model_store import ModelStoreError, load_model, write_version
from settings import Settings, SettingsError
from tracing import extract_trace_context


def test_model_store_roundtrip_and_latest(tmp_path, trained):
    model, baseline, _ = trained
    write_version(str(tmp_path), "v9-test", model, baseline, {"hyperparameters": {}})
    assert (tmp_path / "LATEST").read_text().strip() == "v9-test"
    loaded = load_model(str(tmp_path))
    assert loaded.version == "v9-test" and len(loaded.baseline) == len(baseline)


def test_sha_mismatch_refuses(tmp_path, trained):
    model, baseline, _ = trained
    vdir = write_version(str(tmp_path), "v9-test", model, baseline, {})
    with open(vdir / "model.joblib", "ab") as f:
        f.write(b"tamper")
    with pytest.raises(ModelStoreError, match="sha256 mismatch"):
        load_model(str(tmp_path), "v9-test")


def test_versions_are_immutable_and_path_traversal_refused(tmp_path, trained):
    model, baseline, _ = trained
    write_version(str(tmp_path), "v9-test", model, baseline, {})
    with pytest.raises(ModelStoreError):
        write_version(str(tmp_path), "v9-test", model, baseline, {})
    with pytest.raises(ModelStoreError):
        load_model(str(tmp_path), "../x")


def test_a_model_from_another_scikit_learn_is_refused(tmp_path, trained):
    model, baseline, _ = trained
    write_version(str(tmp_path), "v9-old", model, baseline, {"sklearnVersion": "1.3.2"})
    with pytest.raises(ModelStoreError, match="retrain"):
        load_model(str(tmp_path), "v9-old")


def get(port):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health") as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)


def test_health_endpoint_states():
    state = HealthState("vtest")
    srv = start_health_server(state, 0, "127.0.0.1")
    try:
        port = srv.server_port
        code, body = get(port)
        assert code == 503  # loop not started
        state.update(started=True, kafka_connected=True)
        state.incr(processed=3, anomalies=1)
        code, body = get(port)
        assert code == 200 and body["status"] == "ok" and body["processed"] == 3 and body["modelVersion"] == "vtest"
        assert set(body) == {"status", "modelVersion", "kafkaConnected", "lastMessageAt", "processed", "anomalies",
                             "dlq", "alertFailures"}
        state.update(kafka_connected=False)
        code, body = get(port)
        assert code == 200 and body["status"] == "degraded"
        state.update(fatal=True)
        assert get(port)[0] == 503
        with pytest.raises(urllib.error.HTTPError):
            urllib.request.urlopen(f"http://127.0.0.1:{port}/nope")
    finally:
        srv.shutdown()


def test_metrics_endpoint_is_valid_prometheus_text_from_the_start():
    state = HealthState('v"1"')
    state.metrics.inc("messages_total", 5, outcome="processed")
    state.metrics.set("lag", 7, partition="0")
    state.update(alerts_failing=True)
    srv = start_health_server(state, 0, "127.0.0.1")
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{srv.server_port}/metrics") as r:
            assert r.headers["Content-Type"].startswith("text/plain; version=0.0.4")
            lines = r.read().decode().splitlines()
    finally:
        srv.shutdown()
    samples = dict(line.rsplit(" ", 1) for line in lines if not line.startswith("#"))
    assert all(re.fullmatch(r'fluxgate_consumer_[a-z_]+(\{\w+="([^"\\]|\\.)*"(,\w+="([^"\\]|\\.)*")*\})?', key)
               and float(value) >= 0 for key, value in samples.items())
    assert samples['fluxgate_consumer_messages_total{outcome="processed"}'] == "5"
    assert samples['fluxgate_consumer_lag{partition="0"}'] == "7" and samples["fluxgate_consumer_alerts_failing"] == "1"
    assert samples['fluxgate_consumer_alerts_total{outcome="failed"}'] == "0", "a rate needs a zero to rise from"
    assert 'fluxgate_consumer_model_info{version="v\\"1\\""}' in samples


def test_settings_require_secret_and_defaults():
    with pytest.raises(SettingsError):
        Settings.from_env({})
    with pytest.raises(SettingsError):
        Settings.from_env({"INTERNAL_ALERT_SECRET": "  "})
    s = Settings.from_env({"INTERNAL_ALERT_SECRET": "x"})
    assert s.kafka_dlq_topic == "gateway.traffic.dlq" and s.health_port == 8090 and s.model_version is None
    assert s.range_guard_multiplier == 10 and s.replay_minutes == 180
    for bad in ("soon", "-1"):
        with pytest.raises(SettingsError):
            Settings.from_env({"INTERNAL_ALERT_SECRET": "x", "REPLAY_MINUTES": bad})
    assert Settings.from_env({"INTERNAL_ALERT_SECRET": "x", "RANGE_GUARD_MULTIPLIER": "0"}).range_guard_multiplier == 0


def test_trace_context_extraction():
    tp = "00-" + "a" * 32 + "-" + "b" * 16 + "-01"
    assert extract_trace_context([("traceparent", tp.encode())]).trace_id == "a" * 32
    assert extract_trace_context([("traceparent", b"garbage")]).traceparent is None
    assert extract_trace_context(None).traceparent is None
