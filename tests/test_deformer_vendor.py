"""The vendored DeFormer code in app/_vendor/deformer (its NOTICE says how).

Files of github.com/facebookresearch/DeFormer at a pinned commit, checked
here file by file against manifest.json and against their git blob ids at
that commit; one patched (the patch taken out again gives the commit's own
bytes back), one rewritten from upstream, one written for StemDeck. An edit to
vendored code, a line-ending rewrite by git or a partial refresh fails the
suite. And the code stays out of the server process: only the separation
worker imports it.
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
import textwrap

from app.core import stem_models
from app.pipeline import deformer
from tests.test_midi_vendor import _isolated_env, _patch_sections, _sha256, _unpatch

VENDOR = deformer.VENDOR_DIR
COMMIT = "5adac7a7b51dab825457565a207fcfaae3d838cd"
PATCHED = {"src/deformer/model/deformer.py"}
REWRITTEN = {"src/deformer/inference.py"}


def _manifest() -> dict:
    return json.loads((VENDOR / "manifest.json").read_text(encoding="utf-8"))


def _git_blob(data: bytes) -> str:
    """git's id of a file's bytes, as the commit's tree lists it."""
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()  # noqa: S324


def test_the_manifest_names_the_exact_source():
    manifest = _manifest()
    source = manifest["source"]
    assert (source["commit"], source["licence"]) == (COMMIT, "CC BY-NC 4.0")
    assert manifest["weights"]["licence"] == "CC BY-NC 4.0"
    assert manifest["weights"]["bundled"] is False
    assert manifest["weights"]["revision"] == stem_models.DEFORMER_REVISION
    listed = sorted(
        [
            (rel, entry["sha256"])
            for group in (manifest["files"], manifest["own"], manifest["licences"])
            for rel, entry in group.items()
        ]
        + [(manifest["patch"], manifest["patch_sha256"])]
    )
    ident = hashlib.sha256("".join(f"{rel}:{sha}\n" for rel, sha in listed).encode())
    assert manifest["id"] == ident.hexdigest()[:16] == deformer.vendor_id()


def test_every_file_matches_the_manifest():
    """Each file is the one the manifest names; each file taken unchanged is,
    byte for byte, the commit's (its git blob id); and nothing is here that
    the manifest does not list."""
    manifest = _manifest()
    patch = VENDOR / manifest["patch"]
    assert _sha256(patch) == manifest["patch_sha256"]
    listed = {VENDOR / "manifest.json", patch}
    for rel, entry in manifest["files"].items():
        path = VENDOR / rel
        listed.add(path)
        data = path.read_bytes()
        assert hashlib.sha256(data).hexdigest() == entry["sha256"], f"{rel} was changed"
        assert "src/" + entry["upstream"] == rel
        if rel in PATCHED | REWRITTEN:
            assert entry["sha256"] != entry["upstream_sha256"], rel
        else:
            assert entry["sha256"] == entry["upstream_sha256"], f"{rel} differs from the commit"
            assert _git_blob(data) == entry["git_blob"], rel
    assert set(manifest["patched"]) == PATCHED
    assert set(manifest["rewritten"]) == REWRITTEN
    for group in (manifest["own"], manifest["licences"]):
        for rel, entry in group.items():
            path = VENDOR / rel
            listed.add(path)
            assert _sha256(path) == entry["sha256"], f"{rel} was changed"
    licence = manifest["licences"]["LICENSE.deformer"]
    assert _git_blob((VENDOR / "LICENSE.deformer").read_bytes()) == licence["git_blob"]
    present = {p for p in VENDOR.rglob("*") if p.is_file() and "__pycache__" not in p.parts}
    assert present - listed == set(), "files that are not in the manifest"


def test_the_patch_is_all_that_changed_in_the_model():
    manifest = _manifest()
    sections = _patch_sections((VENDOR / manifest["patch"]).read_text(encoding="utf-8"))
    assert set(sections) == PATCHED
    for rel, diff in sections.items():
        patched = (VENDOR / rel).read_bytes().decode("utf-8")
        original = _unpatch(patched, diff).encode("utf-8")
        assert hashlib.sha256(original).hexdigest() == manifest["files"][rel]["upstream_sha256"]
        assert _git_blob(original) == manifest["files"][rel]["git_blob"], rel


def test_meta_headers_and_the_licence_travel_with_the_code():
    header = "# Copyright (c) Meta Platforms, Inc. and affiliates."
    for rel in _manifest()["files"]:
        assert (VENDOR / rel).read_text(encoding="utf-8").startswith(header), rel
    licence = (VENDOR / "LICENSE.deformer").read_text(encoding="utf-8")
    assert "Attribution-NonCommercial 4.0 International" in licence
    notice = (VENDOR / "NOTICE").read_text(encoding="utf-8")
    for needed in (COMMIT, "CC BY-NC 4.0", "Meta", "2612.27220", "body_bf16"):
        assert needed in notice, needed


def test_the_vendored_code_has_no_downloader_and_runs_nothing():
    """No network, shell, eval or pickle anywhere, and exactly one checkpoint
    read: inference.load_model's, with weights_only."""
    pattern = re.compile(
        r"\b(requests|urllib|socket|subprocess|os\.system|(?<![.\w])eval\(|exec\(|pickle|wget|"
        r"torch\.hub|hf_hub|huggingface_hub|from_pretrained\(|load_state_dict_from_url|"
        r"omegaconf|torchaudio|soundfile)"
    )
    found = []
    loads = []
    for path in sorted(VENDOR.rglob("*.py")):
        for no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            if pattern.search(code):
                found.append(f"{path.relative_to(VENDOR).as_posix()}:{no}: {code.strip()}")
            if "torch.load(" in code:
                loads.append(code.strip())
    assert found == []
    assert loads == ['state = torch.load(str(checkpoint), map_location="cpu", weights_only=True)']


def test_the_parts_left_out_are_not_here():
    package = VENDOR / "src" / "deformer"
    for gone in (
        "config.py",
        "adversarial.py",
        "losses.py",
        "metrics.py",
        "evaluate.py",
        "cli.py",
        "train",
        "data",
    ):
        assert not (package / gone).exists(), gone


def test_the_registry_and_the_model_agree():
    """The registry keeps DeFormer's slots and the code's path as data, so
    it never imports the model; both must stay the vendored code's own."""
    assert stem_models.DEFORMER_CODE == deformer.INFERENCE_FILE
    assert deformer.INFERENCE_FILE.is_file()
    model = deformer.import_inference()
    from deformer.model import SLOT_NAMES

    assert tuple(SLOT_NAMES) == stem_models.DEFORMER_NATIVE
    assert model.__file__ is not None
    assert set(stem_models.NATIVE_TO_CLASSIC) <= set(SLOT_NAMES)
    assert set(stem_models.NATIVE_TO_CLASSIC.values()) == set(stem_models.SELECTABLE_STEMS)


def test_the_server_process_cannot_import_the_engine(tmp_path):
    code = textwrap.dedent(
        """
        import importlib.util, sys
        import app.api.router  # noqa: F401
        import app.core.stem_models as stem_models
        import app.pipeline.deformer  # noqa: F401
        stem_models.catalog(lead_backing_available=False)
        stem_models.model_available("deformer_m")
        # app/__init__ puts app/_vendor on sys.path, where the folder
        # "deformer" reads as an empty namespace package: the code is one
        # folder further in (src/), so none of it can be found here.
        print(importlib.util.find_spec("deformer.inference") is None
              and not any(m.startswith("deformer.") for m in sys.modules))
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
