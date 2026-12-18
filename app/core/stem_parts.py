"""The parts a stem can be heard as, and the rules that keep a family whole.

A part is a piece of one classic stem that is also kept as a file of its own,
beside that stem (never instead of it): the lead/backing vocal split (#275),
and the instruments DeFormer separates natively (the deformer-engine plan,
section K). Together a family's parts carry the same signal as their parent,
so one family plays as its parent or as all of its parts, never both: a mix
or an export that summed the two would carry that signal twice.

Pure: names and set rules only, no I/O and no other StemDeck import, so the
API, the registry, the pipeline and the tests share one copy of them.
"""

from __future__ import annotations

from collections.abc import Iterable

# Each parent stem and its parts, in the order lanes and files list them.
# "rest" is what is left of "other" once its six named instruments are taken
# out of it.
PARTS: dict[str, tuple[str, ...]] = {
    "vocals": ("lead_vocals", "backing_vocals"),
    "guitar": ("guitar_acoustic", "guitar_electric"),
    "other": ("strings", "sitar", "pitched_percussion", "keys", "wind", "sfx", "rest"),
}

# Every part, in PARTS order.
PART_NAMES: tuple[str, ...] = tuple(part for parts in PARTS.values() for part in parts)

# The families whose parts a song lists in its own `parts` field. The vocal
# split's two halves are older than that field and stay where they always
# were: in the song's `stems`, with `vocal_split` saying whether they exist.
NATIVE_PARENTS: tuple[str, ...] = ("guitar", "other")

# The parts of NATIVE_PARENTS, in PARTS order: the files a DeFormer song keeps
# beside the classic six.
NATIVE_PART_NAMES: tuple[str, ...] = tuple(
    part for parent in NATIVE_PARENTS for part in PARTS[parent]
)

_PARENT: dict[str, str] = {part: parent for parent, parts in PARTS.items() for part in parts}


def parent_of(name: str) -> str | None:
    """The stem `name` is a part of, or None when it is no part."""
    return _PARENT.get(name)


def complete_families(present: Iterable[str]) -> tuple[str, ...]:
    """The parents whose every part is in `present`, in PARTS order. A family
    with only some of its parts is left out: those parts do not add up to
    their parent, so they cannot stand in for it."""
    have = set(present)
    return tuple(parent for parent, parts in PARTS.items() if have.issuperset(parts))


def overlaps(names: Iterable[str]) -> tuple[str, ...]:
    """The parents named together with at least one of their own parts, in
    PARTS order. Empty when the names carry no signal twice."""
    have = set(names)
    return tuple(
        parent for parent, parts in PARTS.items() if parent in have and not have.isdisjoint(parts)
    )


def parents_of(selection: Iterable[str]) -> frozenset[str]:
    """The parents with ANY of their parts in `selection`. A family is laned
    when one of its parts is: a part not picked is still its lane, muted, so
    its parent never plays inside Original as well."""
    return frozenset(parent for name in selection if (parent := _PARENT.get(name)) is not None)


def overlap_detail(parent: str) -> str:
    """The 422 message for a request naming `parent` with its own parts."""
    return f"{parent} cannot be combined with {'/'.join(PARTS[parent])} (same signal)"
