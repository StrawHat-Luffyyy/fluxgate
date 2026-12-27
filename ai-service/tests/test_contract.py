"""The alerts in tests/fixtures/alerts.json are checked from both sides: here, that this service sends
exactly these, and in tests/unit/alert-contract.test.ts, that the current gateway and the one from
before incidents both accept them."""

import json
from pathlib import Path

from alerts import request_payload, serialize, window_payload
from detection import RequestAlert
from scoring import ScoreResult, TrafficEvent
from windows import WindowAlert

GOLDEN = json.loads((Path(__file__).parents[2] / "tests" / "fixtures" / "alerts.json").read_text("utf-8"))
TENANT = "7b1c6a52-6a0b-4a53-9a43-0c2f3b1f5a10"
MINUTE = 29_000_000 * 60


def request_alert():
    event = TrafficEvent("5f0c7e0e-4a44-4d5e-8f1e-0a4c2f7b9d11", TENANT, False,
                         {"requestByteSize": 0.0, "responseByteSize": 3145728.0, "latencyMs": 80.0},
                         True, "/svc", 200, 80.0, MINUTE + 12.345)
    alert = RequestAlert(event, "payload", "responseByteSize", "range_guard", 3000.0, 100_000.0, 3)
    result = ScoreResult(-0.05, True, {"requestByteSize": 0.01, "responseByteSize": -0.4, "latencyMs": 0.02},
                         forest_flagged=True)
    return request_payload(alert, result, "v-test", MINUTE + 13)


def window_alert(**over):
    fields = dict(state="firing", tenant_id=TENANT, route="/orders", signal="error_rate", started_at=float(MINUTE),
                  window_end=MINUTE + 180.0, ended_at=MINUTE + 180.0, observed=0.5, peak=0.6, baseline=0.01,
                  threshold=0.12, samples=120, statistic="share", request_ids=["a", "b"])
    return window_payload(WindowAlert(**{**fields, **over}), "v-test", MINUTE + 200)


def test_alerts_match_the_contract():
    built = {
        "request": request_alert(),
        "windowFiring": window_alert(),
        "windowResolved": window_alert(state="resolved", window_end=MINUTE + 1200.0, observed=0.0, resolution="recovered"),
    }
    assert {name: json.loads(serialize(payload)) for name, payload in built.items()} == {
        name: GOLDEN[name] for name in built}


def test_a_route_without_a_name_is_left_out_and_not_sent_empty():
    assert "routePrefix" not in window_alert(route="") and "an unnamed route" in window_alert(route="")["message"]


def test_all_reports_of_an_episode_share_one_request_id_for_a_gateway_that_deduplicates_on_it():
    first, later = window_alert(), window_alert(state="resolved", window_end=MINUTE + 1200.0)
    assert first["requestId"] == later["requestId"] != window_alert(signal="latency", statistic="p50")["requestId"]
    assert len(window_alert(route="/" + "x" * 500)["requestId"]) == 128


def test_messages_say_what_happened_against_what_is_usual():
    assert window_alert()["message"] == "50.0% of requests to /orders failed with a server error, where 1.0% is usual"
    assert window_alert(signal="auth_failures")["message"].startswith("50.0% of requests to /orders were refused")
    assert window_alert(signal="latency", statistic="p90", observed=1234.5, baseline=60.0)["message"] == (
        "90th percentile latency of /orders is 1,234 ms, where 60 ms is usual")
    assert window_alert(signal="volume", observed=900.0, baseline=100.0)["message"] == (
        "900 requests a minute to /orders, where 100 is usual")
    assert request_alert()["message"] == (
        "Response size 3,145,728 bytes on /svc, where the largest in the last hour was 3,000 bytes. "
        "It is over the range guard limit; the Isolation Forest also finds it abnormal")
