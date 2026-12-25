"""The playback level of Practice, Advanced and Performance (master_volume, #1392).

The page keeps 50 percent as today's loudness, so a missing or unusable saved
value has to read as 50, and a request that carries a bad value changes nothing.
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


def test_the_default_is_50_percent_today_s_level(client):
    assert _settings.get_master_volume() == 50
    assert client.get("/api/settings").json()["master_volume"] == 50


def test_the_level_round_trips_and_is_saved_to_disk(client):
    r = client.post("/api/settings", json={"master_volume": 80})
    assert r.status_code == 200
    assert r.json()["master_volume"] == 80
    assert client.get("/api/settings").json()["master_volume"] == 80
    assert json.loads(_settings._SETTINGS_PATH.read_text(encoding="utf-8"))["master_volume"] == 80


@pytest.mark.parametrize("level", [0, 100])
def test_both_ends_are_allowed(client, level):
    assert client.post("/api/settings", json={"master_volume": level}).status_code == 200
    assert client.get("/api/settings").json()["master_volume"] == level


@pytest.mark.parametrize("bad", [-1, 101, 50.5, "70", True, None, [1], float("inf")])
def test_a_bad_value_is_refused_and_changes_nothing(client, bad):
    client.post("/api/settings", json={"master_volume": 30})
    body = json.dumps({"master_volume": bad, "max_duration_sec": 600}, allow_nan=True)
    r = client.post("/api/settings", content=body, headers={"Content-Type": "application/json"})
    assert r.status_code == 422
    after = client.get("/api/settings").json()
    assert after["master_volume"] == 30
    assert after["max_duration_sec"] != 600


@pytest.mark.parametrize("saved", ["loud", None, True, [], {}, "70"])
def test_an_unusable_saved_value_reads_as_the_default(client, saved):
    _settings._ensure()["master_volume"] = saved
    assert _settings.get_master_volume() == 50


def test_an_out_of_range_saved_value_is_clamped(client):
    _settings._ensure()["master_volume"] = 900
    assert _settings.get_master_volume() == 100
    _settings._ensure()["master_volume"] = -4
    assert _settings.get_master_volume() == 0


def test_an_install_without_the_key_reads_as_today(client):
    _settings._ensure().pop("master_volume", None)
    assert client.get("/api/settings").json()["master_volume"] == 50
