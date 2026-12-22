"""Pipeline failure classification (#294) and the separation error type (#277).

"Audio processing failed. Please try again." is shown for out-of-memory, a
GPU fault, a bad input file, and a full disk alike. The classifier below maps
the captured stderr/exception text to a small set of user-meaningful causes so
the job can carry an actionable `error_detail` and the failed-job quarantine
can record what actually happened. Phase 2's GPU->CPU fallback reuses it.
"""

from __future__ import annotations

from urllib.parse import urlparse


class SeparationError(RuntimeError):
    """Demucs (or a later separation pass) failed.

    Carries the stderr tail and the compute device so the runner's
    quarantine can preserve the evidence that the old error path threw away.
    """

    def __init__(
        self,
        message: str,
        *,
        tail: list[str] | None = None,
        device: str | None = None,
    ) -> None:
        super().__init__(message)
        self.tail: list[str] = tail or []
        self.device = device


# Ordered, first match wins. Substring match against lowercased text.
# Deliberately coarse: these route a user (or a bug report) to the right
# next step, they don't diagnose. "unknown" is the honest default.
_CAUSE_PATTERNS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        "out-of-memory",
        (
            "cuda out of memory",
            "mps backend out of memory",
            "not enough memory",
            "cannot allocate memory",
            "out of memory",
            "memoryerror",
            # MIOpen, ROCm's cuDNN, failing to allocate on an AMD GPU (#825).
            # Here, ahead of the other MIOpen statuses below.
            "miopenstatusallocfailed",
        ),
    ),
    (
        "unsupported-device",
        (
            "no kernel image is available",
            "invalid device",
            "cuda driver version is insufficient",
            "cudnn error",
            "not currently implemented for the mps device",
            "torch not compiled with cuda",
            # A ROCm build of torch on an AMD GPU (#825): no kernels for the
            # card's gfx target (HIP's "invalid device function" is caught
            # above), a HIP runtime that cannot reach the card (no /dev/kfd
            # access), and any other MIOpen failure.
            "hiperrornobinaryforgpu",
            "no hip gpus are available",
            "miopenstatus",
        ),
    ),
    (
        "disk-full",
        (
            "no space left on device",
            "errno 28",
            "disk quota exceeded",
        ),
    ),
    # The separation model's download (#125), in the words of
    # app/core/model_download.py and separate.py's stall message. Only those
    # words: a network error on its own is just as likely a song's download.
    ("model-download", ("model download failed:",)),
    # Source-fetch failures (#434). Placed after the resource-level causes above
    # so a genuine disk-full or OOM during a download still classifies as such,
    # and before "bad-input" so yt-dlp's wording wins over the generic
    # file-read patterns there.
    (
        "source-bot-check",
        (
            # Apostrophe-insensitive: yt-dlp's wording is "Sign in to confirm
            # you're not a bot", and the quoting has changed between releases.
            # YouTube's own check, so the cause says YouTube. Not the words
            # "sign in to confirm" alone: "Sign in to confirm your age" is a
            # video, not the connection (source-unavailable below).
            "not a bot",
        ),
    ),
    (
        "source-blocked",
        (
            "http error 429",
            "too many requests",
            "http error 403",
        ),
    ),
    (
        "source-unavailable",
        (
            "requested format is not available",
            "only images are available",
            "n challenge solving failed",
            "video unavailable",
            "private video",
            "has been removed",
            # An age-restricted video, which YouTube serves to a signed-in
            # account only.
            "confirm your age",
        ),
    ),
    # yt-dlp's own words for a request that never got an answer. After the
    # causes above: a 429 also says "Unable to download webpage". The bare
    # socket errors are not here, for the model-download reason above.
    (
        "source-network",
        (
            "unable to download webpage",
            "unable to download video data",
            "unable to download api page",
            "unable to download json",
            "read timed out",
            "connection reset by peer",
            "temporary failure in name resolution",
        ),
    ),
    (
        "bad-input",
        (
            "invalid data found",
            "could not open file",
            "unable to open",
            "no stems produced",
            "failed to read",
            "unsupported format",
            "ffmpeg transcode failed",
        ),
    ),
)


def _is_youtube_url(url: str | None) -> bool:
    host = (urlparse(url or "").hostname or "").lower()
    return host in ("youtu.be", "youtube.com") or host.endswith(
        (".youtube.com", ".youtube-nocookie.com")
    )


def classify_failure(text: str, *, source_url: str | None = None, cookies_set: bool = False) -> str:
    """Map failure output to one of: out-of-memory, unsupported-device,
    disk-full, model-download, source-bot-check, source-bot-check-cookies,
    source-blocked, source-unavailable, source-network, bad-input, unknown.

    YouTube turning a connection away (its sign-in check, or a 429 on a
    YouTube link) is "source-bot-check", common on a shared VPN address. It
    becomes "source-bot-check-cookies" when a cookies file is set in Settings
    and the check still came back: the advice then is about that file, not
    about adding one. A 429 on any other site stays "source-blocked".

    Online sources being off is not among them: it is known by its exception
    type, OnlineSourcesOff, and the runner settles that job as stopped rather
    than failed (#1089), so it never reaches this text match."""
    low = text.lower()
    cause = "unknown"
    for name, patterns in _CAUSE_PATTERNS:
        if any(p in low for p in patterns):
            cause = name
            break
    if cause == "source-blocked" and _is_youtube_url(source_url):
        cause = "source-bot-check"
    if cause == "source-bot-check" and cookies_set:
        cause = "source-bot-check-cookies"
    return cause
