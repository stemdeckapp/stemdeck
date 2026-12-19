"""Changing the words of one lyrics line, for the Lyrics tab (double-click).

Only words change. Every timing the entry carries (its own stamps, the one
fitted to the vocals, the user's own) is of the same lines one to one, so the
line is rewritten in each of them and no stamp of a line moves.

A line is named by its place among the lines with words, in time order
(lyrics_retime.lyric_pairs, which the page's list matches), together with the
words it had when the edit began, so an edit never lands on another line.
"""

from __future__ import annotations

import re
import unicodedata
from typing import Any

from app.pipeline.lyrics_retime import _LINE_STAMP, _LINE_STAMPS, _offset, line_text, lyric_pairs

LINE_MAX_CHARS = 500
# What the parsers would read as timing rather than words.
_STAMP_LIKE = re.compile(r"\[\s*(\d|offset)|<\d", re.IGNORECASE)
_WORD_STAMP_SPLIT = re.compile(r"<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>")
# How long a re-timed word is given when nothing says where the line's last
# word ends.
_WORD_SEC = 0.4


class LineChanged(ValueError):
    """The line named is not there with those words any more."""


def clean_line_text(value: str) -> str | None:
    """The words as a line keeps them: composed, one space between words.
    None for nothing, too much, control characters or a time stamp."""
    text = " ".join(unicodedata.normalize("NFC", value).split())
    if not text or len(text) > LINE_MAX_CHARS or _STAMP_LIKE.search(text):
        return None
    if any(unicodedata.category(ch) in ("Cc", "Cs") for ch in text):
        return None
    return text


def _stamp(seconds: float) -> str:
    centis = max(0, round(seconds * 100))
    minutes, rest = divmod(centis, 6000)
    return f"<{minutes:02d}:{rest // 100:02d}.{rest % 100:02d}>"


def _reword(rest: str, text: str, line_sec: float) -> str:
    """``rest``, a line after its line stamp, with the words ``text``.

    Word stamps (enhanced LRC) stay with the words that did not change. The
    changed stretch shares its own time out among its new words by their
    length. Stamps that do not fall between words (CJK, syllables) cannot be
    matched to new words and are dropped: the line keeps its own time."""
    parts = _WORD_STAMP_SPLIT.split(rest)
    if len(parts) == 1:
        return text
    # [start, word, end or None]: an end is a stamp with no word after it.
    words: list[list[Any]] = []
    head = parts[0].strip()
    if head:
        words.append([line_sec, head, None])
    for i in range(1, len(parts), 3):
        seconds = int(parts[i]) * 60 + float(parts[i + 1].replace(":", "."))
        word = parts[i + 2].strip()
        if word:
            words.append([seconds, word, None])
        elif words:
            words[-1][2] = seconds
    old = [w[1] for w in words]
    if old != line_text(rest).split():
        return text
    new = text.split()
    if len(new) == len(old):
        for entry, word in zip(words, new, strict=True):
            entry[1] = word
    else:
        shortest = min(len(old), len(new))
        head_same = 0
        while head_same < shortest and old[head_same] == new[head_same]:
            head_same += 1
        tail_same = 0
        while tail_same < shortest - head_same and old[-1 - tail_same] == new[-1 - tail_same]:
            tail_same += 1
        lo, hi = head_same, len(old) - tail_same
        new_lo, new_hi = head_same, len(new) - tail_same
        # A pure insertion or removal takes a neighbour's time with it.
        if lo == hi or new_lo == new_hi:
            if lo > 0:
                lo, new_lo = lo - 1, new_lo - 1
            else:
                hi, new_hi = hi + 1, new_hi + 1
        block = new[new_lo:new_hi]
        start = words[lo][0]
        last_end = words[hi - 1][2]
        if last_end is not None:
            end = last_end
        elif hi < len(words):
            end = words[hi][0]
        else:
            end = words[hi - 1][0] + _WORD_SEC
        total = sum(len(w) for w in block)
        at = start
        replaced: list[list[Any]] = []
        for word in block:
            replaced.append([at, word, None])
            at += max(0.0, end - start) * len(word) / total
        replaced[-1][2] = last_end
        words[lo:hi] = replaced
    out = []
    for i, (start, word, end) in enumerate(words):
        out.append(f"{_stamp(start)}{word}")
        if i + 1 < len(words):
            out.append(" ")
        if end is not None:
            out.append(_stamp(end))
    return "".join(out)


def _edit_lrc(lrc: str, index: int, old: str, text: str) -> str:
    """``lrc`` with its ``index``-th sung line (lyrics_retime.synced_lines'
    order) saying ``text``. A line written once for several times is split, so
    only the time edited changes."""
    rows = lrc.splitlines()
    offset = _offset(lrc)
    sung: list[tuple[float, int, re.Match[str], int, float]] = []
    for i, raw in enumerate(rows):
        stamps = _LINE_STAMPS.match(raw)
        if not stamps or not line_text(raw[stamps.end() :]):
            continue
        for m in _LINE_STAMP.finditer(stamps.group(0)):
            seconds = int(m.group(1)) * 60 + float(m.group(2).replace(":", "."))
            sung.append((max(0.0, seconds - offset), i, m, stamps.end(), seconds))
    sung.sort(key=lambda s: s[0])
    if not 0 <= index < len(sung):
        raise LineChanged("no such line")
    _, i, stamp, end, seconds = sung[index]
    raw = rows[i]
    if line_text(raw[end:]) != old:
        raise LineChanged("the line says something else now")
    words = _reword(raw[end:], text, seconds)
    if len(_LINE_STAMP.findall(raw[:end])) == 1:
        rows[i] = raw[:end] + words
    else:
        rows[i] = raw[: stamp.start()] + raw[stamp.end() :]
        rows.insert(i + 1, stamp.group(0) + words)
    return "\n".join(rows)


def _edit_plain(plain: str, occurrence: int, old: str, text: str) -> str:
    """``plain`` with the ``occurrence``-th line saying ``old`` saying
    ``text``; unchanged when it has no such line (a text of its own)."""
    rows = plain.splitlines()
    seen = 0
    for i, raw in enumerate(rows):
        if line_text(raw) != old:
            continue
        if seen == occurrence:
            rows[i] = text
            return "\n".join(rows)
        seen += 1
    return plain


def edit_entry(entry: dict[str, Any], index: int, old: str, text: str) -> dict[str, Any]:
    """A copy of lyrics ``entry`` with line ``index`` saying ``text`` in all it
    holds, marked "edited". ``old`` is what the line said when the edit began:
    raises LineChanged when it does not say that any more."""
    pairs = lyric_pairs(entry)
    if not 0 <= index < len(pairs) or pairs[index][1] != old:
        raise LineChanged("the line says something else now")
    occurrence = sum(1 for _t, line in pairs[:index] if line == old)
    out = dict(entry)
    if entry.get("synced"):
        out["synced"] = _edit_lrc(entry["synced"], index, old, text)
    if entry.get("plain"):
        out["plain"] = _edit_plain(entry["plain"], occurrence, old, text)
    if entry.get("user_synced"):
        out["user_synced"] = _edit_lrc(entry["user_synced"], index, old, text)
    if entry.get("aligned"):
        aligned = entry["aligned"]
        out["aligned"] = {**aligned, "synced": _edit_lrc(aligned["synced"], index, old, text)}
    out["edited"] = True
    return out
