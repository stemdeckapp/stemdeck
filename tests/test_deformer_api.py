"""Settings for DeFormer over the API (app/api/config.py): the weights folder
the person brings and the terms they accept, mirrored from MuScriptor's.

    GET    /api/models/deformer
    POST   /api/models/deformer        {"folder", "accept_terms": true}
    DELETE /api/models/deformer
    POST   /api/models/deformer/terms  {"accepted": bool}

Every refusal is {"detail": <fixed sentence>, "code"} and never names the
path. Pins are a few bytes of the test's own (fake_pins); every folder is a
tmp_path.
"""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from app.api import config as config_api
from app.core import config, model_get, stem_models
from app.core import settings as _settings
from app.main import app
from tests.test_deformer_weights import S_BYTES, install_fake_pins, write_weights


@pytest.fixture
def client(monkeypatch):
    """A client on the computer StemDeck runs on, which may choose any local
    folder. TestClient's peer is "testclient", which the host check would
    read as another device; the test for that case sets it back."""
    monkeypatch.setattr(config_api, "_from_host", lambda request: True)
    with TestClient(app) as c:
        yield c


@pytest.fixture
def fake_pins(monkeypatch):
    return install_fake_pins(monkeypatch)


@pytest.fixture
def installed(monkeypatch):
    """This install can run DeFormer (torch 2.6 or later, the vendored code)."""
    monkeypatch.setattr(stem_models, "deformer_installed", lambda: True)


def _set(client, folder, accept=True):
    return client.post("/api/models/deformer", json={"folder": str(folder), "accept_terms": accept})


def test_nothing_is_set_up_at_first(client, fake_pins, installed):
    body = client.get("/api/models/deformer").json()
    assert body["state"] == "not_set" and body["error"] is None
    assert body["folder"] is None and body["terms_accepted"] is False
    assert body["installable"] is True
    assert body["models"] == {
        "deformer_m": {
            "file": "deformer_m.pt",
            "size": len(fake_pins["deformer_m"]),
            "ready": False,
        },
        "deformer_s": {
            "file": "deformer_s.pt",
            "size": len(fake_pins["deformer_s"]),
            "ready": False,
        },
    }
    assert body["suggested_folder"] == str(config.MODELS_DIR / "deformer")
    settings = client.get("/api/settings").json()
    assert (settings["deformer_terms"], settings["deformer_dir_set"]) == (False, False)
    assert not stem_models.model_available("deformer_m")


def test_a_folder_with_the_terms_accepted_makes_the_model_available(
    client, tmp_path, fake_pins, installed
):
    folder = write_weights(tmp_path / "w")
    r = _set(client, folder)
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["state"] == "ready" and body["terms_accepted"] is True
    assert body["folder"] == str(folder.resolve())
    assert body["models"]["deformer_m"]["ready"] is True
    assert body["models"]["deformer_s"]["ready"] is False
    assert stem_models.model_available("deformer_m")
    assert not stem_models.model_available("deformer_s")
    settings = client.get("/api/settings").json()
    assert (settings["deformer_terms"], settings["deformer_dir_set"]) == (True, True)
    assert str(folder) not in json.dumps(settings)


def test_a_folder_without_the_terms_is_refused_and_nothing_is_kept(
    client, tmp_path, fake_pins, installed
):
    folder = write_weights(tmp_path / "w")
    for accept in (False, None):
        body = {"folder": str(folder)}
        if accept is not None:
            body["accept_terms"] = accept
        r = client.post("/api/models/deformer", json=body)
        assert r.status_code == 400
        assert r.json() == {
            "detail": "Accept the DeFormer weights' terms to use them.",
            "code": "terms",
        }
    assert _settings.get_deformer_dir() is None and not _settings.get_deformer_terms()


@pytest.mark.parametrize(
    "make,status,code",
    [
        (lambda p: p / "missing", 422, "not_a_folder"),
        (lambda p: "\\\\server\\share\\deformer", 422, "network"),
        (lambda p: (p / "empty").mkdir() or p / "empty", 422, "missing_files"),
        (lambda p: write_weights(p / "bad", m=b"not the published file"), 422, "unknown_weights"),
    ],
)
def test_a_folder_that_cannot_be_used_answers_a_fixed_code(
    client, tmp_path, fake_pins, installed, make, status, code
):
    value = make(tmp_path)
    r = _set(client, value)
    assert r.status_code == status
    body = r.json()
    assert body["code"] == code
    assert set(body) == {"detail", "code"}
    assert str(tmp_path) not in r.text and tmp_path.name not in r.text
    assert _settings.get_deformer_dir() is None and not _settings.get_deformer_terms()


def test_from_another_device_only_a_folder_in_the_models_folder(
    client, tmp_path, fake_pins, installed, monkeypatch
):
    monkeypatch.setattr(config_api, "_from_host", lambda request: False)
    outside = write_weights(tmp_path / "elsewhere")
    r = _set(client, outside)
    assert (r.status_code, r.json()["code"]) == (403, "outside")
    inside = write_weights(config.MODELS_DIR / "deformer")
    r = _set(client, inside)
    assert r.status_code == 200, r.text
    assert r.json()["anywhere"] is False


@pytest.mark.parametrize(
    "body",
    [
        {"folder": "x" * 1025, "accept_terms": True},
        {"folder": "", "accept_terms": True},
        {"folder": 3, "accept_terms": True},
        {"folder": "C:/w", "accept_terms": "true"},
        {"folder": "C:/w", "accept_terms": True, "extra": 1},
    ],
)
def test_a_malformed_folder_body_is_422(client, fake_pins, body):
    assert client.post("/api/models/deformer", json=body).status_code == 422
    assert _settings.get_deformer_dir() is None


def test_forgetting_the_folder_keeps_its_files(client, tmp_path, fake_pins, installed):
    folder = write_weights(tmp_path / "w")
    _set(client, folder)
    r = client.delete("/api/models/deformer")
    assert r.status_code == 200
    assert r.json()["state"] == "not_set" and r.json()["folder"] is None
    assert (folder / "deformer_m.pt").is_file()
    assert not stem_models.model_available("deformer_m")


# ── the terms ──


def test_taking_the_terms_back_makes_every_deformer_choice_fall_back(
    client, tmp_path, fake_pins, installed
):
    folder = write_weights(tmp_path / "w", s=S_BYTES)
    _set(client, folder)
    r = client.post("/api/settings", json={"stem_models": {"drums": "deformer_m"}})
    assert r.status_code == 200, r.text
    on = stem_models.DeformerPolicy(cpu=True)
    plan = stem_models.resolve({"drums": "deformer_m"}, "cpu", None, 65536, on)
    assert plan["drums"] == "deformer_m"
    _settings.set_deformer_cpu(True)

    r = client.post("/api/models/deformer/terms", json={"accepted": False})
    assert r.status_code == 200
    assert r.json()["terms_accepted"] is False
    assert not stem_models.model_available("deformer_m")
    # The choice is kept, and the next job runs the recommendation instead.
    assert _settings.get_stem_model_choices()["drums"] == "deformer_m"
    assert _settings.resolve_stem_models("cpu")["drums"] == "htdemucs_6s"
    assert _settings.get_deformer_dir() == str(folder.resolve())

    r = client.post("/api/models/deformer/terms", json={"accepted": True})
    assert r.json()["terms_accepted"] is True
    assert _settings.resolve_stem_models("cpu")["drums"] == "deformer_m"


@pytest.mark.parametrize(
    "body",
    [{"accepted": "true"}, {"accepted": 1}, {"accepted": None}, {}, {"accepted": True, "x": 1}],
)
def test_only_a_json_boolean_sets_the_terms(client, fake_pins, body):
    r = client.post("/api/models/deformer/terms", json=body)
    assert r.status_code == 422
    assert _settings.get_deformer_terms() is False


def test_a_choice_of_deformer_is_refused_until_it_is_set_up(client, fake_pins, installed):
    r = client.post("/api/settings", json={"stem_models": {"vocals": "deformer_m"}})
    assert r.status_code == 422
    assert r.json()["detail"] == "stem_models.vocals: deformer_m is not available on this install"


# ── the Models list ──


def test_the_models_list_never_offers_a_download_for_deformer(
    client, tmp_path, fake_pins, installed
):
    models = {m["id"]: m for m in client.get("/api/models").json()["models"]}
    for model_id in ("deformer_m", "deformer_s"):
        entry = models[model_id]
        assert (entry["state"], entry["downloadable"], entry["download_bytes"]) == (
            "not_set",
            False,
            None,
        )
        assert entry["available"] is True
        assert model_get.plan_for(model_id) is None
    r = client.post("/api/models/deformer_m/download")
    assert (r.status_code, r.json()["code"]) == (404, "not_found")

    folder = write_weights(tmp_path / "w")
    _set(client, folder)
    text = client.get("/api/models").text
    models = {m["id"]: m for m in json.loads(text)["models"]}
    assert models["deformer_m"]["state"] == "downloaded"
    assert models["deformer_m"]["size_bytes"] == len(fake_pins["deformer_m"])
    assert models["deformer_s"]["state"] == "not_set"
    assert str(tmp_path) not in text and ".pt" not in text

    # A checked file replaced by another of the same name reads as invalid.
    (folder / "deformer_m.pt").write_bytes(b"changed")
    models = {m["id"]: m for m in client.get("/api/models").json()["models"]}
    assert models["deformer_m"]["state"] == "invalid"
    assert client.get("/api/models/deformer").json()["state"] == "invalid"
    assert client.get("/api/models/deformer").json()["error"] == "unknown_weights"
