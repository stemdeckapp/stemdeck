"""Weights location resolver. StemDeck patch: local files only, never a download.

MuScriptor's own version fetched ``hf://`` and ``http(s)://`` locations from
the Hugging Face Hub and the web into a cache folder. In StemDeck the person
downloads the weights from Hugging Face themselves and points StemDeck at
them, so every remote location is refused here with ModelDownloadError, and a
missing local file is FileNotFoundError, never a fetch.
"""

from pathlib import Path


class ModelDownloadError(RuntimeError):
    """A remote weights location was given. StemDeck never downloads the
    MuScriptor weights or anything else this package used to fetch."""


def download_if_necessary(url: str | Path) -> Path:
    """Resolve a weights location to a local file that already exists.

    ``hf://`` and ``http(s)://`` locations are refused (ModelDownloadError);
    anything else is a local path, which must exist (FileNotFoundError).
    """
    if isinstance(url, str) and url.startswith(("hf://", "http://", "https://")):
        raise ModelDownloadError(
            "StemDeck does not download MuScriptor files: "
            "point it at the files you downloaded"
        )
    path = Path(url)
    if not path.exists():
        raise FileNotFoundError(f"weights file not found: {path}")
    return path


def download_companion(url: str | Path, filename: str) -> Path | None:
    """Always None: a companion file (config.json) is only ever read from
    beside the local weights file, never fetched."""
    return None
