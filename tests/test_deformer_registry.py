"""DeFormer in the separation model registry (app/core/stem_models.py).

Offered for every stem, never recommended ("auto" never picks it), and
available only with the terms accepted and the person's own file checked.
A choice that cannot run here resolves to the recommendation, so a job
always runs something this install has.
"""

from __future__ import annotations

import pytest

from app.core import settings as _settings
from app.core import speed_test, stem_models
from app.core.stem_models import CHOICES, MODELS, PREFERENCE, SELECTABLE_STEMS, passes, resolve
from tests.test_deformer_weights import S_BYTES, install_fake_pins, write_weights

DM, DS = "deformer_m", "deformer_s"
SIX, FT, KIM = "htdemucs_6s", "htdemucs_ft", "kim_mel_roformer"
DEVICES = ("cuda", "mps", "cpu", "xpu")
VRAMS = (None, 512, 2048, 4096, 8192, 24576, 81920)


@pytest.fixture
def fake_pins(monkeypatch):
    return install_fake_pins(monkeypatch)


@pytest.fixture
def installed(monkeypatch):
    monkeypatch.setattr(stem_models, "deformer_installed", lambda: True)


@pytest.fixture
def ready(tmp_path, fake_pins, installed):
    """Both DeFormers set up: terms accepted, both files checked."""
    _settings.set_deformer_dir(str(write_weights(tmp_path / "w", s=S_BYTES)), root=None)
    _settings.set_deformer_terms(True)


# ── the registry itself ──


def test_two_deformers_offered_for_every_stem_after_the_others():
    m, s = MODELS[DM], MODELS[DS]
    assert list(MODELS).index(DM) < list(MODELS).index(DS)
    for model in (m, s):
        assert model.engine == "deformer" and model.requires == "deformer"
        assert model.stems == frozenset(SELECTABLE_STEMS)
        assert model.license == "CC BY-NC 4.0"
        assert model.files == () and model.download_bytes == 0
        assert model.recommend_on == frozenset()
        assert model.native == stem_models.DEFORMER_NATIVE
        assert model.note_key == f"settings.stemModels.note.{model.id}"
    assert (m.min_vram_mb, s.min_vram_mb) == (23000, 16000)
    assert (m.min_ram_mb, s.min_ram_mb) == (46000, 46000)
    for stem in SELECTABLE_STEMS:
        assert CHOICES[stem][-2:] == (DM, DS), stem
    assert stem_models.BROUGHT == (DM, DS)
    assert DM not in stem_models.SPEED_TESTED and DS not in stem_models.SPEED_TESTED


def test_the_native_slots_map_onto_the_classic_stems():
    assert len(stem_models.DEFORMER_NATIVE) == 12
    assert stem_models.NATIVE_TO_CLASSIC == {
        "drums": "drums",
        "bass": "bass",
        "vocals": "vocals",
        "piano": "piano",
        "ac_guitar": "guitar",
        "e_guitar": "guitar",
    }
    # The rest stays in "other", the residual.
    unmapped = set(stem_models.DEFORMER_NATIVE) - set(stem_models.NATIVE_TO_CLASSIC)
    assert unmapped == {"wind", "pitched_perc", "keys", "sitar", "sfx", "strings"}


def test_deformer_is_never_a_preference():
    for stem, prefs in PREFERENCE.items():
        assert DM not in prefs and DS not in prefs, stem


@pytest.mark.usefixtures("ready")
def test_auto_never_picks_deformer_on_any_machine(monkeypatch):
    """Even with both set up and every other model available, on every device
    and memory size."""
    assert stem_models.model_available(DM) and stem_models.model_available(DS)
    monkeypatch.setattr(
        stem_models,
        "model_available",
        lambda model_id: model_id in MODELS,
    )
    for device in DEVICES:
        for vram in VRAMS:
            for stem in SELECTABLE_STEMS:
                assert stem_models.recommended(stem, device, vram) not in (DM, DS)
            plan = resolve(dict.fromkeys(SELECTABLE_STEMS, "auto"), device, vram)
            assert DM not in plan.values() and DS not in plan.values()
    assert not {DM, DS} & set(_settings.recommended_stem_models("cpu").values())


# ── availability ──


def test_unavailable_until_terms_and_a_checked_file(tmp_path, fake_pins, installed):
    assert not stem_models.model_available(DM)
    _settings.set_deformer_terms(True)
    assert not stem_models.model_available(DM)
    _settings.set_deformer_dir(str(write_weights(tmp_path / "w")), root=None)
    assert stem_models.model_available(DM)
    assert not stem_models.model_available(DS)
    assert stem_models.model_installable(DS)
    _settings.set_deformer_terms(False)
    assert not stem_models.model_available(DM)


@pytest.mark.parametrize(
    "version,ok", [("2.6.0", True), ("2.10.1+cu128", True), ("2.5.1", False), ("2.2.2", False)]
)
def test_torch_older_than_2_6_cannot_run_it(monkeypatch, version, ok):
    import importlib.metadata

    monkeypatch.setattr(importlib.metadata, "version", lambda name: version)
    assert stem_models.deformer_installed() is ok


def test_no_vendored_code_no_deformer(monkeypatch, tmp_path):
    monkeypatch.setattr(stem_models, "DEFORMER_CODE", tmp_path / "missing.py")
    assert stem_models.deformer_installed() is False


# ── resolve ──


@pytest.mark.usefixtures("installed", "fake_pins")
@pytest.mark.parametrize("why", ["terms", "file"])
def test_a_deformer_choice_that_is_not_ready_resolves_to_the_recommendation(tmp_path, why):
    if why == "terms":
        _settings.set_deformer_dir(str(write_weights(tmp_path / "w")), root=None)
    else:
        _settings.set_deformer_terms(True)
    plan = resolve(dict.fromkeys(SELECTABLE_STEMS, DM), "cpu", None)
    assert plan == {stem: stem_models.recommended(stem, "cpu", None) for stem in SELECTABLE_STEMS}


@pytest.mark.usefixtures("ready")
@pytest.mark.parametrize("model", [DM, DS])
@pytest.mark.parametrize(
    ("device", "vram_mb", "ram_mb", "runs"),
    [
        ("cuda", 24576, None, True),  # a 24 GB card
        ("cuda", 65536, 8192, True),
        ("cuda", 10240, 65536, False),
        ("cuda", None, 65536, False),  # unknown GPU memory is not enough
        ("cpu", None, 46000, True),
        ("cpu", 24576, 45999, False),
        ("cpu", None, 16384, False),
        ("cpu", None, None, False),  # unknown system memory is not enough
        # Its STFT on MPS is not verified: treated as unsupported there.
        ("mps", None, 65536, False),
        ("xpu", 24576, 65536, False),
    ],
)
def test_deformer_runs_only_where_the_memory_is(model, device, vram_mb, ram_mb, runs):
    policy = stem_models.DeformerPolicy(cpu=True)
    plan = stem_models.resolve(
        dict.fromkeys(SELECTABLE_STEMS, model), device, vram_mb, ram_mb, policy
    )
    assert (set(plan.values()) == {model}) is runs
    if not runs:
        assert model not in plan.values()
    assert stem_models.fits(model, device, vram_mb, ram_mb, policy) is runs


@pytest.mark.usefixtures("ready")
@pytest.mark.parametrize(
    ("model", "vram_mb", "runs"),
    [
        # Each size has its own minimum: a 16 GB card runs S and not M.
        (DS, 16000, True),
        (DS, 16376, True),  # a 16 GB card
        (DS, 15999, False),
        (DM, 16376, False),
        (DM, 22999, False),
        (DM, 23000, True),
        (DM, 24564, True),  # a 24 GB card
    ],
)
def test_each_deformer_size_has_its_own_gpu_minimum(model, vram_mb, runs):
    assert stem_models.fits(model, "cuda", vram_mb, None, stem_models.DeformerPolicy()) is runs


def test_the_gpu_minimums_clear_the_reported_peaks_with_the_worker_headroom():
    """S peaked at 13,732 MiB and M at 20,274 MiB on one RTX 4090. The worker
    caps at the free memory less 1 GiB, so the free minimum has to be above
    peak + 1024, and the total above the free minimum."""
    for model, peak in ((MODELS[DS], 13732), (MODELS[DM], 20274)):
        assert model.min_free_vram_mb > peak + 1024
        assert model.min_vram_mb > model.min_free_vram_mb
    assert MODELS[DS].min_vram_mb < MODELS[DM].min_vram_mb
    assert MODELS[DS].min_free_vram_mb < MODELS[DM].min_free_vram_mb
    # The lowest limit a person may set is one the smallest size accepts.
    assert MODELS[DS].min_free_vram_mb <= stem_models.DEFORMER_MIN_VRAM_LIMIT_GB * 1024


def test_the_deformer_speeds_are_the_measured_ones_and_feed_the_estimate():
    assert (MODELS[DS].gpu_rtf, MODELS[DM].gpu_rtf) == (0.82, 2.0)
    from app.pipeline import stem_plan

    for model_id, rtf in ((DS, 0.82), (DM, 2.0)):
        assert stem_plan._weight(model_id, "cuda", False) == pytest.approx(rtf)


@pytest.mark.parametrize("model", [DM, DS])
@pytest.mark.parametrize(
    ("device", "policy", "runs"),
    [
        # Off the processor unless the person turns it on.
        ("cpu", {}, False),
        ("cpu", {"cpu": True}, True),
        ("cpu", {"cpu": True, "ram_limit_mb": 35000}, True),
        ("cpu", {"cpu": True, "ram_limit_mb": 34999}, False),
        ("cuda", {}, True),
        ("cuda", {"vram_limit_mb": 23552}, True),
        ("cuda", {"vram_limit_mb": 9999}, False),
        # The switch is about the processor only, and widens nothing on MPS.
        ("mps", {"cpu": True}, False),
    ],
)
def test_the_persons_choice_only_narrows_where_deformer_runs(model, device, policy, runs):
    chosen = stem_models.DeformerPolicy(**policy)
    assert stem_models.fits(model, device, 24576, 65536, chosen) is runs
    # A limit never makes a computer that is too small big enough.
    big = stem_models.DeformerPolicy(cpu=True, vram_limit_mb=99999, ram_limit_mb=99999)
    assert not stem_models.fits(model, device, 8192, 16384, big)


def test_the_memory_rule_holds_no_other_model():
    for model_id in MODELS:
        if model_id not in (DM, DS):
            assert stem_models.fits(model_id, "cuda", None, None), model_id


@pytest.mark.usefixtures("ready")
def test_the_worker_spec_carries_the_checked_file():
    spec = stem_models.deformer_worker_spec(DM)
    assert set(spec) == {"path", "size", "sha256", "mtime_ns"}
    assert spec["path"] == str(_settings.get_deformer_file(DM))
    assert spec["size"] == MODELS[DM].brought.size
    assert spec["sha256"] == MODELS[DM].brought.sha256
    with pytest.raises(ValueError):
        stem_models.deformer_worker_spec(SIX)
    _settings.set_deformer_terms(False)
    with pytest.raises(ValueError):
        stem_models.deformer_worker_spec(DM)


# ── passes ──


def test_all_five_on_deformer_is_one_pass_on_the_mix():
    assert passes(dict.fromkeys(SELECTABLE_STEMS, DM)) == [(DM, "mix", SELECTABLE_STEMS)]


def test_deformer_for_some_runs_first_and_demucs_takes_the_rest():
    plan = {"vocals": DM, "drums": SIX, "bass": SIX, "guitar": DM, "piano": SIX}
    assert passes(plan) == [
        (DM, "mix", ("vocals", "guitar")),
        (SIX, "rest", ("drums", "bass", "piano")),
    ]


def test_deformer_beside_kim_both_run_on_the_mix():
    plan = {"vocals": KIM, "drums": DM, "bass": DM, "guitar": DM, "piano": FT}
    assert passes(plan) == [
        (KIM, "mix", ("vocals",)),
        (DM, "mix", ("drums", "bass", "guitar")),
        (FT, "rest", ("piano",)),
    ]


def test_the_progress_bar_sizes_a_deformer_pass_by_its_registry_rtf():
    from app.pipeline import stem_plan

    plan = {"vocals": DM, "drums": SIX, "bass": SIX, "guitar": SIX, "piano": SIX}
    phases = stem_plan.phases(plan, "cpu", "standard")
    assert [p.model_id for p in phases] == [DM, SIX]
    share = MODELS[DM].cpu_rtf / (MODELS[DM].cpu_rtf + MODELS[SIX].cpu_rtf)
    assert phases[0].span == pytest.approx(share)


# ── the catalog ──


@pytest.mark.usefixtures("installed", "fake_pins")
def test_the_catalog_says_what_the_person_must_bring_and_never_a_path(tmp_path):
    catalog = stem_models.catalog(lead_backing_available=False)
    entry = catalog["models"][DM]
    assert entry["brought"] is True and entry["requires_terms"] is True
    assert entry["terms_accepted"] is False
    assert entry["installable"] is True
    assert entry["available"] is False and entry["downloaded"] is False
    assert entry["weights_file"] == "deformer_m.pt"
    assert entry["weights_bytes"] == MODELS[DM].brought.size
    assert entry["native"] == list(stem_models.DEFORMER_NATIVE)
    assert entry["license"] == "CC BY-NC 4.0"
    assert entry["source_url"] == "https://huggingface.co/facebook/DeFormer"
    assert entry["download_bytes"] == 0
    rows = {row["stem"]: row for row in catalog["stems"]}
    for stem in SELECTABLE_STEMS:
        assert rows[stem]["choices"][-2:] == [DM, DS]

    folder = write_weights(tmp_path / "w")
    _settings.set_deformer_dir(str(folder), root=None)
    _settings.set_deformer_terms(True)
    catalog = stem_models.catalog(lead_backing_available=False)
    entry = catalog["models"][DM]
    assert entry["available"] is True and entry["downloaded"] is True
    assert entry["terms_accepted"] is True
    assert str(tmp_path) not in repr(catalog)


# ── what DeFormer stays out of ──


def test_a_saved_speed_test_from_before_deformer_stays_valid():
    """The speed test's table lists the timed models only: a result saved
    before DeFormer was in the registry must not read as "never run"."""
    table = {
        model_id: {"rtf": 0.5, "measured": model_id == speed_test.MEASURED_MODEL}
        for model_id in stem_models.SPEED_TESTED
    }
    for entry in table.values():
        if not entry["measured"]:
            entry["estimated_from"] = speed_test.MEASURED_MODEL
    cleaned = speed_test._clean_table(table)
    assert cleaned is not None
    assert set(cleaned) == set(stem_models.SPEED_TESTED)
    measured = {speed_test.MEASURED_MODEL: {"rtf": 0.4, "peak_mb": 600}}
    assert DM not in speed_test.device_table("cpu", measured)


@pytest.mark.usefixtures("ready")
def test_warmup_never_fetches_deformer(monkeypatch):
    from app.pipeline import warmup

    monkeypatch.setattr(
        _settings, "resolve_stem_models", lambda device: dict.fromkeys(SELECTABLE_STEMS, DM)
    )
    assert warmup._extra_models() == ()
