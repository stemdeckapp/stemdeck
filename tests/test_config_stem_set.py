"""GET /api/config: the stems the Extract row offers, and which set makes them.

    {"stem_names", "extra_stem_names", "active_stems", "stem_set",
     "locked_stems", "locked_reason"}

stem_set is "deformer" as soon as one stem is saved on a DeFormer that can run
here: a job that picks a part runs one DeFormer for the whole song
(stem_models.promote_for_parts), so active_stems is the thirteen leaves (guitar
and other as their DeFormer parts, in the Extract row's order). A DeFormer
chosen that cannot run here (no engine, no weights, MPS, memory too small)
leaves "classic" and the classic six, with locked_stems (the parts, shown
greyed) and locked_reason ("cannot_run", "not_set_up" or "no_fit"). No
DeFormer chosen: no locked_stems, no reason. stem_names stays the classic six
for the clients that read it.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.api import config as config_api
from app.core import device_reason, stem_models
from app.core import settings as _settings
from app.core.config import EXTRA_STEM_NAMES, STEM_NAMES
from app.core.stem_models import MODELS, SELECTABLE_STEMS
from app.core.stem_parts import NATIVE_PARENTS, NATIVE_PART_NAMES
from app.main import app

DM = "deformer_m"
DS = "deformer_s"
SIX = "htdemucs_6s"
CLASSIC_SIX = ["vocals", "drums", "bass", "guitar", "piano", "other"]
# The Extract row's order (static/js/stemRow.js STEM_ROW).
LEAVES = [
    "vocals",
    "bass",
    "guitar_acoustic",
    "guitar_electric",
    "strings",
    "sitar",
    "drums",
    "pitched_percussion",
    "piano",
    "keys",
    "wind",
    "sfx",
    "rest",
]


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
    _settings.set_deformer_cpu(True)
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


@pytest.mark.parametrize("model", [DM, DS])
def test_one_deformer_for_all_five_stems_offers_the_parts(client, model):
    _choose(_all(model))
    body = client.get("/api/config").json()
    assert body["stem_set"] == "deformer"
    # The job keeps the parts: guitar and other are offered as them.
    assert body["active_stems"] == LEAVES
    # The clients that read stem_names keep the six.
    assert body["stem_names"] == CLASSIC_SIX


def test_the_leaves_are_the_six_with_guitar_and_other_as_their_parts():
    leaves = list(config_api.PART_STEMS)
    assert leaves == LEAVES
    assert len(leaves) == len(set(leaves)) == 13
    assert set(leaves) == (set(STEM_NAMES) - set(NATIVE_PARENTS)) | set(NATIVE_PART_NAMES)


def test_both_deformer_sizes_mixed_make_one_deformer_and_keep_the_parts(client):
    # The job promotes the plan to one DeFormer (the larger), so the parts
    # are offered.
    _choose({**_all(DM), "bass": DS, "piano": DS})
    body = client.get("/api/config").json()
    assert body["stem_set"] == "deformer"
    assert body["active_stems"] == LEAVES
    assert body["locked_stems"] == []


@pytest.mark.parametrize("stem", SELECTABLE_STEMS)
def test_one_stem_on_a_deformer_lists_every_part(client, stem):
    # The maintainer's case: DeFormer for guitar only, the rest on auto.
    _choose({stem: DS})
    body = client.get("/api/config").json()
    assert body["stem_set"] == "deformer"
    assert body["active_stems"] == LEAVES
    assert body["locked_reason"] is None


def test_a_deformer_with_other_models_on_the_rest_offers_the_parts(client):
    _choose({**_all(SIX), "guitar": DM})
    assert client.get("/api/config").json()["active_stems"] == LEAVES


def test_no_deformer_chosen_shows_no_extra_instrument_and_nothing_locked(client):
    _choose(_all(SIX))
    body = client.get("/api/config").json()
    assert body["active_stems"] == CLASSIC_SIX
    assert body["locked_stems"] == []
    assert body["locked_reason"] is None


def test_a_deformer_that_is_not_set_up_shows_the_parts_locked(client, machine):
    # Saved while the weights were there; then the folder went, or the terms
    # were taken back: the plan falls back to the recommendation.
    _choose({**_all(SIX), "guitar": DM})
    machine(available=lambda model_id: model_id in MODELS and model_id != DM)
    body = client.get("/api/config").json()
    assert body["stem_set"] == "classic"
    assert body["active_stems"] == CLASSIC_SIX
    assert body["locked_stems"] == [s for s in LEAVES if s not in CLASSIC_SIX]
    assert body["locked_reason"] == "not_set_up"


def test_deformer_on_mps_locks_the_parts(client, machine):
    _choose({"guitar": DM})
    machine("mps")
    body = client.get("/api/config").json()
    assert body["stem_set"] == "classic"
    assert body["locked_reason"] == "no_fit"
    assert body["locked_stems"]


def test_a_gpu_too_small_locks_the_parts_until_it_fits(client, machine):
    _choose({"guitar": DM})
    machine("cuda", memory_mb=MODELS[DM].min_vram_mb - 1)
    body = client.get("/api/config").json()
    assert body["stem_set"] == "classic"
    assert body["active_stems"] == CLASSIC_SIX
    assert body["locked_reason"] == "no_fit"
    machine("cuda", memory_mb=MODELS[DM].min_vram_mb)
    body = client.get("/api/config").json()
    assert body["stem_set"] == "deformer"
    assert body["active_stems"] == LEAVES
    assert body["locked_stems"] == []


def test_a_cpu_without_the_switch_locks_the_parts(client, machine):
    _settings.set_deformer_cpu(False)
    _choose({"guitar": DS})
    machine("cpu")
    assert client.get("/api/config").json()["locked_reason"] == "no_fit"


def test_an_install_without_the_engine_locks_the_parts(client, machine, monkeypatch):
    _choose({"guitar": DM})
    monkeypatch.setattr(stem_models, "deformer_installed", lambda: False)
    machine(available=lambda model_id: model_id in MODELS and model_id not in (DM, DS))
    assert client.get("/api/config").json()["locked_reason"] == "cannot_run"


def test_the_device_is_not_probed_unless_a_choice_is_deformer(client, monkeypatch):
    calls = []

    def probe():
        calls.append(1)
        return "cpu"

    monkeypatch.setattr(_settings, "get_demucs_device", probe)
    _choose({**_all(SIX), "vocals": "auto"})
    assert client.get("/api/config").json()["stem_set"] == "classic"
    assert calls == []
    _choose({"guitar": DM})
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
    assert body["locked_stems"] == []


# ── promote_for_parts: what a mixed plan does when a part is picked ──


def test_promote_makes_one_deformer_for_every_stem():
    plan = {**_all(SIX), "guitar": DS}
    out = stem_models.promote_for_parts(plan)
    assert out == _all(DS)
    assert stem_models.single_deformer(out) == DS
    assert plan["vocals"] == SIX  # the given plan is not changed


def test_promote_takes_the_larger_when_both_are_named():
    assert stem_models.promote_for_parts({**_all(DS), "bass": DM}) == _all(DM)


def test_promote_leaves_a_plan_with_no_deformer_alone():
    assert stem_models.promote_for_parts(_all(SIX)) == _all(SIX)


def test_the_set_names_are_the_two_the_page_knows():
    assert (config_api.STEM_SET_CLASSIC, config_api.STEM_SET_DEFORMER) == ("classic", "deformer")
