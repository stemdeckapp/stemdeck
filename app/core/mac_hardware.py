"""Whether this is the Intel macOS build, and whether it runs on Apple Silicon.

The macOS release ships one app per architecture (StemDeck-macOS-arm64.dmg and
StemDeck-macOS-x64.dmg), and the Intel one also opens on an Apple Silicon Mac,
through Rosetta 2. There Python reports ``platform.machine() == "x86_64"``
although the hardware is arm64, so "this is the Intel build" and "this is an
Intel Mac" are two different answers. A feature the Intel build lacks should
tell an Apple Silicon owner to download the arm64 app, not that the Mac is
Intel.

The kernel is asked the same two keys the desktop shell reads
(desktop/src-tauri/src/main.rs, machine_arch): ``sysctl.proc_translated`` is 1
for a process running through Rosetta, and ``hw.optional.arm64`` is 1 on Apple
Silicon, translated or not, and absent on Intel. Either one saying 1 is
enough. They are read in this process through ``sysctlbyname`` (ctypes, part
of the standard library), not by running ``/usr/sbin/sysctl``: a child started
from a translated process may itself run translated or native, so its
``proc_translated`` would describe the child, not this backend.

Fail safe: a key that is missing, a library that does not load, or any other
error reads as Intel hardware, which keeps the message a real Intel Mac has
always had.
"""

from __future__ import annotations

import logging
import platform
import sys
from functools import lru_cache

logger = logging.getLogger("stemdeck.platform")

SYSCTL_PROC_TRANSLATED = "sysctl.proc_translated"
SYSCTL_HW_ARM64 = "hw.optional.arm64"


def intel_mac_build() -> bool:
    """This process is the Intel (x86_64) macOS build, on any Mac hardware."""
    return sys.platform == "darwin" and platform.machine() == "x86_64"


def _sysctl_flag(name: str) -> bool | None:
    """A macOS sysctl integer read as a flag: True or False, or None when the
    key does not exist on this Mac or could not be read."""
    try:
        import ctypes

        libc = ctypes.CDLL("/usr/lib/libc.dylib", use_errno=True)
        sysctlbyname = libc.sysctlbyname
        sysctlbyname.argtypes = (
            ctypes.c_char_p,
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_size_t),
            ctypes.c_void_p,
            ctypes.c_size_t,
        )
        sysctlbyname.restype = ctypes.c_int
        value = ctypes.c_int(0)
        size = ctypes.c_size_t(ctypes.sizeof(value))
        status = sysctlbyname(
            name.encode("ascii"), ctypes.byref(value), ctypes.byref(size), None, 0
        )
    except (OSError, AttributeError, ValueError, TypeError) as exc:
        logger.info("could not read sysctl %s: %s", name, exc)
        return None
    if status != 0:
        return None
    return value.value != 0


@lru_cache(maxsize=1)
def apple_silicon_hardware() -> bool:
    """True on an Apple Silicon Mac, also when this process runs through
    Rosetta. Read once per process: the hardware does not change under a
    running backend, and /api/health asks on every poll."""
    if sys.platform != "darwin":
        return False
    if platform.machine() == "arm64":
        return True
    found = _sysctl_flag(SYSCTL_PROC_TRANSLATED) is True or _sysctl_flag(SYSCTL_HW_ARM64) is True
    if found:
        logger.info("the Intel build of StemDeck is running on an Apple Silicon Mac (Rosetta)")
    return found
