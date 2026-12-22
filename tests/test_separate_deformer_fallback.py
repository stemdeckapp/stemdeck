"""separate() and a DeFormer that cannot run.

The worker says so on its last line ("deformer failed: <id>: <code>"), and
separate() runs the job again from scratch on the SAME device with
htdemucs_6s for that DeFormer's stems, recording which stems were stood in
for and why (Job.stem_model_fallbacks), exactly as for a model the person
added. Never a CPU retry with DeFormer: its weights fail the same way there,
and its speed or memory would take hours. A worker that ends during a
DeFormer pass without a word (killed for memory, a native crash, the stall
watchdog) is that DeFormer's failure too.

Read in the code before this change (not run): a DeFormer failure line
matched nothing (_USER_FAILED_RE takes user_<12 hex> ids only), so a GPU
failure was retried on the CPU with the same DeFormer plan, and a CPU one
failed the job.

The worker is a stub process (the _spawn_worker_cmd seam, as in
test_separate_user_fallback.py) that writes each request it was sent into
the job folder.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from app.core import registry, stem_models
from app.core.models import Job
from app.pipeline import separate as sep_mod
from app.pipeline import stem_reextract
from app.pipeline.errors import SeparationError

SIX, DM, DS = "htdemucs_6s", "deformer_m", "deformer_s"
STEMS = ("vocals", "drums", "bass", "guitar", "piano")
ALL_6S = dict.fromkeys(STEMS, SIX)
ALL_DM = dict.fromkeys(STEMS, DM)
SPEC = {"path": "/w/deformer_m.pt", "size": 1, "sha256": "a" * 64, "mtime_ns": 1}

# Records each request with its device, then, for a plan naming a DeFormer:
# MODE "fail" fails the way demucs_worker does (a cause line, the failure
# line, exit 1) with CODE; "crash" starts the DeFormer pass and dies without
# a word; "stall" starts it and goes quiet; "crash_demucs" dies in the Demucs
# pass after it. OOM_DEVICE fails any job there as a CUDA OOM. Else succeeds.
# ACC: every attempt first leaves the file a DeFormer pass sums its native
# slots into, as a worker that never got to remove it would.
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
    acc = os.path.join(d, ".deformer-acc-" + "0" * 32 + ".tmp")
    req["saw_acc"] = os.path.exists(acc)
    if os.environ.get("ACC"):
        open(acc, "wb").write(b"x" * 16)
    with open(os.path.join(d, "request-%02d.json" % n), "w") as f:
        json.dump(req, f)
    plan = req.get("plan") or {}
    deformers = sorted(m for m in set(plan.values()) if m.startswith("deformer_"))
    if deformers and mode == "fail":
        os.makedirs(os.path.dirname(partial), exist_ok=True)
        open(partial, "w").write("x")
        m, code = deformers[0], os.environ["CODE"]
        sys.stderr.write("deformer %s could not run (%s): it broke\\n" % (m, code))
        sys.stderr.write("@@ERROR@@" + json.dumps("deformer failed: %s: %s" % (m, code)) + "\\n")
        sys.stderr.flush()
        sys.exit(1)
    if deformers and mode in ("crash", "stall"):
        sys.stderr.write("@@PHASE@@%s\\n@@SWEEPS@@1\\n10%%\\n" % deformers[0])
        sys.stderr.flush()
        if mode == "stall":
            time.sleep(60)
        os._exit(1)
    if deformers and mode == "crash_demucs":
        sys.stderr.write("@@PHASE@@%s\\n100%%\\n@@PHASE@@htdemucs_6s\\n10%%\\n" % deformers[0])
        sys.stderr.flush()
        os._exit(1)
    if device == os.environ.get("OOM_DEVICE"):
        sys.stderr.write("@@ERROR@@" + json.dumps("CUDA out of memory. Tried 2 GiB") + "\\n")
        sys.stderr.flush()
        sys.exit(1)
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
    """DeFormer's checked file as the server hands it to the worker. Clear
    the set to say the weights went away since the plan was made."""
    ready = {DM, DS}

    def spec(model_id):
        if model_id not in ready:
            raise ValueError("the DeFormer weights are not set up")
        return dict(SPEC)

    monkeypatch.setattr(stem_models, "deformer_worker_spec", spec)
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


def _record(code: str, model_id: str = DM) -> dict:
    return {"model": model_id, "name": stem_models.MODELS[model_id].name, "code": code}


@pytest.mark.parametrize("code", ["oom", "weights_bad", "unsupported_device", "non_finite"])
def test_a_failing_deformer_is_stood_in_for_by_6s_on_the_same_device(
    worker, weights, monkeypatch, tmp_path, code
):
    _settings_plan(monkeypatch, "cuda", ALL_DM)
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", code)
    job = Job(id="abcdefabc971")
    job_dir = _job_dir(tmp_path)

    root = sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert root.is_dir()
    first, second = _requests(job_dir)
    assert first["plan"] == ALL_DM and first["device"] == "cuda"
    assert first["deformer_files"] == {DM: SPEC}
    assert first["keep_native"] is True, "a full import of one DeFormer keeps its parts"
    assert "keep_native" not in second, "a stand-in plan makes no parts"
    assert second["plan"] == ALL_6S and second["device"] == "cuda"
    assert "deformer_files" not in second
    assert second["saw_partial"] is False
    assert worker == ["cuda", "cuda"]
    assert job.gpu_fallback is False and job.compute_device == "cuda"
    assert job.stem_models == ALL_6S
    assert job.stem_model_fallbacks == dict.fromkeys(STEMS, _record(code))


def test_only_the_deformer_stems_are_stood_in_for(worker, weights, monkeypatch, tmp_path):
    plan = {**ALL_6S, "vocals": DM, "guitar": DM}
    _settings_plan(monkeypatch, "cpu", plan)
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", "oom")
    job = Job(id="abcdefabc972")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert [r["plan"] for r in _requests(job_dir)] == [plan, ALL_6S]
    assert job.stem_model_fallbacks == {"vocals": _record("oom"), "guitar": _record("oom")}


def test_weights_gone_before_the_job_reached_the_worker_are_stood_in_for(
    worker, weights, monkeypatch, tmp_path
):
    _settings_plan(monkeypatch, "cuda", ALL_DM)
    weights.clear()
    job = Job(id="abcdefabc973")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    # The attempt that named it never reached a worker.
    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [("cuda", ALL_6S)]
    assert job.stem_model_fallbacks == dict.fromkeys(STEMS, _record("weights_missing"))


@pytest.mark.parametrize("device", ["cuda", "cpu"])
def test_a_worker_that_dies_in_the_deformer_pass_is_that_deformers_failure(
    worker, weights, monkeypatch, tmp_path, device
):
    """Killed for memory by the system, or a crash in native code: no
    @@ERROR@@ line."""
    _settings_plan(monkeypatch, device, ALL_DM)
    monkeypatch.setenv("MODE", "crash")
    job = Job(id="abcdefabc974")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [
        (device, ALL_DM),
        (device, ALL_6S),
    ]
    assert job.stem_model_fallbacks == dict.fromkeys(STEMS, _record("crashed"))


def test_a_deformer_pass_the_watchdog_stops_is_stalled(worker, weights, monkeypatch, tmp_path):
    _settings_plan(monkeypatch, "cuda", ALL_DM)
    monkeypatch.setenv("MODE", "stall")
    monkeypatch.setattr(sep_mod, "TIMEOUT_DEMUCS_STALL", 1)
    monkeypatch.setattr(sep_mod, "TIMEOUT_MODEL_STALL", 1)
    job = Job(id="abcdefabc975")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [
        ("cuda", ALL_DM),
        ("cuda", ALL_6S),
    ]
    assert job.stem_model_fallbacks == dict.fromkeys(STEMS, _record("stalled"))


def test_a_death_in_the_demucs_pass_after_deformer_is_not_deformers(
    worker, weights, monkeypatch, tmp_path
):
    plan = {**ALL_6S, "vocals": DM}
    _settings_plan(monkeypatch, "cpu", plan)
    monkeypatch.setenv("MODE", "crash_demucs")
    job = Job(id="abcdefabc976")
    job_dir = _job_dir(tmp_path)

    with pytest.raises(SeparationError) as exc_info:
        sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert [r["plan"] for r in _requests(job_dir)] == [plan]
    assert job.stem_model_fallbacks is None
    assert "deformer failed" not in str(exc_info.value)


def test_a_shutdown_in_the_deformer_pass_starts_nothing(worker, weights, monkeypatch, tmp_path):
    _settings_plan(monkeypatch, "cpu", ALL_DM)
    monkeypatch.setenv("MODE", "crash")
    monkeypatch.setattr(sep_mod.jobqueue, "is_stopping", lambda: True)
    job = Job(id="abcdefabc977")
    job_dir = _job_dir(tmp_path)

    with pytest.raises(SeparationError):
        sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert len(_requests(job_dir)) == 1
    assert job.stem_model_fallbacks is None


def test_a_fill_with_a_failing_deformer_is_not_retried_on_the_cpu(
    worker, weights, monkeypatch, tmp_path
):
    """A fill never stands another model in (its stems must add up with the
    ones on disk), and DeFormer is never run again on the CPU: one attempt."""
    monkeypatch.setattr(sep_mod, "get_demucs_device", lambda: "cuda")
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", "oom")
    job = Job(id="abcdefabc978")
    job_dir = _job_dir(tmp_path)

    with pytest.raises(SeparationError) as exc_info:
        sep_mod.separate(job, tmp_path / "source.wav", job_dir, plan=ALL_DM)

    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [("cuda", ALL_DM)]
    assert job.gpu_fallback is False
    assert job.stem_model_fallbacks is None
    assert f"deformer failed: {DM}: oom" in str(exc_info.value)


def test_the_cpu_retry_after_a_stand_in_keeps_the_stand_in(worker, weights, monkeypatch, tmp_path):
    _settings_plan(monkeypatch, "cuda", ALL_DM)
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", "oom")
    monkeypatch.setenv("OOM_DEVICE", "cuda")
    job = Job(id="abcdefabc979")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [
        ("cuda", ALL_DM),
        ("cuda", ALL_6S),
        ("cpu", ALL_6S),
    ]
    assert job.gpu_fallback is True


def test_a_reextract_stands_6s_in_for_a_failing_deformer(worker, weights, monkeypatch, tmp_path):
    """stem_reextract passes stand_in=True with its own plan."""
    monkeypatch.setattr(sep_mod, "get_demucs_device", lambda: "cpu")
    monkeypatch.setenv("MODE", "fail")
    monkeypatch.setenv("CODE", "weights_bad")
    job = Job(id="abcdefabc980")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir, plan=ALL_DM, stand_in=True)

    assert [r["plan"] for r in _requests(job_dir)] == [ALL_DM, ALL_6S]
    assert job.stem_model_fallbacks["vocals"] == _record("weights_bad")


# ── the line ──


@pytest.mark.parametrize(
    ("line", "found"),
    [
        (f"deformer failed: {DM}: oom", (DM, "oom")),
        (f"  deformer failed: {DS}: weights_bad  ", (DS, "weights_bad")),
        (f"deformer failed: {DM}: oom; and more", None),
        (f"oops deformer failed: {DM}: oom", None),
        ("deformer failed: htdemucs_6s: oom", None),
        ("deformer failed: deformer_xl: oom", None),
        ("deformer failed: user_0123456789ab: oom", None),
        (f"deformer failed: {DM}: Not-A-Code", None),
        ("CUDA out of memory. Tried 2 GiB", None),
    ],
)
def test_the_failure_line_is_matched_whole(line, found):
    assert sep_mod.deformer_failure(["something before", line]) == found
    assert sep_mod.deformer_failure([line, "CUDA out of memory"]) is None
    assert sep_mod.deformer_failure([]) is None
    assert sep_mod.model_failure(["x", line]) == found


def test_the_worker_and_the_parent_agree_on_the_failure_line():
    from app.pipeline import demucs_worker

    text = str(demucs_worker.DeFormerFailed(DS, "unsupported_device"))
    assert sep_mod.deformer_failure([text]) == (DS, "unsupported_device")


# ── the record ──


def test_a_deformer_stand_in_is_a_record_the_library_keeps():
    record = dict.fromkeys(STEMS, _record("oom"))
    assert registry._stem_model_fallbacks_ok(record)
    assert registry._stem_model_fallbacks_ok({"vocals": {"model": DS, "name": None, "code": "x"}})
    for model in (SIX, "htdemucs_ft", "deformer_xl", "kim_mel_roformer"):
        bad = {"vocals": {"model": model, "name": None, "code": "oom"}}
        assert not registry._stem_model_fallbacks_ok(bad), model


# ── a re-extract builds DeFormer plans ──


def test_a_reextract_with_deformer_runs_it_for_every_stem(monkeypatch):
    monkeypatch.setattr(stem_models, "model_available", lambda m: True)
    assert stem_reextract.run_plan(ALL_6S, "guitar", DM) == ALL_DM


def test_a_reextract_with_demucs_keeps_the_songs_deformer_stems_on_the_mix(monkeypatch):
    """As for Kim: a Demucs stem hears the mix minus the DeFormer stems the
    song was made with, so it is the stem an import with this choice makes."""
    monkeypatch.setattr(stem_models, "model_available", lambda m: True)
    recorded = {**ALL_DM, "bass": SIX}
    plan = stem_reextract.run_plan(recorded, "drums", "htdemucs_ft")
    # bass was 6s: a Demucs stem, so the model asked for makes it this time.
    assert plan == {**ALL_DM, "drums": "htdemucs_ft", "bass": "htdemucs_ft"}
    assert stem_models.passes(plan)[0][0] == DM


# -- the part files (app.core.stem_parts): asked for by a full import only


@pytest.mark.parametrize(
    ("plan", "keep"),
    [
        (ALL_DM, True),
        ({**ALL_DM, "piano": DS}, False),  # two DeFormers
        ({**ALL_DM, "drums": SIX}, False),  # DeFormer and Demucs
    ],
)
def test_only_a_full_import_of_one_deformer_asks_for_the_parts(
    worker, weights, monkeypatch, tmp_path, plan, keep
):
    _settings_plan(monkeypatch, "cpu", plan)
    job = Job(id="abcdefabc981")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    (request,) = _requests(job_dir)
    assert request.get("keep_native", False) is keep


@pytest.mark.parametrize("stand_in", [False, True])
def test_a_fill_or_a_re_extract_never_asks_for_the_parts(
    worker, weights, monkeypatch, tmp_path, stand_in
):
    """A given plan: a fill (stand_in False) or a re-extract (True)."""
    _settings_plan(monkeypatch, "cpu", ALL_DM)
    job = Job(id="abcdefabc982")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir, plan=ALL_DM, stand_in=stand_in)

    (request,) = _requests(job_dir)
    assert request["plan"] == ALL_DM
    assert "keep_native" not in request


@pytest.mark.parametrize("mode", ["fail", "crash"])
def test_the_accumulator_of_a_failed_attempt_is_gone_before_the_next(
    worker, weights, monkeypatch, tmp_path, mode
):
    _settings_plan(monkeypatch, "cpu", ALL_DM)
    monkeypatch.setenv("MODE", mode)
    monkeypatch.setenv("CODE", "oom")
    monkeypatch.setenv("ACC", "1")
    job = Job(id="abcdefabc983")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    first, second = _requests(job_dir)
    assert first["keep_native"] is True and "keep_native" not in second
    assert second["saw_acc"] is False, "removed after the failed attempt"
    # And after the last one, which the stub never cleans up after either.
    assert not any(p.name.startswith(".deformer-acc-") for p in job_dir.iterdir())


@pytest.mark.parametrize(("ram_mb", "kept"), [(65536, True), (16384, False), (None, False)])
def test_the_cpu_retry_drops_a_chosen_deformer_the_system_memory_cannot_hold(
    worker, weights, monkeypatch, tmp_path, ram_mb, kept
):
    """A 16 GB card with too little system memory: the GPU attempt may run a
    chosen DeFormer, the CPU retry of a GPU failure may not."""
    plan = {**ALL_6S, "vocals": DM}
    monkeypatch.setattr(sep_mod, "get_demucs_device", lambda: "cuda")
    monkeypatch.setattr(sep_mod, "get_stem_model_choices", lambda: dict(plan))
    monkeypatch.setattr(
        sep_mod,
        "resolve_stem_models",
        # What the planner answers: on the CPU, DeFormer only with the memory.
        lambda d: dict(plan if d == "cuda" or kept else ALL_6S),
    )
    monkeypatch.setattr(sep_mod.memory, "total_ram_mb", lambda: ram_mb)
    # The GPU attempt fails outside the DeFormer pass, so it is retried.
    monkeypatch.setenv("OOM_DEVICE", "cuda")
    job = Job(id="abcdefabc980")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    assert [(r["device"], r["plan"]) for r in _requests(job_dir)] == [
        ("cuda", plan),
        ("cpu", plan if kept else ALL_6S),
    ]


def test_a_part_picked_with_a_mixed_plan_runs_one_deformer_for_the_whole_song(
    worker, weights, monkeypatch, tmp_path
):
    """DeFormer on Guitar only, a part picked in the Extract row: the job runs
    DeFormer for all five stems and keeps its parts (one pass of one model)."""
    _settings_plan(monkeypatch, "cuda", {**ALL_6S, "guitar": DS})
    job = Job(id="abcdefabc977", selected_parts=["keys"])
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    (request,) = _requests(job_dir)
    assert request["plan"] == dict.fromkeys(STEMS, DS)
    assert request["keep_native"] is True
    assert job.stem_models == dict.fromkeys(STEMS, DS)


def test_without_a_part_picked_a_mixed_plan_stays_mixed_and_makes_no_parts(
    worker, weights, monkeypatch, tmp_path
):
    plan = {**ALL_6S, "guitar": DS}
    _settings_plan(monkeypatch, "cuda", plan)
    job = Job(id="abcdefabc978")
    job_dir = _job_dir(tmp_path)

    sep_mod.separate(job, tmp_path / "source.wav", job_dir)

    (request,) = _requests(job_dir)
    assert request["plan"] == plan
    assert "keep_native" not in request
