"""Whether Lead + Backing can be made on this install (#832).

A failed setup warmup used to reach setup.log and nowhere else. It is now
remembered, and /api/health says so before anyone picks Lead + Backing.
"""

from __future__ import annotations

import json
import platform
import sys

import pytest
from fastapi.testclient import TestClient

from app.core import mac_hardware
from app.core.vocal_split_outcome import (
    DEPENDENCY_MISSING,
    MODEL_UNAVAILABLE,
    OUT_OF_MEMORY,
    ROSETTA,
    UNSUPPORTED_PLATFORM,
    WORKER_FAILED,
    message_for,
)
from app.pipeline import vocal_split_status as vss


class InvalidProtobuf(Exception):
    """The type onnxruntime raises for a model file it cannot parse."""


@pytest.mark.parametrize(
    ("phase", "exc", "code"),
    [
        ("import", ImportError("No module named 'torchvision'"), DEPENDENCY_MISSING),
        ("import", RuntimeError("anything at all"), DEPENDENCY_MISSING),
        ("load", OSError("libcudart.so.12: cannot open shared object file"), DEPENDENCY_MISSING),
        ("load", RuntimeError("operator torchvision::nms does not exist"), DEPENDENCY_MISSING),
        (
            "load",
            RuntimeError("Failed to download file from x, response code: 404"),
            MODEL_UNAVAILABLE,
        ),
        ("load", ValueError("Unsupported Model File: parameters for MD5 hash"), MODEL_UNAVAILABLE),
        # A damaged model file that survived load_or_heal names the library
        # that read it. That is the model, not a missing dependency.
        (
            "load",
            InvalidProtobuf(
                "[ONNXRuntimeError] : 7 : INVALID_PROTOBUF : Load model from "
                "UVR_MDXNET_KARA_2.onnx failed:Protobuf parsing failed."
            ),
            MODEL_UNAVAILABLE,
        ),
        ("separate", MemoryError(), OUT_OF_MEMORY),
        ("separate", RuntimeError("MPS backend out of memory"), OUT_OF_MEMORY),
        ("separate", ValueError("bad shape"), WORKER_FAILED),
        ("separate", ConnectionError("Max retries exceeded"), MODEL_UNAVAILABLE),
    ],
)
def test_failure_code(phase, exc, code):
    assert vss.failure_code(phase, exc) == code


def test_failure_code_from_text_alone():
    assert vss.failure_code("unknown", text="") == WORKER_FAILED
    assert vss.failure_code("unknown", text="No module named 'onnx2torch'") == DEPENDENCY_MISSING
    assert vss.failure_code("unknown", text="CUDA out of memory") == OUT_OF_MEMORY


def _mac(monkeypatch, machine: str, sysctl: dict[str, bool | None] | None = None) -> list[str]:
    """Pretend to be a Mac whose Python reports ``machine``, and whose kernel
    answers ``sysctl`` (key -> flag, a missing key is None). Returns the keys
    read, in order."""
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(platform, "machine", lambda: machine)
    answers = sysctl or {}
    asked: list[str] = []

    def flag(name: str) -> bool | None:
        asked.append(name)
        return answers.get(name)

    monkeypatch.setattr(mac_hardware, "_sysctl_flag", flag)
    return asked


# The kernel of an Intel Mac on macOS 11 or later: the process is not
# translated, and hw.optional.arm64 does not exist.
INTEL_KERNEL = {mac_hardware.SYSCTL_PROC_TRANSLATED: False}
# An Apple Silicon Mac running the Intel build through Rosetta.
ROSETTA_KERNEL = {mac_hardware.SYSCTL_PROC_TRANSLATED: True, mac_hardware.SYSCTL_HW_ARM64: True}


@pytest.fixture
def intel_mac(monkeypatch):
    """audio-separator is not installed on macOS x86_64 (pyproject.toml markers)."""
    _mac(monkeypatch, "x86_64", INTEL_KERNEL)


def test_an_intel_mac_is_told_it_cannot_have_the_split_not_to_update(intel_mac):
    """No update brings the split to this build, so "Update StemDeck" is wrong."""
    code = vss.failure_code("import", ImportError("No module named 'audio_separator'"))
    assert code == "unsupported_platform"
    assert message_for(code) not in (message_for(DEPENDENCY_MISSING), message_for(WORKER_FAILED))


def test_an_intel_mac_reads_as_unavailable_before_any_split(intel_mac):
    """Nothing recorded yet, as after an upgrade with no setup warmup."""
    assert vss.capability() == {"available": False, "reason": "unsupported_platform"}


def test_an_apple_silicon_mac_is_not_ruled_out(monkeypatch):
    asked = _mac(monkeypatch, "arm64", ROSETTA_KERNEL)
    assert vss.capability() == {"available": True, "reason": None}
    assert vss.failure_code("import", ImportError("x")) == DEPENDENCY_MISSING
    # The native build never needs to ask the kernel.
    assert asked == []


# ── The Intel build on an Apple Silicon Mac (Rosetta) ──


def test_the_intel_build_under_rosetta_is_told_to_download_the_arm64_build(monkeypatch):
    """Python reports x86_64 under Rosetta, so the Mac used to be called Intel."""
    _mac(monkeypatch, "x86_64", ROSETTA_KERNEL)
    assert vss.capability() == {"available": False, "reason": ROSETTA}
    assert vss.failure_code("import", ImportError("No module named 'audio_separator'")) == ROSETTA
    text = message_for(ROSETTA)
    assert "StemDeck-macOS-arm64.dmg" in text
    assert "Intel processor" not in text
    # Not the "update StemDeck" path: no update brings the split to this build.
    assert text not in (message_for(DEPENDENCY_MISSING), message_for(UNSUPPORTED_PLATFORM))


@pytest.mark.parametrize(
    "kernel",
    [
        {mac_hardware.SYSCTL_PROC_TRANSLATED: True},
        {mac_hardware.SYSCTL_HW_ARM64: True},
        {mac_hardware.SYSCTL_PROC_TRANSLATED: False, mac_hardware.SYSCTL_HW_ARM64: True},
    ],
    ids=["translated-only", "hw-arm64-only", "hw-arm64-not-translated"],
)
def test_either_key_saying_apple_silicon_is_enough(monkeypatch, kernel):
    """The same rule as the desktop shell's machine_arch (main.rs)."""
    _mac(monkeypatch, "x86_64", kernel)
    assert vss.capability()["reason"] == ROSETTA


@pytest.mark.parametrize(
    "kernel",
    [{}, {mac_hardware.SYSCTL_PROC_TRANSLATED: None, mac_hardware.SYSCTL_HW_ARM64: None}],
    ids=["no-keys", "reads-failed"],
)
def test_a_kernel_that_does_not_answer_reads_as_a_real_intel_mac(monkeypatch, kernel):
    """Fail safe: an Intel Mac keeps the message it always had."""
    _mac(monkeypatch, "x86_64", kernel)
    assert vss.capability() == {"available": False, "reason": UNSUPPORTED_PLATFORM}


def test_a_real_intel_mac_keeps_its_message(intel_mac):
    assert vss.capability()["reason"] == UNSUPPORTED_PLATFORM
    assert message_for(UNSUPPORTED_PLATFORM) == (
        "Lead + Backing is not available on Macs with an Intel processor."
    )


@pytest.mark.parametrize("os_name", ["win32", "linux"])
def test_other_systems_never_ask_the_kernel(monkeypatch, os_name):
    asked = _mac(monkeypatch, "x86_64", ROSETTA_KERNEL)
    monkeypatch.setattr(sys, "platform", os_name)
    assert vss.capability() == {"available": True, "reason": None}
    assert vss.failure_code("import", ImportError("x")) == DEPENDENCY_MISSING
    assert asked == []


def test_the_hardware_is_read_once_per_process(monkeypatch):
    """/api/health polls the capability; the kernel is asked once."""
    asked = _mac(monkeypatch, "x86_64", INTEL_KERNEL)
    for _ in range(5):
        vss.capability()
    assert asked == [mac_hardware.SYSCTL_PROC_TRANSLATED, mac_hardware.SYSCTL_HW_ARM64]


def test_a_platform_code_is_not_recorded():
    """Only a dependency or the model says something the record keeps."""
    vss.record(False, ROSETTA, source="split")
    vss.record(False, UNSUPPORTED_PLATFORM, source="split")
    assert not vss._status_path.exists()


class _FakeLibc:
    """libc with a sysctlbyname that answers from a table: 0 and the value,
    or -1 (ENOENT) for a key it does not have."""

    def __init__(self, table: dict[bytes, int]):
        def sysctlbyname(name, value, size, new, new_size):
            if name not in table:
                return -1
            value._obj.value = table[name]
            return 0

        self.sysctlbyname = sysctlbyname


def test_sysctl_flag_reads_the_kernel(monkeypatch):
    import ctypes

    libc = _FakeLibc({b"sysctl.proc_translated": 1, b"hw.optional.arm64": 0})
    monkeypatch.setattr(ctypes, "CDLL", lambda *a, **k: libc)
    assert mac_hardware._sysctl_flag("sysctl.proc_translated") is True
    assert mac_hardware._sysctl_flag("hw.optional.arm64") is False
    assert mac_hardware._sysctl_flag("no.such.key") is None


def test_sysctl_flag_is_none_when_libc_does_not_load(monkeypatch):
    import ctypes

    def refuse(*_a, **_k):
        raise OSError("dlopen(/usr/lib/libc.dylib, 0x0006): image not found")

    monkeypatch.setattr(ctypes, "CDLL", refuse)
    assert mac_hardware._sysctl_flag("sysctl.proc_translated") is None


def test_nothing_recorded_reads_as_available():
    assert vss.capability() == {"available": True, "reason": None}


def test_a_missing_dependency_makes_it_unavailable_and_a_success_clears_it():
    vss.record(False, DEPENDENCY_MISSING, source="warmup")
    assert vss.capability() == {"available": False, "reason": DEPENDENCY_MISSING}

    vss.record(True, source="split")
    assert vss.capability() == {"available": True, "reason": None}


def test_the_record_survives_a_restart():
    vss.record(False, DEPENDENCY_MISSING, source="warmup")
    vss.reset_state()  # a new process reads the file
    assert vss.capability()["available"] is False


def test_a_model_that_did_not_download_does_not_switch_it_off():
    """The next attempt can still download it."""
    vss.record(False, MODEL_UNAVAILABLE, source="warmup")
    assert vss.capability()["available"] is True


@pytest.mark.parametrize("code", [OUT_OF_MEMORY, WORKER_FAILED, "timeout", "cancelled"])
def test_a_failure_of_one_run_leaves_the_record_alone(code):
    vss.record(False, DEPENDENCY_MISSING, source="warmup")
    vss.record(False, code, source="split")
    assert vss.capability()["reason"] == DEPENDENCY_MISSING


def test_a_record_from_other_packages_is_ignored(monkeypatch):
    """The startup repair (#778) swaps torchvision for the right build: the
    failure it fixed must not keep Lead + Backing switched off."""
    vss.record(False, DEPENDENCY_MISSING, source="warmup")
    data = json.loads(vss._status_path.read_text(encoding="utf-8"))
    data["packages"]["torchvision"] = "0.21.0+cu124"
    vss._status_path.write_text(json.dumps(data), encoding="utf-8")
    vss.reset_state()

    assert vss.capability() == {"available": True, "reason": None}


def test_an_unreadable_record_reads_as_available():
    vss._status_path.write_text("{not json", encoding="utf-8")
    assert vss.capability()["available"] is True


def test_health_reports_the_capability():
    from app.main import app

    with TestClient(app) as client:
        assert client.get("/api/health").json()["vocal_split"] == {
            "available": True,
            "reason": None,
        }
        vss.record(False, DEPENDENCY_MISSING, source="warmup")
        body = client.get("/api/health").json()
    assert body["vocal_split"] == {"available": False, "reason": DEPENDENCY_MISSING}
    # Booleans and a code: no package names, versions or paths.
    assert set(body["vocal_split"]) == {"available", "reason"}


def test_a_failed_warmup_is_remembered(monkeypatch, capsys):
    from app.pipeline import warmup

    def broken():
        raise ImportError("No module named 'torchvision'")

    monkeypatch.setattr(warmup, "_STEPS", (("vocal_split", broken),))
    # The space check reads this machine's disk and model folders; not here.
    monkeypatch.setattr(warmup, "_bytes_needed", lambda: 0)
    assert warmup.main() == 0

    assert "WARMUP_FAILED vocal_split" in capsys.readouterr().out
    vss.reset_state()
    assert vss.capability() == {"available": False, "reason": DEPENDENCY_MISSING}


def test_a_good_warmup_clears_an_old_failure(monkeypatch):
    from app.pipeline import warmup

    vss.record(False, DEPENDENCY_MISSING, source="warmup")
    monkeypatch.setattr(warmup, "_STEPS", (("vocal_split", lambda: None),))
    # The space check reads this machine's disk and model folders; not here.
    monkeypatch.setattr(warmup, "_bytes_needed", lambda: 0)
    warmup.main()

    vss.reset_state()
    assert vss.capability()["available"] is True
