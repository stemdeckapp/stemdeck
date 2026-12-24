"""The DeFormer pass in the separation worker (app/pipeline/demucs_worker.py,
app/pipeline/deformer.py).

No real model here. In this process: a stand-in whose twelve slots are the
input scaled by slot + 1 (test_deformer_inference.Copy), so every stem can be
told apart and checked exactly. In a real worker process: a tiny DeFormer
exported by test_deformer_inference.export_tiny, the registry's pin set to
that file in the child only, and a stand-in demucs package for reading and
writing audio. Every file is under tmp_path.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import sys
import textwrap
from pathlib import Path

import numpy as np
import pytest

torch = pytest.importorskip("torch")

from app.core import stem_models  # noqa: E402
from app.core.stem_models import DEFORMER_NATIVE, SELECTABLE_STEMS  # noqa: E402
from app.pipeline import deformer, demucs_worker, separate  # noqa: E402
from tests.test_deformer_inference import Copy, export_tiny  # noqa: E402

DM, DS, SIX = "deformer_m", "deformer_s", "htdemucs_6s"
ROOT = Path(__file__).resolve().parents[1]
ALL_DM = dict.fromkeys(SELECTABLE_STEMS, DM)
_SIX_SOURCES = ("drums", "bass", "other", "vocals", "guitar", "piano")


class Slots(Copy):
    """Copy that records its device moves instead of making them, so a
    "cuda" pass runs on a machine without one."""

    def __init__(self, segment: int = 1000) -> None:
        super().__init__(segment)
        self.moves: list[str] = []
        self.asked: list[tuple[str, ...]] = []

    def to(self, device):  # noqa: D102
        self.moves.append(str(device))
        return self

    def cpu(self):  # noqa: D102
        self.moves.append("cpu")
        return self


class _Base:
    """The base Demucs model as the worker holds it."""

    def __init__(self) -> None:
        self.sources = list(_SIX_SOURCES)
        self.samplerate = 44100
        self.audio_channels = 2
        self.moves: list[str] = []

    def cpu(self):
        self.moves.append("cpu")
        return self

    def to(self, device):
        self.moves.append(device)
        return self


def _weights(
    folder: Path, model_id: str = DM, data: bytes = b"tiny weights"
) -> deformer.WeightsFile:
    """A file on disk and the request's description of it."""
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / f"{model_id}.pt"
    path.write_bytes(data)
    st = path.stat()
    return deformer.WeightsFile(
        model_id, path, st.st_size, hashlib.sha256(data).hexdigest(), st.st_mtime_ns
    )


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    monkeypatch.setattr(deformer, "_verified", set())
    monkeypatch.setattr(torch.cuda, "empty_cache", lambda: None)


@pytest.fixture(autouse=True)
def gpu(monkeypatch) -> dict:
    """A 24 GB card with 23 GB free (what DeFormer-M needs), whatever this
    machine has. ``caps`` holds every memory fraction set, in order."""
    state: dict = {"free": 23 * 2**30, "total": 24 * 2**30, "caps": []}
    monkeypatch.setattr(torch.cuda, "mem_get_info", lambda: (state["free"], state["total"]))
    monkeypatch.setattr(torch.cuda, "memory_reserved", lambda: 0)
    monkeypatch.setattr(torch.cuda, "get_per_process_memory_fraction", lambda: 1.0, raising=False)
    monkeypatch.setattr(torch.cuda, "set_per_process_memory_fraction", state["caps"].append)
    return state


@pytest.fixture(autouse=True)
def _processor_allowed(monkeypatch):
    """These tests run DeFormer on the CPU: the person turned that on. A job's
    request says it again (_job)."""
    real = demucs_worker.Models.__init__

    def init(self, *args, **kwargs):
        real(self, *args, **kwargs)
        self.deformer_policy = stem_models.DeformerPolicy(cpu=True)

    monkeypatch.setattr(demucs_worker.Models, "__init__", init)


@pytest.fixture
def said(monkeypatch) -> list[str]:
    lines: list[str] = []
    monkeypatch.setattr(demucs_worker, "_say", lines.append)
    return lines


@pytest.fixture
def engine(monkeypatch, tmp_path):
    """The Slots model loaded for any DeFormer, a stand-in Demucs that keeps
    1% of what it hears per source index, and what each heard."""
    model = Slots()
    heard: dict[str, torch.Tensor] = {}
    real_separate = deformer.separate

    def spy(m, wav, device, names, progress=None, accumulator=None):
        model.asked.append(tuple(names))
        heard["deformer"] = wav
        return real_separate(m, wav, device, names, progress, accumulator=accumulator)

    def fake_demucs(m, audio, device, shifts):
        heard["demucs"] = audio
        return torch.stack([audio * (i + 1) / 100 for i in range(len(m.sources))])

    monkeypatch.setattr(demucs_worker, "_load_deformer", lambda file: model)
    monkeypatch.setattr(deformer, "separate", spy)
    monkeypatch.setattr(demucs_worker, "run_demucs", fake_demucs)
    files = {DM: _weights(tmp_path / "w")}
    return model, heard, files


def _residual(mix: torch.Tensor, stems: dict) -> torch.Tensor:
    """The mix minus the five kept stems, in the order stem_plan.assemble
    takes them away (float32 subtraction is not associative)."""
    other = mix
    for stem in SELECTABLE_STEMS:
        other = other - stems[stem]
    return other


def _mix(n: int = 3000) -> torch.Tensor:
    return torch.linspace(-0.4, 0.4, 2 * n).reshape(2, n)


# ── the mapping ──


def test_the_natives_asked_for_are_only_those_the_stems_need():
    assert deformer.natives_for(SELECTABLE_STEMS) == (
        "drums",
        "bass",
        "vocals",
        "piano",
        "ac_guitar",
        "e_guitar",
    )
    assert deformer.natives_for(("vocals", "guitar")) == ("vocals", "ac_guitar", "e_guitar")
    assert deformer.natives_for(("drums",)) == ("drums",)
    assert deformer.natives_for(("drums",), keep_native=True) == DEFORMER_NATIVE


def test_guitar_is_exactly_ac_plus_e_and_the_rest_are_their_own_slot():
    native = {name: torch.randn(2, 500) for name in DEFORMER_NATIVE}
    classic = deformer.to_classic(native, SELECTABLE_STEMS)
    assert list(classic) == list(SELECTABLE_STEMS)
    assert torch.equal(classic["guitar"], native["ac_guitar"] + native["e_guitar"])
    assert classic["guitar"].dtype == torch.float32
    for stem in ("vocals", "drums", "bass", "piano"):
        assert classic[stem] is native[stem]


def test_all_five_on_deformer_is_one_pass_and_other_is_the_mix_minus_the_five(engine, said):
    model, heard, files = engine
    mix = _mix()
    models = demucs_worker.Models(SIX, _Base())

    stems = demucs_worker.separate_plan(models, "cpu", mix, ALL_DM, 1, None, files)

    assert [ln for ln in said if ln.startswith("@@PHASE@@")] == [f"@@PHASE@@{DM}"]
    assert "demucs" not in heard, "no Demucs pass"
    assert said.count("@@SWEEPS@@1") == 1
    # Only the six slots the five stems are made of were accumulated.
    assert model.asked == [deformer.natives_for(SELECTABLE_STEMS)]
    # Slot k is the input times k + 1: drums 1, bass 2, vocals 3, piano 4,
    # ac_guitar 5, e_guitar 6.
    for stem, factor in (("drums", 1), ("bass", 2), ("vocals", 3), ("piano", 4), ("guitar", 11)):
        torch.testing.assert_close(stems[stem], mix * factor, atol=1e-5, rtol=0)
    torch.testing.assert_close(stems["other"], _residual(mix, stems), atol=0, rtol=0)
    torch.testing.assert_close(sum(stems.values()), mix, atol=1e-5, rtol=0)
    # On the device for the pass only, back on the CPU after.
    assert model.moves == ["cpu", "cpu"]


def test_deformer_for_some_then_demucs_hears_the_mix_minus_what_deformer_kept(engine, said):
    model, heard, files = engine
    mix = _mix()
    plan = {"vocals": DM, "drums": SIX, "bass": SIX, "guitar": DM, "piano": SIX}
    models = demucs_worker.Models(SIX, _Base())

    stems = demucs_worker.separate_plan(models, "cpu", mix, plan, 1, None, files)

    assert [ln for ln in said if ln.startswith("@@PHASE@@")] == [
        f"@@PHASE@@{DM}",
        f"@@PHASE@@{SIX}",
    ]
    assert model.asked == [("vocals", "ac_guitar", "e_guitar")]
    torch.testing.assert_close(heard["deformer"], mix)
    rest = mix - stems["vocals"] - stems["guitar"]
    torch.testing.assert_close(heard["demucs"], rest, atol=1e-6, rtol=0)
    torch.testing.assert_close(stems["guitar"], mix * 11, atol=1e-5, rtol=0)
    torch.testing.assert_close(stems["other"], _residual(mix, stems), atol=0, rtol=0)


@pytest.mark.parametrize("keep", [False, True])
def test_the_natives_are_returned_only_when_kept(engine, said, keep):
    model, _, files = engine
    models = demucs_worker.Models(SIX, _Base())
    native: dict = {}

    demucs_worker.separate_plan(models, "cpu", _mix(), ALL_DM, 1, None, files, keep, native)

    if keep:
        assert list(native) == [DM]
        assert list(native[DM]) == list(DEFORMER_NATIVE)
        assert model.asked == [DEFORMER_NATIVE]
    else:
        assert native == {}
        assert len(model.asked[0]) == 6


def test_a_line_for_every_window_even_when_the_percent_does_not_move(engine, said):
    """The parent's stall limit counts from the last line: one per window
    keeps it to one window's time whatever the song's length (here 199
    windows, so many repeat a percent)."""
    model, _, files = engine
    n = 100_000
    windows = len(deformer.import_inference().window_starts(n, 1000, deformer.OVERLAP))
    assert windows > 100
    models = demucs_worker.Models(SIX, _Base())

    demucs_worker.separate_plan(models, "cpu", torch.zeros(2, n), ALL_DM, 1, None, files)

    percents = [ln for ln in said if ln.endswith("%")]
    assert len(percents) == windows
    assert percents[-1] == "100%"
    values = [int(p[:-1]) for p in percents]
    assert values == sorted(values)


def test_bf16_only_on_cuda(monkeypatch, tmp_path):
    seen = []
    inference = deformer.import_inference()

    def spy(model, wav, **kw):
        seen.append(kw["bf16"])
        return {}

    monkeypatch.setattr(inference, "separate", spy)
    for device in ("cuda", "cpu"):
        deformer.separate(Slots(), torch.zeros(2, 10), device, ("drums",))
    assert seen == [True, False]


# ── failures: one code each, said on the line before ──


def _fails(said, models, files, device="cpu", plan=None, mix=None) -> demucs_worker.DeFormerFailed:
    with pytest.raises(demucs_worker.DeFormerFailed) as exc_info:
        demucs_worker.separate_plan(
            models, device, _mix() if mix is None else mix, plan or ALL_DM, 1, None, files
        )
    err = exc_info.value
    assert str(err) == f"deformer failed: {err.model_id}: {err.code}"
    assert any(ln.startswith(f"deformer {err.model_id} could not run ({err.code})") for ln in said)
    return err


def test_mps_is_an_unsupported_device(engine, said):
    model, _, files = engine
    err = _fails(said, demucs_worker.Models(SIX, _Base()), files, device="mps")
    assert err.code == "unsupported_device"
    assert model.moves == [], "never loaded or moved"


def test_a_request_without_the_file_is_weights_missing(engine, said):
    err = _fails(said, demucs_worker.Models(SIX, _Base()), {})
    assert (err.model_id, err.code) == (DM, "weights_missing")


def test_a_file_gone_is_weights_missing(engine, said):
    _, _, files = engine
    files[DM].path.unlink()
    assert _fails(said, demucs_worker.Models(SIX, _Base()), files).code == "weights_missing"


@pytest.mark.parametrize("change", ["size", "mtime", "bytes"])
def test_a_file_changed_since_it_was_checked_is_refused(engine, said, change):
    """Even when the model is held already: the file is checked on every job."""
    model, _, files = engine
    models = demucs_worker.Models(SIX, _Base())
    demucs_worker.separate_plan(models, "cpu", _mix(), ALL_DM, 1, None, files)
    assert DM in models.loaded()
    path = files[DM].path
    if change == "size":
        path.write_bytes(b"other weights, longer")
    elif change == "mtime":
        os.utime(path, ns=(files[DM].mtime_ns + 10**9, files[DM].mtime_ns + 10**9))
    else:
        # Same size and age, other bytes: only the hash can tell. A fresh
        # process has not hashed it yet.
        path.write_bytes(b"tiny weightz")
        os.utime(path, ns=(files[DM].mtime_ns, files[DM].mtime_ns))
        deformer._verified.clear()

    assert _fails(said, models, files).code == "weights_bad"


def test_the_file_is_hashed_once_and_the_model_loaded_once(engine, said, monkeypatch):
    model, _, files = engine
    hashed = []
    from app.core import model_download

    real = model_download.file_matches

    def spy(*a):
        hashed.append(a)
        return real(*a)

    monkeypatch.setattr(model_download, "file_matches", spy)
    loads = []
    monkeypatch.setattr(demucs_worker, "_load_deformer", lambda f: loads.append(f) or model)
    models = demucs_worker.Models(SIX, _Base())
    for _ in range(3):
        demucs_worker.separate_plan(models, "cpu", _mix(), ALL_DM, 1, None, files)
    assert len(hashed) == 1 and len(loads) == 1
    # A plan without it drops it.
    demucs_worker.separate_plan(models, "cpu", _mix(), dict.fromkeys(ALL_DM, SIX), 1)
    assert models.loaded() == {SIX}


@pytest.mark.parametrize(
    ("failure", "code"),
    [
        (RuntimeError("CUDA out of memory. Tried to allocate 2.00 GiB"), "oom"),
        (RuntimeError("HIP out of memory. Tried to allocate 1 GiB"), "oom"),
        (RuntimeError("DefaultCPUAllocator: not enough memory: you tried to allocate 9 GB"), "oom"),
        (MemoryError(), "oom"),
        (torch.cuda.OutOfMemoryError("CUDA out of memory"), "oom"),
        (RuntimeError("cuDNN error: CUDNN_STATUS_INTERNAL_ERROR 100%"), "run_failed"),
        (ValueError("wav must be [channels, samples]"), "run_failed"),
    ],
)
def test_a_failure_while_running_is_one_code_and_the_model_goes_back(
    engine, said, monkeypatch, failure, code
):
    model, _, files = engine

    def fails(*a, **kw):
        raise failure

    monkeypatch.setattr(deformer, "separate", fails)
    err = _fails(said, demucs_worker.Models(SIX, _Base()), files, device="cuda")
    assert err.code == code
    assert model.moves == ["cuda", "cpu"]
    # The parent reads "NN%" anywhere as progress: never in a cause line.
    assert not any("%" in ln for ln in said)


def test_samples_that_are_not_numbers_are_non_finite(engine, said, monkeypatch):
    _, _, files = engine
    monkeypatch.setattr(
        deformer,
        "separate",
        lambda m, wav, d, names, p=None, accumulator=None: {n: wav * float("nan") for n in names},
    )
    assert _fails(said, demucs_worker.Models(SIX, _Base()), files).code == "non_finite"


def test_audio_that_is_not_44_1_khz_stereo_is_refused(engine, said):
    _, _, files = engine
    base = _Base()
    base.samplerate = 48000
    assert _fails(said, demucs_worker.Models(SIX, base), files).code == "run_failed"


@pytest.mark.parametrize(
    ("content", "code"),
    [
        (b"not a checkpoint at all", "weights_bad"),
        (None, "weights_bad"),  # a real checkpoint whose config is tampered
    ],
)
def test_a_file_the_vendored_loader_refuses_is_weights_bad(tmp_path, content, code):
    path = tmp_path / "deformer_m.pt"
    if content is None:
        export_tiny(path)
        state = torch.load(str(path), weights_only=True)
        state["config"]["n_demix_layers"] = 10_000
        torch.save(state, str(path))
    else:
        path.write_bytes(content)
    data = path.read_bytes()
    st = path.stat()
    file = deformer.WeightsFile(
        DM, path, st.st_size, hashlib.sha256(data).hexdigest(), st.st_mtime_ns
    )
    with pytest.raises(deformer.DeFormerError) as exc_info:
        deformer.load(file)
    assert exc_info.value.code == code


def test_a_tiny_release_checkpoint_loads_on_the_cpu_in_eval_mode(tmp_path):
    path = tmp_path / "deformer_m.pt"
    export_tiny(path)
    st = path.stat()
    file = deformer.WeightsFile(
        DM, path, st.st_size, hashlib.sha256(path.read_bytes()).hexdigest(), st.st_mtime_ns
    )
    deformer.check_file(file)
    model = deformer.load(file)
    assert not model.training
    found = next(model.parameters())
    assert found.device.type == "cpu"


# ── the request ──


def _entry(model_id: str = DM, **over) -> dict:
    pin = stem_models.MODELS[model_id].brought
    return {
        "path": "/w/deformer_m.pt",
        "size": pin.size,
        "sha256": pin.sha256,
        "mtime_ns": 1,
        **over,
    }


def test_a_request_entry_must_be_the_published_file():
    file = deformer.weights_file(DM, _entry())
    assert file.sha256 == stem_models.MODELS[DM].brought.sha256
    for over, code in (
        ({"sha256": "0" * 64}, "weights_bad"),
        ({"size": 12}, "weights_bad"),
        ({"path": ""}, "weights_missing"),
        ({"mtime_ns": True}, "weights_missing"),
        ({"size": "610106807"}, "weights_missing"),
    ):
        with pytest.raises(deformer.DeFormerError) as exc_info:
            deformer.weights_file(DM, _entry(**over))
        assert exc_info.value.code == code, over
    with pytest.raises(deformer.DeFormerError) as exc_info:
        deformer.weights_file(DM, "a path")
    assert exc_info.value.code == "weights_missing"


def test_the_request_names_only_deformers(said):
    with pytest.raises(ValueError):
        demucs_worker._deformer_files({SIX: _entry()})
    with pytest.raises(ValueError):
        demucs_worker._deformer_files(["not", "an", "object"])
    with pytest.raises(demucs_worker.DeFormerFailed) as exc_info:
        demucs_worker._deformer_files({DS: _entry(DM)})
    assert exc_info.value.code == "weights_bad"
    assert demucs_worker._deformer_files(None) == {}


def test_a_deformer_is_never_loaded_without_its_file():
    models = demucs_worker.Models(SIX, _Base())
    with pytest.raises(ValueError):
        models.get(DM)


def test_every_code_is_one_the_record_accepts():
    from app.core.registry import _FALLBACK_CODE_RE

    for code in deformer.FAILURE_CODES | {"crashed", "stalled"}:
        assert _FALLBACK_CODE_RE.match(code), code
    with pytest.raises(ValueError, match="failure code"):
        raise deformer.DeFormerError("not_a_code")


# ── the real worker process ──

_FAKE_DEMUCS = {
    "demucs/__init__.py": "",
    "demucs/pretrained.py": """
        class _Model:
            audio_channels = 2
            samplerate = 44100
            sources = ["drums", "bass", "other", "vocals", "guitar", "piano"]

            def eval(self):
                return self

            def cpu(self):
                return self


        def get_model(name):
            return _Model()
    """,
    "demucs/separate.py": """
        import numpy as np
        import torch


        def load_track(path, channels, rate):
            return torch.from_numpy(np.load(path)).float()
    """,
    "demucs/apply.py": """
        def apply_model(*a, **kw):
            raise RuntimeError("no Demucs pass was expected")
    """,
    "demucs/audio.py": """
        import numpy as np


        def save_audio(tensor, path, samplerate, clip, bits_per_sample, as_float):
            # Integers (the 16-bit samples of a job with parts) are written as
            # they are, as the real one does with clip "none".
            data = tensor.numpy()
            if clip != "none":
                data = np.clip(data, -0.99, 0.99)
            with open(path, "wb") as f:
                np.save(f, data)
    """,
}

# The worker, with the registry's pin of DS set to the tiny checkpoint's in
# this child only (the real pin is the published 184 MB file).
_CHILD = """
import dataclasses, runpy, sys
from app.core import memory, stem_models
# The tiny model needs nothing, whatever the machine running the tests has.
memory.total_ram_mb = lambda: 65536
memory.available_ram_mb = lambda: 49152
pins = {pins}
for model_id, (sha, size) in pins.items():
    m = stem_models.MODELS[model_id]
    stem_models.MODELS[model_id] = dataclasses.replace(
        m, brought=dataclasses.replace(m.brought, sha256=sha, size=size))
sys.argv = ["demucs_worker", "cpu"]
runpy.run_module("app.pipeline.demucs_worker", run_name="__main__")
"""


def _write_pkg(root: Path) -> Path:
    for rel, body in _FAKE_DEMUCS.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(textwrap.dedent(body), encoding="utf-8")
    return root


def _env(tmp_path: Path) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k != "STEMDECK_PARENT_PID"}
    env.pop("CUDA_VISIBLE_DEVICES", None)
    fakes = _write_pkg(tmp_path / "fakes")
    env["PYTHONPATH"] = os.pathsep.join(
        p for p in (str(fakes), str(ROOT), env.get("PYTHONPATH", "")) if p
    )
    for name in ("JOBS", "DATA", "CACHE"):
        env[f"STEMDECK_{name}_DIR"] = str(tmp_path / f"child-{name.lower()}")
    env["TORCH_HOME"] = str(tmp_path / "child-torch")
    env["STEMDECK_DEMUCS_MODEL"] = SIX
    return env


def _checkpoint(tmp_path: Path) -> tuple[Path, dict]:
    path = tmp_path / "weights" / "deformer_s.pt"
    path.parent.mkdir()
    export_tiny(path)
    st = path.stat()
    spec = {
        "path": str(path),
        "size": st.st_size,
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "mtime_ns": st.st_mtime_ns,
    }
    return path, spec


def _job(
    tmp_path: Path, seconds: float, spec: dict, plan: dict | None = None
) -> tuple[str, Path, np.ndarray]:
    rng = np.random.default_rng(7)
    mix = (rng.standard_normal((2, int(44100 * seconds))) * 0.1).astype(np.float32)
    src = tmp_path / "song.npy"
    np.save(src, mix)
    job_dir = tmp_path / "job"
    job_dir.mkdir()
    req = {
        "source": str(src),
        "job_dir": str(job_dir),
        "plan": plan or dict.fromkeys(SELECTABLE_STEMS, DS),
        "deformer_files": {DS: spec},
        "deformer_limits": {"cpu": True},
    }
    return json.dumps(req), job_dir, mix


def _child(pins: dict) -> list[str]:
    return [sys.executable, "-c", _CHILD.format(pins=repr(pins))]


def test_the_worker_runs_a_deformer_job_end_to_end(tmp_path):
    path, spec = _checkpoint(tmp_path)
    req, job_dir, mix = _job(tmp_path, 1.5, spec)

    r = subprocess.run(
        _child({DS: (spec["sha256"], spec["size"])}),
        input=req + "\n",
        capture_output=True,
        text=True,
        cwd=ROOT,
        env=_env(tmp_path),
        timeout=300,
    )

    assert r.returncode == 0, r.stderr
    lines = [ln.strip() for ln in r.stderr.replace("\r", "\n").splitlines() if ln.strip()]
    marks = [ln for ln in lines if ln.startswith("@@") and not ln.startswith("@@SCALE@@")]
    assert marks == ["@@READY@@", f"@@PHASE@@{DS}", "@@SWEEPS@@1", "@@DONE@@"]
    percents = [ln for ln in lines if ln.endswith("%")]
    windows = len(deformer.import_inference().window_starts(mix.shape[1], 44100, 0.5))
    assert len(percents) == windows and percents[-1] == "100%"
    # Between PHASE and DONE, in that order.
    assert lines.index(f"@@PHASE@@{DS}") < lines.index(percents[0])
    assert lines.index(percents[-1]) < lines.index("@@DONE@@")
    out = job_dir / SIX / "song"
    written = {n: np.load(out / f"{n}.wav") for n in (*SELECTABLE_STEMS, "other")}
    said = next((float(ln[len("@@SCALE@@") :]) for ln in lines if ln.startswith("@@SCALE@@")), 1.0)
    # Six stems that add up to the song, with one shared scale. The worker says
    # that scale to four decimals, so the exact one is read back from the
    # stems: the least-squares divisor of the song. It has to be the said one,
    # to the rounding of the line, and then the stems have to match the song
    # divided by it, with no slack for the rounding.
    total = sum(written.values()).astype(np.float64)
    scale = float((mix.astype(np.float64) * total).sum() / (total * total).sum())
    assert abs(scale - said) <= 0.5e-4 + 1e-6
    np.testing.assert_allclose(total, mix / scale, atol=1e-5)
    assert sorted(p.name for p in out.iterdir()) == sorted(f"{n}.wav" for n in written)


def test_the_worker_says_a_bad_file_on_its_last_line_and_exits(tmp_path):
    """A file of the pinned size and hash that is not a checkpoint."""
    path = tmp_path / "weights" / "deformer_s.pt"
    path.parent.mkdir()
    path.write_bytes(b"these bytes are no checkpoint")
    st = path.stat()
    spec = {
        "path": str(path),
        "size": st.st_size,
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "mtime_ns": st.st_mtime_ns,
    }
    req, job_dir, _ = _job(tmp_path, 1.0, spec)

    r = subprocess.run(
        _child({DS: (spec["sha256"], spec["size"])}),
        input=req + "\n" + req + "\n",
        capture_output=True,
        text=True,
        cwd=ROOT,
        env=_env(tmp_path),
        timeout=300,
    )

    assert r.returncode == 1
    lines = [ln for ln in r.stderr.splitlines() if ln.strip()]
    assert lines[-1] == "@@ERROR@@" + json.dumps(f"deformer failed: {DS}: weights_bad")
    assert lines[-2].startswith(f"deformer {DS} could not run (weights_bad)")
    assert str(path) not in r.stderr, "no path in what the parent may show"
    assert "@@DONE@@" not in r.stderr, "the worker exits; the second job is not served"
    assert not (job_dir / SIX).exists()


def test_the_worker_refuses_a_file_changed_since_the_server_checked_it(tmp_path):
    path, spec = _checkpoint(tmp_path)
    req, job_dir, _ = _job(tmp_path, 1.0, {**spec, "mtime_ns": spec["mtime_ns"] - 10**9})

    r = subprocess.run(
        _child({DS: (spec["sha256"], spec["size"])}),
        input=req + "\n",
        capture_output=True,
        text=True,
        cwd=ROOT,
        env=_env(tmp_path),
        timeout=300,
    )

    assert r.returncode == 1
    last = [ln for ln in r.stderr.splitlines() if ln.strip()][-1]
    assert last == "@@ERROR@@" + json.dumps(f"deformer failed: {DS}: weights_bad")
    assert not (job_dir / SIX).exists()


def test_the_worker_refuses_weights_other_than_the_published_pin(tmp_path):
    """Without the pin set to the tiny file: the request names other bytes
    than the registry's, and torch.load never reads them."""
    path, spec = _checkpoint(tmp_path)
    req, job_dir, _ = _job(tmp_path, 1.0, spec)

    r = subprocess.run(
        _child({}),
        input=req + "\n",
        capture_output=True,
        text=True,
        cwd=ROOT,
        env=_env(tmp_path),
        timeout=300,
    )

    assert r.returncode == 1
    last = [ln for ln in r.stderr.splitlines() if ln.strip()][-1]
    assert last == "@@ERROR@@" + json.dumps(f"deformer failed: {DS}: weights_bad")
    assert f"@@PHASE@@{DS}" not in r.stderr, "refused before any pass"


def test_a_worker_killed_mid_pass_leaves_no_stems(tmp_path):
    """The parent cancels by stopping the worker (separate._kill_worker):
    every stem is written only after every pass, so nothing is left."""
    path, spec = _checkpoint(tmp_path)
    req, job_dir, _ = _job(tmp_path, 20.0, spec)
    proc = subprocess.Popen(
        _child({DS: (spec["sha256"], spec["size"])}),
        stdin=subprocess.PIPE,
        stderr=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        text=True,
        cwd=ROOT,
        env=_env(tmp_path),
    )
    try:
        assert proc.stdin is not None and proc.stderr is not None
        proc.stdin.write(req + "\n")
        proc.stdin.flush()
        seen = []
        for line in proc.stderr:
            seen.append(line.strip())
            if line.strip().endswith("%"):
                break
        assert f"@@PHASE@@{DS}" in seen and seen[-1].endswith("%"), seen
        assert seen[-1] != "100%"
        proc.terminate()
        proc.wait(timeout=30)
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=30)
        for pipe in (proc.stdin, proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except OSError:
                    # Close failures during teardown are harmless; the process is already terminated.
                    pass
    assert not (job_dir / SIX).exists()
    assert list(job_dir.iterdir()) == []


# ── the memory limit ──


@pytest.mark.parametrize("fails", [False, True])
def test_a_cuda_pass_is_capped_below_the_free_memory_and_restored(
    engine, said, gpu, monkeypatch, fails
):
    model, _, files = engine
    seen: list[list[float]] = []
    real = deformer.separate

    def spy(*a, **kw):
        seen.append(list(gpu["caps"]))
        if fails:
            raise torch.cuda.OutOfMemoryError("CUDA out of memory")
        return real(*a, **kw)

    monkeypatch.setattr(deformer, "separate", spy)
    models = demucs_worker.Models(SIX, _Base())
    wav = torch.zeros(2, 4000)
    if fails:
        with pytest.raises(demucs_worker.DeFormerFailed) as err:
            demucs_worker._deformer_pass(models, DM, files, wav, "cuda", 44100, SELECTABLE_STEMS)
        assert err.value.code == "oom"
    else:
        demucs_worker._deformer_pass(models, DM, files, wav, "cuda", 44100, SELECTABLE_STEMS)
    # 23 GB free less 1 GB left to the desktop, of 24.
    assert seen == [[22 / 24]]
    assert gpu["caps"] == [22 / 24, 1.0]


@pytest.mark.parametrize(
    ("device", "vram", "ram", "why"),
    [
        ("cuda", (9, 24), None, "too little free GPU memory"),
        ("cuda", (9, 10), None, "a card too small"),
        ("cpu", None, (32768, 30000), "too little system memory"),
        ("cpu", None, (None, 49152), "system memory unknown"),
        ("cpu", None, (65536, 34000), "too little free system memory"),
        ("cuda", None, (65536, 4000), "less free system memory than the reserve"),
    ],
)
def test_a_pass_the_memory_cannot_hold_never_loads_the_model(
    engine, said, gpu, monkeypatch, device, vram, ram, why
):
    """The guard is the worker's own, so a plan the server did not make for
    this computer (a fill, a re-extract) is refused too."""
    from app.core import memory

    _, _, files = engine
    if vram:
        gpu["free"], gpu["total"] = (gb * 2**30 for gb in vram)
    if ram:
        monkeypatch.setattr(memory, "total_ram_mb", lambda: ram[0])
        monkeypatch.setattr(memory, "available_ram_mb", lambda: ram[1])
    loads: list[object] = []
    monkeypatch.setattr(demucs_worker, "_load_deformer", loads.append)
    err = _fails(said, demucs_worker.Models(SIX, _Base()), files, device=device)
    assert err.code == "low_memory", why
    assert loads == [] and gpu["caps"] == []


def test_free_memory_not_known_is_refused_on_the_cpu(engine, said, monkeypatch):
    """No reserve could be kept."""
    from app.core import memory

    _, _, files = engine
    monkeypatch.setattr(memory, "available_ram_mb", lambda: None)
    err = _fails(said, demucs_worker.Models(SIX, _Base()), files)
    assert err.code == "low_memory"


def test_the_processor_is_refused_unless_the_person_turned_it_on(engine, said, monkeypatch):
    _, _, files = engine
    loads: list[object] = []
    monkeypatch.setattr(demucs_worker, "_load_deformer", loads.append)
    models = demucs_worker.Models(SIX, _Base())
    models.deformer_policy = stem_models.DeformerPolicy()
    assert _fails(said, models, files).code == "unsupported_device"
    assert loads == []


@pytest.mark.parametrize(
    ("device", "limit", "code"),
    [
        ("cpu", {"ram_limit_mb": 34000}, "low_memory"),
        ("cuda", {"vram_limit_mb": 9000}, "low_memory"),
    ],
)
def test_a_limit_under_what_a_pass_needs_refuses_it(engine, said, device, limit, code):
    _, _, files = engine
    models = demucs_worker.Models(SIX, _Base())
    models.deformer_policy = stem_models.DeformerPolicy(cpu=True, **limit)
    assert _fails(said, models, files, device=device).code == code


def test_the_persons_gpu_limit_caps_below_the_free_memory(engine, said, gpu):
    _, _, files = engine
    models = demucs_worker.Models(SIX, _Base())
    models.deformer_policy = stem_models.DeformerPolicy(vram_limit_mb=22 * 1024)
    gpu["free"] = 24 * 2**30  # 23 GB allowed by the card, 22 GB by the person
    demucs_worker._deformer_pass(
        models, DM, files, torch.zeros(2, 4000), "cuda", 44100, SELECTABLE_STEMS
    )
    assert gpu["caps"] == [22 / 24, 1.0]


@pytest.mark.parametrize(
    ("free", "held", "limit", "stops"),
    [
        (20000, 30000, None, False),
        (4095, 1000, None, True),  # under the reserve
        (20000, 40001, 40000, True),  # over the person's limit
        (20000, 40000, 40000, False),
        (None, None, 40000, False),
    ],
)
def test_when_a_running_pass_has_to_stop(monkeypatch, free, held, limit, stops):
    from app.core import memory

    monkeypatch.setattr(memory, "available_ram_mb", lambda: free)
    monkeypatch.setattr(memory, "process_memory_mb", lambda: held)
    assert (deformer.over_memory(limit) is not None) is stops


def test_a_pass_that_runs_out_of_memory_midway_is_stopped(engine, monkeypatch):
    """The watch runs beside the pass: free memory falling under the reserve
    while the model works calls the stop."""
    import threading

    from app.core import memory

    monkeypatch.setattr(deformer, "WATCH_SECONDS", 0.01)
    stopped = threading.Event()
    said_why: list[str] = []

    def stop(why: str) -> None:
        said_why.append(why)
        stopped.set()

    policy = stem_models.DeformerPolicy(cpu=True)
    with deformer.memory_limit(DM, "cpu", policy, stop):
        monkeypatch.setattr(memory, "available_ram_mb", lambda: 100)
        finished = stopped.wait(5)
        assert finished
    assert said_why == ["only 100 MiB of system memory is free"]


def test_the_stop_says_the_failure_line_last_and_ends_the_process(monkeypatch, capsys):
    ended: list[int] = []
    monkeypatch.setattr(demucs_worker.os, "_exit", ended.append)
    demucs_worker._stop_over_memory(DS)("only 100 MiB of system memory is free")
    last = capsys.readouterr().err.splitlines()[-1]
    assert separate.deformer_failure([last]) == (DS, "low_memory")
    assert ended == [1]


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, {}),
        ("cpu", {}),
        ({"cpu": "yes", "vram_mb": True, "ram_mb": -1}, {}),
        (
            {"cpu": True, "vram_mb": 11264, "ram_mb": 40960},
            {"cpu": True, "vram_limit_mb": 11264, "ram_limit_mb": 40960},
        ),
    ],
)
def test_the_requests_limits_are_read_narrowly(raw, expected):
    assert demucs_worker._deformer_policy(raw) == stem_models.DeformerPolicy(**expected)
