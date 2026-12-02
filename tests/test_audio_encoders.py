"""The audio export capability probe (app/pipeline/audio_encoders.py, #824).

libvorbis is optional: an ffmpeg without it runs StemDeck normally and only
OGG export is unavailable. These tests drive both answers on any machine by
feeding the parser real listings and by monkeypatching the probe, so neither
path depends on what the ffmpeg here happens to have.
"""

from __future__ import annotations

import subprocess

import pytest

from app.pipeline import audio_encoders as ae
from tests.ffmpeg_probe import ffmpeg_available, vorbis_available

# `ffmpeg -hide_banner -encoders` from Homebrew's plain ffmpeg 9.0.2 (trimmed):
# the experimental native "vorbis" encoder, no libvorbis; libopus, which the
# formula depends on (formulae.brew.sh/formula/ffmpeg lists opus).
HOMEBREW_LISTING = """\
Encoders:
 V..... = Video
 A..... = Audio
 S..... = Subtitle
 .F.... = Frame-level multithreading
 ..S... = Slice-level multithreading
 ...X.. = Codec is experimental
 ....B. = Supports draw_horiz_band
 .....D = Supports direct rendering method 1
 ------
 V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)
 A....D aac                  AAC (Advanced Audio Coding)
 A..... aac_at               aac (AudioToolbox) (codec aac)
 A....D flac                 FLAC (Free Lossless Audio Codec)
 A....D libmp3lame           libmp3lame MP3 (MPEG audio layer 3) (codec mp3)
 A....D libopus              libopus Opus (codec opus)
 A....D pcm_s16le           PCM signed 16-bit little-endian
 A..X.D vorbis               Vorbis
 S..... srt                  SubRip subtitle
"""

FULL_LISTING = HOMEBREW_LISTING.replace(
    " A..X.D vorbis               Vorbis\n",
    " A..X.D vorbis               Vorbis\n A....D libvorbis            libvorbis (codec vorbis)\n",
)

# A build without libopus (#1178): only the experimental native "opus".
NO_OPUS_LISTING = FULL_LISTING.replace(
    " A....D libopus              libopus Opus (codec opus)\n",
    " A..X.D opus                 Opus\n",
)


@pytest.fixture(autouse=True)
def _fresh_cache():
    ae.reset_cache()
    yield
    ae.reset_cache()


def test_parse_finds_names_and_skips_the_legend():
    names = ae.parse_encoder_names(HOMEBREW_LISTING)
    assert {"aac", "flac", "libmp3lame", "pcm_s16le", "vorbis", "libx264", "srt"} <= names
    assert "libvorbis" not in names
    assert "=" not in names
    assert "libvorbis" in ae.parse_encoder_names(FULL_LISTING)
    assert ae.parse_encoder_names("") == frozenset()


def _fake_probe(monkeypatch, listing: str, ident: str = "ident-a", returncode: int = 0):
    calls = []

    def run(cmd, **_kwargs):
        calls.append(cmd)
        return subprocess.CompletedProcess(cmd, returncode, stdout=listing, stderr="")

    monkeypatch.setattr(ae, "ffmpeg_identity", lambda: (ident, "ffmpeg version test"))
    monkeypatch.setattr(ae.subprocess, "run", run)
    return calls


def test_export_formats_without_libvorbis(monkeypatch):
    _fake_probe(monkeypatch, HOMEBREW_LISTING)
    assert ae.export_formats() == {
        "wav": True,
        "mp3": True,
        "flac": True,
        "ogg": False,
        "opus": True,
    }
    assert ae.unavailable_detail("ogg") == ae.OGG_UNAVAILABLE_DETAIL
    for fmt in ("wav", "mp3", "flac", "opus"):
        assert ae.unavailable_detail(fmt) is None


def test_export_formats_with_libvorbis(monkeypatch):
    _fake_probe(monkeypatch, FULL_LISTING)
    assert ae.export_formats() == {
        "wav": True,
        "mp3": True,
        "flac": True,
        "ogg": True,
        "opus": True,
    }
    assert ae.unavailable_detail("ogg") is None


def test_export_formats_without_libopus(monkeypatch):
    """The native "opus" encoder is experimental and not what the export
    uses: without libopus, Opus is unavailable with its reason (#1178)."""
    _fake_probe(monkeypatch, NO_OPUS_LISTING)
    assert ae.export_formats()["opus"] is False
    assert ae.unavailable_detail("opus") == ae.OPUS_UNAVAILABLE_DETAIL
    assert ae.unavailable_detail("ogg") is None


def test_the_listing_runs_once_per_ffmpeg_binary(monkeypatch):
    calls = _fake_probe(monkeypatch, HOMEBREW_LISTING)
    for _ in range(5):
        ae.export_formats()
    assert len(calls) == 1
    assert calls[0][1:] == ["-hide_banner", "-encoders"]
    # A different binary (path, size, mtime or version) is probed again.
    monkeypatch.setattr(ae, "ffmpeg_identity", lambda: ("ident-b", "other"))
    ae.export_formats()
    assert len(calls) == 2


def test_unknown_is_not_unavailable(monkeypatch):
    # No ffmpeg to run at all: unknown, and nothing is refused.
    monkeypatch.setattr(ae, "ffmpeg_identity", lambda: ("", ""))
    assert ae.export_formats() is None
    assert ae.unavailable_detail("ogg") is None


def test_a_failed_listing_is_unknown_and_not_retried_per_request(monkeypatch):
    calls = _fake_probe(monkeypatch, "", returncode=1)
    assert ae.export_formats() is None
    assert ae.export_formats() is None
    assert ae.unavailable_detail("ogg") is None
    assert len(calls) == 1


def test_a_listing_that_cannot_run_is_unknown(monkeypatch):
    def boom(cmd, **_kwargs):
        raise subprocess.TimeoutExpired(cmd, 1)

    monkeypatch.setattr(ae, "ffmpeg_identity", lambda: ("ident-c", "v"))
    monkeypatch.setattr(ae.subprocess, "run", boom)
    assert ae.ffmpeg_encoders() is None


def test_the_detail_names_no_path():
    assert "/" not in ae.OGG_UNAVAILABLE_DETAIL
    assert "libvorbis" in ae.OGG_UNAVAILABLE_DETAIL
    assert ae.OGG_UNAVAILABLE_DETAIL.isascii()
    assert "/" not in ae.OPUS_UNAVAILABLE_DETAIL
    assert "libopus" in ae.OPUS_UNAVAILABLE_DETAIL
    assert ae.OPUS_UNAVAILABLE_DETAIL.isascii()


# --- transpose_export: the rubberband filter (#858) -------------------------------

RUBBERBAND_LINE = " ... rubberband        A->A       Apply time-stretching and pitch-shifting.\n"


def test_transpose_export_is_true_when_the_filter_is_listed_and_asked_once(monkeypatch):
    calls = _fake_probe(monkeypatch, " ... atempo   A->A   Adjust audio tempo.\n" + RUBBERBAND_LINE)
    for _ in range(3):
        assert ae.transpose_export() is True
    assert len(calls) == 1
    assert calls[0][1:] == ["-hide_banner", "-filters"]
    # A replaced binary (the desktop shell installing another ffmpeg) is asked again.
    monkeypatch.setattr(ae, "ffmpeg_identity", lambda: ("ident-b", "other"))
    ae.transpose_export()
    assert len(calls) == 2


@pytest.mark.parametrize(
    "listing",
    [
        " ... atempo   A->A   Adjust audio tempo.\n",
        " ... rubberbandish   A->A   not the filter\n",
        "",
    ],
)
def test_transpose_export_is_false_without_the_filter(monkeypatch, listing):
    calls = _fake_probe(monkeypatch, listing)
    assert ae.transpose_export() is False
    assert ae.transpose_export() is False
    assert len(calls) == 1


@pytest.mark.parametrize("error", [OSError("no ffmpeg"), subprocess.TimeoutExpired("ffmpeg", 1)])
def test_a_filter_listing_that_cannot_run_reads_as_no_transpose(monkeypatch, error):
    calls = []

    def boom(cmd, **_kwargs):
        calls.append(cmd)
        raise error

    monkeypatch.setattr(ae, "ffmpeg_identity", lambda: ("ident-d", "v"))
    monkeypatch.setattr(ae.subprocess, "run", boom)
    assert ae.transpose_export() is False
    assert ae.transpose_export() is False
    assert len(calls) == 1


def test_a_failed_filter_listing_reads_as_no_transpose(monkeypatch):
    _fake_probe(monkeypatch, RUBBERBAND_LINE, returncode=1)
    assert ae.transpose_export() is False


def test_transpose_export_is_unknown_without_an_ffmpeg(monkeypatch):
    def never(*_a, **_k):
        raise AssertionError("nothing to run")

    monkeypatch.setattr(ae, "ffmpeg_identity", lambda: ("", ""))
    monkeypatch.setattr(ae.subprocess, "run", never)
    assert ae.transpose_export() is None


# --- ffmpeg_too_old: the oldest FFmpeg StemDeck runs on is 5.1 --------------------


@pytest.mark.parametrize(
    ("line", "expected"),
    [
        # Ubuntu 22.04's apt ffmpeg, Debian 11's, and a plain 5.0: no alimiter latency.
        (
            "ffmpeg version 4.4.2-0ubuntu0.22.04.1 Copyright (c) 2000-2021 the FFmpeg developers",
            "4.4.2-0ubuntu0.22.04.1",
        ),
        (
            "ffmpeg version 4.3.8-0+deb11u1 Copyright (c) 2000-2024 the FFmpeg developers",
            "4.3.8-0+deb11u1",
        ),
        ("ffmpeg version 5.0.3 Copyright (c) 2000-2022 the FFmpeg developers", "5.0.3"),
        ("ffmpeg version n4.4 Copyright (c) 2000-2021 the FFmpeg developers", "n4.4"),
        # Debian 12 (the Docker image), the pinned desktop downloads, Homebrew.
        ("ffmpeg version 5.1.6-0+deb12u1 Copyright (c) 2000-2024 the FFmpeg developers", None),
        ("ffmpeg version n8.1.2-50-g1a748fe2cd-20260831 Copyright (c) 2000-2026", None),
        ("ffmpeg version 8.1.1-tessus  https://evermeet.cx/ffmpeg/  Copyright (c) 2000-2026", None),
        ("ffmpeg version 6.0 Copyright (c) 2000-2023 the FFmpeg developers", None),
        ("ffmpeg version 10.0 Copyright (c) 2000-2030 the FFmpeg developers", None),
        # A git build names no release, so it is not called old.
        ("ffmpeg version N-117000-g1234abcd-20241001 Copyright (c) 2000-2024", None),
        ("", None),
    ],
)
def test_ffmpeg_too_old_reads_the_version_line(monkeypatch, line, expected):
    monkeypatch.setattr(ae, "ffmpeg_identity", lambda: ("ident-v", line))
    assert ae.ffmpeg_too_old() == expected


def test_the_real_probe_agrees_with_the_test_skip_helper():
    # The same question tests/ffmpeg_probe.py asks for its skips.
    if not ffmpeg_available():
        pytest.skip("ffmpeg not available (not bundled and not on PATH)")
    formats = ae.export_formats()
    assert formats is not None
    assert formats["wav"] and formats["flac"]
    assert formats["ogg"] is vorbis_available()
