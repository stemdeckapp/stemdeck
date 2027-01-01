"""separate() and a Stem Fission that cannot run, and the progress it shows.

The worker says so on its last line ("stem_fission failed: <id>: <code>"), and
separate() runs the job again from scratch on the SAME device with
htdemucs_6s for that model's stems, recording which stems were stood in for and
why (Job.stem_model_fallbacks), as for DeFormer. Never a CPU retry with Stem
Fission: its weights fail the same way there, and Large would take hours. A
worker that ends during a Stem Fission pass without a word is that model's
failure too. A cancel in the middle of a pass ends the job, with no stand-in.

The worker is a stub process (the _spawn_worker_cmd seam, as in
test_separate_deformer_fallback.py) that writes each request it was sent into
the job folder.
"""

from __future__ import annotations

import json
import sys
import threading
import time
from pathlib import Path

import pytest

from app.core import stem_models
from app.core.models import Job
from app.pipeline import separate as sep_mod
from app.pipeline import stem_fill
from app.pipeline.cancel import JobCancelled
from app.pipeline.errors import SeparationError

SIX, SMALL, LARGE = "htdemucs_6s", "stem_fission_small", "stem_fission_large"
STEMS = ("vocals", "drums", "bass", "guitar", "piano")
ALL_6S = dict.fromkeys(STEMS, SIX)
PLAN = {**ALL_6S, "vocals": SMALL, "drums": SMALL, "bass": SMALL}
SPEC = {"dir": "/m/stem_fission", "files": {"a.pt": {"size": 1, "sha256": "a" * 64, "mtime_ns": 1}}}

# Records each request with its device, then, for a plan naming a Stem Fission:
# MODE "fail" fails the way demucs_worker does (a cause line, the failure line,
# exit 1) with CODE; "crash" starts the pass and dies without a word; "stall"
# starts it and goes quiet; "hang" says three chunks and waits to be killed.
# Else it says its progress and succeeds.
_WORKER = """
import json, os, sys, time
device = sys.argv[1]
mode = os.environ.get("MODE", "")
sys.stderr.write("@@READY@@\\n")
sys.stderr.flush()
for line in sys.stdin:
    req = json.loads(line)
    d = req["job_dir"]
    partial = os.path.join(d, "htdemucs_6s", "partial.txt")
    n = len([f for f in os.listdir(d) if f.startswith("request-")]) + 1
    req["device"] = device
    req["saw_partial"] = os.path.exists(partial)
    with open(os.path.join(d, "request-%02d.json" % n), "w") as f:
        json.dump(req, f)
    plan = req.get("plan") or {}
    fission = sorted(m for m in set(plan.values()) if m.startswith("stem_fission_"))
    if fission and mode == "fail":
        os.makedirs(os.path.dirname(partial), exist_ok=True)
        open(partial, "w").write("x")
        m, code = fission[0], os.environ["CODE"]
        sys.stderr.write("@@PHASE@@%s\\n@@SWEEPS@@1\\n" % m)
        sys.stderr.write("stem_fission %s could not run (%s): it broke\\n" % (m, code))
        sys.stderr.write("@@ERROR@@" + json.dumps("stem_fission failed: %s: %s" % (m, code)) + "\\n")
        sys.stderr.flush()
        sys.exit(1)
    if fission and mode in ("crash", "stall"):
        sys.stderr.write("@@PHASE@@%s\\n@@SWEEPS@@1\\n10%%\\n" % fission[0])
        sys.stderr.flush()
        if mode == "stall":
            time.sleep(60)
        os._exit(1)
    if fission and mode == "hang":
        sys.stderr.write("@@PHASE@@%s\\n@@SWEEPS@@1\\n25%%\\n50%%\\n75%%\\n" % fission[0])
        sys.stderr.flush()
        time.sleep(60)
        os._exit(1)
    if fission:
        sys.stderr.write("@@PHASE@@%s\\n@@SWEEPS@@1\\n33%%\\n66%%\\n100%%\\n" % fission[0])
        sys.stderr.write("@@PHASE@@htdemucs_6s\\n@@SWEEPS@@1\\n50%%\\n100%%\\n")
    out = os.path.join(d, "htdemucs_6s", "source")
    os.makedirs(out, exist_ok=True)
    open(os.path.join(out, "vocals.wav"), "wb").write(b"RIFF")
    sys.stderr.write("100%\\n@@DONE@@\\n")
    sys.stderr.flush()
"""


@pytest.fixture(autouse=True)
def _reset_worker():
    sep_mod._worker.clear()
    yield
    sep_mod._kill_worker()


@pytest.fixture
def worker(monkeypatch):
    spawned: list[str] = []

    def spawn(device: str) -> list[str]:
        spawned.append(device)
        return [sys.executable, "-c", _WORKER, device]

    monkeypatch.setattr(sep_mod, "_spawn_worker_cmd", spawn)
    return spawned


@pytest.fixture
def weights(monkeypatch):
    """The downloaded files as the server hands them to the worker. Clear the
    set to say they went away since the plan was made."""
    ready = {SMALL, LARGE}

    def spec(model_id):
        if model_id not in ready:
            raise ValueError("the Stem Fission weights are not downloaded")
        return json.loads(json.dumps(SPEC))

    monkeypatch.setattr(stem_models, "stem_fission_worker_spec", spec)
    return ready


def _settings_plan(monkeypatch, device: str, plan: dict[str, str]) -> None:
    monkeypatch.setattr(sep_mod, "get_demucs_device", lambda: device)
    monkeypatch.setattr(sep_mod, "resolve_stem_models", lambda d: dict(plan))
    monkeypatch.setattr(sep_mod, "get_stem_model_choices", lambda: dict(plan))


def _requests(job_dir: Path) -> list[dict]:
    return [json.loads(p.read_text()) for p in sorted(job_dir.glob("request-*.json"))]


def _job_dir(tmp_path: Path) -> Path:
    d = tmp_path / "job"
    d.mkdir()
    return d


def _record(code: str, model_id: str = SMALL) -> dict:
    return {"model": model_id, "name": stem_models.MODELS[model_id].name, "code": code}


# ── a failure falls back to htdemucs_6s ──


@pytest.mark.parametrize(
    "code",
    ["oom", "weights_bad", "weights_missing", "unsupported_audio", "non_finite", "run_failed"],
)
def test_a_failing_fission_is_stood_in_for_by_6s_on_the_same_device(
    worker, weights, monkeypatch, tmp_path, code
):
    _settings_plan(monkeypatch, "cuda", PLAN)
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", code)
    job = Job(id="abcdefabc991")
    job_dir = _job_dir(tmp_path)

    root = sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert root.is_dir()
    first, second = _requests(job_dir)
    assert first["plan"] == PLAN and first["device"] == "cuda"
    assert first["stem_fission_files"] == {SMALL: SPEC}
    assert "deformer_files" not in first and "keep_native" not in first
    assert second["plan"] == ALL_6S and second["device"] == "cuda"
    assert "stem_fission_files" not in second
    assert second["saw_partial"] is False, "the failed attempt's output is gone"
    assert worker == ["cuda", "cuda"]
    assert job.gpu_fallback is False and job.compute_device == "cuda"
    assert job.stem_models == ALL_6S
    assert job.stem_model_fallbacks == {s: _record(code) for s in ("vocals", "drums", "bass")}


def test_only_the_fission_stems_are_stood_in_for_and_both_sizes_are_recorded(
    worker, weights, monkeypatch, tmp_path
):
    plan = {**ALL_6S, "vocals": SMALL, "drums": LARGE}
    _settings_plan(monkeypatch, "cuda", plan)
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", "oom")
    job = Job(id="abcdefabc992")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    # One model at a time (the stub fails the first by id): that one is stood
    # in for, the next attempt names the other, which fails and is stood in too.
    requests = _requests(job_dir)
    assert [r["plan"] for r in requests] == [
        plan,
        {**ALL_6S, "vocals": SMALL},
        ALL_6S,
    ]
    assert set(requests[0]["stem_fission_files"]) == {SMALL, LARGE}
    assert job.stem_model_fallbacks == {
        "vocals": _record("oom", SMALL),
        "drums": _record("oom", LARGE),
    }


def test_weights_gone_before_the_job_reached_the_worker_are_stood_in_for(
    worker, weights, monkeypatch, tmp_path
):
    _settings_plan(monkeypatch, "cuda", PLAN)
    weights.clear()
    job = Job(id="abcdefabc993")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    # The attempt that named it never reached a worker.
    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [("cuda", ALL_6S)]
    assert job.stem_model_fallbacks == {s: _record("weights_missing") for s in STEMS[:3]}


@pytest.mark.parametrize("device", ["cuda", "cpu"])
def test_a_worker_that_dies_in_the_fission_pass_is_that_models_failure(
    worker, weights, monkeypatch, tmp_path, device
):
    """Killed for memory by the system, or a crash in native code: no
    @@ERROR@@ line. Not run again on the CPU, which would take hours."""
    _settings_plan(monkeypatch, device, PLAN)
    monkeypatch.setenv("MODE", "crash")
    job = Job(id="abcdefabc994")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [
        (device, PLAN),
        (device, ALL_6S),
    ]
    assert job.stem_model_fallbacks == {s: _record("crashed") for s in STEMS[:3]}


def test_a_fission_pass_the_watchdog_stops_is_stalled(worker, weights, monkeypatch, tmp_path):
    _settings_plan(monkeypatch, "cuda", PLAN)
    monkeypatch.setenv("MODE", "stall")
    monkeypatch.setattr(sep_mod, "TIMEOUT_DEMUCS_STALL", 1)
    monkeypatch.setattr(sep_mod, "TIMEOUT_MODEL_STALL", 1)
    job = Job(id="abcdefabc995")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [
        ("cuda", PLAN),
        ("cuda", ALL_6S),
    ]
    assert job.stem_model_fallbacks == {s: _record("stalled") for s in STEMS[:3]}


def test_a_fill_with_a_failing_fission_is_not_retried_on_the_cpu(
    worker, weights, monkeypatch, tmp_path
):
    """A given plan with no stand-in: the job fails, once, on its own device."""
    monkeypatch.setattr(sep_mod, "get_demucs_device", lambda: "cuda")
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", "oom")
    job = Job(id="abcdefabc996")
    job_dir = _job_dir(tmp_path)

    with pytest.raises(SeparationError):
        sep_mod.separate(job, tmp_path / "source.wav", job_dir, plan=dict(PLAN))

    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [("cuda", PLAN)]
    assert job.gpu_fallback is False


def test_the_cpu_retry_after_a_stand_in_keeps_the_stand_in(worker, weights, monkeypatch, tmp_path):
    """A plan with Large on a card: the CPU retry plan drops Large for the
    recommendation (fits), and Small keeps what it was."""
    _settings_plan(monkeypatch, "cuda", {**PLAN, "vocals": LARGE})
    monkeypatch.setattr(
        sep_mod, "resolve_stem_models", lambda d: dict(ALL_6S) if d == "cpu" else {**PLAN}
    )
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", "oom")
    job = Job(id="abcdefabc997")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert job.stem_models == ALL_6S and job.gpu_fallback is False


# ── progress and cancel ──


def test_every_chunk_line_moves_the_stage_of_the_pass(worker, weights, monkeypatch, tmp_path):
    _settings_plan(monkeypatch, "cuda", PLAN)
    stages: list[str] = []
    real = sep_mod._set

    def spy(job, **fields):
        if "stage" in fields:
            stages.append(fields["stage"])
        return real(job, **fields)

    monkeypatch.setattr(sep_mod, "_set", spy)
    job = Job(id="abcdefabc998")

    sep_mod.separate(job, tmp_path / "source.wav", _job_dir(tmp_path))

    percents = [s for s in stages if "%" in s]
    assert any("33%" in s for s in percents) and any("66%" in s for s in percents)
    assert job.stem_model_fallbacks is None and job.stem_models == PLAN
    assert job.progress is not None


def test_a_cancel_in_the_middle_of_a_pass_ends_the_job_with_no_stand_in(
    worker, weights, monkeypatch, tmp_path
):
    _settings_plan(monkeypatch, "cuda", PLAN)
    monkeypatch.setenv("MODE", "hang")
    job = Job(id="abcdefabc999")
    job_dir = _job_dir(tmp_path)
    started = time.monotonic()

    def cancel_when_running():
        # POST /cancel: the flag, then terminate the worker's process.
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            proc = sep_mod._worker.get("proc")
            if proc is not None and list(job_dir.glob("request-*.json")):
                time.sleep(1.0)  # after the first chunks were said
                job.cancel_requested = True
                proc.terminate()
                return
            time.sleep(0.05)

    t = threading.Thread(target=cancel_when_running)
    t.start()
    try:
        with pytest.raises(JobCancelled):
            sep_mod.separate(job, tmp_path / "source.wav", job_dir)
    finally:
        t.join()

    assert time.monotonic() - started < 30, "it did not wait for the pass to end"
    assert len(_requests(job_dir)) == 1, "no second attempt"
    assert job.stem_model_fallbacks is None
    assert "proc" not in sep_mod._worker, "the worker was torn down"


# ── the failure line ──


@pytest.mark.parametrize(
    ("line", "found"),
    [
        (f"stem_fission failed: {SMALL}: oom", (SMALL, "oom")),
        (f"stem_fission failed: {LARGE}: weights_bad", (LARGE, "weights_bad")),
        (f"  stem_fission failed: {SMALL}: oom  ", (SMALL, "oom")),
        (f"stem_fission failed: {SMALL}: oom and more", None),
        (f"xstem_fission failed: {SMALL}: oom", None),
        ("stem_fission failed: htdemucs_6s: oom", None),
        ("stem_fission failed: deformer_m: oom", None),
        ("stem_fission failed: user_0123456789ab: oom", None),
        (f"stem_fission failed: {SMALL}: Not-A-Code", None),
        (f"deformer failed: {SMALL}: oom", None),
        ("CUDA out of memory. Tried 2 GiB", None),
    ],
)
def test_the_failure_line_is_matched_whole(line, found):
    assert sep_mod.stem_fission_failure(["something before", line]) == found
    assert sep_mod.stem_fission_failure([line, "CUDA out of memory"]) is None
    assert sep_mod.stem_fission_failure([]) is None
    assert sep_mod.model_failure(["x", line]) == found


def test_the_worker_and_the_parent_agree_on_the_failure_line():
    from app.pipeline import demucs_worker, stem_fission

    for code in sorted(stem_fission.FAILURE_CODES):
        text = str(demucs_worker.StemFissionFailed(LARGE, code))
        assert sep_mod.stem_fission_failure([text]) == (LARGE, code)


def test_a_fission_stand_in_is_a_record_the_library_keeps():
    from app.core import registry

    record = {s: _record("oom") for s in STEMS[:3]}
    assert registry._stem_model_fallbacks_ok(record)
    assert registry._stem_model_fallbacks_ok({"vocals": _record("crashed", LARGE)})


# ── a fill or a re-extract refuses what is not downloaded ──


def test_a_fill_or_a_reextract_refuses_a_fission_that_is_not_downloaded(monkeypatch):
    from app.pipeline import stem_reextract

    monkeypatch.setattr(stem_models, "stem_fission_installed", lambda: True)
    monkeypatch.setattr(stem_models, "model_downloaded", lambda m: False)
    assert stem_models.weights_missing(SMALL) and not stem_models.weights_missing(SIX)
    job = Job(id="abcdefabc990", stem_models=dict(PLAN))
    with pytest.raises(stem_fill.FillRefused) as fill:
        stem_fill.recorded_plan(job)
    assert fill.value.code == "model_unavailable"
    with pytest.raises(stem_reextract.ReextractRefused):
        stem_reextract.check_model("vocals", SMALL)

    monkeypatch.setattr(stem_models, "model_downloaded", lambda m: True)
    assert stem_fill.recorded_plan(job) == PLAN
    stem_reextract.check_model("vocals", SMALL)
