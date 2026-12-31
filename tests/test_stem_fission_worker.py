"""The Stem Fission pass in the separation worker (app/pipeline/demucs_worker.py,
app/pipeline/stem_fission.py).

No real weights and no network. The vendored StemSeparator (its real song loop:
8 s chunks, cross-fade, padding) runs here with stand-in networks: an encoder
that passes its chunk on, and a separator that returns the chunk scaled by
stem index + 1. So every stem can be told apart and checked exactly, and the
chunk count and the progress lines are the real loop's. Devices are recorded,
not used, so a "cuda" pass runs on a machine without a card.
"""

from __future__ import annotations

import gc
import json
import weakref
from pathlib import Path

import pytest

torch = pytest.importorskip("torch")

from app.core import stem_models  # noqa: E402
from app.core.stem_models import SELECTABLE_STEMS  # noqa: E402
from app.pipeline import demucs_worker, separate, stem_fission  # noqa: E402

SMALL, LARGE, SIX = "stem_fission_small", "stem_fission_large", "htdemucs_6s"
ROOT = Path(__file__).resolve().parents[1]
_SIX_SOURCES = ("drums", "bass", "other", "vocals", "guitar", "piano")
RATE = stem_fission.SAMPLE_RATE
CHUNK = 8 * RATE
# Every stem on Stem Fission it can make, the others on the 6s.
FISSION_PLAN = {"vocals": SMALL, "drums": SMALL, "bass": SMALL, "guitar": SIX, "piano": SIX}


class _Net(torch.nn.Module):
    """A network that records the devices it is moved to instead of moving."""

    def __init__(self) -> None:
        super().__init__()
        self.weight = torch.nn.Parameter(torch.zeros(1))
        self.moves: list[str] = []

    def to(self, device, *args, **kwargs):  # noqa: D102
        self.moves.append(str(device))
        return self


class _Encoder(_Net):
    def __init__(self, fail_on: int | None = None, error: Exception | None = None) -> None:
        super().__init__()
        self.calls = 0
        self.fail_on, self.error = fail_on, error

    def forward(self, chunk):
        self.calls += 1
        if self.fail_on == self.calls:
            raise self.error or RuntimeError("it broke")
        return chunk


class _Separator(_Net):
    """Slot k of this network's stems is the chunk times k + 1."""

    def __init__(self, count: int, first: int = 0, nan: bool = False) -> None:
        super().__init__()
        self.count, self.first, self.nan = count, first, nan

    def forward(self, mixture, features, passes=1):
        out = torch.stack([mixture * (self.first + k + 1) for k in range(self.count)], dim=1)
        return out * float("nan") if self.nan else out


def _fake(stems=("vocals", "drums", "bass"), **kw):
    """The real vendored StemSeparator over stand-in networks: one network per
    stem (v1-Large's shape), vocals x1, drums x2, bass x3."""
    pipeline = stem_fission.import_pipeline()
    encoder = _Encoder(kw.pop("fail_on", None), kw.pop("error", None))
    nan = kw.pop("nan", False)
    nets = {(s,): _Separator(1, i, nan) for i, s in enumerate(("vocals", "drums", "bass"))}
    separators = {names: net for names, net in nets.items() if names[0] in stems}
    return pipeline.StemSeparator(encoder, separators, stems, residual=None, passes=1, overlap=2)


def _nets(sep) -> list[_Net]:
    return [sep.encoder, *sep.separators.values()]


class _Base:
    """The base Demucs model as the worker holds it."""

    def __init__(self) -> None:
        self.sources = list(_SIX_SOURCES)
        self.samplerate = RATE
        self.audio_channels = 2

    def cpu(self):
        return self

    def to(self, device):
        return self


def _mix(seconds: float = 20.0) -> torch.Tensor:
    n = int(seconds * RATE)
    return torch.linspace(-0.2, 0.2, 2 * n).reshape(2, n)


def _spec(model_id: str = SMALL, folder: Path | None = None) -> dict:
    """The request's description of the files, with the registry's pins."""
    model = stem_models.MODELS[model_id]
    return {
        "dir": str(folder or "/models/stem_fission"),
        "files": {
            f.relpath.rsplit("/", 1)[-1]: {"size": f.size, "sha256": f.sha256, "mtime_ns": 7}
            for f in model.files
        },
    }


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    monkeypatch.setattr(stem_fission, "_verified", set())


@pytest.fixture
def said(monkeypatch) -> list[str]:
    lines: list[str] = []
    monkeypatch.setattr(demucs_worker, "_say", lines.append)
    return lines


@pytest.fixture
def cuda(monkeypatch) -> list[str]:
    """torch's card calls recorded, so a "cuda" pass runs without a card."""
    calls: list[str] = []
    monkeypatch.setattr(torch.cuda, "empty_cache", lambda: calls.append("empty_cache"))
    monkeypatch.setattr(torch.cuda, "synchronize", lambda *a: calls.append("sync"))
    return calls


@pytest.fixture
def engine(monkeypatch):
    """Every Stem Fission loaded as a fake (recording what it was loaded for),
    the file check passed, a stand-in Demucs keeping 1% of what it hears per
    source index, and what each pass heard."""
    state: dict = {"loads": [], "heard": {}, "model": None, "fake": _fake}

    def load(weights, stems, device):
        state["loads"].append((weights.model_id, tuple(stems), device))
        state["model"] = state["fake"](tuple(stems))
        return state["model"]

    def fake_demucs(m, audio, device, shifts):
        state["heard"]["demucs"] = audio
        return torch.stack([audio * (i + 1) / 100 for i in range(len(m.sources))])

    monkeypatch.setattr(stem_fission, "load", load)
    monkeypatch.setattr(stem_fission, "check_files", lambda weights: None)
    monkeypatch.setattr(demucs_worker, "run_demucs", fake_demucs)
    return state


def _files(model_id: str = SMALL) -> dict:
    return {model_id: stem_fission.weights_set(model_id, _spec(model_id))}


def _percents(said: list[str]) -> list[int]:
    return [int(line[:-1]) for line in said if line.endswith("%") and line[:-1].isdigit()]


# ── the song loop, as the vendored code runs it ──


@pytest.mark.parametrize("seconds", [1.0, 8.0, 12.0, 20.0, 61.0])
def test_the_chunk_count_is_the_vendored_loops(seconds):
    sep = _fake()
    stem_fission.separate(sep, _mix(seconds), "cpu")
    assert sep.encoder.calls == stem_fission.chunk_count(
        sep, int(seconds * RATE), stem_fission.import_pipeline().CHUNK_LENGTH
    )


def test_the_chunk_count_without_edge_extension_is_the_vendored_loops():
    sep = _fake()
    sep.extend_edges = False
    for seconds in (1.0, 8.0, 20.0, 30.0):
        sep.encoder.calls = 0
        stem_fission.separate(sep, _mix(seconds), "cpu")
        assert sep.encoder.calls == stem_fission.chunk_count(sep, int(seconds * RATE), CHUNK)


def test_progress_is_one_line_per_chunk_ending_at_100():
    sep = _fake()
    heard: list[int] = []
    stem_fission.separate(sep, _mix(61.0), "cpu", heard.append)
    assert len(heard) == sep.encoder.calls and sep.encoder.calls > 10
    assert heard == sorted(heard) and heard[-1] == 100 and heard[0] < 20
    assert max(heard) <= 100


def test_the_separation_is_the_vendored_loops_unchanged_and_the_hook_is_removed():
    sep = _fake()
    mix = _mix(20.0)
    out = stem_fission.separate(sep, mix, "cpu", lambda pct: None)
    assert "_separate_chunk" not in vars(sep), "a held model must not keep counting"
    plain = _fake().separate(mix, RATE)
    assert list(out) == ["vocals", "drums", "bass"]
    for name in out:
        assert torch.equal(out[name], plain[name])
    # Cross-faded back to the chunk's scale: the slot's gain times the mix.
    assert torch.allclose(out["drums"], mix * 2, atol=1e-5)
    assert out["vocals"].shape == mix.shape and out["vocals"].dtype == torch.float32


def test_the_hook_is_removed_after_a_failure_too():
    sep = _fake(fail_on=2)
    with pytest.raises(RuntimeError):
        stem_fission.separate(sep, _mix(20.0), "cpu")
    assert "_separate_chunk" not in vars(sep)


def test_a_cuda_pass_waits_for_the_card_before_every_percentage(cuda):
    sep = _fake()
    seen: list[tuple[str, int]] = []

    def progress(pct):
        seen.append(("pct", pct))

    real = torch.cuda.synchronize
    torch.cuda.synchronize = lambda *a: seen.append(("sync", 0))
    try:
        stem_fission.separate(sep, _mix(20.0), "cuda", progress)
    finally:
        torch.cuda.synchronize = real
    kinds = [k for k, _ in seen]
    assert kinds[0::2] == ["sync"] * (len(kinds) // 2) and kinds[1::2] == ["pct"] * (
        len(kinds) // 2
    )


# ── the pass in the worker ──


def test_three_stems_on_fission_and_two_on_the_6s_rest(engine, said, cuda):
    mix = _mix(20.0)
    models = demucs_worker.Models(SIX, _Base())

    stems = demucs_worker.separate_plan(
        models, "cuda", mix, FISSION_PLAN, 1, fission_files=_files()
    )

    assert engine["loads"] == [(SMALL, ("vocals", "drums", "bass"), "cuda")]
    assert [ln for ln in said if ln.startswith("@@PHASE@@")] == [
        f"@@PHASE@@{SMALL}",
        f"@@PHASE@@{SIX}",
    ]
    assert said.count("@@SWEEPS@@1") == 1, "one sweep for the Fission pass (the stand-in says none)"
    # The three stems are Fission's own; the 6s heard the mix minus them.
    assert torch.allclose(stems["vocals"], mix, atol=1e-5)
    assert torch.allclose(stems["drums"], mix * 2, atol=1e-5)
    assert torch.allclose(stems["bass"], mix * 3, atol=1e-5)
    assert torch.allclose(engine["heard"]["demucs"], mix - mix - mix * 2 - mix * 3, atol=1e-5)
    assert set(stems) == set(SELECTABLE_STEMS) | {"other"}


def test_only_the_stems_the_plan_gave_it_are_loaded_and_made(engine, said, cuda):
    plan = dict.fromkeys(SELECTABLE_STEMS, SIX) | {"vocals": LARGE}
    mix = _mix(10.0)

    stems = demucs_worker.separate_plan(
        demucs_worker.Models(SIX, _Base()), "cuda", mix, plan, 1, fission_files=_files(LARGE)
    )

    assert engine["loads"] == [(LARGE, ("vocals",), "cuda")]
    assert [net.moves for net in _nets(engine["model"])][1:] == [["cuda", "cpu"]]
    assert torch.allclose(stems["vocals"], mix, atol=1e-5)


def test_one_percentage_line_per_chunk_through_the_worker_protocol(engine, said, cuda):
    demucs_worker.separate_plan(
        demucs_worker.Models(SIX, _Base()), "cuda", _mix(61.0), FISSION_PLAN, 1,
        fission_files=_files(),
    )  # fmt: skip

    fission_lines = said[said.index(f"@@PHASE@@{SMALL}") : said.index(f"@@PHASE@@{SIX}")]
    pcts = _percents(fission_lines)
    assert len(pcts) == engine["model"].encoder.calls and pcts[-1] == 100
    assert pcts == sorted(pcts)
    # The parent turns a line of digits and a percent sign into progress.
    assert all(separate._PCT_RE.search(f"{p}%") for p in pcts)


def test_the_model_is_on_the_card_for_its_pass_only_and_the_cache_is_emptied(engine, said, cuda):
    demucs_worker.separate_plan(
        demucs_worker.Models(SIX, _Base()), "cuda", _mix(10.0), FISSION_PLAN, 1,
        fission_files=_files(),
    )  # fmt: skip

    for net in _nets(engine["model"]):
        assert net.moves == ["cuda", "cpu"], "to the card for the pass, back after it"
    assert cuda[-1] == "empty_cache" or "empty_cache" in cuda


def test_on_the_processor_it_runs_without_a_card_call(engine, said, cuda):
    demucs_worker.separate_plan(
        demucs_worker.Models(SIX, _Base()), "cpu", _mix(10.0), FISSION_PLAN, 1,
        fission_files=_files(),
    )  # fmt: skip

    assert engine["loads"][0][2] == "cpu"
    assert cuda == []


def test_a_held_model_serves_the_next_job_without_loading_again(engine, said, cuda):
    models = demucs_worker.Models(SIX, _Base())
    for _ in range(2):
        demucs_worker.separate_plan(models, "cuda", _mix(10.0), FISSION_PLAN, 1,
                                    fission_files=_files())  # fmt: skip
    assert len(engine["loads"]) == 1
    # Other stems wanted: loaded again for them.
    plan = dict.fromkeys(SELECTABLE_STEMS, SIX) | {"vocals": SMALL}
    demucs_worker.separate_plan(models, "cuda", _mix(10.0), plan, 1, fission_files=_files())
    assert [stems for _, stems, _ in engine["loads"]] == [("vocals", "drums", "bass"), ("vocals",)]


def test_changed_weights_are_loaded_again(engine, said, cuda, monkeypatch):
    models = demucs_worker.Models(SIX, _Base())
    demucs_worker.separate_plan(models, "cuda", _mix(10.0), FISSION_PLAN, 1,
                                fission_files=_files())  # fmt: skip
    other = _files()
    object.__setattr__(
        other[SMALL], "files", tuple((n, s, "f" * 64, m) for n, s, _, m in other[SMALL].files)
    )
    demucs_worker.separate_plan(models, "cuda", _mix(10.0), FISSION_PLAN, 1, fission_files=other)
    assert len(engine["loads"]) == 2


# ── memory: no leak across songs ──


def test_the_model_is_dropped_when_the_next_plan_does_not_name_it(engine, said, cuda):
    models = demucs_worker.Models(SIX, _Base())
    demucs_worker.separate_plan(models, "cuda", _mix(10.0), FISSION_PLAN, 1,
                                fission_files=_files())  # fmt: skip
    ref = weakref.ref(engine["model"])
    engine["model"] = None
    assert SMALL in models.loaded()

    demucs_worker.separate_plan(models, "cuda", _mix(10.0), dict.fromkeys(SELECTABLE_STEMS, SIX), 1)

    gc.collect()
    assert SMALL not in models.loaded() and ref() is None, "nothing keeps it alive"
    assert models.loaded() == {SIX}


def test_the_model_does_not_hold_the_songs_audio_after_the_pass(engine, said, cuda):
    models = demucs_worker.Models(SIX, _Base())
    mix = _mix(20.0)
    ref = weakref.ref(mix)
    demucs_worker.separate_plan(models, "cuda", mix, FISSION_PLAN, 1, fission_files=_files())
    del mix
    gc.collect()
    assert ref() is None


# ── a failure never kills the Demucs stems it was not asked for ──


@pytest.mark.parametrize(
    ("error", "code"),
    [
        (RuntimeError("CUDA out of memory. Tried to allocate 2.00 GiB"), "oom"),
        (MemoryError(), "oom"),
        (RuntimeError("cuDNN error"), "run_failed"),
        (ValueError("anything"), "run_failed"),
    ],
)
def test_a_failing_pass_is_one_failure_with_one_code_and_gives_the_card_back(
    engine, said, cuda, error, code
):
    engine["fake"] = lambda stems: _fake(stems, fail_on=2, error=error)

    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker.separate_plan(
            demucs_worker.Models(SIX, _Base()), "cuda", _mix(20.0), FISSION_PLAN, 1,
            fission_files=_files(),
        )  # fmt: skip

    assert (caught.value.model_id, caught.value.code) == (SMALL, code)
    assert str(caught.value) == f"stem_fission failed: {SMALL}: {code}"
    assert any(f"stem_fission {SMALL} could not run ({code})" in ln for ln in said)
    assert "demucs" not in engine["heard"], "no Demucs pass after the failure"
    for net in _nets(engine["model"]):
        assert net.moves[-1] == "cpu"
    assert "empty_cache" in cuda


def test_samples_that_are_not_numbers_are_a_failure(engine, said, cuda):
    engine["fake"] = lambda stems: _fake(stems, nan=True)
    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker.separate_plan(
            demucs_worker.Models(SIX, _Base()), "cuda", _mix(10.0), FISSION_PLAN, 1,
            fission_files=_files(),
        )  # fmt: skip
    assert caught.value.code == "non_finite"


def test_audio_that_is_not_44100_stereo_is_refused_with_a_code(engine, said, cuda):
    models = demucs_worker.Models(SIX, _Base())
    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker._stem_fission_pass(
            models, SMALL, _files(), _mix(5.0), "cuda", 48000, ("vocals",)
        )
    assert caught.value.code == "unsupported_audio"
    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker._stem_fission_pass(
            models, SMALL, _files(), _mix(5.0)[:1], "cuda", RATE, ("vocals",)
        )
    assert caught.value.code == "unsupported_audio"
    assert engine["loads"] == [], "refused before anything is loaded"


def test_a_device_it_does_not_run_on_is_refused_before_loading(engine, said):
    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker._stem_fission_pass(
            demucs_worker.Models(SIX, _Base()), SMALL, _files(), _mix(5.0), "mps", RATE, ("vocals",)
        )
    assert caught.value.code == "unsupported_device" and engine["loads"] == []


def test_a_request_that_does_not_name_the_weights_is_a_failure(engine, said):
    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker.separate_plan(
            demucs_worker.Models(SIX, _Base()), "cpu", _mix(5.0), FISSION_PLAN, 1
        )
    assert caught.value.code == "weights_missing" and engine["loads"] == []


def test_a_load_that_fails_is_that_models_failure(monkeypatch, said):
    def load(weights, stems, device):
        raise stem_fission.StemFissionError("weights_bad", "not a checkpoint")

    monkeypatch.setattr(stem_fission, "load", load)
    monkeypatch.setattr(stem_fission, "check_files", lambda weights: None)
    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker.separate_plan(
            demucs_worker.Models(SIX, _Base()), "cpu", _mix(5.0), FISSION_PLAN, 1,
            fission_files=_files(),
        )  # fmt: skip
    assert caught.value.code == "weights_bad"


def test_a_failure_leaves_the_worker_to_exit_with_the_failure_line_last(engine, monkeypatch):
    """main() writes @@ERROR@@ and exits(1) on any exception, so the model
    that failed is named on the last line the parent reads."""
    engine["fake"] = lambda stems: _fake(stems, fail_on=1)
    lines: list[str] = []
    monkeypatch.setattr(demucs_worker, "_say", lines.append)
    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker.separate_plan(
            demucs_worker.Models(SIX, _Base()), "cpu", _mix(5.0), FISSION_PLAN, 1,
            fission_files=_files(),
        )  # fmt: skip
    line = json.loads(json.dumps(str(caught.value)))
    assert separate.stem_fission_failure([line]) == (SMALL, "run_failed")
    assert separate.model_failure(["x", line]) == (SMALL, "run_failed")


# ── what the request carries ──


def test_the_request_description_is_checked_against_the_pins():
    good = _spec(LARGE)
    weights = stem_fission.weights_set(LARGE, good)
    assert [n for n, *_ in weights.files] == sorted(good["files"])

    def broken(**change):
        spec = json.loads(json.dumps(good))
        first = next(iter(spec["files"]))
        spec["files"][first].update(change)
        return spec

    for raw, code in (
        (None, "weights_missing"),
        ({"dir": "", "files": good["files"]}, "weights_missing"),
        ({"dir": "/w", "files": []}, "weights_missing"),
        (broken(size="1"), "weights_missing"),
        (broken(mtime_ns=True), "weights_missing"),
        (broken(size=1), "weights_bad"),
        (broken(sha256="0" * 64), "weights_bad"),
        ({"dir": "/w", "files": {"a.pt": {}}}, "weights_bad"),
        ({"dir": "/w", "files": {**good["files"], "extra.pt": good["files"].popitem()[1]}},
         "weights_bad"),
    ):  # fmt: skip
        with pytest.raises(stem_fission.StemFissionError) as caught:
            stem_fission.weights_set(LARGE, raw)
        assert caught.value.code == code, raw
    with pytest.raises(stem_fission.StemFissionError):
        stem_fission.weights_set(SIX, good)


def test_the_files_are_checked_every_job_and_hashed_once(tmp_path, monkeypatch):
    import hashlib

    data = b"weights"
    path = tmp_path / "w.pt"
    path.write_bytes(data)
    st = path.stat()
    sha = hashlib.sha256(data).hexdigest()
    weights = stem_fission.WeightsSet(SMALL, tmp_path, (("w.pt", st.st_size, sha, st.st_mtime_ns),))
    hashed: list[str] = []
    import app.core.model_download as md

    real = md.file_matches
    monkeypatch.setattr(md, "file_matches", lambda *a: hashed.append("x") or real(*a))

    stem_fission.check_files(weights)
    stem_fission.check_files(weights)
    assert hashed == ["x"], "hashed the first time only"

    path.write_bytes(data + b"!")  # a changed file
    with pytest.raises(stem_fission.StemFissionError) as caught:
        stem_fission.check_files(weights)
    assert caught.value.code == "weights_bad"
    path.unlink()
    with pytest.raises(stem_fission.StemFissionError) as caught:
        stem_fission.check_files(weights)
    assert caught.value.code == "weights_missing"


def test_a_wrong_sha_is_refused_even_when_size_and_age_match(tmp_path):
    path = tmp_path / "w.pt"
    path.write_bytes(b"weights")
    st = path.stat()
    weights = stem_fission.WeightsSet(
        SMALL, tmp_path, (("w.pt", st.st_size, "0" * 64, st.st_mtime_ns),)
    )
    with pytest.raises(stem_fission.StemFissionError) as caught:
        stem_fission.check_files(weights)
    assert caught.value.code == "weights_bad"


def test_the_worker_reads_the_request_and_never_settings(monkeypatch):
    raw = {SMALL: _spec(SMALL)}
    out = demucs_worker._stem_fission_files(raw)
    assert out[SMALL].model_id == SMALL
    assert demucs_worker._stem_fission_files(None) == {}
    with pytest.raises(ValueError):
        demucs_worker._stem_fission_files([])
    with pytest.raises(ValueError):
        demucs_worker._stem_fission_files({SIX: _spec(SMALL)})
    bad = {SMALL: {**_spec(SMALL), "dir": ""}}
    with pytest.raises(demucs_worker.StemFissionFailed) as caught:
        demucs_worker._stem_fission_files(bad)
    assert caught.value.code == "weights_missing"


# ── the vendored code and the registry agree ──


def test_the_entry_file_is_the_one_the_registry_looks_for():
    assert stem_models.STEM_FISSION_CODE == stem_fission.ENTRY
    assert stem_fission.ENTRY.is_file()
    assert stem_fission.ENTRY.is_relative_to(stem_fission.SRC_DIR)


def test_every_upstream_name_is_a_registry_model_with_its_own_files():
    assert set(stem_fission.UPSTREAM) == {
        m.id for m in stem_models.MODELS.values() if m.engine == "stem_fission"
    }
    pipeline = stem_fission.import_pipeline()
    for model_id, upstream in stem_fission.UPSTREAM.items():
        upstream_files = {pipeline.MODELS[upstream].encoder_weights} | set(
            pipeline.MODELS[upstream].separator_weights.values()
        )
        assert upstream_files == {
            f.relpath.rsplit("/", 1)[-1] for f in stem_models.MODELS[model_id].files
        }


def test_the_vendored_code_is_the_code_this_wrapper_was_written_against():
    """The wrapper wraps StemSeparator._separate_chunk and mirrors the song
    loop's chunk arithmetic: a refreshed copy that changes either fails here."""
    import inspect

    pipeline = stem_fission.import_pipeline()
    assert pipeline.CHUNK_LENGTH == 8 * RATE
    assert pipeline.QUALITY[stem_fission.QUALITY] == (1, 2)
    source = inspect.getsource(pipeline.StemSeparator._separate_song)
    assert "self._separate_chunk(" in source
    assert "hop = CHUNK_LENGTH // self.overlap" in source
    assert "padding = margin if self.extend_edges and samples > 2 * margin else 0" in source
    assert "[*range(0, padding + samples, hop)]" in source
