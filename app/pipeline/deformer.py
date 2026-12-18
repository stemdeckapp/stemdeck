"""DeFormer: where its vendored code is, and how the worker imports it.

The code is Meta's DeFormer (CC BY-NC 4.0), vendored in app/_vendor/deformer
(its NOTICE says what is there, from which commit, and what was changed). The
weights are the person's own download, never StemDeck's: settings keep the
folder they chose (app/core/deformer_weights.py checks it), and the separation
worker gets the checked file's path in its request line
(stem_models.deformer_worker_spec). Nothing here reads settings.

Importing this module imports neither torch nor the vendored code: the
server reads VENDOR_DIR to know whether the code is installed. Only the
separation worker calls import_inference(), which puts the vendored src/
first on sys.path, as the MIDI worker does for its engines.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import ModuleType

VENDOR_DIR = Path(__file__).resolve().parent.parent / "_vendor" / "deformer"
SRC_DIR = VENDOR_DIR / "src"
MANIFEST_PATH = VENDOR_DIR / "manifest.json"
# The one file the registry looks for to call the code installed.
INFERENCE_FILE = SRC_DIR / "deformer" / "inference.py"


def manifest() -> dict:
    """manifest.json, or {} when it cannot be read."""
    try:
        data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def vendor_id() -> str | None:
    """A short id of the exact vendored files (manifest.json's id)."""
    value = manifest().get("id")
    return value if isinstance(value, str) else None


def import_inference() -> ModuleType:
    """The vendored deformer.inference module. Puts SRC_DIR first on
    sys.path, imports it, and checks that every module of the "deformer"
    package came from SRC_DIR: an installed package of the same name would
    otherwise run in its place without a word. Imports torch. Raises
    ImportError when the check fails."""
    src = str(SRC_DIR)
    if src in sys.path:
        sys.path.remove(src)
    sys.path.insert(0, src)
    import importlib

    module = importlib.import_module("deformer.inference")
    root = SRC_DIR.resolve()
    for name, mod in list(sys.modules.items()):
        if mod is None or name.split(".")[0] != "deformer":
            continue
        where = getattr(mod, "__file__", None)
        if where is None or not Path(where).resolve().is_relative_to(root):
            raise ImportError(f"{name} was not imported from the vendored DeFormer")
    return module
