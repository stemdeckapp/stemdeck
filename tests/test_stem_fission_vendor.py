"""The vendored Stem Fission code in app/_vendor/stem_fission (its NOTICE says how).

Files of github.com/facebookresearch/stem-fission at a pinned commit, checked
here file by file against manifest.json and against their git blob ids at
that commit; one rewritten from upstream, one written for StemDeck. An edit
to vendored code, a line-ending rewrite by git or a partial refresh fails the
suite. The package must import without torchcodec, and the code stays out of
the server process: only the separation worker imports it. No network, no
weights: the forward check runs tiny models with random weights.
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
import textwrap
from pathlib import Path

from tests.test_midi_vendor import _isolated_env, _sha256

VENDOR = Path(__file__).resolve().parent.parent / "app" / "_vendor" / "stem_fission"
SRC = VENDOR / "src"
CODE_COMMIT = "5f4ab8b5a12427bba01634497e80f1692f2d6693"
WEIGHTS_REVISION = "42d524af9997186360cc6a5dcc227c6100ac178a"
REWRITTEN = {"src/stem_fission/models.py"}


def _manifest() -> dict:
    return json.loads((VENDOR / "manifest.json").read_text(encoding="utf-8"))


def _git_blob(data: bytes) -> str:
    """git's id of a file's bytes, as the commit's tree lists it."""
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()  # noqa: S324


def _run(code: str, tmp_path: Path) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-c", textwrap.dedent(code)],
        capture_output=True,
        text=True,
        timeout=180,
        env=_isolated_env(tmp_path),
    )


def test_the_manifest_records_the_pins_and_the_licences():
    manifest = _manifest()
    assert manifest["source"]["commit"] == CODE_COMMIT
    assert manifest["source"]["licence"] == "MIT"
    assert manifest["weights"]["revision"] == WEIGHTS_REVISION
    assert manifest["weights"]["repo"] == "https://huggingface.co/facebook/stem-fission"
    assert manifest["weights"]["licence"] == "MIT"
    assert manifest["weights"]["bundled"] is False
    assert manifest["patched"] == []
    assert set(manifest["rewritten"]) == REWRITTEN
    notice = (VENDOR / "NOTICE").read_text(encoding="utf-8")
    for needed in (CODE_COMMIT, WEIGHTS_REVISION, "MIT", "Meta", "2612.27694", "PupuM2D"):
        assert needed in notice, needed
    listed = sorted(
        (rel, entry["sha256"])
        for group in (manifest["files"], manifest["own"], manifest["licences"])
        for rel, entry in group.items()
    )
    ident = hashlib.sha256("".join(f"{rel}:{sha}\n" for rel, sha in listed).encode())
    assert manifest["id"] == ident.hexdigest()[:16]


def test_both_licences_travel_with_the_code():
    licences = _manifest()["licences"]
    assert set(licences) == {"LICENSE.stem_fission", "LICENSE.PupuM2D"}
    for rel in licences:
        text = (VENDOR / rel).read_text(encoding="utf-8")
        assert text.startswith("MIT License"), rel
        assert "Permission is hereby granted, free of charge" in text, rel
    assert "Meta Platforms" in (VENDOR / "LICENSE.stem_fission").read_text(encoding="utf-8")
    assert "PupuM2D" in (VENDOR / "LICENSE.PupuM2D").read_text(encoding="utf-8")
    header = "# Copyright (c) Meta Platforms, Inc. and affiliates."
    for rel in _manifest()["files"]:
        assert (VENDOR / rel).read_text(encoding="utf-8").startswith(header), rel


def test_every_file_matches_the_manifest():
    """Each file is the one the manifest names; each file taken unchanged is,
    byte for byte, the commit's (its git blob id); nothing else is here."""
    manifest = _manifest()
    listed = {VENDOR / "manifest.json"}
    for rel, entry in manifest["files"].items():
        path = VENDOR / rel
        listed.add(path)
        data = path.read_bytes()
        assert hashlib.sha256(data).hexdigest() == entry["sha256"], f"{rel} was changed"
        assert "src/" + entry["upstream"] == rel
        if rel in REWRITTEN:
            assert entry["sha256"] != entry["upstream_sha256"], rel
        else:
            assert entry["sha256"] == entry["upstream_sha256"], f"{rel} differs from the commit"
            assert _git_blob(data) == entry["git_blob"], rel
    for group in (manifest["own"], manifest["licences"]):
        for rel, entry in group.items():
            path = VENDOR / rel
            listed.add(path)
            assert _sha256(path) == entry["sha256"], f"{rel} was changed"
    for rel, entry in manifest["licences"].items():
        assert _git_blob((VENDOR / rel).read_bytes()) == entry["git_blob"], rel
    present = {p for p in VENDOR.rglob("*") if p.is_file() and "__pycache__" not in p.parts}
    assert present - listed == set(), "files that are not in the manifest"


def test_the_vendored_code_has_no_downloader_and_never_needs_torchcodec():
    """No network, shell, eval, pickle or torchcodec anywhere, and exactly one
    checkpoint read: models.load_pretrained's, with weights_only."""
    pattern = re.compile(
        r"\b(requests|urllib|socket|subprocess|os\.system|(?<![.\w])eval\(|exec\(|pickle|wget|"
        r"torch\.hub|hf_hub|huggingface_hub|from_pretrained\(\s*[\"']http|"
        r"load_state_dict_from_url|torchcodec|soundfile)"
    )
    found = []
    loads = []
    for path in sorted(SRC.rglob("*.py")):
        for no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            code = line.split("#", 1)[0]
            if pattern.search(code):
                found.append(f"{path.relative_to(VENDOR).as_posix()}:{no}: {code.strip()}")
            if "torch.load(" in code:
                loads.append(code.strip())
    assert found == []
    assert loads == ['state = torch.load(str(checkpoint), map_location="cpu", weights_only=True)']


def test_the_parts_left_out_are_not_here():
    package = SRC / "stem_fission"
    for gone in ("audio.py", "cli.py", "tests", "assets"):
        assert not (package / gone).exists(), gone


def test_the_package_imports_without_torchcodec(tmp_path):
    """torchcodec is blocked outright (a None entry makes any import of it fail)."""
    code = f"""
        import sys
        sys.modules["torchcodec"] = None
        sys.path.insert(0, {str(SRC)!r})
        import stem_fission
        import stem_fission.models as models
        import stem_fission.pipeline as pipeline
        assert set(models.MODELS) == {{"v1-Large", "v1-Small", "dereverb-v1-Large"}}
        assert set(pipeline.QUALITY) == {{"medium", "high", "highest"}}
        print("ok")
    """
    out = _run(code, tmp_path)
    assert out.stdout.strip().splitlines()[-1:] == ["ok"], out.stderr[-2000:]


def test_the_model_table_names_the_pinned_weight_files(tmp_path):
    code = f"""
        import sys
        sys.path.insert(0, {str(SRC)!r})
        from stem_fission.models import MODELS
        for name in ("v1-Small", "v1-Large"):
            spec = MODELS[name]
            print(name, spec.stems, spec.encoder_weights, *spec.separator_weights.values())
    """
    out = _run(code, tmp_path)
    lines = out.stdout.strip().splitlines()
    assert lines[0].startswith("v1-Small ('vocals', 'drums', 'bass', 'other')")
    assert "stem-fission-v1-Small-encoder-da2aaa09.pt" in lines[0]
    assert "stem-fission-v1-Small-separator-967e9642.pt" in lines[0]
    for part in ("encoder-8045edcd", "vocals-9b7b98a7", "drums-d6cba0a7", "bass-ebeedc44"):
        assert part in lines[1], part


def test_load_pretrained_reads_a_local_file_only(tmp_path):
    code = f"""
        import sys
        sys.path.insert(0, {str(SRC)!r})
        import torch
        from stem_fission.encoder import AudioEncoder, EncoderConfig
        from stem_fission.models import load_pretrained
        config = EncoderConfig(dim=128, depth=1, heads=8)
        reference = AudioEncoder(config)
        torch.save(reference.state_dict(), {str(tmp_path / "enc.pt")!r})
        model = load_pretrained(
            AudioEncoder, config, "enc.pt", device=torch.device("cpu"),
            dtype=torch.float32, weights_dir={str(tmp_path)!r},
        )
        assert not any(p.requires_grad for p in model.parameters())
        for name, tensor in reference.state_dict().items():
            assert torch.equal(model.state_dict()[name], tensor), name
        try:
            load_pretrained(AudioEncoder, config, "enc.pt", device=torch.device("cpu"),
                            dtype=torch.float32)
        except ValueError:
            print("ok")
    """
    out = _run(code, tmp_path)
    assert out.stdout.strip().splitlines()[-1:] == ["ok"], out.stderr[-2000:]


def test_tiny_random_models_give_the_documented_shapes(tmp_path):
    """Encoder -> separator on one second of random stereo, random weights."""
    code = f"""
        import sys
        sys.path.insert(0, {str(SRC)!r})
        import torch
        from stem_fission.encoder import AudioEncoder, EncoderConfig
        from stem_fission.separator import Separator, SeparatorConfig
        torch.manual_seed(0)
        encoder = AudioEncoder(EncoderConfig(dim=128, depth=2, heads=8)).eval()
        separator = Separator(SeparatorConfig(
            stems=4, dim=64, heads=2, bands=16, spectral_dim=32, spectral_heads=2,
            feature_layers=3, strides=(1, 2, 4, 8, 8, 4, 2, 1), conv_kernel=9,
        )).eval()
        audio = torch.randn(1, 2, 44100)
        with torch.inference_mode():
            features = encoder(audio)
            stems = separator(audio, features, 1)
        print(tuple(features.shape), tuple(stems.shape), bool(torch.isfinite(stems).all()))
    """
    out = _run(code, tmp_path)
    assert out.stdout.strip().splitlines()[-1] == "(1, 100, 3, 1024) (1, 4, 2, 44100) True", (
        out.stderr[-2000:]
    )


def test_the_server_process_cannot_import_the_engine(tmp_path):
    code = """
        import importlib.util, sys
        import app.api.router  # noqa: F401
        # app/__init__ puts app/_vendor on sys.path, where the folder
        # "stem_fission" reads as an empty namespace package: the code is one
        # folder further in (src/), so none of it can be found here.
        print(importlib.util.find_spec("stem_fission.pipeline") is None
              and not any(m.startswith("stem_fission.") for m in sys.modules))
    """
    out = _run(code, tmp_path)
    assert out.stdout.strip().splitlines()[-1] == "True", out.stderr[-2000:]
