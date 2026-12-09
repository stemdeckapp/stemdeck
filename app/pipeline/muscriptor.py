"""The fourth MIDI engine: MuScriptor, with weights the person brings.

Rouard, Krause, Roebel, Simon-Gabriel and Defossez 2026, "MuScriptor: An
Open Model for Multi-Instrument Music Transcription" (arXiv 2607.08168),
by Kyutai and Mirelo. Its inference code (MIT) is vendored in
app/_vendor/muscriptor (its README says what was taken and changed, and
why) and runs on the torch StemDeck already ships. Its weights are CC BY-NC
4.0, gated on Hugging Face and provided primarily for research: StemDeck
never downloads, bundles or copies them. The person downloads one of the
three published models and points StemDeck at its folder
(app/core/muscriptor_weights.py, settings.muscriptor_dir), after accepting
the terms in Settings, Models (settings.muscriptor_terms).

Two parts, like ymt3.py:

- In the server: where the vendored code lives, what it is (manifest.json),
  and whether the person's weights are set up (weights()). Nothing here
  imports torch or the vendored code.
- In the worker (midi_worker.py, once _install_engine has put shim/ and
  src/ first on sys.path): load_model, transcribe, onset_delay, stem_notes.
  Each imports what it needs when it is called. The worker has no network,
  and the vendored package has no downloader left (utils/download.py is
  patched to refuse every remote location).

The model hears a whole mix and names each note's instrument group, as
YourMT3+ does, so a stem's file keeps only the notes of its own class
(config.MIDI_MUSCRIPTOR_CLASSES): the same rule that measured better for
YourMT3+ on separated stems. MuScriptor's own hard instrument constraint
(``instruments=``) is not used: it would force every note that bled in from
another stem into the stem's own instrument instead of leaving it out.

Beat tracking: MuScriptor runs beat_this on the audio for two things, the
MIDI file's tempo and bar lines, which StemDeck takes from the song's own
grid for every engine (midi_file.tempo_plan), and a measured correction of
its onsets, which it hears up to about 25 ms late. That correction is kept:
it is measured against the song's own beats (midi_file.onset_beats), which
StemDeck tracked with the same beat_this checkpoint ("final0", SHA-256
8c328b45...) on the whole mix. beat_this is never run again here, and its
checkpoint is never fetched. A song whose grid came from the librosa
fallback, or that has none, gets no correction: its notes keep the model's
lag, as MuScriptor's own "best-effort" mode does when it finds no tempo.
"""

from __future__ import annotations

import json
import time
from collections import Counter
from collections.abc import Callable
from functools import lru_cache
from pathlib import Path
from typing import Any

from app.core import config, muscriptor_weights
from app.core.config import (
    MIDI_MUSCRIPTOR_CLASSES,
    MUSCRIPTOR_GPU_MIN_FREE_MB,
    MUSCRIPTOR_NOTE_AMPLITUDE,
    MUSCRIPTOR_SUGGESTED_DIRNAME,
    MUSCRIPTOR_WEIGHTS_FILE,
)

VENDOR_DIR = Path(__file__).resolve().parent.parent / "_vendor" / "muscriptor"
SRC_DIR = VENDOR_DIR / "src"
SHIM_DIR = VENDOR_DIR / "shim"
MANIFEST_PATH = VENDOR_DIR / "manifest.json"

ENGINE_ID = "muscriptor"
ENGINE_LABEL = "MuScriptor"
ENGINE_LICENCE = "MIT"
MODEL_LICENCE = "CC BY-NC 4.0"
PAPER = "arXiv 2607.08168"

# The longest the worker goes without a line while notes arrive inside one
# 5 s chunk: each such line resets the parent's stall watchdog.
HEARTBEAT_SEC = 5.0


@lru_cache(maxsize=1)
def manifest() -> dict[str, Any]:
    """manifest.json as written when the code was vendored, or {}."""
    try:
        data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def engine_version() -> str | None:
    """The package version and the commit it came from: "0.4.0 2d8f328"."""
    source = manifest().get("source")
    if not isinstance(source, dict):
        return None
    version, commit = source.get("version"), source.get("commit")
    if not isinstance(version, str) or not isinstance(commit, str) or len(commit) < 7:
        return None
    return f"{version} {commit[:7]}"


def vendor_id() -> str | None:
    """A short id of the exact vendored files (manifest.json's id)."""
    value = manifest().get("id")
    return value if isinstance(value, str) else None


def vendored() -> bool:
    """Whether the vendored code is all there (cheap file lookups)."""
    package = SRC_DIR / "muscriptor"
    return (
        engine_version() is not None
        and (package / "transcription_model.py").is_file()
        and (package / "models" / "lm.py").is_file()
        and (package / "utils" / "download.py").is_file()
        and (SHIM_DIR / "safetensors" / "torch.py").is_file()
    )


def allowed_root() -> Path:
    """The folder a person on another device may choose weights inside: the
    models folder, read when asked."""
    return config.MODELS_DIR


def suggested_folder() -> Path:
    """Where Settings suggests the weights go: a folder in the models folder,
    the one place a person on another device may choose."""
    return allowed_root() / MUSCRIPTOR_SUGGESTED_DIRNAME


# -- the person's weights


def weights() -> tuple[muscriptor_weights.Weights | None, str | None]:
    """(the weights, None) when the engine is set up; else (None, why):
    "not_configured" (no folder, or the terms not accepted) or "weights"
    (the folder no longer holds a model StemDeck can use). Reads the
    folder's config.json and the weights' header, never the tensors."""
    from app.core.settings import get_muscriptor_dir, get_muscriptor_terms

    folder = get_muscriptor_dir()
    if folder is None or not get_muscriptor_terms():
        return None, "not_configured"
    try:
        # Kept by a request that was allowed to name it (settings).
        return muscriptor_weights.check(folder, root=None), None
    except muscriptor_weights.WeightsError:
        return None, "weights"


def gpu_min_free_mb(size: str | None) -> int:
    return MUSCRIPTOR_GPU_MIN_FREE_MB.get(size or "large", MUSCRIPTOR_GPU_MIN_FREE_MB["large"])


# -- in the worker


def load_model(folder: Path, device: str):
    """The model of the weights in ``folder``, on ``device``: MuScriptor's own
    TranscriptionModel.load_model with the local weights file, which reads
    config.json beside it for the architecture and the tensors through the
    safetensors stand-in (tensor_file.read_mapped), loaded strictly. float32
    on the CPU and CUDA, where CUDA computes in float16 under autocast, as
    the package chooses."""
    from muscriptor.transcription_model import TranscriptionModel

    return TranscriptionModel.load_model(
        weights_path=folder / MUSCRIPTOR_WEIGHTS_FILE, device=device
    )


def transcribe(model, audio: Path, on_pct: Callable[[int], None] | None = None) -> list:
    """Every note MuScriptor hears in ``audio``, as the package's own Note
    (is_drum, program, onset, offset, pitch), cleaned as its
    events_to_midi_bytes cleans them (validate_notes, trim_overlapping_notes),
    sorted. Greedy decoding with the tie prologue forced, chunk by chunk, the
    package's defaults.

    ``on_pct`` gets 5 to 90 as the 5 s chunks finish, and the same value
    again at most every HEARTBEAT_SEC while notes arrive inside a chunk."""
    from muscriptor.events import NoteEndEvent, NoteStartEvent, ProgressEvent
    from muscriptor.tokenizer.notes import (
        DRUM_PROGRAM,
        Note,
        trim_overlapping_notes,
        validate_notes,
    )

    pct = 5
    said = time.monotonic()
    if on_pct is not None:
        on_pct(pct)
    notes: list = []
    open_notes: dict[int, Any] = {}
    for event in model.transcribe(str(audio)):
        if isinstance(event, ProgressEvent):
            if event.total > 0:
                pct = 5 + min(85, 85 * event.completed // event.total)
        elif isinstance(event, NoteStartEvent):
            is_drum = event.instrument == "drums"
            program = DRUM_PROGRAM if is_drum else model._program_for_instrument(event.instrument)
            note = Note(
                is_drum=is_drum,
                program=program,
                onset=event.start_time,
                offset=event.start_time,
                pitch=event.pitch,
            )
            open_notes[event.index] = note
        elif isinstance(event, NoteEndEvent):
            note = open_notes.pop(event.start_event_index)
            note.offset = event.end_time
            notes.append(note)
        now = time.monotonic()
        if on_pct is not None and (isinstance(event, ProgressEvent) or now - said >= HEARTBEAT_SEC):
            on_pct(pct)
            said = now
    notes = validate_notes(notes, fix=True)
    return trim_overlapping_notes(notes, sort=True)


def onset_delay(notes: list, beats: list[float] | None) -> float:
    """Seconds by which ``notes``' onsets sit late against ``beats`` (the
    song's grid, midi_file.onset_beats), measured as MuScriptor measures it
    (utils/beats.py estimate_onset_delay, through BeatGrid.with_onset_delay:
    at least 40 onsets, a clear subdivision, at most 40 ms), or 0.0."""
    if not beats or len(beats) < 2 or not notes:
        return 0.0
    import numpy as np
    from muscriptor.utils.beats import BeatGrid, fit_tempo

    tracked = np.asarray(beats, dtype=float)
    bpm, _residual = fit_tempo(tracked)
    if not np.isfinite(bpm) or bpm <= 0:
        return 0.0
    grid = BeatGrid(
        bpm=float(bpm), beats_per_bar=None, first_downbeat=float(tracked[0]), beats=tracked
    )
    delay = grid.with_onset_delay([n.onset for n in notes]).onset_delay
    return float(delay) if delay else 0.0


def keeps(stem: str, program: int, is_drum: bool) -> bool:
    """Whether a note of ``program`` (or a drum hit) belongs in ``stem``'s
    file (config.MIDI_MUSCRIPTOR_CLASSES)."""
    if stem == "drums":
        return is_drum
    if is_drum:
        return False
    rule = MIDI_MUSCRIPTOR_CLASSES[stem]
    if "programs" in rule:
        return program in rule["programs"]
    return program not in rule["not_programs"]


def stem_notes(notes: list, stem: str, delay: float = 0.0) -> tuple[list, int | None]:
    """The notes of ``stem``'s class as the file writer takes them (start s,
    end s, pitch, amplitude, None), each moved ``delay`` seconds earlier (no
    earlier than 0 s), and the General MIDI program most of them have (the
    lowest on a tie), or None for drums or no notes. The model has one
    loudness for every note, so each gets MUSCRIPTOR_NOTE_AMPLITUDE."""
    kept = [n for n in notes if keeps(stem, int(n.program), bool(n.is_drum))]
    events = []
    for n in kept:
        start = max(0.0, float(n.onset) - delay)
        end = max(start, float(n.offset) - delay)
        events.append((start, end, int(n.pitch), MUSCRIPTOR_NOTE_AMPLITUDE, None))
    events.sort(key=lambda e: (e[0], e[2]))
    if stem == "drums" or not kept:
        return events, None
    counts = Counter(int(n.program) for n in kept if 0 <= int(n.program) <= 127)
    if not counts:
        return events, None
    top = max(counts.values())
    return events, min(p for p, c in counts.items() if c == top)
