"""A small finished song for the Quantize tests (#1423): three stems and a beat
grid, written into the test library (the autouse `_isolate_jobs_dir` fixture's
temporary folder), never anywhere else.

The drums stem is a click on every beat, so where a copy puts its beats can be
read back from the audio, to the sample.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import soundfile as sf

from app.core.models import Job
from app.core.registry import _jobs, mark_stems_complete

SR = 44100
SEC = 12.0
FIRST_BEAT = 0.5
PERIOD = 0.5
# How far each beat is from an even grid, in seconds: a loose drummer.
JITTER_S = 0.006
NAMES = ("vocals", "drums", "bass")
PARENT = "abcdefabcdef"


def beat_times(n: int = 22, seed: int = 7) -> list[float]:
    rng = np.random.default_rng(seed)
    return [
        round(FIRST_BEAT + k * PERIOD + float(rng.uniform(-JITTER_S, JITTER_S)), 6)
        for k in range(n)
    ]


def beats_with_a_stray_tail_beat() -> list[float]:
    """23 steady beats (the last at 11.5 s) and one stray beat at 11.95 s: the gap
    before it needs a stretch of about 1.11 and starts inside the last 5 percent
    of the 12 s song (from 11.4 s)."""
    return [*beat_times(n=23), 11.95]


def make_song(
    jobs_dir: Path,
    job_id: str = PARENT,
    *,
    beats: list[float] | None = None,
    names: tuple[str, ...] = NAMES,
    **job_fields,
) -> Job:
    """A done job with `names` as WAV stems of SEC seconds and a detected grid."""
    beats = beats if beats is not None else beat_times()
    job = Job(
        id=job_id,
        status="done",
        progress=1.0,
        stage_message="Done",
        title="Song Title",
        duration_sec=SEC,
        key="C",
        stem_presence={n: 50 for n in names},
        selected_stems=list(names),
        source_url="local:Song Title",
        **job_fields,
    )
    stems = jobs_dir / job_id / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    n = int(SR * SEC)
    t = np.arange(n) / SR
    for i, name in enumerate(names):
        if name == "drums":
            x = np.zeros(n)
            burst = np.exp(-np.arange(int(0.01 * SR)) / (0.002 * SR)) * 0.8
            for b in beats:
                at = round(b * SR)
                x[at : at + len(burst)] += burst[: n - at]
        else:
            x = 0.3 * np.sin(2 * np.pi * (220 + 55 * i) * t)
        sf.write(stems / f"{name}.wav", np.stack([x, x], 1), SR, subtype="PCM_16")
        job.stems.append({"name": name, "url": f"/api/jobs/{job_id}/stems/{name}.wav"})
    (stems / "beats.json").write_text(
        json.dumps(
            {
                "version": 1,
                "beats": beats,
                "bars": [{"beat": 0, "beats_per_bar": 4}],
                "irregularity": 0.01,
                "duration": SEC,
                "bpm": 120.0,
            }
        ),
        encoding="utf-8",
    )
    mark_stems_complete(jobs_dir / job_id)
    _jobs[job.id] = job
    return job


def folder_digest(folder: Path) -> dict[str, str]:
    """Every file under `folder`, by relative name, with a hash of its bytes."""
    out = {}
    for p in sorted(folder.rglob("*")):
        if p.is_file():
            out[p.relative_to(folder).as_posix()] = hashlib.sha256(p.read_bytes()).hexdigest()
    return out


def click_onsets(path: Path, threshold: float = 0.25) -> list[float]:
    """The time, in seconds, of each click of a drums stem: the first sample of a
    run above `threshold`, with the run at least 50 ms from the last."""
    x, rate = sf.read(str(path), dtype="float32")
    mono = np.abs(x[:, 0] if x.ndim > 1 else x)
    above = np.flatnonzero(mono > threshold)
    onsets: list[int] = []
    for i in above:
        if not onsets or i - onsets[-1] > rate * 0.05:
            onsets.append(int(i))
    return [i / rate for i in onsets]
