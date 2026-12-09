"""The vendored MuScriptor code in app/_vendor/muscriptor (its README says how).

Files of github.com/muscriptor/muscriptor at a pinned commit, checked here
file by file against manifest.json and against their git blob ids at that
commit, one of them with a patch that, taken out again, gives the commit's
own bytes back; a stand-in for safetensors beside them. An edit to vendored
code, a line-ending rewrite by git or a partial refresh fails the suite. And
the engine stays out of the server process: only the worker imports it.
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
import textwrap
from pathlib import Path

from app.pipeline import muscriptor
from app.pipeline.midi_file import VENDOR_DIR as BASIC_PITCH_VENDOR
from tests.test_midi_vendor import _isolated_env, _patch_sections, _sha256, _unpatch

VENDOR = muscriptor.VENDOR_DIR
COMMIT = "2d8f3289cd65b743fb2aee9ce78131214a744ca4"
# The only file the patch may touch, and so the only one that differs.
PATCHED = {"src/muscriptor/utils/download.py"}


def _manifest() -> dict:
    return json.loads((VENDOR / "manifest.json").read_text(encoding="utf-8"))


def _git_blob(data: bytes) -> str:
    """git's id of a file's bytes, as the commit's tree lists it."""
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()  # noqa: S324


def test_the_manifest_names_the_exact_source():
    manifest = _manifest()
    source = manifest["source"]
    assert (source["commit"], source["version"], source["licence"]) == (COMMIT, "0.4.0", "MIT")
    assert manifest["weights"]["licence"] == "CC BY-NC 4.0"
    assert manifest["weights"]["bundled"] is False
    listed = sorted(
        (rel, entry["sha256"])
        for group in (manifest["files"], manifest["shim"]["files"], manifest["licences"])
        for rel, entry in group.items()
    )
    ident = hashlib.sha256("".join(f"{rel}:{sha}\n" for rel, sha in listed).encode())
    assert manifest["id"] == ident.hexdigest()[:16] == muscriptor.vendor_id()
    assert muscriptor.engine_version() == "0.4.0 " + COMMIT[:7]


def test_every_file_matches_the_manifest():
    """Each file is the one the manifest names; each unpatched one is, byte
    for byte, the commit's (its git blob id); and nothing is here that the
    manifest does not list."""
    manifest = _manifest()
    patch = VENDOR / manifest["patch"]
    assert _sha256(patch) == manifest["patch_sha256"]
    listed = {VENDOR / "manifest.json", VENDOR / "README.md", patch}
    for rel, entry in manifest["files"].items():
        path = VENDOR / rel
        listed.add(path)
        data = path.read_bytes()
        assert hashlib.sha256(data).hexdigest() == entry["sha256"], f"{rel} was changed"
        assert "src/" + entry["upstream"] == rel
        if rel in PATCHED:
            assert entry["sha256"] != entry["upstream_sha256"], rel
        else:
            assert entry["sha256"] == entry["upstream_sha256"], f"{rel} differs from the commit"
            assert _git_blob(data) == entry["git_blob"], rel
    assert set(manifest["patched"]) == PATCHED
    for group in (manifest["shim"]["files"], manifest["licences"]):
        for rel, entry in group.items():
            path = VENDOR / rel
            listed.add(path)
            assert _sha256(path) == entry["sha256"], f"{rel} was changed"
    assert (
        _git_blob((VENDOR / "LICENSE").read_bytes()) == manifest["licences"]["LICENSE"]["git_blob"]
    )
    present = {p for p in VENDOR.rglob("*") if p.is_file() and "__pycache__" not in p.parts}
    assert present - listed == set(), "files that are not in the manifest"


def test_the_patch_is_all_that_changed():
    """Taking the patch out of the patched file gives the commit's own bytes
    back (its git blob id), and what the patch took out is gone."""
    manifest = _manifest()
    sections = _patch_sections((VENDOR / manifest["patch"]).read_text(encoding="utf-8"))
    assert set(sections) == PATCHED
    for rel, diff in sections.items():
        patched = (VENDOR / rel).read_bytes().decode("utf-8")
        original = _unpatch(patched, diff).encode("utf-8")
        assert hashlib.sha256(original).hexdigest() == manifest["files"][rel]["upstream_sha256"]
        assert _git_blob(original) == manifest["files"][rel]["git_blob"], rel
    download = (VENDOR / "src/muscriptor/utils/download.py").read_text(encoding="utf-8")
    for gone in ("huggingface_hub", "hf_hub_download", "urllib", "urlretrieve", "_CACHE_DIR"):
        assert gone not in download, gone


def test_the_vendored_code_has_no_downloader_and_runs_nothing():
    """No network, shell, eval, pickle or checkpoint loading anywhere in the
    vendored folders: the patch took out the only downloader."""
    pattern = re.compile(
        r"\b(requests|urllib|socket|subprocess|os\.system|(?<![.\w])eval\(|exec\(|pickle|wget|"
        r"torch\.load\(|torch\.hub|hf_hub|huggingface_hub|from_pretrained\()"
    )
    found = []
    for path in sorted(VENDOR.rglob("*.py")):
        for no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            if pattern.search(code):
                found.append(f"{path.relative_to(VENDOR).as_posix()}:{no}: {code.strip()}")
    assert found == []


def test_the_parts_left_out_are_not_here():
    package = VENDOR / "src" / "muscriptor"
    for gone in (
        "server.py",
        "main.py",
        "__main__.py",
        "soundfonts.py",
        "utils/sheets.py",
        "utils/auralization.py",
    ):
        assert not (package / gone).exists(), gone


def test_licences_travel_with_the_code():
    licence = (VENDOR / "LICENSE").read_text(encoding="utf-8")
    assert "MIT License" in licence and "Kyutai x Mirelo" in licence
    readme = (VENDOR / "README.md").read_text(encoding="utf-8")
    assert COMMIT in readme and "CC BY-NC 4.0" in readme and "2607.08168" in readme
    for shim in (VENDOR / "shim").rglob("*.py"):
        # Each stand-in says what it is.
        assert "StemDeck stand-in" in shim.read_text(encoding="utf-8"), shim


def test_the_server_process_cannot_import_the_engine(tmp_path):
    code = textwrap.dedent(
        """
        import importlib.util, sys
        import app.api.router  # noqa: F401
        import app.pipeline.muscriptor  # noqa: F401
        # app/__init__ puts app/_vendor on sys.path, where the folder
        # "muscriptor" reads as an empty namespace package: the code is one
        # folder further in (src/), so none of it can be found here.
        print(importlib.util.find_spec("muscriptor.transcription_model") is None
              and importlib.util.find_spec("safetensors") is None
              and not any(m.startswith("muscriptor.") for m in sys.modules))
        """
    )
    out = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        timeout=120,
        env=_isolated_env(tmp_path),
    )
    assert out.stdout.strip().splitlines()[-1] == "True", out.stderr[-2000:]


def test_the_model_builds_from_the_vendored_copy_alone():
    """In an isolated interpreter with the worker's own path and blocks: the
    package and the safetensors stand-in come from the vendored folders, the
    downloader and beat tracker are blocked, the package's own table of the
    three sizes is the one StemDeck checks config.json against, and the small
    model builds with the 103M parameters its README gives (the other two are
    too large to build in a test)."""
    root = Path(__file__).resolve().parent.parent
    code = textwrap.dedent(
        f"""
        import sys
        sys.path.insert(0, {str(root)!r})
        from app.pipeline import midi_worker, muscriptor
        folders = [muscriptor.VENDOR_DIR / "shim", muscriptor.VENDOR_DIR / "src"]
        midi_worker._install_engine(
            muscriptor.Path({str(BASIC_PITCH_VENDOR)!r}), folders, "muscriptor"
        )
        midi_worker._import_engine("muscriptor", folders)
        import torch
        from muscriptor.transcription_model import _CONFIGS, _build_model
        from app.core.config import MUSCRIPTOR_SIZES
        assert {{size: vars(cfg) for size, cfg in _CONFIGS.items()}} == MUSCRIPTOR_SIZES
        model = _build_model(torch.device("cpu"), _CONFIGS["small"])
        print(round(sum(p.numel() for p in model.state_dict().values()) / 1e6))
        import safetensors
        print("shim" in safetensors.__file__ and sys.modules["huggingface_hub"] is None
              and sys.modules["beat_this"] is None)
        """
    )
    out = subprocess.run(
        [sys.executable, "-I", "-c", code], capture_output=True, text=True, timeout=600
    )
    assert out.returncode == 0, out.stderr[-3000:]
    lines = out.stdout.strip().splitlines()
    assert 100 <= int(lines[-2]) <= 106, lines
    assert lines[-1] == "True"
