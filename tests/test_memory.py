"""app.core.memory: the system memory DeFormer is held to. The functions are
bound here at import, before conftest's _ample_memory replaces them on the
module, so these tests run the real ones."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from app.core import memory
from app.core.memory import available_ram_mb, total_ram_mb

GIB = 1024**3


def test_this_machine_says_how_much_it_has():
    total = total_ram_mb()
    assert total is not None and total > 512
    available = available_ram_mb()
    assert available is None or 0 < available <= total


def _linux(monkeypatch, tmp_path: Path, proc_cgroup: str, files: dict[str, str]) -> None:
    """A 64 GiB Linux host with 48 GiB available, and these cgroup files."""
    monkeypatch.setattr(memory.sys, "platform", "linux")
    sizes = {"SC_PAGE_SIZE": 4096, "SC_PHYS_PAGES": 64 * GIB // 4096}
    monkeypatch.setattr(memory.os, "sysconf", sizes.__getitem__, raising=False)
    meminfo = tmp_path / "meminfo"
    meminfo.write_text(f"MemTotal: {64 * GIB // 1024} kB\nMemAvailable: {48 * GIB // 1024} kB\n")
    monkeypatch.setattr(memory, "_MEMINFO", meminfo)
    own = tmp_path / "self-cgroup"
    own.write_text(proc_cgroup)
    monkeypatch.setattr(memory, "_PROC_CGROUP", own)
    root = tmp_path / "cgroup"
    monkeypatch.setattr(memory, "_CGROUP_ROOT", root)
    for name, text in files.items():
        path = root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)


@pytest.mark.parametrize(
    ("proc_cgroup", "files"),
    [
        # A container (cgroup v2, its own namespace).
        (
            "0::/\n",
            {
                "memory.max": f"{8 * GIB}\n",
                "memory.current": f"{3 * GIB}\n",
                "memory.stat": f"anon 1\ninactive_file {GIB}\n",
            },
        ),
        # A limit on a parent of the process's own cgroup.
        (
            "0::/system.slice/stemdeck.service\n",
            {
                "system.slice/memory.max": f"{8 * GIB}\n",
                "system.slice/memory.current": f"{2 * GIB}\n",
                "system.slice/stemdeck.service/memory.max": "max\n",
            },
        ),
        # cgroup v1 in a container: the path named is the host's.
        (
            "4:memory:/docker/abc\n3:cpu:/docker/abc\n",
            {
                "memory/memory.limit_in_bytes": f"{8 * GIB}\n",
                "memory/memory.usage_in_bytes": f"{3 * GIB}\n",
                "memory/memory.stat": f"total_inactive_file {GIB}\n",
            },
        ),
    ],
)
def test_a_cgroup_limit_caps_total_and_available(monkeypatch, tmp_path, proc_cgroup, files):
    _linux(monkeypatch, tmp_path, proc_cgroup, files)
    assert total_ram_mb() == 8 * 1024
    assert available_ram_mb() == 6 * 1024


def test_no_limit_leaves_the_hosts_memory(monkeypatch, tmp_path):
    _linux(monkeypatch, tmp_path, "0::/\n", {"memory.max": "max\n"})
    assert (total_ram_mb(), available_ram_mb()) == (64 * 1024, 48 * 1024)


def test_a_system_that_cannot_say_answers_none(monkeypatch):
    monkeypatch.setattr(memory.sys, "platform", "darwin")

    def fail(name):
        raise ValueError(name)

    monkeypatch.setattr(memory.os, "sysconf", fail, raising=False)
    assert total_ram_mb() is None
    assert available_ram_mb() is None


def test_this_processs_own_memory_is_read():
    """Windows and Linux say; elsewhere None."""
    held = memory.process_memory_mb()
    if sys.platform == "win32" or sys.platform.startswith("linux"):
        assert held is not None and 0 < held < 1_000_000
    else:
        assert held is None
