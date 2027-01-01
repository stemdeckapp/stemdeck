"""The license files reach an install that updates itself (#1450).

The in-app updater takes StemDeck.exe and backend/ from a release and nothing
else, so a notice that is only at the package root never reaches an updated
install. make-portable.ps1 puts a second copy in backend/legal and the shell
copies it to the app folder at launch (refresh_notices in main.rs). The two lists
of names live in two languages; this holds them together.
"""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = (ROOT / "scripts" / "windows" / "make-portable.ps1").read_text(encoding="utf-8-sig")
SHELL = (ROOT / "desktop" / "src-tauri" / "src" / "main.rs").read_text(encoding="utf-8")


def _names(pattern: str, text: str) -> set[str]:
    found = re.search(pattern, text)
    assert found, f"not found: {pattern}"
    return set(re.findall(r'"([^"]+)"', found.group(1)))


def test_the_package_and_the_shell_name_the_same_license_files():
    packed = _names(r"foreach \(\$Notice in @\(([^)]*)\)\)", SCRIPT)
    copied = _names(r"const NOTICE_FILES: [^=]+= \[([^\]]*)\]", SHELL)
    assert packed == copied == {"LICENSE.txt", "THIRD_PARTY_NOTICES.txt", "GPL-3.0.txt"}


def test_the_second_copy_is_in_the_folder_the_updater_takes():
    assert '$LegalDir = Join-Path $BackendDir "legal"' in SCRIPT
    # The update asset is made from the stage, so the copy has to come first.
    assert SCRIPT.index("$LegalDir = ") < SCRIPT.index("$UpdaterAppZipName = ")
    assert 'root.join("backend").join("legal")' in SHELL


def test_the_license_text_the_notices_point_at_exists():
    """cpal and asio-sys are Apache-2.0, which asks for a copy of the license.
    Both notices point at a file made from, or being, the OpenCC one."""
    path = "app/_vendor/opencc/LICENSE"
    assert "END OF TERMS AND CONDITIONS" in (ROOT / path).read_text(encoding="utf-8")
    windows = (ROOT / "packaging/windows/THIRD_PARTY_NOTICES.txt").read_text(encoding="utf-8")
    assert f"backend/{path}" in windows
    macos = (ROOT / "packaging/macos/THIRD_PARTY_NOTICES.txt").read_text(encoding="utf-8")
    make_app = (ROOT / "scripts/macos/make-app.sh").read_text(encoding="utf-8")
    assert "APACHE-2.0.txt" in macos
    assert f'cp "$REPO_ROOT/{path}" "$RESOURCES/APACHE-2.0.txt"' in make_app
