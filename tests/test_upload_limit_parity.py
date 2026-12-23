"""The upload limit is a setting, and three other places have to agree with it.

The server refuses anything larger than the Max file size setting
(app/api/jobs.py). The page refuses it first so a file is not uploaded only to
be turned away (static/js/main.js). And on Linux, where a dropped file reaches
the page through the shell rather than the WebView, the shell refuses to read
anything larger into memory (desktop/src-tauri/src/dropin.rs).

Two numbers have to line up, and they are not the same number any more:

- the page starts from the server's default until /api/settings answers, so
  its fallback must equal the default (a lower one refuses files the server
  would take);
- the shell cannot know what the user chose, so its backstop must equal the
  setting's ceiling (a lower one refuses files the page and server accept, a
  higher one is a backstop that no longer stops anything).
"""

import re
from pathlib import Path

from app.core.config import MAX_UPLOAD_MB
from app.core.settings import UPLOAD_MAX_MB, UPLOAD_MIN_MB

ROOT = Path(__file__).resolve().parents[1]
_MB = 1024 * 1024

# "400 * 1024 * 1024" and similar products of integer literals, the way both
# are written.
_PRODUCT = r"(\d+(?:\s*\*\s*\d+)*)"


def _evaluate(product: str) -> int:
    value = 1
    for factor in product.split("*"):
        value *= int(factor.strip())
    return value


def _constant(path: Path, pattern: str) -> int:
    text = path.read_text(encoding="utf-8")
    match = re.search(pattern, text)
    assert match, f"no upload limit found in {path.relative_to(ROOT)}"
    return _evaluate(match.group(1))


def test_the_default_sits_inside_the_bounds():
    assert UPLOAD_MIN_MB <= MAX_UPLOAD_MB <= UPLOAD_MAX_MB


def test_the_page_starts_from_the_servers_default():
    page = _constant(
        ROOT / "static" / "js" / "main.js",
        rf"const DEFAULT_MAX_UPLOAD_BYTES\s*=\s*{_PRODUCT}\s*;",
    )
    assert page == MAX_UPLOAD_MB * _MB


def test_the_shell_reads_no_more_than_the_setting_can_allow():
    shell = _constant(
        ROOT / "desktop" / "src-tauri" / "src" / "dropin.rs",
        rf"pub const MAX_DROPPED_FILE_BYTES:\s*u64\s*=\s*{_PRODUCT}\s*;",
    )
    assert shell == UPLOAD_MAX_MB * _MB
