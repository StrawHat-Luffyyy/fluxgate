"""A small part of `python evaluate.py`, so that a change that ruins detection fails here. It uses the
set the detectors were tuned on: the held-out set is for the numbers in the README."""

import pytest

from evaluate import _run
from synthetic import KINDS


@pytest.mark.parametrize("kind", KINDS)
def test_incidents_are_found_with_hardly_a_false_alarm(kind):
    results = [_run(("incidents", "dev", kind, index)) for index in range(7, 11)]
    assert [r["delay"] is not None for r in results] == [True] * 4
    assert sum(sum(r["false"].values()) for r in results) <= 1  # there is one, in an error_spike


def test_a_day_of_normal_traffic_is_silent():
    result = _run(("incidents", "dev", "medium", 0))
    assert result["requests"] > 10_000 and result["incidents"] == 0
