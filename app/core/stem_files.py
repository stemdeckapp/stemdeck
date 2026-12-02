"""Where a stem's audio file is, and how to read it, whatever format the song
keeps it in (#783, #1178).

A library holds songs stored as WAV (every song before #783, and any song made
with the WAV setting), songs stored as MP3 and songs stored as Opus. Every
reader that opens a stem of a finished song goes through `stem_path`, so none
of them needs to know which kind of song it has.

The rule is the file on disk, WAV first, then Opus, then MP3:

- A WAV song has `<name>.wav`. It may also have `<name>.mp3`, but that is the
  download cache GET /stems/{name}.mp3 writes beside the stem (a VBR
  transcode), never the stem itself, so the WAV always wins.
- An Opus song has `<name>.opus`, and may have the same download cache
  `<name>.mp3` beside it, so the Opus file wins over an MP3 too.
- An MP3 song has only `<name>.mp3`: its WAVs are deleted once the MP3s are
  verified (app/pipeline/stem_storage.py).
- While that step runs, and if it fails, the WAVs are still there and win.

So the answer is right in every state a song's folder can be in, without
reading the job record. `job.stem_format` records what the song was stored as,
for the page and for diagnostics.

MP3 stems decode to exactly the WAV's samples in length and position: the LAME
header ffmpeg writes carries the encoder delay and padding, and ffmpeg,
libsndfile and Chromium's decodeAudioData all honour it (measured, see
tests/test_stem_storage.py).

Opus stems are Ogg Opus (RFC 7845), the standard .opus file. Ogg counts time
in samples: every page's granule position is a 48 kHz sample count, so the
encoder's pre-skip and end trimming are exact, and Chromium's decodeAudioData
gives back the WAV's samples (measured in Chromium 156: length and every click
of a click track on the WAV's sample, at a 44.1 and a 48 kHz context). WebM was
the other candidate, because WebKit decodes WebM Opus in decodeAudioData from
Safari 15.4 and Ogg Opus only from Safari 18.4 (macOS 15.4, iOS 18.4). It was
not taken because WebM counts time in whole milliseconds, which Opus's 6.5 ms
pre-skip is not: the same click track in WebM decoded half a millisecond early
and half a millisecond short in Chromium 156 (24 samples at 48 kHz, 22 at
44.1 kHz).

A browser that cannot decode Ogg Opus to the right samples (WebKit before
18.4: the macOS app on macOS 13, 14 and 15.0 to 15.3, Safari and the iPhone
before 18.4) finds out once from a probe (static/js/stemDecode.js) and asks
GET /stems/{name}.opus?as=wav for a WAV decoded here instead.

Opus always codes at 48 kHz, and the stems are 44.1 kHz. The encoder resamples,
so the decoded audio starts on the WAV's first sample, at 48 kHz. For the
server, which works in the stems' own samples, three tags written at encode
time give the WAV's rate, channels and exact length, and every read resamples
back to that rate and pins that length (`opus_decode_filter`). libsndfile reads
Ogg Opus only at 48 kHz, so an Opus stem is never handed to soundfile:
`stem_info`, `open_stem` and `stem_blocks` read any stem the way soundfile
reads a WAV, and `decoded_wav` gives a third-party reader a WAV.
"""

from __future__ import annotations

import contextlib
import shutil
import subprocess
import tempfile
import threading
from collections.abc import Iterator
from pathlib import Path
from typing import Any, NamedTuple

from app.core.config import TIMEOUT_FFMPEG, ffmpeg_executable

# In the order they are looked for. See the module docstring.
STEM_EXTS: tuple[str, ...] = (".wav", ".opus", ".mp3")
OPUS_STEM_EXT = ".opus"

# RFC 7845: an Ogg Opus file is audio/ogg.
_MEDIA_TYPES = {".wav": "audio/wav", ".mp3": "audio/mpeg", ".opus": "audio/ogg"}

# The tags an Opus stem carries: the WAV it was made from, as libsndfile read
# it. Written by app/pipeline/stem_storage.py, read by stem_info.
TAG_RATE = "STEMDECK_SOURCE_RATE"
TAG_CHANNELS = "STEMDECK_SOURCE_CHANNELS"
TAG_FRAMES = "STEMDECK_SOURCE_FRAMES"


class StemInfo(NamedTuple):
    """A stem as the server reads it: the attributes of soundfile's info that
    the readers use, in the stem's own samples."""

    samplerate: int
    channels: int
    frames: int


def stem_path(stems_dir: Path, name: str) -> Path:
    """The file holding stem `name`: `<name>.wav`, else `<name>.opus`, else
    `<name>.mp3`, the first that exists, else the `.wav` path (which does not
    exist, so a caller's own is_file() check fails as it always did).

    `name` must already be whitelisted by the caller."""
    for ext in STEM_EXTS:
        path = stems_dir / f"{name}{ext}"
        if path.is_file():
            return path
    return stems_dir / f"{name}.wav"


def stem_exists(stems_dir: Path, name: str) -> bool:
    return stem_path(stems_dir, name).is_file()


def stem_ext(path: Path) -> str:
    """ "wav", "opus" or "mp3" for a stem file."""
    return path.suffix.lower().removeprefix(".")


def is_opus_stem(path: Path) -> bool:
    return path.suffix.lower() == OPUS_STEM_EXT


def stem_media_type(path: Path) -> str:
    return _MEDIA_TYPES.get(path.suffix.lower(), "application/octet-stream")


def stem_url(job_id: str, stems_dir: Path, name: str) -> str:
    """The URL the page loads stem `name` from, ending in the file's own
    extension so the browser and a download both get the right type."""
    return f"/api/jobs/{job_id}/stems/{name}.{stem_ext(stem_path(stems_dir, name))}"


def stem_names_on_disk(stems_dir: Path) -> list[str]:
    """Every name with a stem file in `stems_dir`, sorted, each once."""
    names: set[str] = set()
    for ext in STEM_EXTS:
        names.update(
            p.stem for p in stems_dir.glob(f"*{ext}") if p.is_file() and not p.name.startswith(".")
        )
    return sorted(names)


def is_stem_audio(path: Path) -> bool:
    return path.suffix.lower() in STEM_EXTS


# ── Reading a stem in its own samples ──


def opus_tag_args(info: StemInfo) -> list[str]:
    """The ffmpeg arguments that write `info` into an Opus stem."""
    return [
        "-metadata",
        f"{TAG_RATE}={info.samplerate}",
        "-metadata",
        f"{TAG_CHANNELS}={info.channels}",
        "-metadata",
        f"{TAG_FRAMES}={info.frames}",
    ]


def opus_decode_filter(info: StemInfo) -> str:
    """The ffmpeg filter that turns a decoded Opus stem back into the WAV's
    samples: resampled to its rate, then padded and cut to its exact length.
    The start needs nothing: ffmpeg drops the pre-skip itself. The resampler
    alone ends one frame long for most lengths (measured: 4 of the 5 lengths
    in tests/test_opus_stems.py), which the cut removes; the pad is for a
    decode that ends short, which no measured length did."""
    return (
        f"aresample={info.samplerate},apad=whole_len={info.frames},atrim=end_sample={info.frames}"
    )


def stem_decode_prefix(path: Path) -> str:
    """A filter prefix ("...,") for a stem used as an ffmpeg input, so a graph
    sees it at the stem's own rate and length whatever it is stored as: ""
    for a WAV or an MP3, which ffmpeg already decodes that way.

    With an input seek (-ss) the pad reaches past the region; every graph
    that seeks also cuts its output with -t, which ends it at the region."""
    if not is_opus_stem(path):
        return ""
    return opus_decode_filter(stem_info(path)) + ","


_info_cache: dict[tuple[str, int, int], StemInfo] = {}
_info_lock = threading.Lock()
_INFO_CACHE_MAX = 512


def _parse_tags(text: str) -> StemInfo:
    values: dict[str, str] = {}
    for line in text.splitlines():
        key, sep, value = line.partition("=")
        if sep:
            values[key.strip().upper()] = value.strip()
    try:
        info = StemInfo(int(values[TAG_RATE]), int(values[TAG_CHANNELS]), int(values[TAG_FRAMES]))
    except (KeyError, ValueError):
        raise ValueError("the Opus stem carries no StemDeck length tags") from None
    if info.samplerate <= 0 or info.channels <= 0 or info.frames < 0:
        raise ValueError("the Opus stem's length tags are out of range")
    return info


def _read_opus_info(path: Path) -> StemInfo:
    proc = subprocess.run(  # noqa: S603 -- list args, no shell, trusted ffmpeg
        [
            ffmpeg_executable(),
            "-nostdin",
            "-loglevel",
            "error",
            "-i",
            str(path),
            # Ogg keeps the tags as the audio stream's comments (OpusTags).
            "-map_metadata",
            "0:s:a:0",
            "-f",
            "ffmetadata",
            "-",
        ],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=TIMEOUT_FFMPEG,
    )
    if proc.returncode != 0:
        raise ValueError("the Opus stem cannot be read")
    return _parse_tags(proc.stdout.decode("utf-8", "replace"))


def stem_info(path: Path) -> StemInfo:
    """Rate, channels and frame count of a stem, as soundfile reports them
    for its WAV. An Opus stem's come from its tags, read once per version of
    the file. Raises (soundfile's error, ValueError, OSError) when the file
    cannot be read."""
    if not is_opus_stem(path):
        import soundfile as sf

        i = sf.info(str(path))
        return StemInfo(int(i.samplerate), int(i.channels), int(i.frames))
    st = path.stat()
    key = (str(path), st.st_size, st.st_mtime_ns)
    with _info_lock:
        hit = _info_cache.get(key)
    if hit is not None:
        return hit
    info = _read_opus_info(path)
    with _info_lock:
        if len(_info_cache) >= _INFO_CACHE_MAX:
            _info_cache.clear()
        _info_cache[key] = info
    return info


class _OpusReader:
    """An Opus stem read like a soundfile.SoundFile opened on its WAV: the
    same rate, channels and frame count, read from the start in blocks.
    ffmpeg decodes it through opus_decode_filter into a pipe, so memory stays
    one block whatever the length. Only what the stem readers use: read and
    close, no seek."""

    def __init__(self, path: Path, info: StemInfo) -> None:
        self.name = str(path)
        self.samplerate, self.channels, self.frames = info
        self._pos = 0
        self._done = False
        self._proc = subprocess.Popen(  # noqa: S603 -- list args, no shell, trusted ffmpeg
            [
                ffmpeg_executable(),
                "-nostdin",
                "-loglevel",
                "error",
                "-i",
                str(path),
                "-map",
                "0:a:0",
                "-af",
                opus_decode_filter(info),
                "-ac",
                str(info.channels),
                "-c:a",
                "pcm_f32le",
                "-f",
                "f32le",
                "pipe:1",
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )

    def _read_bytes(self, size: int) -> bytes:
        assert self._proc.stdout is not None
        parts: list[bytes] = []
        got = 0
        while got < size:
            chunk = self._proc.stdout.read(size - got)
            if not chunk:
                break
            parts.append(chunk)
            got += len(chunk)
        return b"".join(parts)

    def read(self, frames: int = -1, dtype: str = "float64", always_2d: bool = False) -> Any:
        import numpy as np

        left = self.frames - self._pos
        want = left if frames is None or frames < 0 else min(frames, left)
        raw = self._read_bytes(want * self.channels * 4) if want > 0 else b""
        got = len(raw) // (4 * self.channels)
        if got < want:
            self._finish()
            raise RuntimeError(f"could not decode {Path(self.name).name}")
        self._pos += got
        if self._pos >= self.frames and not self._done:
            self._finish()
        data = np.frombuffer(raw, dtype="<f4").reshape(-1, self.channels).astype(dtype)
        if not always_2d and self.channels == 1:
            return data[:, 0]
        return data

    def _finish(self) -> None:
        """Wait for the decoder once everything was read, and refuse a
        decoder that failed: its output may be short of what it claimed."""
        self._done = True
        proc = self._proc
        if proc.stdout is not None:
            # Read to the end rather than close early: a decoder cut off
            # mid-write would exit with an error for nothing.
            while proc.stdout.read(1 << 16):
                pass
            proc.stdout.close()
        try:
            proc.wait(timeout=TIMEOUT_FFMPEG)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        if self._pos >= self.frames and proc.returncode not in (0, None):
            raise RuntimeError(f"could not decode {Path(self.name).name}")

    def close(self) -> None:
        if self._proc.poll() is None:
            self._proc.kill()
        with contextlib.suppress(OSError, ValueError):
            if self._proc.stdout is not None:
                self._proc.stdout.close()
        with contextlib.suppress(subprocess.TimeoutExpired):
            self._proc.wait(timeout=5)

    def __enter__(self) -> _OpusReader:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


def open_stem(path: Path) -> Any:
    """A stem opened for reading from its first sample, in its own samples:
    a soundfile.SoundFile for a WAV or an MP3, an equivalent reader for an
    Opus stem. Use as a context manager, or close it."""
    if is_opus_stem(path):
        return _OpusReader(path, stem_info(path))
    import soundfile as sf

    return sf.SoundFile(str(path))


def stem_blocks(
    path: Path, blocksize: int, dtype: str = "float64", always_2d: bool = False
) -> Iterator[Any]:
    """The stem in blocks of `blocksize` frames, the last one shorter, as
    soundfile.blocks yields them for a WAV."""
    with open_stem(path) as f:
        while True:
            block = f.read(blocksize, dtype=dtype, always_2d=always_2d)
            if len(block) == 0:
                return
            yield block


@contextlib.contextmanager
def decoded_wav(path: Path) -> Iterator[Path]:
    """`path` itself when it is a WAV, else a float32 WAV decoded from it by
    ffmpeg in a temporary folder beside it that is removed afterwards. Beside
    it, not in the system temp folder, so the startup sweep
    (collect.sweep_crash_leftovers) finds what a killed process left there.
    An Opus stem is decoded to its WAV's rate and exact length.

    For a reader that hands the stem to a third-party library or a worker
    process, which may not decode MP3 the way ffmpeg does and reads Opus at
    48 kHz through libsndfile (the vocal split's audio-separator, the MIDI
    and lyrics workers). Raises RuntimeError when the decode fails."""
    if path.suffix.lower() == ".wav":
        yield path
        return
    folder = Path(tempfile.mkdtemp(prefix=".decode-", dir=path.parent))
    try:
        out = folder / f"{path.stem}.wav"
        try:
            exact = ["-af", opus_decode_filter(stem_info(path))] if is_opus_stem(path) else []
        except (OSError, ValueError) as exc:
            raise RuntimeError(f"could not decode {path.name}") from exc
        cmd = [
            ffmpeg_executable(),
            "-nostdin",
            "-loglevel",
            "error",
            "-i",
            str(path),
            "-map",
            "0:a:0",
            *exact,
            "-c:a",
            "pcm_f32le",
            "-f",
            "wav",
            "-y",
            str(out),
        ]
        proc = subprocess.run(  # noqa: S603 -- list args, no shell, trusted ffmpeg
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=TIMEOUT_FFMPEG,
        )
        if proc.returncode != 0 or not out.is_file():
            raise RuntimeError(f"could not decode {path.name}")
        yield out
    finally:
        shutil.rmtree(folder, ignore_errors=True)
