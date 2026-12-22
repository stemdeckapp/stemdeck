"""How much system memory this computer has, in MiB, with no extra package.

Windows asks GlobalMemoryStatusEx. Elsewhere sysconf gives the total and
/proc/meminfo the available amount (Linux; macOS has no such figure here). On
Linux a cgroup limit (a Docker container's --memory, a systemd MemoryMax) caps
both, since the kernel kills what goes past it however much the host has.

Every function answers None for what it cannot find out, never raises. What
None means is the caller's: DeFormer takes an unknown total as not enough
(stem_models.fits).
"""

from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path

_MIB = 1024 * 1024
_CGROUP_ROOT = Path("/sys/fs/cgroup")
_PROC_CGROUP = Path("/proc/self/cgroup")
_MEMINFO = Path("/proc/meminfo")


class _MemoryStatus(ctypes.Structure):
    """Win32 MEMORYSTATUSEX."""

    _fields_ = [
        ("dwLength", ctypes.c_uint32),
        ("dwMemoryLoad", ctypes.c_uint32),
        ("ullTotalPhys", ctypes.c_uint64),
        ("ullAvailPhys", ctypes.c_uint64),
        ("ullTotalPageFile", ctypes.c_uint64),
        ("ullAvailPageFile", ctypes.c_uint64),
        ("ullTotalVirtual", ctypes.c_uint64),
        ("ullAvailVirtual", ctypes.c_uint64),
        ("ullAvailExtendedVirtual", ctypes.c_uint64),
    ]


def _windows_status() -> tuple[int, int] | None:
    """(total, available) physical memory in bytes."""
    status = _MemoryStatus()
    status.dwLength = ctypes.sizeof(_MemoryStatus)
    try:
        if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(status)):
            return None
    except (AttributeError, OSError):
        return None
    return int(status.ullTotalPhys), int(status.ullAvailPhys)


def _read_int(path: Path) -> int | None:
    """The number a cgroup file holds, or None: no file, or "max"."""
    try:
        return int(path.read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        return None


def _inactive_file(folder: Path, key: str) -> int:
    """The page cache a cgroup counts as used but gives back under pressure."""
    try:
        for line in (folder / "memory.stat").read_text(encoding="ascii").splitlines():
            name, _, value = line.partition(" ")
            if name == key:
                return int(value)
    except (OSError, ValueError):
        pass  # no memory.stat or a non-numeric value: report no reclaimable cache
    return 0


def _cgroup_folders() -> list[tuple[Path, str, str, str]]:
    """(folder, limit file, usage file, cache key) for this process's memory
    cgroup and every one above it, cgroup v2 and v1: a limit on any of them
    holds."""
    try:
        lines = _PROC_CGROUP.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    out: list[tuple[Path, str, str, str]] = []
    for line in lines:
        hierarchy, _, rest = line.partition(":")
        controllers, _, path = rest.partition(":")
        if hierarchy == "0" and not controllers:
            base = _CGROUP_ROOT
            names = ("memory.max", "memory.current", "inactive_file")
        elif "memory" in controllers.split(","):
            base = _CGROUP_ROOT / "memory"
            names = ("memory.limit_in_bytes", "memory.usage_in_bytes", "total_inactive_file")
        else:
            continue
        folder = base
        out.append((folder, *names))
        for part in path.split("/"):
            if part and part != "..":
                folder = folder / part
                out.append((folder, *names))
    return out


def _cgroup_memory() -> tuple[int | None, int | None]:
    """(the lowest cgroup limit, the least room left under one) in bytes."""
    limit: int | None = None
    room: int | None = None
    for folder, limit_file, usage_file, cache_key in _cgroup_folders():
        value = _read_int(folder / limit_file)
        if value is None or value <= 0:
            continue
        limit = value if limit is None else min(limit, value)
        used = _read_int(folder / usage_file)
        if used is not None:
            left = max(0, value - max(0, used - _inactive_file(folder, cache_key)))
            room = left if room is None else min(room, left)
    return limit, room


class _ProcessMemory(ctypes.Structure):
    """Win32 PROCESS_MEMORY_COUNTERS."""

    _fields_ = [
        ("cb", ctypes.c_uint32),
        ("PageFaultCount", ctypes.c_uint32),
        *(
            (name, ctypes.c_size_t)
            for name in (
                "PeakWorkingSetSize",
                "WorkingSetSize",
                "QuotaPeakPagedPoolUsage",
                "QuotaPagedPoolUsage",
                "QuotaPeakNonPagedPoolUsage",
                "QuotaNonPagedPoolUsage",
                "PagefileUsage",
                "PeakPagefileUsage",
            )
        ),
    ]


def process_memory_mb() -> int | None:
    """The system memory this process holds now (its working set), or None
    when this system does not say."""
    if sys.platform == "win32":
        counters = _ProcessMemory()
        counters.cb = ctypes.sizeof(_ProcessMemory)
        try:
            current = ctypes.windll.kernel32.GetCurrentProcess
            current.restype = ctypes.c_void_p
            read = ctypes.windll.kernel32.K32GetProcessMemoryInfo
            read.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
            if not read(current(), ctypes.byref(counters), counters.cb):
                return None
        except (AttributeError, OSError):
            return None
        return int(counters.WorkingSetSize) // _MIB
    try:
        resident = int(Path("/proc/self/statm").read_text(encoding="ascii").split()[1])
        return resident * os.sysconf("SC_PAGE_SIZE") // _MIB
    except (AttributeError, OSError, ValueError, IndexError):
        return None


def total_ram_mb() -> int | None:
    """This computer's system memory, or the container's limit when lower."""
    if sys.platform == "win32":
        status = _windows_status()
        return status[0] // _MIB if status else None
    try:
        total = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
    except (AttributeError, OSError, ValueError):
        return None
    if total <= 0:
        return None
    if sys.platform.startswith("linux"):
        limit, _ = _cgroup_memory()
        if limit is not None:
            total = min(total, limit)
    return total // _MIB


def available_ram_mb() -> int | None:
    """System memory a new allocation can have now, or None when this system
    does not say (macOS)."""
    if sys.platform == "win32":
        status = _windows_status()
        return status[1] // _MIB if status else None
    if not sys.platform.startswith("linux"):
        return None
    available: int | None = None
    try:
        for line in _MEMINFO.read_text(encoding="ascii").splitlines():
            if line.startswith("MemAvailable:"):
                available = int(line.split()[1]) * 1024
                break
    except (OSError, ValueError, IndexError):
        # No readable /proc/meminfo: leave `available` unset; this function never raises and returns None when unknown.
        pass
    _, room = _cgroup_memory()
    if room is not None:
        available = room if available is None else min(available, room)
    return None if available is None else available // _MIB
