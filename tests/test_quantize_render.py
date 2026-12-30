"""The Quantize render job (#1423): the copy it makes, and what it never touches.

The copy is a new job with its own folder; the original is only read. These
tests run the render through the queue's own entry point (`run_quantize`) on a
12 second song in the test library.
"""

from __future__ import annotations

import errno
import json

import pytest
import soundfile as sf

from app.core import config
from app.core import registry as reg
from app.core.models import Job, clean_derived_from
from app.core.tempo_map import QuantizeRefused
from app.pipeline import jobqueue, quantize
from tests.ffmpeg_probe import ffmpeg_available
from tests.quantize_song import (
    NAMES,
    PARENT,
    SR,
    beat_times,
    beats_with_a_stray_tail_beat,
    click_onsets,
    folder_digest,
    make_song,
)


@pytest.fixture
def jobs_dir():
    return config.JOBS_DIR


async def _render(jobs_dir, bpm=None):
    parent = reg.get(PARENT)
    child, prepared = quantize.start(parent, bpm, jobs_dir)
    await quantize.run_quantize(child, jobs_dir)
    return child, prepared


def _registry_entry(job_id: str) -> str:
    return json.dumps(reg.get(job_id).to_record(), sort_keys=True)


async def test_a_render_makes_a_new_song_with_its_own_folder(jobs_dir):
    make_song(jobs_dir)
    child, prepared = await _render(jobs_dir, bpm=120.0)

    assert child.status == "done"
    assert child.id != PARENT
    assert (jobs_dir / child.id / "stems" / "drums.wav").is_file()
    assert not (jobs_dir / f"{child.id}.partial").exists()
    assert (jobs_dir / child.id / "stems" / ".complete").is_file()
    assert child.derived_from["job_id"] == PARENT
    assert child.derived_from["kind"] == "quantize"
    assert child.derived_from["tempo_bpm"] == pytest.approx(prepared.plan.target_bpm)
    assert child.title == "Song Title (quantized 120 BPM)"
    assert child.key == "C"
    assert {s["name"] for s in child.stems} == set(NAMES)
    assert child.stems[0]["url"].startswith(f"/api/jobs/{child.id}/stems/")
    meta = json.loads((jobs_dir / child.id / "metadata.json").read_text(encoding="utf-8"))
    assert meta["derived_from"]["job_id"] == PARENT
    assert meta["title"] == child.title


async def test_every_stem_has_the_planned_length(jobs_dir):
    make_song(jobs_dir)
    child, prepared = await _render(jobs_dir)
    expected = round(prepared.plan.dst_duration * SR)
    for name in NAMES:
        assert sf.info(str(jobs_dir / child.id / "stems" / f"{name}.wav")).frames == expected
    assert child.duration_sec == pytest.approx(expected / SR)


async def test_the_beats_of_the_copy_sit_on_the_even_grid(jobs_dir):
    make_song(jobs_dir)
    child, prepared = await _render(jobs_dir)
    onsets = click_onsets(jobs_dir / child.id / "stems" / "drums.wav")
    grid = prepared.plan.beats_dst
    assert len(onsets) == len(grid)
    worst = max(abs(o - g) for o, g in zip(onsets, grid, strict=True))
    # Phase 0 measured the engine's own onset error at about 1 to 4 ms.
    assert worst < 0.004, f"worst beat is {worst * 1000:.2f} ms off its grid line"
    # And the original's were not on it: the render did something.
    original = click_onsets(jobs_dir / PARENT / "stems" / "drums.wav")
    assert max(abs(o - g) for o, g in zip(original, grid, strict=True)) > 0.004


async def test_the_original_is_byte_identical_after_a_render(jobs_dir):
    make_song(jobs_dir)
    files = folder_digest(jobs_dir / PARENT)
    entry = _registry_entry(PARENT)
    await _render(jobs_dir)
    assert folder_digest(jobs_dir / PARENT) == files
    assert _registry_entry(PARENT) == entry
    assert reg.get(PARENT).derived_from is None


async def test_the_original_is_byte_identical_after_a_cancelled_render(jobs_dir, monkeypatch):
    make_song(jobs_dir)
    files = folder_digest(jobs_dir / PARENT)
    entry = _registry_entry(PARENT)
    parent = reg.get(PARENT)
    child, _prepared = quantize.start(parent, None, jobs_dir)
    real = quantize.render_sections
    calls = []

    def cancel_during_the_second_stem(*args, **kwargs):
        calls.append(1)
        if len(calls) == 2:
            child.cancel_requested = True
        return real(*args, **kwargs)

    monkeypatch.setattr(quantize, "render_sections", cancel_during_the_second_stem)
    await quantize.run_quantize(child, jobs_dir)

    assert child.status == "cancelled"
    assert folder_digest(jobs_dir / PARENT) == files
    assert _registry_entry(PARENT) == entry


async def test_cancel_leaves_no_partial_folder_and_no_song(jobs_dir, monkeypatch):
    make_song(jobs_dir)
    parent = reg.get(PARENT)
    child, _prepared = quantize.start(parent, None, jobs_dir)
    real = quantize.render_sections
    seen = {}

    def cancel_after_a_stem_was_written(*args, **kwargs):
        # The second stem starts: the first is already in the partial folder.
        partial = jobs_dir / f"{child.id}.partial"
        written = list((partial / "stems").glob("*.wav")) if partial.exists() else []
        if written:
            seen["files"] = [p.name for p in written]
            child.cancel_requested = True
        return real(*args, **kwargs)

    monkeypatch.setattr(quantize, "render_sections", cancel_after_a_stem_was_written)
    await quantize.run_quantize(child, jobs_dir)

    assert seen["files"], "the test never saw a partial folder with a stem in it"
    assert child.status == "cancelled"
    assert not (jobs_dir / f"{child.id}.partial").exists()
    assert not (jobs_dir / child.id).exists()
    assert [p.name for p in jobs_dir.iterdir() if p.is_dir()] == [PARENT]


async def test_a_cancel_inside_a_stem_stops_between_sections(jobs_dir, monkeypatch):
    make_song(jobs_dir)
    parent = reg.get(PARENT)
    child, prepared = quantize.start(parent, None, jobs_dir)
    sections_done = []
    import app.core.time_stretch as ts

    real_stretch = ts.stretch

    def counting_stretch(*args, **kwargs):
        sections_done.append(1)
        if len(sections_done) == 2:
            child.cancel_requested = True
        return real_stretch(*args, **kwargs)

    monkeypatch.setattr(ts, "stretch", counting_stretch)
    await quantize.run_quantize(child, jobs_dir)

    assert child.status == "cancelled"
    # Stopped at the next section of the same stem, not after all of them.
    assert len(sections_done) < len(prepared.plan.sections)


async def test_a_full_disk_part_way_fails_cleanly_and_leaves_the_original(jobs_dir, monkeypatch):
    make_song(jobs_dir)
    files = folder_digest(jobs_dir / PARENT)
    entry = _registry_entry(PARENT)
    real = quantize._write_wav
    written = []

    def disk_fills_up(path, audio, rate):
        written.append(path)
        if len(written) == 2:
            raise OSError(errno.ENOSPC, "No space left on device", str(path))
        real(path, audio, rate)

    monkeypatch.setattr(quantize, "_write_wav", disk_fills_up)
    parent = reg.get(PARENT)
    child, _prepared = quantize.start(parent, None, jobs_dir)
    await quantize.run_quantize(child, jobs_dir)

    assert child.status == "error"
    assert child.error_detail == "disk"
    assert "disk is full" in child.error
    assert str(jobs_dir) not in child.error
    assert not (jobs_dir / f"{child.id}.partial").exists()
    assert not (jobs_dir / child.id).exists()
    assert folder_digest(jobs_dir / PARENT) == files
    assert _registry_entry(PARENT) == entry


async def test_an_engine_failure_says_so_without_the_exception_text(jobs_dir, monkeypatch):
    make_song(jobs_dir)

    def broken(*_args, **_kwargs):
        raise RuntimeError(f"boom in {jobs_dir}")

    monkeypatch.setattr(quantize, "render_sections", broken)
    parent = reg.get(PARENT)
    child, _prepared = quantize.start(parent, None, jobs_dir)
    await quantize.run_quantize(child, jobs_dir)

    assert child.status == "error"
    assert child.error == "Quantize failed. The original was not changed."
    assert "boom" not in child.error and str(jobs_dir) not in child.error
    assert not (jobs_dir / f"{child.id}.partial").exists()


async def test_the_disk_is_checked_before_anything_is_queued(jobs_dir, monkeypatch):
    make_song(jobs_dir)
    monkeypatch.setattr(quantize, "_free_bytes", lambda folder: 1000)
    with pytest.raises(QuantizeRefused) as caught:
        quantize.start(reg.get(PARENT), None, jobs_dir)
    assert caught.value.code == "disk"
    assert caught.value.details["bytes_free"] == 1000
    assert caught.value.details["bytes_needed"] > 1000
    assert [j for j in reg.all_jobs() if j != PARENT] == []
    assert jobqueue.snapshot() == (None, [])


async def test_the_disk_is_checked_again_between_stems(jobs_dir, monkeypatch):
    make_song(jobs_dir)
    real = quantize._free_bytes
    asked = []

    def runs_out(folder):
        asked.append(1)
        # Plenty for the two checks before the render, then none.
        return real(folder) if len(asked) <= 2 else 1

    monkeypatch.setattr(quantize, "_free_bytes", runs_out)
    parent = reg.get(PARENT)
    child, _prepared = quantize.start(parent, None, jobs_dir)
    await quantize.run_quantize(child, jobs_dir)
    assert child.status == "error" and child.error_detail == "disk"
    assert not (jobs_dir / f"{child.id}.partial").exists()


def test_a_song_that_needs_too_big_a_stretch_is_refused_with_its_bar(jobs_dir):
    beats = beat_times()
    # One beat 0.2 s late: a 0.7 s gap, at 0.5 s a beat is a stretch of about 0.71.
    beats = [*beats[:10], *(b + 0.2 for b in beats[10:])]
    make_song(jobs_dir, beats=beats)
    with pytest.raises(QuantizeRefused) as caught:
        quantize.start(reg.get(PARENT), None, jobs_dir)
    assert caught.value.code == "ratio"
    region = caught.value.details["regions"][0]
    assert region["bar"] == 3
    assert region["min_ratio"] < 0.9
    assert "bar 3" in str(caught.value)
    # Refused before anything exists.
    assert [j for j in reg.all_jobs() if j != PARENT] == []
    assert [p.name for p in jobs_dir.iterdir() if p.is_dir()] == [PARENT]


def test_a_song_without_a_grid_is_refused(jobs_dir):
    make_song(jobs_dir)
    (jobs_dir / PARENT / "stems" / "beats.json").unlink()
    with pytest.raises(QuantizeRefused) as caught:
        quantize.start(reg.get(PARENT), None, jobs_dir)
    assert caught.value.code == "no_grid"


@pytest.mark.parametrize(
    ("change", "code"),
    [
        (lambda j: setattr(j, "status", "error"), "not_done"),
        (lambda j: setattr(j, "trashed_at", 1.0), "trashed"),
        (lambda j: setattr(j, "stem_fill", "running"), "busy"),
        (lambda j: setattr(j, "vocal_split", "running"), "busy"),
        (
            lambda j: setattr(
                j,
                "derived_from",
                {"job_id": "123456789abc", "kind": "quantize", "tempo_bpm": 120.0, "made_at": 1.0},
            ),
            "is_copy",
        ),
    ],
)
def test_the_original_must_be_a_finished_song_nothing_is_working_on(jobs_dir, change, code):
    job = make_song(jobs_dir)
    change(job)
    with pytest.raises(QuantizeRefused) as caught:
        quantize.start(job, None, jobs_dir)
    assert caught.value.code == code


def test_one_copy_is_made_at_a_time(jobs_dir):
    make_song(jobs_dir)
    first, _ = quantize.start(reg.get(PARENT), None, jobs_dir)
    with pytest.raises(QuantizeRefused) as caught:
        quantize.start(reg.get(PARENT), None, jobs_dir)
    assert caught.value.code == "render_busy"
    assert quantize.render_in_flight_from(PARENT)
    assert jobqueue.snapshot() == (None, [first.id])


async def test_a_second_copy_may_follow_the_first(jobs_dir):
    make_song(jobs_dir)
    first, _ = await _render(jobs_dir)
    second, _ = await _render(jobs_dir, bpm=118.0)
    assert first.status == second.status == "done"
    assert second.derived_from["tempo_bpm"] == 118.0
    assert not quantize.render_in_flight_from(PARENT)


async def test_the_queue_hands_a_copy_to_the_render(jobs_dir):
    make_song(jobs_dir)
    child, _ = quantize.start(reg.get(PARENT), None, jobs_dir)
    await jobqueue._dispatch(child)
    assert child.status == "done"
    assert (jobs_dir / child.id / "stems" / "bass.wav").is_file()


# ── What the registry keeps ──


async def test_a_copy_being_made_is_not_saved_but_a_finished_one_is(jobs_dir):
    make_song(jobs_dir)
    child, _ = quantize.start(reg.get(PARENT), None, jobs_dir)
    reg.persist(jobs_dir)
    saved = {r["id"] for r in json.loads((jobs_dir / "registry.json").read_text())["jobs"]}
    assert saved == {PARENT}

    await quantize.run_quantize(child, jobs_dir)
    saved = {r["id"]: r for r in json.loads((jobs_dir / "registry.json").read_text())["jobs"]}
    assert set(saved) == {PARENT, child.id}
    assert saved[child.id]["derived_from"]["job_id"] == PARENT
    assert saved[PARENT]["derived_from"] is None


async def test_the_link_survives_a_restart_and_a_lost_registry(jobs_dir):
    make_song(jobs_dir)
    child, _ = await _render(jobs_dir)
    link = dict(child.derived_from)

    reg._jobs.clear()
    reg.restore(jobs_dir)
    assert reg.get(child.id).derived_from == link

    # registry.json lost: the folder is rebuilt, and metadata.json holds the link.
    reg._jobs.clear()
    (jobs_dir / "registry.json").unlink()
    reg.restore(jobs_dir)
    assert reg.get(child.id).derived_from == link
    assert reg.get(child.id).title == child.title
    assert reg.get(PARENT).derived_from is None


def test_a_damaged_link_is_dropped_not_loaded():
    good = {"job_id": "abcdefabcdef", "kind": "quantize", "tempo_bpm": 120.0, "made_at": 5}
    assert clean_derived_from(good)["made_at"] == 5.0
    for bad in (
        None,
        "x",
        {**good, "job_id": "../../etc/passwd"},
        {**good, "job_id": "ABCDEFABCDEF"},
        {**good, "kind": "other"},
        {**good, "tempo_bpm": float("nan")},
        {**good, "tempo_bpm": 5},
        {**good, "tempo_bpm": True},
        {**good, "made_at": -1},
        {**good, "made_at": "now"},
    ):
        assert clean_derived_from(bad) is None
    assert (
        Job.from_record({"id": "abcdefabcdef", "derived_from": {"job_id": 1}}).derived_from is None
    )


def test_the_startup_sweep_removes_only_stale_partial_folders(jobs_dir):
    make_song(jobs_dir)
    stale = jobs_dir / "0123456789ab.partial"
    (stale / "stems").mkdir(parents=True)
    (stale / "stems" / "vocals.wav").write_bytes(b"half")
    other = jobs_dir / "notes.partial"
    other.mkdir()
    a_file = jobs_dir / "fedcba987654.partial"
    a_file.write_bytes(b"not a folder")
    before = folder_digest(jobs_dir / PARENT)

    assert quantize.sweep_partials(jobs_dir) == 1

    assert not stale.exists()
    assert other.is_dir() and a_file.is_file()
    assert folder_digest(jobs_dir / PARENT) == before


def test_a_partial_folder_is_never_adopted_as_a_song(jobs_dir):
    stale = jobs_dir / "0123456789ab.partial"
    (stale / "stems").mkdir(parents=True)
    (stale / "stems" / "vocals.wav").write_bytes(b"half")
    (stale / "stems" / ".complete").write_bytes(b"")
    reg.restore(jobs_dir)
    assert reg.all_jobs() == {}


# ── A song kept as MP3 or Opus ──


@pytest.mark.parametrize("fmt", ["mp3", "opus"])
async def test_a_song_kept_lossy_gets_a_copy_kept_the_same_way(jobs_dir, fmt):
    if not ffmpeg_available():
        pytest.skip("ffmpeg not available")
    from app.pipeline.audio_encoders import ffmpeg_encoders
    from app.pipeline.stem_storage import _OPUS, Kept, encode_and_verify

    names = ffmpeg_encoders()
    encoder = "libmp3lame" if fmt == "mp3" else "libopus"
    if names is None or encoder not in names:
        pytest.skip(f"ffmpeg has no {encoder}")
    kept = Kept("mp3", 128, ".mp3") if fmt == "mp3" else _OPUS
    job = make_song(jobs_dir)
    stems = jobs_dir / PARENT / "stems"
    for name in NAMES:
        # Encoded and verified as the pipeline does, so the Opus stems carry
        # the tags the server reads their length from.
        encode_and_verify(job, stems / f"{name}.wav", stems / f"{name}{kept.ext}", kept)
        (stems / f"{name}.wav").unlink()
    job.stem_format = fmt
    job.stem_mp3_kbps = 128 if fmt == "mp3" else None

    child, prepared = await _render(jobs_dir)

    assert child.status == "done", child.error
    assert child.stem_format == fmt
    assert child.stem_mp3_kbps == job.stem_mp3_kbps
    out = jobs_dir / child.id / "stems"
    assert sorted(p.name for p in out.glob(f"*{kept.ext}")) == [
        f"{n}{kept.ext}" for n in sorted(NAMES)
    ]
    assert list(out.glob("*.wav")) == []
    expected = round(prepared.plan.dst_duration * SR)
    from app.core.stem_files import stem_info

    assert {stem_info(out / f"{n}{kept.ext}").frames for n in NAMES} == {expected}
    assert prepared.stem_format == fmt
    assert all(s["url"].endswith(kept.ext) for s in child.stems)


async def test_a_stray_tail_beat_is_left_unstretched_and_the_rest_sits_on_the_grid(jobs_dir):
    stray = beats_with_a_stray_tail_beat()
    make_song(jobs_dir, beats=stray)
    child, prepared = await _render(jobs_dir, bpm=120.0)
    plan = prepared.plan
    assert plan.tail_ignored is not None and plan.tail_ignored["beats"] == 1
    assert len(plan.beats_src) == len(stray) - 1
    onsets = click_onsets(jobs_dir / child.id / "stems" / "drums.wav")
    # The quantized beats sit on the grid; the stray one is carried over at ratio 1.
    assert len(onsets) == len(stray)
    grid = plan.beats_dst
    worst = max(abs(o - g) for o, g in zip(onsets[:-1], grid, strict=True))
    assert worst < 0.004, f"worst beat is {worst * 1000:.2f} ms off its grid line"
    assert onsets[-1] == pytest.approx(plan.warp(stray[-1]), abs=0.002)
    assert onsets[-1] - onsets[-2] == pytest.approx(stray[-1] - stray[-2], abs=0.004)
    expected = round(plan.dst_duration * SR)
    for name in NAMES:
        assert sf.info(str(jobs_dir / child.id / "stems" / f"{name}.wav")).frames == expected


async def test_the_join_at_the_cut_is_as_smooth_as_any_other_join(jobs_dir):
    make_song(jobs_dir, beats=beats_with_a_stray_tail_beat())
    child, prepared = await _render(jobs_dir, bpm=120.0)
    plan = prepared.plan
    cut = round(plan.sections[-1].dst_start * SR)
    for name in ("bass", "vocals"):
        src, _ = sf.read(str(jobs_dir / PARENT / "stems" / f"{name}.wav"), dtype="float64")
        out, _ = sf.read(str(jobs_dir / child.id / "stems" / f"{name}.wav"), dtype="float64")
        # The gate's join check (scripts/bench_quantize_gate.py): the largest
        # sample to sample step across the join, over the largest step the
        # source file has anywhere. A pure tone reaches its own maximum step in every
        # cycle, so the limit is 1.0 plus one 16-bit step of rounding.
        file_max = float(abs(src[1:] - src[:-1]).max())
        window = out[cut - 100 : cut + 100]
        step = float(abs(window[1:] - window[:-1]).max())
        assert step <= file_max + 2 / 32768, (
            f"{name}: join step {step:.5f} over file max {file_max:.5f}"
        )
