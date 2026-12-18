"""GET /api/config: the stems the Extract row offers, and which set makes them.

    {"stem_names", "extra_stem_names", "active_stems", "stem_set"}

stem_set is "deformer" exactly when the plan the next job would run has a
DeFormer for all five selectable stems; anything else is "classic". A
DeFormer choice that cannot run here resolves to the recommendation, which
is never a DeFormer, so it counts as classic. stem_names stays the classic
six for the clients that read it, and active_stems is the six for both sets
while the twelve native DeFormer stems are not saved.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.api import config as config_api
from app.core import device_reason, stem_models
from app.core import settings as _settings
from app.core.config import EXTRA_STEM_NAMES, STEM_NAMES
from app.core.stem_models import MODELS, SELECTABLE_STEMS
from app.main import app

DM = "deformer_m"
DS = "deformer_s"
SIX = "htdemucs_6s"
CLASSIC_SIX = ["vocals", "drums", "bass", "guitar", "piano", "other"]


@pytest.fixture
def machine(monkeypatch):
    """Every built-in model available, and the device the next job runs on.
    Returns a setter for the device, the GPU memory and the availability."""
    state = {"available": lambda model_id: model_id in MODELS}
    monkeypatch.setattr(stem_models, "model_available", lambda m: state["available"](m))

    def set_machine(device: str = "cpu", memory_mb: int | None = 16384, available=None) -> None:
        monkeypatch.setattr(_settings, "get_demucs_device", lambda: device)
        gpu = {"name": "NVIDIA GeForce RTX 3080", "memory_mb": memory_mb}
        monkeypatch.setattr(device_reason, "nvidia_gpu", lambda: gpu)
        if available is not None:
            state["available"] = available

    set_machine()
    return set_machine


@pytest.fixture
def client(machine):
    with TestClient(app) as c:
        yield c


def _choose(plan: dict[str, str]) -> None:
    _settings.set_stem_model_choices(plan)


def _all(model_id: str) -> dict[str, str]:
    return dict.fromkeys(SELECTABLE_STEMS, model_id)


def test_the_classic_six_by_default(client):
    body = client.get("/api/config").json()
    assert body["stem_names"] == CLASSIC_SIX == list(STEM_NAMES)
    assert body["extra_stem_names"] == list(EXTRA_STEM_NAMES)
    assert body["active_stems"] == CLASSIC_SIX
    assert body["stem_set"] == "classic"


def test_deformer_for_all_five_stems_is_the_deformer_set(client):
    _choose(_all(DM))
    body = client.get("/api/config").json()
    assert body["stem_set"] == "deformer"
    # This phase saves only the classic stems, whatever the set.
    assert body["active_stems"] == CLASSIC_SIX
    assert body["stem_names"] == CLASSIC_SIX


def test_both_deformer_sizes_mixed_still_count(client):
    _choose({**_all(DM), "bass": DS, "piano": DS})
    assert client.get("/api/config").json()["stem_set"] == "deformer"


def test_one_stem_on_another_model_is_classic(client):
    _choose({**_all(DM), "drums": SIX})
    assert client.get("/api/config").json()["stem_set"] == "classic"


def test_a_deformer_that_is_not_available_counts_as_classic(client, machine):
    # Saved while the weights were there; then the folder went, or the terms
    # were taken back: the plan falls back to the recommendation.
    _choose(_all(DM))
    machine(available=lambda model_id: model_id in MODELS and model_id != DM)
    assert client.get("/api/config").json()["stem_set"] == "classic"


def test_deformer_on_mps_counts_as_classic(client, machine):
    _choose(_all(DM))
    machine("mps")
    assert client.get("/api/config").json()["stem_set"] == "classic"


def test_a_gpu_too_small_counts_as_classic(client, machine):
    _choose(_all(DM))
    machine("cuda", memory_mb=MODELS[DM].min_vram_mb - 1)
    assert client.get("/api/config").json()["stem_set"] == "classic"
    machine("cuda", memory_mb=MODELS[DM].min_vram_mb)
    assert client.get("/api/config").json()["stem_set"] == "deformer"


def test_the_device_is_not_probed_unless_every_choice_is_deformer(client, monkeypatch):
    calls = []

    def probe():
        calls.append(1)
        return "cpu"

    monkeypatch.setattr(_settings, "get_demucs_device", probe)
    _choose({**_all(DM), "vocals": "auto"})
    assert client.get("/api/config").json()["stem_set"] == "classic"
    assert calls == []
    _choose(_all(DM))
    assert client.get("/api/config").json()["stem_set"] == "deformer"
    assert calls == [1]


def test_an_error_answers_classic_and_still_draws_the_row(client, monkeypatch):
    _choose(_all(DM))

    def broken(device):
        raise RuntimeError("no plan")

    monkeypatch.setattr(_settings, "resolve_stem_models", broken)
    body = client.get("/api/config").json()
    assert body["stem_set"] == "classic"
    assert body["active_stems"] == CLASSIC_SIX


def test_the_set_names_are_the_two_the_page_knows():
    assert (config_api.STEM_SET_CLASSIC, config_api.STEM_SET_DEFORMER) == ("classic", "deformer")
