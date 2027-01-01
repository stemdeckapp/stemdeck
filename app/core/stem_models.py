"""Which model separates which stem: the registry behind Settings, Separation.

Data and pure decisions only. Nothing here imports torch at module level or
loads a model: the server reads this for /api/settings, and GPU work belongs
to the worker processes. The worker and _separate() run what resolve() and
passes() describe.

Three built-in models. htdemucs_6s is the base: it supplies all six stems, and is what
every song was separated with before this existed. htdemucs_ft is Demucs'
fine-tuned four-stem bag, offered for drums and bass. kim_mel_roformer is Kim's
Mel-Band RoFormer vocal model, run through audio-separator's MelBandRoformer
class, and recommended for vocals on a cuda GPU with enough memory.

Two more whose weights the person brings: Meta's DeFormer-M and DeFormer-S
(engine "deformer", CC BY-NC 4.0). StemDeck never downloads or bundles them:
the person accepts the terms, downloads deformer_m.pt or deformer_s.pt from
Hugging Face and chooses the folder in Settings (app/core/deformer_weights.py
checks it; settings keep deformer_dir, deformer_terms and the checked files).
Each is offered for all five stems but never recommended: "auto" never picks
one. It is available only with the terms accepted, the folder set and its
file checked against the pins below (BroughtFile). The separation worker
never reads settings: the request line carries "deformer_files", model id ->
deformer_worker_spec(), the checked file's path, size, SHA-256 and
modification time. DeFormer separates the mix into twelve slots (native);
NATIVE_TO_CLASSIC says which of them make which StemDeck stem.

"other" is never chosen: it is the residual (the mix minus the five chosen
stems), so the stems always add up to the song. Lead and backing stay the
Karaoke 2 split of the finished vocals.

Beside them, the models a person added (Settings, My models;
app/core/user_models.py): a RoFormer file of their own, offered for the stems
it declares, by an id "user_<12 hex>" that travels in a plan like a built-in
id. Never recommended and never the default: "auto" never picks one. The
store of those models is read only through the functions below, and never by
the separation worker, which gets what it needs in its request line.

The numbers (real-time factors, VRAM) are measured on the maintainer's
machines; see docs/models.md. min_vram_mb for Kim is a floor taken with a
margin over the measured 2017 MB, not a measured failure point.
"""

from __future__ import annotations

import dataclasses
import importlib.util
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from app.core.config import DEMUCS_MODEL, MODELS_DIR, USER_MODEL_ID_RE

_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
# A weights file the person brings: a plain file name, never a path.
_BROUGHT_NAME_RE = re.compile(r"^[a-z0-9_]{1,64}\.pt$")

Engine = Literal["demucs", "mel_roformer", "user_roformer", "deformer", "stem_fission"]
Requires = Literal["torch", "audio_separator", "deformer", "stem_fission"]
Reason = Literal["gpu", "cpu", "mps", "low-vram", "unavailable"]
PassInput = Literal["mix", "rest"]


@dataclass(frozen=True)
class ModelFile:
    """One checkpoint, pinned: what its download is verified against.

    The URL names fixed bytes (a revision, or a file name holding its hash),
    and the size and full SHA-256 are what the file must be, whoever served
    it. root "models" is a file StemDeck downloads itself, under
    config.MODELS_DIR; root "torch_hub" is one torch.hub keeps for Demucs, in
    <torch.hub.get_dir()>/checkpoints under exactly the name torch.hub gives
    it (app/core/model_download.py verifies those too). No "%" in the URL:
    the worker prints it on stderr, where separate.py reads a "%" as
    progress."""

    url: str
    sha256: str
    size: int
    relpath: str  # under root, forward slashes
    root: Literal["models", "torch_hub"] = "models"

    def __post_init__(self) -> None:
        if not self.url.startswith("https://") or "%" in self.url:
            raise ValueError("a model URL must be https and hold no '%'")
        if not _SHA256_RE.match(self.sha256):
            raise ValueError("sha256 must be 64 lowercase hex characters")
        if self.size <= 0:
            raise ValueError("size must be positive")
        parts = self.relpath.split("/")
        if (
            not self.relpath
            or self.relpath.startswith("/")
            or "\\" in self.relpath
            or ":" in self.relpath
            or any(p in ("", ".", "..") for p in parts)
        ):
            raise ValueError("relpath must be a plain relative path under MODELS_DIR")
        if self.root not in ("models", "torch_hub"):
            raise ValueError("root must be models or torch_hub")
        if self.root == "torch_hub" and ("/" in self.relpath or not self.relpath.endswith(".th")):
            raise ValueError("a torch.hub checkpoint is a plain .th file name")


@dataclass(frozen=True)
class BroughtFile:
    """The one weights file of a model the person brings: the name it must
    have in the folder they choose, and the size and full SHA-256 it must
    have, the published file's. ``url`` is where they download it from (shown
    to them, never fetched by StemDeck), at a fixed revision. A file that is
    not exactly this one is refused (deformer_weights.check), so when the
    publisher replaces a file, these pins must be updated before it can be
    used."""

    name: str
    sha256: str
    size: int
    url: str

    def __post_init__(self) -> None:
        if not _BROUGHT_NAME_RE.match(self.name):
            raise ValueError("a brought weights file is a plain .pt file name")
        if not _SHA256_RE.match(self.sha256):
            raise ValueError("sha256 must be 64 lowercase hex characters")
        if self.size <= 0:
            raise ValueError("size must be positive")
        if not self.url.startswith("https://") or "%" in self.url:
            raise ValueError("a model URL must be https and hold no '%'")


@dataclass(frozen=True)
class StemModel:
    id: str
    name: str  # display name, not translated
    engine: Engine
    engine_name: str
    stems: frozenset[str]
    license: str
    source_url: str
    files: tuple[ModelFile, ...]  # every checkpoint the model loads, pinned
    download_bytes: int
    requires: Requires
    recommend_on: frozenset[str]  # devices this model is recommended on
    min_vram_mb: int | None
    cpu_rtf: float  # seconds of work per second of audio
    gpu_rtf: float | None
    vram_mb: int | None
    note_key: str | None  # i18n key of the one-line note under the choice
    # The weights file the person brings, for a model StemDeck never
    # downloads (files is then empty); None for the others.
    brought: BroughtFile | None = None
    # Every output slot the model makes, in its own order, when that is more
    # than the stems it supplies (DeFormer's twelve); empty otherwise.
    native: tuple[str, ...] = ()
    # The system memory it needs to run on the CPU, for a model whose memory
    # is a hard limit (DeFormer); None for the others.
    min_ram_mb: int | None = None
    # What must be free when its pass starts, on the GPU and in system memory
    # (deformer.memory_limit); None for the others.
    min_free_vram_mb: int | None = None
    min_free_ram_mb: int | None = None
    # Whether the hardware speed test times it and "auto" may pick it. False
    # for Stem Fission: it is never recommended, so a saved speed test and its
    # table are the same with or without it (SPEED_TESTED).
    speed_tested: bool = True
    # Whether it may run on the CPU at all (Stem Fission v1-Large may not).
    cpu_ok: bool = True


# Kim's checkpoint, pinned to the Hugging Face commit that holds it. Revision,
# size and SHA-256 (the LFS oid) read from
# https://huggingface.co/api/models/KimberleyJSN/melbandroformer/tree/<revision>
# on 2026-11-23, and the X-Linked-Size / X-Linked-ETag of the resolve URL below,
# without downloading the file. The same SHA-256 and size as the contributor's
# fork and the maintainer's own copy.
KIM_REVISION = "ac9b0614ab3cd7f77219e18ba494dfd93956c348"
KIM_CHECKPOINT = ModelFile(
    url=(
        "https://huggingface.co/KimberleyJSN/melbandroformer/resolve/"
        f"{KIM_REVISION}/MelBandRoformer.ckpt"
    ),
    sha256="87201f4d31afb5bc79993230fc49446918425574db48c01c405e44f365c7559e",
    size=913_106_900,
    relpath="roformer/MelBandRoformer.ckpt",
)

# Demucs' own checkpoints, as torch.hub names and keeps them. Each name's part
# after the dash is the start of its SHA-256 (torch.hub's only check); the
# full SHA-256 and size were measured on 2026-11-23 from the files Meta serves
# at these addresses (htdemucs_6s's on 2026-11-12, model_download.py
# MIRRORED_FILES), so a file that only matches the prefix is never loaded.
_DEMUCS_HOST = "https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/"


def _hub_file(name: str, sha256: str, size: int) -> ModelFile:
    return ModelFile(
        url=_DEMUCS_HOST + name, sha256=sha256, size=size, relpath=name, root="torch_hub"
    )


HTDEMUCS_6S_FILES = (
    _hub_file(
        "5c90dfd2-34c22ccb.th",
        "34c22ccb381c6f9fdbf324f04e1e2fe21aaaf293f5ded163a162697ff9a02ddd",
        54_996_327,
    ),
)
HTDEMUCS_FT_FILES = (
    _hub_file(
        "f7e0c4bc-ba3fe64a.th",
        "ba3fe64ae8ef66ac9a4857222ce48efbdc5eb3ad375cb79dd13debee5aaa4066",
        84_141_271,
    ),
    _hub_file(
        "d12395a8-e57c48e6.th",
        "e57c48e6b0e38af4f7118d7bd08c49f0a0c0edf7d09143bdd902ea0d237303e6",
        84_141_271,
    ),
    _hub_file(
        "92cfc3b6-ef3bcb9c.th",
        "ef3bcb9c8b40d14ae5d51b6db2587339cc12c6b77c0be151ce6d69002e087bf2",
        84_141_271,
    ),
    _hub_file(
        "04573f0d-f3cf25b2.th",
        "f3cf25b222c4eed7cd49dd8b2c9597d50c18bd154090f7b919cfa5f93cf22c49",
        84_141_271,
    ),
)

# DeFormer's weights, pinned to the Hugging Face revision that holds them.
# Revision, sizes and SHA-256 (the LFS oid) read from
# https://huggingface.co/api/models/facebook/DeFormer/tree/main on 2026-12-18,
# when main was this revision. The repository is not gated; its card declares
# cc-by-nc-4.0.
DEFORMER_REVISION = "5e8783ca563f997dc697bc10c0241a1e42d63ee7"
_DEFORMER_HUB = f"https://huggingface.co/facebook/DeFormer/resolve/{DEFORMER_REVISION}/"
DEFORMER_M_FILE = BroughtFile(
    name="deformer_m.pt",
    sha256="71e7349625f591af13ecfb2a6dee3411f80609be7066bb278826ef0952d6f7ae",
    size=610_106_807,
    url=_DEFORMER_HUB + "deformer_m.pt",
)
DEFORMER_S_FILE = BroughtFile(
    name="deformer_s.pt",
    sha256="b29e871046261030f0d8a589d7d5f6db57b5779897cd9c0c4ede0c9f18dd2718",
    size=184_163_829,
    url=_DEFORMER_HUB + "deformer_s.pt",
)
# DeFormer's twelve output slots, in the order the model makes them
# (deformer/model/deformer.py SLOT_NAMES in app/_vendor/deformer; a test keeps
# the two equal). Data here, because the registry never imports the model.
DEFORMER_NATIVE: tuple[str, ...] = (
    "drums",
    "bass",
    "vocals",
    "piano",
    "ac_guitar",
    "e_guitar",
    "wind",
    "pitched_perc",
    "keys",
    "sitar",
    "sfx",
    "strings",
)
# Which StemDeck stem each native slot makes. Both guitars make "guitar", as
# their plain sum. A slot not listed (wind, pitched_perc, keys, sitar, sfx,
# strings) makes no stem of its own: it stays in "other", the residual.
NATIVE_TO_CLASSIC: dict[str, str] = {
    "drums": "drums",
    "bass": "bass",
    "vocals": "vocals",
    "piano": "piano",
    "ac_guitar": "guitar",
    "e_guitar": "guitar",
}
# The part file (app.core.stem_parts) each native slot is kept as, beside the
# classic stem it went into: the guitars beside "guitar", the six instruments
# that stay in the residual beside "other". "rest" is no slot: it is "other"
# minus these six, computed when the parts are written.
NATIVE_TO_PART: dict[str, str] = {
    "ac_guitar": "guitar_acoustic",
    "e_guitar": "guitar_electric",
    "strings": "strings",
    "sitar": "sitar",
    "pitched_perc": "pitched_percussion",
    "keys": "keys",
    "wind": "wind",
    "sfx": "sfx",
}
_DEFORMER_STEMS = frozenset({"vocals", "drums", "bass", "guitar", "piano"})
_DEFORMER_SOURCE = "https://huggingface.co/facebook/DeFormer"

# What DeFormer needs, in MiB, per size. The GPU figures come from one report
# (RTX 4090, 24 GB, a 334 s song, the decoder taking SLOT_GROUP slots at a time,
# see deformer.py): the peak was 13,732 MiB for S and 20,274 MiB for M. Free: the
# worker caps its allocation at the free memory less 1 GiB (deformer.memory_limit),
# so a pass needs free >= peak + 1 GiB, plus a margin of about 4% (S) and 6% (M)
# for what the driver and other programs take. S: 13,732 + 1,024 = 14,756, so
# 15,360 (15 GB). M: 20,274 + 1,024 = 21,298, so 22,528 (22 GB). Total: a little
# above the free figure, so a card the pass cannot fit is refused before the
# job starts; 16,000 lets a 16 GB card through for S and 23,000 a 24 GB card
# for M. One card, not verified on others. The RAM figures are estimates:
# DeFormer-M on the CPU used about 12 GB of RAM without progressing. An unknown
# total is never enough.
DEFORMER_S_MIN_VRAM_MB = 16000
DEFORMER_M_MIN_VRAM_MB = 23000
DEFORMER_S_MIN_FREE_VRAM_MB = 15360
DEFORMER_M_MIN_FREE_VRAM_MB = 22528
# The smallest total GPU memory either size can run on.
DEFORMER_MIN_VRAM_MB = DEFORMER_S_MIN_VRAM_MB
DEFORMER_MIN_RAM_MB = 46000
DEFORMER_MIN_FREE_RAM_MB = 35000
# System memory a DeFormer pass leaves to the rest of the computer: the worker
# stops itself when less is free (deformer.memory_limit).
DEFORMER_RAM_RESERVE_MB = 4096
# The lowest memory limits a person may set, in GB (DeformerPolicy).
DEFORMER_MIN_VRAM_LIMIT_GB = DEFORMER_S_MIN_FREE_VRAM_MB // 1024
DEFORMER_MIN_RAM_LIMIT_GB = 12

# Stem Fission's weights (Meta, MIT), pinned to the Hugging Face revision that
# holds them. Revision, sizes and SHA-256 (the LFS oid) read from
# https://huggingface.co/api/models/facebook/stem-fission/tree/<revision> on
# 2026-12-31 and matched against the files downloaded for the spike. The
# repository is not gated. The Small and Large encoders are different files,
# so both models installed is 5.9 GB. dereverb-v1-Large is not used.
STEM_FISSION_REVISION = "42d524af9997186360cc6a5dcc227c6100ac178a"
STEM_FISSION_HUB = f"https://huggingface.co/facebook/stem-fission/resolve/{STEM_FISSION_REVISION}/"


def _fission_file(name: str, sha256: str, size: int) -> ModelFile:
    return ModelFile(
        url=STEM_FISSION_HUB + name, sha256=sha256, size=size, relpath=f"stem_fission/{name}"
    )


STEM_FISSION_SMALL_FILES = (
    _fission_file(
        "stem-fission-v1-Small-encoder-da2aaa09.pt",
        "da2aaa09c546e89a4cb7329797e0dc8c7430befb42652e62fe184f6b71b3ceee",
        1_612_655_987,
    ),
    _fission_file(
        "stem-fission-v1-Small-separator-967e9642.pt",
        "967e9642af28005e741453542be00846cccb0dbd58bff67c0164514f60ebcef3",
        161_745_483,
    ),
)
STEM_FISSION_LARGE_FILES = (
    _fission_file(
        "stem-fission-v1-Large-encoder-8045edcd.pt",
        "8045edcdb23bb2c459b9a8ffc6d4654a3938d0bc255d7e64f1b551ba56318269",
        3_358_700_595,
    ),
    _fission_file(
        "stem-fission-v1-Large-vocals-9b7b98a7.pt",
        "9b7b98a72ad7f755ece33f4487fbeaedb1675a5706ea5548097a0d4332ce6331",
        259_305_076,
    ),
    _fission_file(
        "stem-fission-v1-Large-drums-d6cba0a7.pt",
        "d6cba0a7d0a549e09a0ade99a0e9678b76b4d3e05b6840b868324fe23a35fac2",
        259_293_975,
    ),
    _fission_file(
        "stem-fission-v1-Large-bass-ebeedc44.pt",
        "ebeedc44bbda1b64a4640c20b218326ae4bb34ce2ac99e070b604f1d72b54f5d",
        259_293_690,
    ),
)
# Fission makes vocals, drums and bass (its own "other" is the residual
# StemDeck computes itself). Guitar and piano stay with htdemucs_6s.
_STEM_FISSION_STEMS = frozenset({"vocals", "drums", "bass"})
_STEM_FISSION_SOURCE = "https://huggingface.co/facebook/stem-fission"
# Graphics memory floors in MiB, from one RTX 3080 (232.8 s song, bf16): Small
# reserved 3.5 GB, Large at the medium preset reserved 7.55 GB (5.3 GB
# allocated). Floors with a margin, not failure points. One card.
STEM_FISSION_SMALL_MIN_VRAM_MB = 4096
# Small on the CPU (float32), through the worker's own load and separate, 12
# torch threads, 2026-12-31: a 60 s clip peaked at 7.01 GB of working set, 120 s
# at 7.16 GB and a 202 s song (Levitating) at 7.53 GB, in 440 s, 991 s and
# 1406 s (7.3, 8.3 and 7.0 times real time). Between chunks it holds 2 to 3.4
# GB, so the peak is one chunk's activations (flat) plus about 3.7 MB per second
# of audio, from the vendored loop's whole-song buffers (summed result, its
# division, the trimmed and residual stems), which this wrapper cannot release
# without rewriting that loop. Floor: the 202 s peak plus 25 percent, 9.41 GB,
# rounded up to 10 GiB. A song of 10 minutes extrapolates to about 9.2 GB of
# peak, still inside it; that length was not run.
STEM_FISSION_SMALL_MIN_RAM_MB = 10240
STEM_FISSION_LARGE_MIN_VRAM_MB = 8192


@dataclasses.dataclass(frozen=True)
class DeformerPolicy:
    """What the person lets DeFormer use (Settings, Separation). It can only
    narrow what this computer's memory allows, never widen it: ``cpu`` False,
    the default, keeps it off the processor; a limit of None is automatic."""

    cpu: bool = False
    vram_limit_mb: int | None = None
    ram_limit_mb: int | None = None


MODELS: dict[str, StemModel] = {
    m.id: m
    for m in (
        StemModel(
            id="htdemucs_6s",
            name="HT Demucs 6 stems",
            engine="demucs",
            engine_name="Demucs v4",
            stems=frozenset({"vocals", "drums", "bass", "guitar", "piano", "other"}),
            license="MIT",
            source_url="https://github.com/facebookresearch/demucs",
            files=HTDEMUCS_6S_FILES,
            download_bytes=sum(f.size for f in HTDEMUCS_6S_FILES),
            requires="torch",
            recommend_on=frozenset({"cuda", "mps", "cpu"}),
            min_vram_mb=None,
            cpu_rtf=0.50,
            gpu_rtf=0.068,
            vram_mb=619,
            note_key="settings.stemModels.note.htdemucs_6s",
        ),
        StemModel(
            id="htdemucs_ft",
            name="HT Demucs fine-tuned",
            engine="demucs",
            engine_name="Demucs v4",
            stems=frozenset({"drums", "bass", "other", "vocals"}),
            license="MIT",
            source_url="https://github.com/facebookresearch/demucs",
            files=HTDEMUCS_FT_FILES,
            download_bytes=sum(f.size for f in HTDEMUCS_FT_FILES),
            requires="torch",
            recommend_on=frozenset(),
            min_vram_mb=None,
            cpu_rtf=1.84,
            gpu_rtf=0.145,
            vram_mb=555,
            note_key="settings.stemModels.note.htdemucs_ft",
        ),
        StemModel(
            id="kim_mel_roformer",
            name="Mel-Band RoFormer (Kim)",
            engine="mel_roformer",
            engine_name="Mel-Band RoFormer",
            stems=frozenset({"vocals"}),
            # The license the model card declares.
            license="MIT",
            source_url="https://huggingface.co/KimberleyJSN/melbandroformer",
            files=(KIM_CHECKPOINT,),
            download_bytes=KIM_CHECKPOINT.size,
            requires="audio_separator",
            recommend_on=frozenset({"cuda"}),
            min_vram_mb=4096,
            cpu_rtf=3.40,
            # Measured 2.1 times the 6s time on an RTX 3080 (15.1 s against 7.2 s for a
            # 232.8 s song), scaled by the 6s figure below. One card: the speed test
            # corrects it on each machine.
            gpu_rtf=0.143,
            vram_mb=2017,
            note_key="settings.stemModels.note.kim_mel_roformer",
        ),
        # The two DeFormers. gpu_rtf was measured on one RTX 4090 in a VM, with
        # the slots decoded in groups of SLOT_GROUP (0.82 for S, 2.0 for M); it
        # is that card's figure, not a claim for other GPUs. cpu_rtf is still a
        # guess, the memory limits are above, and vram_mb is unknown.
        StemModel(
            id="deformer_m",
            name="DeFormer-M",
            engine="deformer",
            engine_name="DeFormer",
            stems=_DEFORMER_STEMS,
            license="CC BY-NC 4.0",
            source_url=_DEFORMER_SOURCE,
            files=(),
            download_bytes=0,
            requires="deformer",
            recommend_on=frozenset(),
            min_vram_mb=DEFORMER_M_MIN_VRAM_MB,
            min_ram_mb=DEFORMER_MIN_RAM_MB,
            min_free_vram_mb=DEFORMER_M_MIN_FREE_VRAM_MB,
            min_free_ram_mb=DEFORMER_MIN_FREE_RAM_MB,
            cpu_rtf=8.0,
            gpu_rtf=2.0,
            vram_mb=None,
            note_key="settings.stemModels.note.deformer_m",
            brought=DEFORMER_M_FILE,
            native=DEFORMER_NATIVE,
        ),
        StemModel(
            id="deformer_s",
            name="DeFormer-S",
            engine="deformer",
            engine_name="DeFormer",
            stems=_DEFORMER_STEMS,
            license="CC BY-NC 4.0",
            source_url=_DEFORMER_SOURCE,
            files=(),
            download_bytes=0,
            requires="deformer",
            recommend_on=frozenset(),
            min_vram_mb=DEFORMER_S_MIN_VRAM_MB,
            min_ram_mb=DEFORMER_MIN_RAM_MB,
            min_free_vram_mb=DEFORMER_S_MIN_FREE_VRAM_MB,
            min_free_ram_mb=DEFORMER_MIN_FREE_RAM_MB,
            cpu_rtf=3.0,
            gpu_rtf=0.82,
            vram_mb=None,
            note_key="settings.stemModels.note.deformer_s",
            brought=DEFORMER_S_FILE,
            native=DEFORMER_NATIVE,
        ),
        # The two Stem Fissions: vocals, drums and bass only, never recommended
        # and never speed tested. Measured on one RTX 3080: Small 0.08 and
        # Large at the medium preset 0.82 of real time, Small on the CPU 8.3
        # (the slowest of 60 s, 2 min and 3.4 min songs; see the RAM floor above). Large's CPU figure was never measured (the
        # 10x GPU ratio of the two is the estimate); it is not offered on the
        # CPU, so nothing reads it. bf16 on CUDA, float32 on the CPU.
        StemModel(
            id="stem_fission_small",
            name="Stem Fission v1-Small",
            engine="stem_fission",
            engine_name="Stem Fission",
            stems=_STEM_FISSION_STEMS,
            license="MIT",
            source_url=_STEM_FISSION_SOURCE,
            files=STEM_FISSION_SMALL_FILES,
            download_bytes=sum(f.size for f in STEM_FISSION_SMALL_FILES),
            requires="stem_fission",
            recommend_on=frozenset(),
            min_vram_mb=STEM_FISSION_SMALL_MIN_VRAM_MB,
            min_ram_mb=STEM_FISSION_SMALL_MIN_RAM_MB,
            cpu_rtf=8.3,
            gpu_rtf=0.08,
            vram_mb=2977,
            note_key="settings.stemModels.note.stem_fission_small",
            speed_tested=False,
        ),
        StemModel(
            id="stem_fission_large",
            name="Stem Fission v1-Large",
            engine="stem_fission",
            engine_name="Stem Fission",
            stems=_STEM_FISSION_STEMS,
            license="MIT",
            source_url=_STEM_FISSION_SOURCE,
            files=STEM_FISSION_LARGE_FILES,
            download_bytes=sum(f.size for f in STEM_FISSION_LARGE_FILES),
            requires="stem_fission",
            recommend_on=frozenset(),
            min_vram_mb=STEM_FISSION_LARGE_MIN_VRAM_MB,
            cpu_rtf=78.0,
            gpu_rtf=0.82,
            vram_mb=5300,
            note_key="settings.stemModels.note.stem_fission_large",
            speed_tested=False,
            cpu_ok=False,
        ),
    )
}

# The models whose weights the person brings (BroughtFile), by id.
BROUGHT: tuple[str, ...] = tuple(m.id for m in MODELS.values() if m.brought is not None)
# The models the hardware speed test times and keeps in its table: every
# built-in model StemDeck can fetch itself. A model whose weights the person
# brings is left out, so a saved test stays valid with or without it, and so is
# Stem Fission (speed_tested False): a saved test must read the same as before
# it existed, and "auto" can never name it.
SPEED_TESTED: tuple[str, ...] = tuple(
    m.id for m in MODELS.values() if m.brought is None and m.speed_tested
)

# torch.hub's file names for the Demucs models (demucs/remote/files.txt).
_HUB_CHECKPOINTS: dict[str, tuple[str, ...]] = {
    m.id: tuple(f.relpath for f in m.files if f.root == "torch_hub")
    for m in MODELS.values()
    if any(f.root == "torch_hub" for f in m.files)
}


def hub_files() -> dict[str, ModelFile]:
    """Every pinned torch.hub checkpoint, by the address torch.hub fetches."""
    return {f.url: f for m in MODELS.values() for f in m.files if f.root == "torch_hub"}


# The stems a person chooses a model for. "other" is the residual and
# lead/backing the Karaoke 2 split, so neither is chosen.
SELECTABLE_STEMS: tuple[str, ...] = ("vocals", "drums", "bass", "guitar", "piano")

# What each stem may be separated with, in the order Settings lists them.
# Stem Fission after what StemDeck fetches itself, DeFormer last: offered for
# every stem.
CHOICES: dict[str, tuple[str, ...]] = {
    "vocals": (
        "htdemucs_6s",
        "kim_mel_roformer",
        "stem_fission_small",
        "stem_fission_large",
        "deformer_m",
        "deformer_s",
    ),
    "drums": (
        "htdemucs_6s",
        "htdemucs_ft",
        "stem_fission_small",
        "stem_fission_large",
        "deformer_m",
        "deformer_s",
    ),
    "bass": (
        "htdemucs_6s",
        "htdemucs_ft",
        "stem_fission_small",
        "stem_fission_large",
        "deformer_m",
        "deformer_s",
    ),
    "guitar": ("htdemucs_6s", "deformer_m", "deformer_s"),
    "piano": ("htdemucs_6s", "deformer_m", "deformer_s"),
}

# What "auto" picks, best first. htdemucs_ft is never recommended: 0.6 dB
# better drums and bass for 3.7 times the CPU time is the user's trade to make.
# DeFormer is never here either: its weights are the person's own download
# under a non-commercial licence, so only the person may choose it. Nor is Stem
# Fission: "auto" never picks it (recommend_on is empty, it is not speed tested)
# until a listening test says otherwise.
PREFERENCE: dict[str, tuple[str, ...]] = {
    "vocals": ("kim_mel_roformer", "htdemucs_6s"),
    "drums": ("htdemucs_6s",),
    "bass": ("htdemucs_6s",),
    "guitar": ("htdemucs_6s",),
    "piano": ("htdemucs_6s",),
}

# The stems nobody chooses a model for, and what makes them.
FIXED: dict[str, str] = {"lead_backing": "uvr_karaoke_2", "other": "residual"}

# The Demucs model a deployment pinned with STEMDECK_DEMUCS_MODEL. When it is
# not one of the models above, every stem is separated with it, as before this
# registry existed, and Settings shows the stems as set by the deployment.
BASE = DEMUCS_MODEL

# What a stem falls back to when no preference fits (an unexpected device).
_FALLBACK = "htdemucs_6s"

# The file audio-separator keeps the MelBandRoformer class in. An internal
# module: if a release moves it, Kim reads as unavailable rather than failing
# a job part way.
_ROFORMER_FILE = ("separator", "uvr_lib_v5", "roformer", "mel_band_roformer.py")
# The one beside it holding BSRoformer, which a model the person added may use.
_BS_ROFORMER_FILE = ("separator", "uvr_lib_v5", "roformer", "bs_roformer.py")
_ARCH_FILES: dict[str, tuple[str, ...]] = {
    "mel_band_roformer": _ROFORMER_FILE,
    "bs_roformer": _BS_ROFORMER_FILE,
}

# What runs a model the person added: a RoFormer pass on the mix, always.
USER_ENGINE: Engine = "user_roformer"
# The GPU real-time factor of a model the person added, which only its CPU
# dry run measured: that CPU figure times Kim's GPU-to-CPU ratio (both are
# RoFormers), served as an estimate.
_USER_GPU_PER_CPU = 0.143 / 3.40


def deployment_pinned() -> bool:
    """Whether the deployment's base model is outside the registry."""
    return BASE not in MODELS


def _package_dirs(name: str) -> list[Path]:
    """The folders of top-level package ``name``, found without importing it."""
    try:
        spec = importlib.util.find_spec(name)
    except (ImportError, ValueError):
        return []
    if spec is None or not spec.submodule_search_locations:
        return []
    return [Path(p) for p in spec.submodule_search_locations]


def _requirement_met(requires: str) -> bool:
    if requires == "torch":
        return bool(_package_dirs("torch")) and bool(_package_dirs("demucs"))
    if requires == "audio_separator":
        return roformer_arch_available("mel_band_roformer")
    if requires == "deformer":
        return deformer_installed()
    if requires == "stem_fission":
        return stem_fission_installed()
    return False


# DeFormer's code needs torch 2.6 or later (its own requirement), and Intel
# macOS has torch 2.2.2. Below this DeFormer reads as unavailable.
DEFORMER_MIN_TORCH = (2, 6)
# The vendored code's entry file (app/pipeline/deformer.py INFERENCE_FILE,
# which a test keeps equal): looked at, never imported, from here.
DEFORMER_CODE = (
    Path(__file__).resolve().parent.parent
    / "_vendor"
    / "deformer"
    / "src"
    / "deformer"
    / "inference.py"
)


def _torch_version() -> tuple[int, int] | None:
    """torch's (major, minor) from its installed metadata, never importing it."""
    import importlib.metadata

    try:
        version = importlib.metadata.version("torch")
    except importlib.metadata.PackageNotFoundError:
        return None
    parts: list[int] = []
    for piece in version.split("+")[0].split(".")[:2]:
        digits = ""
        for ch in piece:
            if not ch.isdigit():
                break
            digits += ch
        parts.append(int(digits) if digits else 0)
    while len(parts) < 2:
        parts.append(0)
    return parts[0], parts[1]


def deformer_installed() -> bool:
    """Whether this install can run DeFormer once the person's weights are
    set up: torch is there at DEFORMER_MIN_TORCH or later, and so is the
    vendored code. Imports neither."""
    try:
        if not _package_dirs("torch") or not DEFORMER_CODE.is_file():
            return False
    except OSError:
        return False
    version = _torch_version()
    return version is not None and version >= DEFORMER_MIN_TORCH


# Stem Fission's code needs torch 2.6 or later (nn.RMSNorm, scaled dot product
# attention, complex STFT as the spike ran it); Intel macOS has torch 2.2.2, so
# it reads as unavailable there. Not verified on that machine.
STEM_FISSION_MIN_TORCH = (2, 6)
# The vendored code's entry file, looked at, never imported, from here.
STEM_FISSION_CODE = (
    Path(__file__).resolve().parent.parent
    / "_vendor"
    / "stem_fission"
    / "src"
    / "stem_fission"
    / "pipeline.py"
)


def stem_fission_installed() -> bool:
    """Whether this install can run Stem Fission once its weights are
    downloaded: torch is there at STEM_FISSION_MIN_TORCH or later, and so is
    the vendored code. Imports neither."""
    try:
        if not _package_dirs("torch") or not STEM_FISSION_CODE.is_file():
            return False
    except OSError:
        return False
    version = _torch_version()
    return version is not None and version >= STEM_FISSION_MIN_TORCH


def roformer_arch_available(arch: str) -> bool:
    """Whether this install has torch and audio-separator's class file for
    ``arch`` ("mel_band_roformer" or "bs_roformer"). Never imports them."""
    parts = _ARCH_FILES.get(arch)
    if parts is None:
        return False
    try:
        if not _package_dirs("torch"):
            return False
        return any(d.joinpath(*parts).is_file() for d in _package_dirs("audio_separator"))
    except OSError:
        return False


def _user_models():
    """app.core.user_models, imported when first needed. The server is the
    only reader of that store; the worker never calls this."""
    from app.core import user_models

    return user_models


def is_user_model(model_id: object) -> bool:
    """Whether ``model_id`` has the shape of a model the person added. Shape
    only: whether it is there and can run is user_model_usable()."""
    return isinstance(model_id, str) and USER_MODEL_ID_RE.match(model_id) is not None


def engine_of(model_id: str) -> Engine:
    """What runs ``model_id``: the registry's engine for a built-in model,
    "user_roformer" for a model the person added, and "demucs" for any other
    id (a deployment's base model, STEMDECK_DEMUCS_MODEL)."""
    model = MODELS.get(model_id)
    if model is not None:
        return model.engine
    if is_user_model(model_id):
        return USER_ENGINE
    return "demucs"


def plan_uses_demucs(plan: Mapping[str, str] | None) -> bool:
    """Whether any stem of ``plan`` is produced by a Demucs model.

    Separation quality (shifts) changes the Demucs passes only, so it matters
    only then. An empty or missing plan is the base model, which is Demucs."""
    if not plan:
        return True
    return any(
        engine_of(model_id) == "demucs" for model_id in plan.values() if isinstance(model_id, str)
    )


def single_deformer(plan: Mapping[str, str] | None) -> str | None:
    """The DeFormer ``plan`` names for every selectable stem, when it names
    the same one for all five, else None. Only such a plan makes the part
    files (app.core.stem_parts): a family's parts add up to their parent only
    when one pass of one model made both."""
    if not plan:
        return None
    models = {plan.get(stem) for stem in SELECTABLE_STEMS}
    if len(models) != 1:
        return None
    (model_id,) = models
    if not isinstance(model_id, str) or engine_of(model_id) != "deformer":
        return None
    return model_id


def promote_for_parts(plan: Mapping[str, str]) -> dict[str, str]:
    """``plan`` made to keep DeFormer's parts: one DeFormer for all five
    selectable stems. A song's parts add up to their parent only when one pass
    of one model made both (single_deformer), so a job that must make parts
    runs DeFormer for the whole song and every stem comes from that pass.
    The model is the one ``plan`` already names for a stem: the larger when
    both sizes are named, else the one named. A plan with no DeFormer in it is
    returned unchanged (nothing here can run one). Always a new dict."""
    out = dict(plan)
    named = [
        plan[stem]
        for stem in SELECTABLE_STEMS
        if isinstance(plan.get(stem), str) and engine_of(plan[stem]) == "deformer"
    ]
    if not named:
        return out
    pick = "deformer_m" if "deformer_m" in named else named[0]
    return dict.fromkeys(SELECTABLE_STEMS, pick)


def user_model_entry(model_id: str) -> dict | None:
    """The store's public record of a model the person added, or None when
    there is none by that id."""
    if not is_user_model(model_id):
        return None
    return _user_models().get(model_id)


def user_model_usable(model_id: str) -> bool:
    """Whether a model the person added can run now: checked, its file as
    recorded, its packages installed (the store decides), and the class file
    of its own architecture there too (the store checks MelBandRoformer's, the
    one Kim needs; a BS-RoFormer needs bs_roformer.py beside it)."""
    if not is_user_model(model_id):
        return False
    store = _user_models()
    if not store.usable(model_id):
        return False
    rec = store.record(model_id)
    return isinstance(rec, Mapping) and roformer_arch_available(str(rec.get("arch")))


def user_model_name(model_id: str) -> str | None:
    """The name of a model the person added, or None."""
    if not is_user_model(model_id):
        return None
    return _user_models().name_of(model_id)


def user_worker_spec(model_id: str) -> dict:
    """What the separation worker needs to run a model the person added, for
    its request line: the worker never reads the store itself."""
    return _user_models().worker_spec(model_id)


def user_model_rtf(model_id: str, device: str) -> float | None:
    """Seconds of work per second of audio for a model the person added on
    ``device``: what its CPU dry run measured, scaled by _USER_GPU_PER_CPU
    off the CPU. None when the store holds no measure."""
    entry = user_model_entry(model_id)
    rtf = _entry_cpu_rtf(entry) if isinstance(entry, Mapping) else None
    if rtf is None:
        return None
    return rtf if device == "cpu" else rtf * _USER_GPU_PER_CPU


def _positive(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if 0 < value < float("inf") else None


def choices_for(stem: str) -> tuple[str, ...]:
    """What ``stem`` may be separated with: the built-in choices, then the
    usable models the person added that declare it, in the order they were
    added. Empty for a stem that is not selectable. CHOICES itself never
    changes. A deployment that pins its own base model offers no added one."""
    built_in = CHOICES.get(stem)
    if built_in is None:
        return ()
    if deployment_pinned():
        return built_in
    added = tuple(m for m in _user_models().choices_for(stem) if m not in built_in)
    return built_in + added


def model_available(model_id: str) -> bool:
    """Whether this install can run ``model_id``: its packages are installed.

    Never imports them. Kim needs audio-separator's MelBandRoformer file, which
    Intel macOS does not have (audio-separator is not installed there). A
    model the person added is available while the store says it is usable.
    A model whose weights the person brings (DeFormer) also needs its terms
    accepted and its file checked in the folder they chose (brought_ready)."""
    model = MODELS.get(model_id)
    if model is None:
        return user_model_usable(model_id)
    try:
        if not _requirement_met(model.requires):
            return False
    except OSError:
        return False
    return model.brought is None or brought_ready(model_id)


def model_installable(model_id: str) -> bool:
    """Whether this install could run built-in ``model_id`` once whatever the
    person brings is set up: its packages only, for Settings to say whether
    setting up DeFormer is worth it here. The same as model_available for a
    model StemDeck fetches itself."""
    model = MODELS.get(model_id)
    if model is None:
        return False
    try:
        return _requirement_met(model.requires)
    except OSError:
        return False


def _settings():
    """app.core.settings, imported when first needed: it imports this module."""
    from app.core import settings

    return settings


def brought_terms_accepted(model_id: str) -> bool:
    """Whether the person accepted the terms of ``model_id``'s weights. Only
    DeFormer brings weights today, and one acceptance covers both sizes."""
    model = MODELS.get(model_id)
    if model is None or model.brought is None:
        return False
    return _settings().get_deformer_terms()


def brought_file(model_id: str) -> Path | None:
    """The checked weights file of ``model_id`` in the folder the person
    chose, or None: no folder, no file of that name checked there, or the file
    is no longer the size and age it was when checked. Terms aside."""
    model = MODELS.get(model_id)
    if model is None or model.brought is None:
        return None
    return _settings().get_deformer_file(model_id)


def brought_ready(model_id: str) -> bool:
    """Terms accepted, folder set, and ``model_id``'s file checked there."""
    return brought_terms_accepted(model_id) and brought_file(model_id) is not None


def deformer_worker_spec(model_id: str) -> dict:
    """What the separation worker needs to run DeFormer ``model_id``, for its
    request line's "deformer_files": {"path", "size", "sha256", "mtime_ns"}.
    The worker checks the size and age again and the SHA-256 the first time
    it reads the file. ValueError when the model is not ready here."""
    model = MODELS.get(model_id)
    if model is None or model.engine != "deformer" or model.brought is None:
        raise ValueError("not a DeFormer model")
    stamp = _settings().get_deformer_stamp(model_id) if brought_ready(model_id) else None
    if stamp is None:
        raise ValueError("the DeFormer weights are not set up")
    path, mtime_ns = stamp
    return {
        "path": str(path),
        "size": model.brought.size,
        "sha256": model.brought.sha256,
        "mtime_ns": mtime_ns,
    }


def stem_fission_worker_spec(model_id: str) -> dict:
    """What the separation worker needs to run Stem Fission ``model_id``, for
    its request line's "stem_fission_files": {"dir", "files": {<file name>:
    {"size", "sha256", "mtime_ns"}}}. The sizes and SHA-256 are the registry's
    pins; the worker checks the size and age on every job and the SHA-256 the
    first time it reads each file. ValueError when the model is not a Stem
    Fission or its weights are not all downloaded here."""
    model = MODELS.get(model_id)
    if model is None or model.engine != "stem_fission":
        raise ValueError("not a Stem Fission model")
    if not model_downloaded(model_id):
        raise ValueError("the Stem Fission weights are not downloaded")
    files: dict[str, dict] = {}
    folders: set[Path] = set()
    for f in model.files:
        path = model_path(f)
        folders.add(path.parent)
        files[path.name] = {
            "size": f.size,
            "sha256": f.sha256,
            "mtime_ns": path.stat().st_mtime_ns,
        }
    if len(folders) != 1:
        raise ValueError("the Stem Fission weights are not in one folder")
    return {"dir": str(folders.pop()), "files": files}


def weights_missing(model_id: str) -> bool:
    """Whether ``model_id`` needs weights that only Settings downloads and they
    are not all there: true for a Stem Fission not downloaded, false for every
    other model (Kim's worker fetches its checkpoint itself, and DeFormer's
    file is part of model_available)."""
    model = MODELS.get(model_id)
    return model is not None and model.engine == "stem_fission" and not model_downloaded(model_id)


def model_runnable(model_id: str) -> bool:
    """Whether a job may start a pass of ``model_id`` now: model_available and
    not weights_missing. The worker never fetches Stem Fission's weights, so a
    pass started without them would only fail. model_available alone stays what
    Settings may save as a choice, so a person can pick the model, then
    download it."""
    return model_available(model_id) and not weights_missing(model_id)


def hub_checkpoints_dir() -> Path:
    """Where torch.hub keeps checkpoints: <torch.hub.get_dir()>/checkpoints.
    Imports torch; the server has it imported already (the device probe)."""
    import torch

    return Path(torch.hub.get_dir()) / "checkpoints"


def model_path(model_file: ModelFile) -> Path:
    """Where ``model_file`` lives on disk."""
    if model_file.root == "torch_hub":
        return hub_checkpoints_dir() / model_file.relpath
    return MODELS_DIR.joinpath(*model_file.relpath.split("/"))


def model_downloaded(model_id: str) -> bool:
    """Whether ``model_id``'s weights are on disk already, so the next job
    downloads nothing for it. A file of the wrong size counts as missing. For
    weights the person brings: whether their file is checked in their folder."""
    model = MODELS.get(model_id)
    if model is not None and model.brought is not None:
        try:
            return brought_file(model_id) is not None
        except Exception:  # noqa: BLE001 -- Settings must answer; "not there" is safe
            return False
    if model is None or not model.files:
        return False
    try:
        return all(
            model_path(f).is_file() and model_path(f).stat().st_size == f.size for f in model.files
        )
    except Exception:  # noqa: BLE001 -- Settings must answer; "not downloaded" is safe
        return False


def _vram_ok(model: StemModel, vram_mb: int | None) -> bool:
    # Unknown memory (ROCm, no nvidia-smi) is taken as enough: a card that is
    # too small fails loudly and the job retries on the CPU.
    return model.min_vram_mb is None or vram_mb is None or vram_mb >= model.min_vram_mb


def _fission_fits(model: StemModel, device: str, vram_mb: int | None, ram_mb: int | None) -> bool:
    """Whether Stem Fission ``model`` may run on ``device``. CUDA (bf16): the
    card's memory reaches min_vram_mb, and memory that is not known (ROCm, no
    nvidia-smi) counts as enough, as for Kim: a card that is too small fails
    and the job falls back to htdemucs_6s. CPU (float32): only a model with
    cpu_ok (Small), and only when the system memory reaches its min_ram_mb:
    unknown memory is not enough, as for DeFormer, because too little memory
    freezes the computer rather than failing. Never MPS (complex STFT there is
    not verified), and never a device this does not know."""
    if device == "cuda":
        return _vram_ok(model, vram_mb)
    if device == "cpu":
        if not model.cpu_ok:
            return False
        return model.min_ram_mb is None or (ram_mb is not None and ram_mb >= model.min_ram_mb)
    return False


def fission_no_fit_reason(
    model_id: str, device: str, vram_mb: int | None, ram_mb: int | None
) -> str | None:
    """Why Stem Fission ``model_id`` does not fit ``device``, for Settings to
    say it: "cpu" (a model that is not offered on the processor: v1-Large),
    "vram" (a graphics card whose memory is known and under the model's
    need), "ram" (v1-Small on the processor with too little system memory, or
    memory that is not known), "device" (Apple's graphics, or a device this
    does not know). None when it fits, and for a model that is not a Stem
    Fission."""
    model = MODELS.get(model_id)
    if (
        model is None
        or model.engine != "stem_fission"
        or _fission_fits(model, device, vram_mb, ram_mb)
    ):
        return None
    if device == "cpu":
        return "cpu" if not model.cpu_ok else "ram"
    if device == "cuda":
        return "vram"
    return "device"


def fits(
    model_id: str,
    device: str,
    vram_mb: int | None,
    ram_mb: int | None,
    policy: DeformerPolicy | None = None,
) -> bool:
    """Whether a chosen model may run on ``device`` with this computer's
    memory. Only DeFormer and Stem Fission are held to it (every other model:
    always, their memory rule is the recommendation's). Stem Fission:
    _fission_fits. DeFormer: never on MPS (its STFT there is not
    verified), on a cuda GPU only when that GPU's memory reaches min_vram_mb,
    on the CPU only when the person turned that on (``policy``) and the system
    memory reaches min_ram_mb. Unknown memory is not enough: too little
    freezes the computer rather than failing. A limit the person set under
    what a pass needs free means it does not fit either."""
    model = MODELS.get(model_id)
    if model is not None and model.engine == "stem_fission":
        return _fission_fits(model, device, vram_mb, ram_mb)
    if model is None or model.engine != "deformer":
        return True
    policy = policy or DeformerPolicy()
    if device == "cuda":
        have, need = vram_mb, model.min_vram_mb
        limit, floor = policy.vram_limit_mb, model.min_free_vram_mb
    elif device == "cpu" and policy.cpu:
        have, need = ram_mb, model.min_ram_mb
        limit, floor = policy.ram_limit_mb, model.min_free_ram_mb
    else:
        return False
    if limit is not None and floor is not None and limit < floor:
        return False
    return have is not None and need is not None and have >= need


def recommended(stem: str, device: str, vram_mb: int | None) -> str:
    """The model "auto" picks for ``stem`` on ``device``: the first preference
    that is available, recommended on that device, and fits its memory."""
    if deployment_pinned():
        return BASE
    for model_id in PREFERENCE.get(stem, ()):
        model = MODELS[model_id]
        if device in model.recommend_on and _vram_ok(model, vram_mb) and model_available(model_id):
            return model_id
    return _FALLBACK


def recommendation_reason(device: str, vram_mb: int | None) -> Reason:
    """Why the vocals recommendation is what it is, as one code."""
    if device == "mps":
        return "mps"
    if device != "cuda":
        return "cpu"
    kim = MODELS["kim_mel_roformer"]
    if not model_available(kim.id):
        return "unavailable"
    if not _vram_ok(kim, vram_mb):
        return "low-vram"
    return "gpu"


def resolve(
    choices: Mapping[str, object] | None,
    device: str,
    vram_mb: int | None,
    ram_mb: int | None = None,
    policy: DeformerPolicy | None = None,
) -> dict[str, str]:
    """The model each selectable stem is separated with on ``device``.

    "auto", an unknown id, a model that does not supply that stem and one that
    is not available here all resolve to the recommendation, so a job always
    runs something this install has (model_runnable: a Stem Fission whose
    weights are not downloaded yet is not one). A model the person added counts only
    while it is usable and declares that stem (choices_for). A DeFormer that
    does not fit this computer (fits: MPS, or less GPU or system memory than
    it needs, or memory not known) resolves to the recommendation too. Always the five
    SELECTABLE_STEMS keys."""
    if deployment_pinned():
        return {stem: BASE for stem in SELECTABLE_STEMS}
    choices = choices if isinstance(choices, Mapping) else {}
    plan: dict[str, str] = {}
    for stem in SELECTABLE_STEMS:
        choice = choices.get(stem)
        if (
            isinstance(choice, str)
            and choice in choices_for(stem)
            and model_runnable(choice)
            and fits(choice, device, vram_mb, ram_mb, policy)
        ):
            plan[stem] = choice
        else:
            plan[stem] = recommended(stem, device, vram_mb)
    return plan


def passes(plan: Mapping[str, str]) -> list[tuple[str, PassInput, tuple[str, ...]]]:
    """The separation passes ``plan`` needs, in the order they run.

    Each is (model id, what it separates, the stems taken from it). The
    RoFormer passes (Kim, and every model the person added) and the DeFormer
    pass each run on the mix first; the Demucs models then run on the rest
    (the mix minus the stems those passes kept), or on the mix when no such
    pass ran. One
    pass per distinct model, stems in SELECTABLE_STEMS order. engine_of()
    decides: an id that is neither built in nor added by the person (a
    deployment's base model) is run as Demucs."""
    order: list[str] = []
    stems_of: dict[str, list[str]] = {}
    for stem in SELECTABLE_STEMS:
        model_id = plan.get(stem)
        if not isinstance(model_id, str):
            continue
        if model_id not in stems_of:
            order.append(model_id)
            stems_of[model_id] = []
        stems_of[model_id].append(stem)

    first = [m for m in order if engine_of(m) != "demucs"]
    demucs = [m for m in order if engine_of(m) == "demucs"]
    rest: PassInput = "rest" if first else "mix"
    return [(m, "mix", tuple(stems_of[m])) for m in first] + [
        (m, rest, tuple(stems_of[m])) for m in demucs
    ]


def catalog(
    *,
    lead_backing_available: bool,
    lead_backing_reason: str | None = None,
    available: Callable[[str], bool] | None = None,
    downloaded: Callable[[str], bool] | None = None,
    include_user: bool = True,
    device: str | None = None,
    vram_mb: int | None = None,
    ram_mb: int | None = None,
    policy: DeformerPolicy | None = None,
) -> dict:
    """What Settings, Separation draws: every stem row and every model.

    "deployment" is the pinned base model when STEMDECK_DEMUCS_MODEL names one
    outside the registry, else None; every selectable stem is then fixed to it
    and no model the person added is offered. ``available`` and ``downloaded``
    default to model_available and model_downloaded, looked up when called.
    ``include_user`` False leaves the models the person added out: the
    payload Settings falls back to when working out the models failed.
    ``lead_backing_reason`` is the code /api/health gives for a Lead + Backing
    that cannot be made (app.core.vocal_split_outcome), so the row says the
    same reason; None when it can, or when the reason is not known.

    A built-in model whose weights the person brings (DeFormer) says so:
    "brought": true, "requires_terms": true, "terms_accepted", "installable"
    (this install could run it once set up), "weights_file" and
    "weights_bytes" (the file and its size the person downloads), and
    "native" (its twelve slots), "min_vram_mb" and "min_ram_mb" (what it
    needs), and, when ``device`` is given, "fits": whether it may run there
    with ``vram_mb`` and ``ram_mb``. A Stem Fission says "fits" the same way,
    with "fits_reason" ("cpu", "vram", "ram", "device" or None), "min_vram_mb",
    "min_ram_mb" and "cpu_ok", and stays "available" before its weights are downloaded:
    "downloaded" says whether they are. Never a path. Every other built-in says
    "brought": false and "requires_terms": false.

    A model the person added is listed while it is usable, after the built-in
    choices of each stem it declares; one being checked or refused is in the
    My models list only. Its entry says "user": true, its declared stems, the
    licence its source declared (advisory, never checked), the CPU real-time
    factor its dry run measured, and a GPU one estimated from it
    ("estimated": true).
    """
    available = available or model_available
    downloaded = downloaded or model_downloaded
    pinned = deployment_pinned()
    added: list[dict] = []
    if include_user and not pinned:
        added = [
            e
            for e in _user_models().list_models()
            if e.get("usable") is True and is_user_model(e.get("id"))
        ]
    stems: list[dict] = []
    for stem in ("vocals", "lead_backing", "drums", "bass", "guitar", "piano", "other"):
        if stem == "lead_backing":
            stems.append(
                {
                    "stem": stem,
                    "fixed": FIXED[stem],
                    "available": bool(lead_backing_available),
                    "reason": None if lead_backing_available else lead_backing_reason,
                }
            )
        elif stem == "other":
            stems.append({"stem": stem, "fixed": FIXED[stem]})
        elif pinned:
            stems.append({"stem": stem, "fixed": BASE})
        else:
            choices = list(CHOICES[stem])
            choices += [e["id"] for e in added if stem in _declared(e)]
            stems.append({"stem": stem, "choices": choices})
    models = {m.id: _builtin_catalog_entry(m, available, downloaded) for m in MODELS.values()}
    if device is not None:
        for model_id in BROUGHT:
            models[model_id]["fits"] = fits(model_id, device, vram_mb, ram_mb, policy)
        # Stem Fission: "fits" as for DeFormer, and why not, so the page says
        # the right reason (its memory floor and whether it runs on the CPU).
        for model_id, model in MODELS.items():
            if model.engine == "stem_fission":
                reason = fission_no_fit_reason(model_id, device, vram_mb, ram_mb)
                models[model_id]["fits"] = reason is None
                models[model_id]["fits_reason"] = reason
    for entry in added:
        models[entry["id"]] = _user_catalog_entry(entry, bool(available(entry["id"])))
    return {
        "stems": stems,
        "models": models,
        "min_vram_mb": MODELS["kim_mel_roformer"].min_vram_mb,
        "deployment": BASE if pinned else None,
    }


def _builtin_catalog_entry(
    m: StemModel, available: Callable[[str], bool], downloaded: Callable[[str], bool]
) -> dict:
    """A built-in model as catalog() lists it."""
    entry: dict = {
        "name": m.name,
        "user": False,
        # What runs it, and every stem it can supply (sorted).
        "engine": m.engine,
        "stems": sorted(m.stems),
        "license": m.license,
        "source_url": m.source_url,
        "download_bytes": m.download_bytes,
        "cpu_rtf": m.cpu_rtf,
        "gpu_rtf": m.gpu_rtf,
        "available": bool(available(m.id)),
        "downloaded": bool(downloaded(m.id)),
        "note_key": m.note_key,
        "brought": m.brought is not None,
        "requires_terms": m.brought is not None,
    }
    if m.brought is not None:
        try:
            accepted = brought_terms_accepted(m.id)
        except Exception:  # noqa: BLE001 -- Settings must answer; "not accepted" is safe
            accepted = False
        entry.update(
            terms_accepted=bool(accepted),
            installable=model_installable(m.id),
            weights_file=m.brought.name,
            weights_bytes=m.brought.size,
            native=list(m.native),
            min_vram_mb=m.min_vram_mb,
            min_ram_mb=m.min_ram_mb,
        )
    if m.engine == "stem_fission":
        entry.update(min_vram_mb=m.min_vram_mb, min_ram_mb=m.min_ram_mb, cpu_ok=m.cpu_ok)
    return entry


def _declared(entry: Mapping) -> list[str]:
    """The selectable stems a store entry declares, in SELECTABLE_STEMS order."""
    stems = entry.get("stems")
    stems = stems if isinstance(stems, (list, tuple)) else ()
    return [s for s in SELECTABLE_STEMS if s in stems]


def _entry_cpu_rtf(entry: Mapping) -> float | None:
    """The CPU real-time factor a store entry's dry run measured: "cpu_rtf"
    in a public entry, "check"."cpu_rtf" in a stored one."""
    rtf = entry.get("cpu_rtf")
    if rtf is None and isinstance(entry.get("check"), Mapping):
        rtf = entry["check"].get("cpu_rtf")
    return _positive(rtf)


def _user_catalog_entry(entry: Mapping, is_available: bool) -> dict:
    """A usable model the person added, as catalog() lists it."""
    cpu_rtf = _entry_cpu_rtf(entry)
    source = entry.get("source")
    licence = source.get("license_declared") if isinstance(source, Mapping) else None
    size = entry.get("size")
    return {
        "name": str(entry.get("name") or entry["id"]),
        "user": True,
        "engine": USER_ENGINE,
        "stems": _declared(entry),
        "license": licence if isinstance(licence, str) and licence else None,
        "source_url": None,
        "download_bytes": 0,
        "size": size if isinstance(size, int) and not isinstance(size, bool) else None,
        "cpu_rtf": cpu_rtf,
        "gpu_rtf": cpu_rtf * _USER_GPU_PER_CPU if cpu_rtf is not None else None,
        "estimated": True,
        "available": is_available,
        "downloaded": True,
        "note_key": None,
    }
