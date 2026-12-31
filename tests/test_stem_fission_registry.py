"""Stem Fission in the separation model registry (app/core/stem_models.py).

Offered for vocals, drums and bass only, never recommended ("auto" never picks
it), never speed tested, and held to a device rule: CUDA with enough graphics
memory, the CPU for Small only, never Apple MPS. A choice that cannot run here
resolves to the recommendation, so a job always runs something this install
has. No weights, no network: the pins are constants.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

from app.core import settings as _settings
from app.core import speed_test, stem_models
from app.core.stem_models import CHOICES, MODELS, PREFERENCE, SELECTABLE_STEMS, passes, resolve

SMALL, LARGE = "stem_fission_small", "stem_fission_large"
BOTH = (SMALL, LARGE)
FISSION_STEMS = ("vocals", "drums", "bass")
SIX, FT, KIM = "htdemucs_6s", "htdemucs_ft", "kim_mel_roformer"
DEVICES = ("cuda", "mps", "cpu", "xpu")
VRAMS = (None, 512, 2048, 4095, 4096, 8191, 8192, 24576, 81920)
ROOT = Path(__file__).resolve().parent.parent


@pytest.fixture
def installed(monkeypatch):
    """This install has torch 2.6 and the vendored code."""
    monkeypatch.setattr(stem_models, "stem_fission_installed", lambda: True)


@pytest.fixture
def downloaded(monkeypatch):
    """Both models' weights are on disk."""
    real = stem_models.model_downloaded
    monkeypatch.setattr(
        stem_models, "model_downloaded", lambda model_id: model_id in BOTH or real(model_id)
    )


# ── the registry itself ──


def test_both_models_are_registered_for_vocals_drums_and_bass_only():
    for model_id in BOTH:
        model = MODELS[model_id]
        assert model.engine == "stem_fission" and model.requires == "stem_fission"
        assert model.stems == frozenset(FISSION_STEMS)
        assert model.license == "MIT"
        assert model.recommend_on == frozenset()
        assert model.brought is None
        assert model.speed_tested is False
        assert model.note_key == f"settings.stemModels.note.{model.id}"
        assert model.gpu_rtf is not None and model.cpu_rtf > 0
    for stem in SELECTABLE_STEMS:
        offered = {m for m in BOTH if m in CHOICES[stem]}
        assert offered == (set(BOTH) if stem in FISSION_STEMS else set()), stem
    for stem in FISSION_STEMS:
        # After what StemDeck fetches itself, before DeFormer.
        ids = CHOICES[stem]
        assert ids.index(SMALL) + 1 == ids.index(LARGE)
        assert ids.index(LARGE) < ids.index("deformer_m")
        assert ids[0] == SIX


def test_the_device_floors_are_the_measured_ones():
    assert MODELS[SMALL].min_vram_mb == 4096
    assert MODELS[LARGE].min_vram_mb == 8192
    # Measured on the CPU: peak 7.53 GB on a 202 s song, plus 25 percent, up to 10 GiB.
    assert MODELS[SMALL].min_ram_mb == 10240
    assert MODELS[LARGE].min_ram_mb is None
    assert MODELS[SMALL].cpu_rtf == 8.3
    assert MODELS[SMALL].cpu_ok is True
    assert MODELS[LARGE].cpu_ok is False


def test_the_pins_are_the_published_files_of_one_revision():
    revision = "42d524af9997186360cc6a5dcc227c6100ac178a"
    assert revision == stem_models.STEM_FISSION_REVISION
    expected = {
        SMALL: {
            "stem-fission-v1-Small-encoder-da2aaa09.pt": (
                "da2aaa09c546e89a4cb7329797e0dc8c7430befb42652e62fe184f6b71b3ceee",
                1_612_655_987,
            ),
            "stem-fission-v1-Small-separator-967e9642.pt": (
                "967e9642af28005e741453542be00846cccb0dbd58bff67c0164514f60ebcef3",
                161_745_483,
            ),
        },
        LARGE: {
            "stem-fission-v1-Large-encoder-8045edcd.pt": (
                "8045edcdb23bb2c459b9a8ffc6d4654a3938d0bc255d7e64f1b551ba56318269",
                3_358_700_595,
            ),
            "stem-fission-v1-Large-vocals-9b7b98a7.pt": (
                "9b7b98a72ad7f755ece33f4487fbeaedb1675a5706ea5548097a0d4332ce6331",
                259_305_076,
            ),
            "stem-fission-v1-Large-drums-d6cba0a7.pt": (
                "d6cba0a7d0a549e09a0ade99a0e9678b76b4d3e05b6840b868324fe23a35fac2",
                259_293_975,
            ),
            "stem-fission-v1-Large-bass-ebeedc44.pt": (
                "ebeedc44bbda1b64a4640c20b218326ae4bb34ce2ac99e070b604f1d72b54f5d",
                259_293_690,
            ),
        },
    }
    for model_id, files in expected.items():
        got = {f.relpath.removeprefix("stem_fission/"): f for f in MODELS[model_id].files}
        assert set(got) == set(files)
        for name, (sha256, size) in files.items():
            f = got[name]
            assert (f.sha256, f.size, f.root) == (sha256, size, "models")
            assert (
                f.url == f"https://huggingface.co/facebook/stem-fission/resolve/{revision}/{name}"
            )
            # The name carries the first 8 hex of the hash, as upstream names it.
            assert re.search(rf"-{sha256[:8]}\.pt$", name)
    assert MODELS[SMALL].download_bytes == 1_774_401_470
    assert MODELS[LARGE].download_bytes == 4_136_593_336
    assert MODELS[SMALL].download_bytes + MODELS[LARGE].download_bytes == 5_910_994_806
    # The encoders are not shared: no file is in both models.
    assert not {f.relpath for f in MODELS[SMALL].files} & {f.relpath for f in MODELS[LARGE].files}


def test_the_pins_match_the_vendored_manifests_revision():
    manifest = json.loads(
        (ROOT / "app" / "_vendor" / "stem_fission" / "manifest.json").read_text(encoding="utf-8")
    )
    assert manifest["weights"]["revision"] == stem_models.STEM_FISSION_REVISION


def test_the_code_file_looked_for_is_in_the_vendored_copy():
    assert stem_models.STEM_FISSION_CODE.is_file()


# ── never a preference, never picked by auto ──


def test_fission_is_never_a_preference_or_recommended():
    for stem, prefs in PREFERENCE.items():
        assert not set(BOTH) & set(prefs), stem
    assert all(not MODELS[m].recommend_on for m in BOTH)


@pytest.mark.usefixtures("installed")
def test_auto_never_picks_fission_on_any_machine(monkeypatch):
    """Even with both installed and every model available, on every device and
    memory size, with nothing saved and with "auto" saved."""
    assert stem_models.model_available(SMALL) and stem_models.model_available(LARGE)
    monkeypatch.setattr(stem_models, "model_available", lambda model_id: model_id in MODELS)
    for device in DEVICES:
        for vram in VRAMS:
            for stem in SELECTABLE_STEMS:
                assert stem_models.recommended(stem, device, vram) not in BOTH
            for choices in (None, dict.fromkeys(SELECTABLE_STEMS, "auto")):
                plan = resolve(choices, device, vram)
                assert not set(BOTH) & set(plan.values())
    assert not set(BOTH) & set(_settings.recommended_stem_models("cpu").values())
    assert not set(BOTH) & set(_settings.resolve_stem_models("cpu").values())


def test_the_speed_test_never_times_or_plans_fission():
    # Exactly the models a saved result held before Fission existed.
    assert stem_models.SPEED_TESTED == (SIX, FT, KIM)
    measured = {speed_test.MEASURED_MODEL: {"rtf": 0.07, "peak_mb": 600}}
    for device in ("cuda", "cpu"):
        table = speed_test.device_table(device, measured)
        assert set(table) == {SIX, FT, KIM}
        for kim_ok in (True, False):
            for plan in speed_test.plans(table, kim_ok):
                assert plan.vocals in (SIX, KIM)
                assert not set(BOTH) & set(plan.stems().values())
            assert not set(BOTH) & set(speed_test.choose_plan(table, kim_ok).stems().values())


def test_a_saved_speed_test_from_before_fission_stays_valid():
    table = {
        model_id: {"rtf": 0.5, "measured": model_id == speed_test.MEASURED_MODEL}
        for model_id in (SIX, FT, KIM)
    }
    for entry in table.values():
        if not entry["measured"]:
            entry["estimated_from"] = speed_test.MEASURED_MODEL
    cleaned = speed_test._clean_table(table)
    assert cleaned is not None and set(cleaned) == {SIX, FT, KIM}


def test_a_hand_edited_speed_test_cannot_steer_auto_to_fission():
    devices = {"cuda": {}}
    good = {
        "device": "cuda",
        "stems": dict.fromkeys(SELECTABLE_STEMS, SIX),
        "estimate_minutes_4min": 1.0,
        "reason": "fits",
    }
    assert speed_test._clean_recommendation(good, devices) is not None
    for model_id in BOTH:
        for stem in FISSION_STEMS:
            bad = {**good, "stems": {**good["stems"], stem: model_id}}
            assert speed_test._clean_recommendation(bad, devices) is None


@pytest.mark.usefixtures("installed")
def test_warmup_never_fetches_fission(monkeypatch):
    from app.pipeline import warmup

    monkeypatch.setattr(
        _settings,
        "resolve_stem_models",
        lambda device: {
            **dict.fromkeys(SELECTABLE_STEMS, SIX),
            **dict.fromkeys(FISSION_STEMS, LARGE),
        },
    )
    assert warmup._extra_models() == ()
    monkeypatch.setattr(
        _settings,
        "resolve_stem_models",
        lambda device: {**dict.fromkeys(SELECTABLE_STEMS, SIX), "vocals": KIM},
    )
    assert warmup._extra_models() == (KIM,)


# ── availability ──


def test_unavailable_below_torch_2_6_or_without_the_code(monkeypatch):
    monkeypatch.setattr(stem_models, "_package_dirs", lambda name: [Path(".")])
    monkeypatch.setattr(stem_models, "_torch_version", lambda: (2, 6))
    assert stem_models.stem_fission_installed()
    assert stem_models.model_available(SMALL) and stem_models.model_available(LARGE)
    # Intel macOS: torch 2.2.2.
    monkeypatch.setattr(stem_models, "_torch_version", lambda: (2, 2))
    assert not stem_models.stem_fission_installed()
    assert not stem_models.model_available(SMALL)
    monkeypatch.setattr(stem_models, "_torch_version", lambda: None)
    assert not stem_models.stem_fission_installed()
    monkeypatch.setattr(stem_models, "_torch_version", lambda: (2, 7))
    monkeypatch.setattr(stem_models, "_package_dirs", lambda name: [])
    assert not stem_models.stem_fission_installed()
    monkeypatch.setattr(stem_models, "_package_dirs", lambda name: [Path(".")])
    monkeypatch.setattr(stem_models, "STEM_FISSION_CODE", ROOT / "no" / "such" / "pipeline.py")
    assert not stem_models.stem_fission_installed()


def test_fission_is_never_a_choice_while_unavailable(monkeypatch):
    monkeypatch.setattr(stem_models, "stem_fission_installed", lambda: False)
    plan = resolve(dict.fromkeys(SELECTABLE_STEMS, LARGE), "cuda", 24576)
    assert not set(BOTH) & set(plan.values())
    with pytest.raises(ValueError):
        _settings.check_stem_model_choices({"vocals": SMALL})


# ── the device rules ──


@pytest.mark.parametrize(
    ("model_id", "device", "vram", "ok"),
    [
        # CUDA: the floor is inclusive, unknown memory counts as enough.
        (SMALL, "cuda", 4096, True),
        (SMALL, "cuda", 4095, False),
        (SMALL, "cuda", 24576, True),
        (SMALL, "cuda", None, True),
        (LARGE, "cuda", 8192, True),
        (LARGE, "cuda", 8191, False),
        (LARGE, "cuda", 4096, False),
        (LARGE, "cuda", None, True),
        # CPU: Small only, and only with its system memory (below, with ram_mb);
        # here the memory is not known, which is not enough.
        (SMALL, "cpu", None, False),
        (LARGE, "cpu", None, False),
        (LARGE, "cpu", 81920, False),
        # Apple MPS and anything else: not offered.
        (SMALL, "mps", 81920, False),
        (LARGE, "mps", 81920, False),
        (SMALL, "xpu", None, False),
        (LARGE, "", None, False),
    ],
)
def test_fits(model_id, device, vram, ok):
    assert stem_models.fits(model_id, device, vram, None) is ok


@pytest.mark.parametrize(
    ("model_id", "device", "vram", "ram", "reason"),
    [
        (SMALL, "cuda", 24576, None, None),
        (SMALL, "cuda", 2048, None, "vram"),
        (LARGE, "cuda", 4096, None, "vram"),
        (LARGE, "cuda", None, None, None),
        (SMALL, "cpu", None, 16384, None),
        (SMALL, "cpu", None, 8192, "ram"),
        (SMALL, "cpu", None, None, "ram"),
        (LARGE, "cpu", None, 65536, "cpu"),
        (SMALL, "mps", None, None, "device"),
        (LARGE, "xpu", None, None, "device"),
    ],
)
def test_the_reason_a_fission_does_not_fit(model_id, device, vram, ram, reason):
    assert stem_models.fission_no_fit_reason(model_id, device, vram, ram) == reason
    catalog = stem_models.catalog(
        lead_backing_available=True,
        include_user=False,
        device=device,
        vram_mb=vram,
        ram_mb=ram,
    )
    entry = catalog["models"][model_id]
    assert entry["fits"] is (reason is None) and entry["fits_reason"] == reason
    assert entry["min_ram_mb"] == MODELS[model_id].min_ram_mb


def test_the_catalog_sends_no_fission_fit_without_a_device():
    catalog = stem_models.catalog(lead_backing_available=True, include_user=False)
    assert "fits" not in catalog["models"][LARGE]
    assert stem_models.fission_no_fit_reason("htdemucs_6s", "cpu", None, None) is None


@pytest.mark.parametrize(
    ("device", "vram", "ram", "ok"),
    [
        ("cpu", None, None, False),
        ("cpu", None, 8192, False),
        ("cpu", None, 10239, False),
        ("cpu", None, 10240, True),
        ("cpu", None, 65536, True),
        # The card's rule does not read the computer's memory, and the other way round.
        ("cuda", 4096, None, True),
        ("cuda", 4096, 2048, True),
        ("cuda", 2048, 65536, False),
    ],
)
def test_small_memory_floor_by_device(device, vram, ram, ok):
    assert stem_models.fits(SMALL, device, vram, ram) is ok


@pytest.mark.usefixtures("installed", "downloaded")
def test_a_choice_this_machine_cannot_run_resolves_to_the_recommendation():
    choices = dict.fromkeys(SELECTABLE_STEMS, "auto")
    for model_id, device, vram, ram, ok in (
        (SMALL, "cuda", 8192, None, True),
        (SMALL, "cuda", 2048, None, False),
        (SMALL, "cpu", None, 16384, True),
        (SMALL, "cpu", None, 8192, False),  # a small computer is never offered a crash
        (SMALL, "cpu", None, None, False),
        (SMALL, "mps", None, 16384, False),
        (LARGE, "cuda", 8192, None, True),
        (LARGE, "cuda", 6144, None, False),
        (LARGE, "cpu", None, 65536, False),
        (LARGE, "mps", None, 65536, False),
    ):
        plan = resolve({**choices, "vocals": model_id}, device, vram, ram)
        want = model_id if ok else stem_models.recommended("vocals", device, vram)
        assert plan["vocals"] == want, (model_id, device, vram, ram)
        assert plan["vocals"] != model_id or ok
        # Nothing else changed.
        for stem in SELECTABLE_STEMS[1:]:
            assert plan[stem] == stem_models.recommended(stem, device, vram)


@pytest.mark.usefixtures("installed")
def test_fission_is_not_a_choice_for_guitar_or_piano():
    for stem in ("guitar", "piano"):
        plan = resolve({stem: SMALL}, "cuda", 24576)
        assert plan[stem] == SIX
        with pytest.raises(ValueError):
            _settings.check_stem_model_choices({stem: SMALL})
    assert _settings.check_stem_model_choices({"vocals": SMALL, "drums": LARGE, "bass": SMALL}) == {
        "vocals": SMALL,
        "drums": LARGE,
        "bass": SMALL,
    }


# ── weights not downloaded ──


@pytest.mark.usefixtures("installed")
def test_a_choice_whose_weights_are_not_downloaded_resolves_to_the_recommendation(monkeypatch):
    """Settings may save the choice (model_available is code and torch only), so
    a person can pick the model and then download it; a job in between runs the
    recommendation, not a pass that would fail."""
    monkeypatch.setattr(stem_models, "model_downloaded", lambda model_id: False)
    choices = dict.fromkeys(FISSION_STEMS, SMALL)
    assert _settings.check_stem_model_choices({"vocals": SMALL, "drums": LARGE})
    for model_id in BOTH:
        assert stem_models.model_available(model_id)
        assert stem_models.weights_missing(model_id)
        assert not stem_models.model_runnable(model_id)
        plan = resolve({**choices, "vocals": model_id}, "cuda", 24576)
        assert not set(BOTH) & set(plan.values())
        assert plan["vocals"] == stem_models.recommended("vocals", "cuda", 24576)
    assert not stem_models.weights_missing(SIX)
    assert not stem_models.weights_missing("no_such_model")


@pytest.mark.usefixtures("installed")
def test_one_file_of_four_missing_is_not_downloaded(monkeypatch, tmp_path):
    monkeypatch.setattr(stem_models, "MODELS_DIR", tmp_path)
    for f in MODELS[LARGE].files[:-1]:
        path = stem_models.model_path(f)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"x" * 8)
    assert not stem_models.model_downloaded(LARGE)
    assert not stem_models.model_runnable(LARGE)
    assert resolve(dict.fromkeys(FISSION_STEMS, LARGE), "cuda", 24576)["vocals"] != LARGE


@pytest.mark.usefixtures("installed", "downloaded")
def test_downloaded_weights_make_it_a_choice_that_runs(monkeypatch):
    assert stem_models.model_runnable(SMALL) and stem_models.model_runnable(LARGE)
    plan = resolve(dict.fromkeys(FISSION_STEMS, LARGE), "cuda", 24576)
    assert [plan[s] for s in FISSION_STEMS] == [LARGE] * 3


def test_the_worker_spec_is_the_pins_and_the_folder(monkeypatch, tmp_path):
    monkeypatch.setattr(stem_models, "MODELS_DIR", tmp_path)
    with pytest.raises(ValueError):
        stem_models.stem_fission_worker_spec(SMALL)  # nothing downloaded
    with pytest.raises(ValueError):
        stem_models.stem_fission_worker_spec("htdemucs_6s")
    # Files of the pinned size count as downloaded: sparse ones.
    for f in MODELS[SMALL].files:
        stem_models.model_path(f).parent.mkdir(parents=True, exist_ok=True)
        with open(stem_models.model_path(f), "wb") as fh:
            fh.truncate(f.size)
    spec = stem_models.stem_fission_worker_spec(SMALL)
    assert spec["dir"] == str(tmp_path / "stem_fission")
    assert set(spec["files"]) == {f.relpath.rsplit("/", 1)[-1] for f in MODELS[SMALL].files}
    for f in MODELS[SMALL].files:
        entry = spec["files"][f.relpath.rsplit("/", 1)[-1]]
        assert (entry["size"], entry["sha256"]) == (f.size, f.sha256)
        assert isinstance(entry["mtime_ns"], int)
    # What the worker reads back is accepted as it is.
    from app.pipeline import stem_fission

    assert stem_fission.weights_set(SMALL, spec).model_id == SMALL


# ── the passes ──


@pytest.mark.usefixtures("installed", "downloaded")
def test_a_mixed_plan_runs_fission_on_the_mix_then_the_6s_on_the_rest():
    plan = resolve(dict.fromkeys(FISSION_STEMS, SMALL), "cuda", 24576)
    assert [plan[s] for s in SELECTABLE_STEMS] == [SMALL, SMALL, SMALL, SIX, SIX]
    assert passes(plan) == [
        (SMALL, "mix", ("vocals", "drums", "bass")),
        (SIX, "rest", ("guitar", "piano")),
    ]


def test_fission_for_one_stem_leaves_the_rest_to_the_6s():
    plan = dict.fromkeys(SELECTABLE_STEMS, SIX) | {"drums": LARGE}
    assert passes(plan) == [
        (LARGE, "mix", ("drums",)),
        (SIX, "rest", ("vocals", "bass", "guitar", "piano")),
    ]
    # Both sizes, and Kim: each non-Demucs model has its own pass on the mix.
    plan = {"vocals": KIM, "drums": LARGE, "bass": SMALL, "guitar": SIX, "piano": SIX}
    assert passes(plan) == [
        (KIM, "mix", ("vocals",)),
        (LARGE, "mix", ("drums",)),
        (SMALL, "mix", ("bass",)),
        (SIX, "rest", ("guitar", "piano")),
    ]


def test_fission_never_makes_a_deformer_style_single_pass():
    plan = dict.fromkeys(SELECTABLE_STEMS, SIX) | dict.fromkeys(FISSION_STEMS, LARGE)
    assert stem_models.single_deformer(plan) is None
    assert stem_models.promote_for_parts(plan) == plan
    assert stem_models.engine_of(LARGE) == "stem_fission"


# ── what Settings is told ──


def test_the_catalog_lists_fission_with_its_size_and_no_deformer_fields():
    catalog = stem_models.catalog(
        lead_backing_available=True,
        available=lambda model_id: True,
        downloaded=lambda model_id: False,
        include_user=False,
        device="cuda",
        vram_mb=24576,
    )
    for model_id, size in ((SMALL, 1_774_401_470), (LARGE, 4_136_593_336)):
        entry = catalog["models"][model_id]
        assert entry["engine"] == "stem_fission"
        assert entry["stems"] == sorted(FISSION_STEMS)
        assert entry["download_bytes"] == size
        assert entry["downloaded"] is False and entry["available"] is True
        assert entry["brought"] is False and entry["requires_terms"] is False
        assert entry["note_key"] == f"settings.stemModels.note.{model_id}"
        # "fits" with its reason, so Settings says the Fission reason and not
        # DeFormer's "needs 16 GB" text.
        assert entry["fits"] is True and entry["fits_reason"] is None
        assert entry["cpu_ok"] is (model_id == SMALL)
        assert entry["min_vram_mb"] == (4096 if model_id == SMALL else 8192)
    rows = {r["stem"]: r.get("choices") for r in catalog["stems"] if "choices" in r}
    for stem in SELECTABLE_STEMS:
        assert (SMALL in rows[stem]) == (stem in FISSION_STEMS)
        assert (LARGE in rows[stem]) == (stem in FISSION_STEMS)
