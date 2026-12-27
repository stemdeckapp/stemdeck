"""The playback level of Practice, Advanced and Performance (master_volume_db, #1392).

The level is a DAW fader in dB. 0 dB is today's loudness, so a missing or
unusable saved value has to read as 0, and a request that carries a bad value
changes nothing. -60 is the floor, a real level; +6 is the top.
"""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from app.core import settings as _settings


@pytest.fixture
def client():
    from app.main import app

    with TestClient(app) as c:
        yield c


def test_the_default_is_0_db_today_s_level(client):
    assert _settings.get_master_volume_db() == 0.0
    assert client.get("/api/settings").json()["master_volume_db"] == 0.0


def test_the_level_round_trips_and_is_saved_to_disk(client):
    r = client.post("/api/settings", json={"master_volume_db": -12.5})
    assert r.status_code == 200
    assert r.json()["master_volume_db"] == -12.5
    assert client.get("/api/settings").json()["master_volume_db"] == -12.5
    assert (
        json.loads(_settings._SETTINGS_PATH.read_text(encoding="utf-8"))["master_volume_db"]
        == -12.5
    )


def test_a_level_is_stored_to_two_decimals(client):
    r = client.post("/api/settings", json={"master_volume_db": 3.14159})
    assert r.json()["master_volume_db"] == 3.14


@pytest.mark.parametrize("level", [-60, 0, 6, -60.0, 6.0, 3])
def test_both_ends_and_whole_numbers_are_allowed(client, level):
    assert client.post("/api/settings", json={"master_volume_db": level}).status_code == 200
    assert client.get("/api/settings").json()["master_volume_db"] == level


@pytest.mark.parametrize(
    "bad",
    [-60.5, -61, -90, 6.01, 7, 50, "3", True, None, [1], float("inf"), float("-inf"), float("nan")],
)
def test_a_bad_value_is_refused_and_changes_nothing(client, bad):
    client.post("/api/settings", json={"master_volume_db": -30})
    body = json.dumps({"master_volume_db": bad, "max_duration_sec": 600}, allow_nan=True)
    r = client.post("/api/settings", content=body, headers={"Content-Type": "application/json"})
    assert r.status_code == 422
    after = client.get("/api/settings").json()
    assert after["master_volume_db"] == -30
    assert after["max_duration_sec"] != 600


@pytest.mark.parametrize("saved", ["loud", None, True, [], {}, "3", float("nan"), float("inf")])
def test_an_unusable_saved_value_reads_as_0_db(client, saved):
    _settings._ensure()["master_volume_db"] = saved
    assert _settings.get_master_volume_db() == 0.0


def test_an_out_of_range_saved_value_is_clamped(client):
    _settings._ensure()["master_volume_db"] = 900
    assert _settings.get_master_volume_db() == 6.0
    _settings._ensure()["master_volume_db"] = -400
    assert _settings.get_master_volume_db() == -60.0


def test_an_install_without_the_key_reads_as_today(client):
    _settings._ensure().pop("master_volume_db", None)
    assert client.get("/api/settings").json()["master_volume_db"] == 0.0


def test_an_old_percent_level_is_not_read_as_decibels(client):
    # The first draft of the control saved a 0 to 100 percent as master_volume.
    _settings._ensure()["master_volume"] = 80
    assert client.get("/api/settings").json()["master_volume_db"] == 0.0
