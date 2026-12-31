"""Where a song's sound begins, for the "Skip silence at the start" option (#1422).

A song file often opens on a moment of silence. Played from the start with a
count-in, that moment sits between the clicks and the music, so the count-in
no longer leads into the song. The audio is never cut: this only says where
the first sound is, and the player starts from there.

One streamed read that stops at the first sound, so the cost is the length of
the silence plus one block, not the length of the song, and it is bounded by
LEADING_SILENCE_MAX_SEC.
"""

from __future__ import annotations

import logging
from pathlib import Path

import numpy as np

from app.core.config import (
    LEADING_SILENCE_MARGIN_SEC,
    LEADING_SILENCE_MAX_SEC,
    LEADING_SILENCE_MIN_SEC,
    LEADING_SILENCE_THRESHOLD_DB,
)
from app.core.stem_files import open_stem, stem_info, stem_names_on_disk, stem_path

logger = logging.getLogger(__name__)

# Stems that hold the whole song, best first.
_WHOLE_SONG_STEMS = ("original", "mix")
# Read this many seconds at a time: a few hundred KB, and one block is
# usually all a song with no silence needs.
_BLOCK_SEC = 0.5


def first_sound_sec(path: Path) -> float | None:
    """Seconds into the audio at `path` where a sample first exceeds the
    silence threshold, over all channels; None when nothing does within
    LEADING_SILENCE_MAX_SEC (or the file is empty)."""
    info = stem_info(path)
    if info.frames <= 0 or info.samplerate <= 0:
        return None
    rate = info.samplerate
    limit = min(info.frames, int(LEADING_SILENCE_MAX_SEC * rate))
    threshold = 10.0 ** (LEADING_SILENCE_THRESHOLD_DB / 20.0)
    block = max(1, int(_BLOCK_SEC * rate))
    done = 0
    with open_stem(path) as f:
        while done < limit:
            data = f.read(min(block, limit - done), dtype="float32", always_2d=True)
            if len(data) == 0:
                break
            loud = np.flatnonzero(np.abs(data).max(axis=1) > threshold)
            if loud.size:
                return (done + int(loud[0])) / rate
            done += len(data)
    return None


def song_start_sec(stems_dir: Path) -> float:
    """Where the first sound of the song in `stems_dir` is, less a small
    margin; 0.0 when there is no silence worth skipping.

    Never past audible sound: the position is the first sample above the
    threshold, moved earlier by the margin. A song that is silent for the
    whole look-ahead, has no stem to read, or whose stem cannot be read, is
    reported as starting at 0.0, so a fault here only ever costs the option.
    """
    paths = [stem_path(stems_dir, name) for name in _WHOLE_SONG_STEMS]
    paths = [p for p in paths if p.is_file()]
    if not paths:
        # No whole-song stem: the earliest sound of any stem is the song's.
        paths = [stem_path(stems_dir, n) for n in stem_names_on_disk(stems_dir)]
    else:
        paths = paths[:1]
    onsets: list[float] = []
    for path in paths:
        try:
            onset = first_sound_sec(path)
        except Exception:
            logger.warning("could not look for leading silence in %s", path.name, exc_info=True)
            return 0.0
        if onset is None:
            # One silent stem among several says nothing about the song; a
            # lone whole-song stem that is silent is a silent song.
            if len(paths) == 1:
                return 0.0
            continue
        onsets.append(onset)
    if not onsets:
        return 0.0
    start = min(onsets) - LEADING_SILENCE_MARGIN_SEC
    if start < LEADING_SILENCE_MIN_SEC:
        return 0.0
    return round(start, 3)
