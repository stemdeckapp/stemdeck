"""Tests for the pipeline failure classifier and SeparationError (#294, #277)."""

from __future__ import annotations

import pytest

from app.pipeline.errors import SeparationError, classify_failure


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB", "out-of-memory"),
        ("RuntimeError: MPS backend out of memory (MPS allocated: 5.2 GB)", "out-of-memory"),
        ("OSError: cannot allocate memory", "out-of-memory"),
        ("RuntimeError: no kernel image is available for execution", "unsupported-device"),
        ("AssertionError: Torch not compiled with CUDA enabled", "unsupported-device"),
        # A ROCm build of torch reports an AMD GPU through torch.cuda, in HIP's
        # and MIOpen's words (#825). The first two are caught by older
        # patterns, kept here so a reordering cannot lose them.
        ("torch.OutOfMemoryError: HIP out of memory. Tried to allocate 1.50 GiB", "out-of-memory"),
        ("RuntimeError: HIP error: invalid device function", "unsupported-device"),
        (
            "hipErrorNoBinaryForGpu: Unable to find code object for all current devices!",
            "unsupported-device",
        ),
        ("RuntimeError: No HIP GPUs are available", "unsupported-device"),
        ("RuntimeError: miopenStatusUnknownError", "unsupported-device"),
        ("RuntimeError: miopenStatusAllocFailed", "out-of-memory"),
        ("OSError: [Errno 28] No space left on device", "disk-full"),
        ("Invalid data found when processing input", "bad-input"),
        ("RuntimeError: no stems produced by demucs", "bad-input"),
        ("something entirely novel went wrong", "unknown"),
        # The separation model's download (#125), in the worker's words. A
        # bare network error is not one: a song's download says the same.
        (
            "model download failed: https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/"
            "5c90dfd2-34c22ccb.th; put the file in <models>/torch/hub (no data for 30 s)",
            "model-download",
        ),
        ("<urlopen error [Errno 11001] getaddrinfo failed>", "unknown"),
        ("", "unknown"),
        # Source-fetch failures (#434). Strings taken verbatim from the yt-dlp
        # output in the issue rather than paraphrased.
        ("ERROR: [youtube] abc: Sign in to confirm you're not a bot.", "source-bot-check"),
        (
            "ERROR: [youtube] abc: Sign in to confirm your age. This video may be "
            "inappropriate for some users.",
            "source-unavailable",
        ),
        ("HTTP Error 429: Too Many Requests", "source-blocked"),
        ("HTTP Error 403: Forbidden", "source-blocked"),
        (
            "ERROR: [youtube] abc: Unable to download webpage: <urlopen error "
            "[Errno 11001] getaddrinfo failed>",
            "source-network",
        ),
        ("TransportError: Read timed out", "source-network"),
        ("ERROR: [youtube] abc: Requested format is not available", "source-unavailable"),
        ("WARNING: Only images are available for download.", "source-unavailable"),
        ("n challenge solving failed: Some formats may be missing.", "source-unavailable"),
        ("ERROR: [youtube] abc: Video unavailable", "source-unavailable"),
        (
            "ERROR: [youtube] abc: Private video. Sign in if you've been granted access",
            "source-unavailable",
        ),
    ],
)
def test_classify_failure(text: str, expected: str):
    assert classify_failure(text) == expected


def test_resource_causes_win_over_source_causes():
    """A disk-full that happens mid-download is a disk-full, not a fetch
    failure: the resource-level patterns are ordered first for exactly this."""
    text = "ERROR: unable to write; OSError: [Errno 28] No space left on device"
    assert classify_failure(text) == "disk-full"


def test_bot_check_matches_regardless_of_apostrophe():
    """yt-dlp has changed the quoting of this message between releases, so the
    pattern deliberately stops before the apostrophe."""
    for variant in ("you're not a bot", "you’re not a bot", "you are not a bot"):
        assert classify_failure(f"Sign in to confirm {variant}.") == "source-bot-check"


@pytest.mark.parametrize("cookies", [False, True])
def test_an_age_restricted_video_is_not_a_bot_check(cookies: bool):
    text = "ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate."
    got = classify_failure(
        text, source_url="https://www.youtube.com/watch?v=abc", cookies_set=cookies
    )
    assert got == "source-unavailable"


def test_classify_is_case_insensitive():
    assert classify_failure("CUDA OUT OF MEMORY") == "out-of-memory"


def test_separation_error_carries_evidence():
    err = SeparationError("demucs failed: boom", tail=["line1", "boom"], device="mps")
    assert isinstance(err, RuntimeError)
    assert err.tail == ["line1", "boom"]
    assert err.device == "mps"


def test_separation_error_defaults():
    err = SeparationError("plain")
    assert err.tail == []
    assert err.device is None


YT = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
BOT = "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot."
RATE = "ERROR: [youtube] dQw4w9WgXcQ: Unable to download webpage: HTTP Error 429: Too Many Requests"


@pytest.mark.parametrize(
    ("text", "url", "cookies", "expected"),
    [
        # The VPN case: the bot check, with and without a cookies file set.
        (BOT, YT, False, "source-bot-check"),
        (BOT, YT, True, "source-bot-check-cookies"),
        # A 429 on a YouTube link is the same block; wherever it is spelled.
        (RATE, YT, False, "source-bot-check"),
        (RATE, "https://youtu.be/dQw4w9WgXcQ", True, "source-bot-check-cookies"),
        (RATE, "https://music.youtube.com/watch?v=x", False, "source-bot-check"),
        # A 429 anywhere else is not about YouTube or its cookies.
        (RATE, "https://soundcloud.com/a/b", False, "source-blocked"),
        (RATE, "https://soundcloud.com/a/b", True, "source-blocked"),
        (RATE, None, False, "source-blocked"),
        # A look-alike host is not YouTube.
        (RATE, "https://notyoutube.com/x", False, "source-blocked"),
        # Network and unknown failures ignore the cookies file.
        ("Unable to download webpage: <urlopen error timed out>", YT, True, "source-network"),
        ("something entirely novel went wrong", YT, True, "unknown"),
        ("", YT, False, "unknown"),
    ],
)
def test_bot_check_cause_follows_the_source_and_the_cookies_file(text, url, cookies, expected):
    assert classify_failure(text, source_url=url, cookies_set=cookies) == expected
