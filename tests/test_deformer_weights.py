"""The gate for the folder of DeFormer weights a person brings
(app/core/deformer_weights.py), and the settings that keep it.

The real files are 610 MB and 184 MB, so every test pins a few bytes of its
own instead (fake_pins): the same rules, the same codes. Every folder is a
tmp_path; nothing here touches a real library or downloads anything.
"""

from __future__ import annotations

import dataclasses
import hashlib
import os
from pathlib import Path

import pytest

from app.core import deformer_weights, stem_models
from app.core import settings as _settings
from app.core.deformer_weights import WeightsError, check

M_BYTES = b"deformer m weights " * 10
S_BYTES = b"deformer s weights " * 5


def install_fake_pins(monkeypatch) -> dict[str, bytes]:
    """Pin both DeFormers to a few known bytes, for the gate, the settings
    and the registry alike (they all read stem_models.MODELS). Returns
    {model id: the bytes its file must hold}. Other test files wrap this in
    their own fixture."""
    contents = {"deformer_m": M_BYTES, "deformer_s": S_BYTES}
    for model_id, data in contents.items():
        model = stem_models.MODELS[model_id]
        pin = dataclasses.replace(
            model.brought, sha256=hashlib.sha256(data).hexdigest(), size=len(data)
        )
        monkeypatch.setitem(stem_models.MODELS, model_id, dataclasses.replace(model, brought=pin))
    deformer_weights.forget_hashes()
    monkeypatch.setattr(deformer_weights, "_hashed", {})
    return contents


@pytest.fixture
def fake_pins(monkeypatch):
    return install_fake_pins(monkeypatch)


def write_weights(folder: Path, *, m: bytes | None = M_BYTES, s: bytes | None = None) -> Path:
    """A folder holding the files given (None leaves one out)."""
    folder.mkdir(parents=True, exist_ok=True)
    if m is not None:
        (folder / "deformer_m.pt").write_bytes(m)
    if s is not None:
        (folder / "deformer_s.pt").write_bytes(s)
    return folder


def _code(value, root=None) -> str:
    with pytest.raises(WeightsError) as err:
        check(value, root=root)
    return err.value.code


# ── the pins ──


def test_the_real_pins_are_the_published_files():
    """Read from the Hugging Face tree API on 2026-12-18 (sizes and LFS oids)."""
    m = stem_models.MODELS["deformer_m"].brought
    s = stem_models.MODELS["deformer_s"].brought
    assert (m.name, m.size, m.sha256) == (
        "deformer_m.pt",
        610_106_807,
        "71e7349625f591af13ecfb2a6dee3411f80609be7066bb278826ef0952d6f7ae",
    )
    assert (s.name, s.size, s.sha256) == (
        "deformer_s.pt",
        184_163_829,
        "b29e871046261030f0d8a589d7d5f6db57b5779897cd9c0c4ede0c9f18dd2718",
    )
    for pin in (m, s):
        assert pin.url == (
            "https://huggingface.co/facebook/DeFormer/resolve/"
            f"{stem_models.DEFORMER_REVISION}/{pin.name}"
        )


# ── the gate ──


def test_a_folder_with_the_published_files_is_accepted(tmp_path, fake_pins):
    folder = write_weights(tmp_path / "w", s=S_BYTES)
    weights = check(str(folder), root=None)
    assert weights.folder == folder.resolve()
    assert set(weights.files) == {"deformer_m", "deformer_s"}
    st = os.stat(folder / "deformer_m.pt")
    checked = weights.files["deformer_m"]
    assert (checked.size, checked.mtime_ns) == (st.st_size, st.st_mtime_ns)


def test_one_of_the_two_files_is_enough(tmp_path, fake_pins):
    folder = write_weights(tmp_path / "w", m=None, s=S_BYTES)
    assert set(check(str(folder), root=None).files) == {"deformer_s"}


@pytest.mark.parametrize(
    "value",
    [None, 3, "", "   ", "relative/folder", "x" * 1025, "C:/a\0b"],
)
def test_a_value_that_is_not_an_absolute_local_path_is_not_a_folder(value, fake_pins):
    assert _code(value) == "not_a_folder"


@pytest.mark.parametrize(
    "value", ["\\\\server\\share\\w", "//server/share/w", "\\\\?\\UNC\\server\\share\\w"]
)
def test_a_network_path_is_refused_before_it_is_opened(value, fake_pins):
    assert _code(value) == "network"


def test_a_folder_that_does_not_exist_is_not_a_folder(tmp_path, fake_pins):
    assert _code(str(tmp_path / "missing")) == "not_a_folder"
    (tmp_path / "file").write_bytes(b"x")
    assert _code(str(tmp_path / "file")) == "not_a_folder"


def test_a_folder_without_either_file_is_missing_files(tmp_path, fake_pins):
    folder = tmp_path / "w"
    folder.mkdir()
    (folder / "deformer_paper.pt").write_bytes(M_BYTES)
    (folder / "model.pt").write_bytes(M_BYTES)
    assert _code(str(folder)) == "missing_files"


def test_a_file_of_the_wrong_size_is_unknown_weights(tmp_path, fake_pins):
    folder = write_weights(tmp_path / "w", m=M_BYTES + b"!")
    assert _code(str(folder)) == "unknown_weights"


def test_a_file_of_the_right_size_and_another_hash_is_unknown_weights(tmp_path, fake_pins):
    tampered = bytes([M_BYTES[0] ^ 1]) + M_BYTES[1:]
    folder = write_weights(tmp_path / "w", m=tampered)
    assert _code(str(folder)) == "unknown_weights"


def test_one_bad_file_refuses_the_whole_folder(tmp_path, fake_pins):
    """So the person learns which file is wrong, rather than one size quietly
    missing from the choices."""
    folder = write_weights(tmp_path / "w", m=M_BYTES, s=b"x" * len(S_BYTES))
    assert _code(str(folder)) == "unknown_weights"


def test_a_folder_under_the_weights_name_is_unknown_weights(tmp_path, fake_pins):
    folder = tmp_path / "w"
    (folder / "deformer_m.pt").mkdir(parents=True)
    assert _code(str(folder)) == "unknown_weights"


def test_from_another_device_only_inside_the_models_folder(tmp_path, fake_pins):
    root = tmp_path / "models"
    inside = write_weights(root / "deformer")
    outside = write_weights(tmp_path / "elsewhere")
    assert set(check(str(inside), root=root).files) == {"deformer_m"}
    assert _code(str(outside), root=root) == "outside"
    # By name and once resolved: a ".." that climbs out is refused too.
    assert _code(str(root / ".." / "elsewhere"), root=root) == "outside"


def test_a_link_that_leads_outside_the_models_folder_is_refused(tmp_path, fake_pins):
    root = tmp_path / "models"
    folder = root / "deformer"
    folder.mkdir(parents=True)
    target = write_weights(tmp_path / "elsewhere") / "deformer_m.pt"
    try:
        os.symlink(target, folder / "deformer_m.pt")
    except (OSError, NotImplementedError):
        pytest.skip("this system does not let the test make a symbolic link")
    assert _code(str(folder), root=root) == "outside"
    # From the computer itself any local folder is allowed, links followed.
    assert set(check(str(folder), root=None).files) == {"deformer_m"}


def test_a_file_is_hashed_once_while_its_size_and_age_stay(tmp_path, fake_pins, monkeypatch):
    folder = write_weights(tmp_path / "w")
    hashed = []
    real = deformer_weights._sha256
    monkeypatch.setattr(deformer_weights, "_sha256", lambda p: hashed.append(p) or real(p))
    check(str(folder), root=None)
    check(str(folder), root=None)
    assert len(hashed) == 1
    # A new modification time is a file to hash again.
    st = os.stat(folder / "deformer_m.pt")
    os.utime(folder / "deformer_m.pt", ns=(st.st_atime_ns, st.st_mtime_ns + 10**9))
    check(str(folder), root=None)
    assert len(hashed) == 2


def test_a_refusal_never_names_the_path(tmp_path, fake_pins):
    folder = tmp_path / "secret-name"
    folder.mkdir()
    with pytest.raises(WeightsError) as err:
        check(str(folder), root=None)
    assert "secret-name" not in str(err.value)


# ── the settings that keep it ──


def test_the_folder_and_its_checked_files_are_kept_together(tmp_path, fake_pins):
    folder = write_weights(tmp_path / "w", s=S_BYTES)
    _settings.set_deformer_dir(str(folder), root=None)
    assert _settings.get_deformer_dir() == str(folder.resolve())
    assert _settings.get_deformer_file("deformer_m") == folder.resolve() / "deformer_m.pt"
    assert _settings.get_deformer_file("deformer_s") == folder.resolve() / "deformer_s.pt"
    _settings.set_deformer_dir(None, root=None)
    assert _settings.get_deformer_dir() is None
    assert _settings.get_deformer_file("deformer_m") is None


def test_a_refused_folder_changes_nothing(tmp_path, fake_pins):
    good = write_weights(tmp_path / "good")
    _settings.set_deformer_dir(str(good), root=None)
    bad = write_weights(tmp_path / "bad", m=b"nope")
    with pytest.raises(WeightsError):
        _settings.set_deformer_dir(str(bad), root=None)
    assert _settings.get_deformer_dir() == str(good.resolve())
    assert _settings.get_deformer_file("deformer_m") is not None


def test_a_file_changed_after_its_check_is_no_longer_ready(tmp_path, fake_pins):
    folder = write_weights(tmp_path / "w")
    _settings.set_deformer_dir(str(folder), root=None)
    path = folder / "deformer_m.pt"
    st = os.stat(path)
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 10**9))
    assert _settings.get_deformer_file("deformer_m") is None
    os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns))
    assert _settings.get_deformer_file("deformer_m") is not None
    path.unlink()
    assert _settings.get_deformer_file("deformer_m") is None


def test_a_file_record_edited_by_hand_is_not_trusted(tmp_path, fake_pins):
    folder = write_weights(tmp_path / "w")
    _settings.set_deformer_dir(str(folder), root=None)
    state = _settings._ensure()
    for bad in (None, "x", {"size": True, "mtime_ns": 1}, {"size": "1", "mtime_ns": 1}):
        state["deformer_files"] = {"deformer_m": bad}
        assert _settings.get_deformer_file("deformer_m") is None, bad


def test_only_a_stored_true_accepts_the_terms(fake_pins):
    assert _settings.get_deformer_terms() is False
    for value in ("true", 1, None, [True]):
        _settings._ensure()["deformer_terms"] = value
        assert _settings.get_deformer_terms() is False, value
    assert _settings.set_deformer_terms(True) is True
    assert _settings.get_deformer_terms() is True
    assert _settings.set_deformer_terms(False) is False
    assert _settings.get_deformer_terms() is False


def test_moving_the_models_folder_moves_the_weights_folder_and_its_records(tmp_path, fake_pins):
    """The move copies the files (new modification times) and checks each
    copy byte for byte, so the records follow the copies."""
    old = tmp_path / "old"
    new = tmp_path / "new"
    folder = write_weights(old / "deformer", s=S_BYTES)
    _settings.set_deformer_dir(str(folder), root=None)
    copy = write_weights(new / "deformer", s=S_BYTES)
    st = os.stat(copy / "deformer_m.pt")
    os.utime(copy / "deformer_m.pt", ns=(st.st_atime_ns, st.st_mtime_ns + 5 * 10**9))
    assert _settings.set_models_dir(new, moved_from=old)
    assert _settings.get_deformer_dir() == str(new.resolve() / "deformer")
    assert _settings.get_deformer_file("deformer_m") == new.resolve() / "deformer" / "deformer_m.pt"
    assert _settings.get_deformer_file("deformer_s") is not None


def test_a_weights_folder_outside_the_moved_folder_stays(tmp_path, fake_pins):
    folder = write_weights(tmp_path / "mine")
    _settings.set_deformer_dir(str(folder), root=None)
    (tmp_path / "new").mkdir()
    assert _settings.set_models_dir(tmp_path / "new", moved_from=tmp_path / "old")
    assert _settings.get_deformer_dir() == str(folder.resolve())
    assert _settings.get_deformer_file("deformer_m") is not None
