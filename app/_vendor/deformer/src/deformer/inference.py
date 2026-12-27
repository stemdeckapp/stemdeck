# Copyright (c) Meta Platforms, Inc. and affiliates.
# All rights reserved.
#
# This source code is licensed under the license found in the
# LICENSE file in the root directory of this source tree.
#
# Rewritten by StemDeck from deformer/inference.py at the commit NOTICE names. Kept: the release
# checkpoint format, load_model's weights_only read, and the overlap-add (window starts, the
# floored periodic Hann weight, division by the realised weight sum). Changed: the checkpoint's
# config is checked field by field before a model is built from it; no http(s) or torch.hub
# path; no resampling, no mono-to-stereo, no audio file reading or writing; the separator takes
# an explicit bf16 flag, a subset of stems (only those are accumulated), a progress callback per
# batch, a cancel callback, an accumulator the caller may supply and a limit on the slots decoded
# at once. NOTICE lists every change.
"""Whole-song inference for StemDeck's separation worker: the checkpoint and the overlap-add.

The network only accepts its native window (`segment_samples`, 4 s), so a song is cut into
windows with an overlap, each window is separated, weighted by a floored Hann window, and the
sum is divided by the realised sum of window weights, which makes the first and last
half-window exact whatever the overlap.

The caller hands audio already at the model's rate and channel count (StemDeck decodes every
song to 44.1 kHz stereo) and writes the stems itself.
"""
from __future__ import annotations

import dataclasses
import math
import typing as tp
from pathlib import Path

import torch

from .model import SLOT_NAMES, DeFormer, DeFormerConfig

CHECKPOINT_FORMAT_VERSION = 1
# DeFormerConfig fields that only trade memory for compute in training (activation
# checkpointing). They do not change the weights or the outputs; release checkpoints leave them
# out, and a checkpoint that carries them is built with them off.
TRAINING_ONLY_FIELDS = ("n_checkpointed", "checkpoint_fusion")

# Bounds on what a checkpoint's config may ask for. The released models sit well inside them
# (DeFormer-M: dims [4, 256, 768], slot_width 768, 12 De-Mix layers); a config outside them is
# refused before any module is built, so a crafted file cannot make the worker allocate a model
# of any size it likes.
MAX_WIDTH = 4096
MAX_DEMIX_LAYERS = 64
MAX_LEVELS = 4
MAX_SEGMENT_SAMPLES = 44100 * 30
MAX_NFFT = 16384
MAX_BAND_STEP = 64
MAX_BAND_DEPTH = 16
MAX_RATIO = 64.0


class CheckpointError(ValueError):
    """The checkpoint cannot be used. ``code``: "format" (not a release checkpoint, or a newer
    format), "config" (the architecture is not one this code may build) or "weights" (the
    weights do not fit the architecture)."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"DeFormer checkpoint refused ({code}): {message}")
        self.code = code


class Cancelled(Exception):
    """The cancel callback asked the separation to stop."""


def _int(value: object, low: int, high: int, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise CheckpointError("config", f"{name} must be an integer in [{low}, {high}]")
    return value


def _number(value: object, low: float, high: float, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise CheckpointError("config", f"{name} must be a number")
    if not math.isfinite(value) or not low < value <= high:
        raise CheckpointError("config", f"{name} must be in ({low}, {high}]")
    return float(value)


def _list(value: object, length: tp.Tuple[int, int], name: str) -> list:
    if not isinstance(value, (list, tuple)) or not length[0] <= len(value) <= length[1]:
        raise CheckpointError("config", f"{name} must be a list of {length[0]} to {length[1]} items")
    return list(value)


def check_config(config: object) -> DeFormerConfig:
    """The DeFormerConfig a checkpoint's ``config`` describes, every field checked first: only
    DeFormerConfig's own fields, each of its type and inside the bounds above, the twelve slots
    in the order StemDeck maps them, 44.1 kHz stereo. Raises CheckpointError("config")."""
    if not isinstance(config, dict):
        raise CheckpointError("config", "config must be a mapping")
    known = {f.name for f in dataclasses.fields(DeFormerConfig)}
    unknown = [k for k in config if not isinstance(k, str) or k not in known]
    if unknown:
        raise CheckpointError("config", "config holds fields DeFormerConfig does not have")
    defaults = DeFormerConfig()

    def get(name: str) -> object:
        return config.get(name, getattr(defaults, name))

    sources = _list(get("sources"), (len(SLOT_NAMES), len(SLOT_NAMES)), "sources")
    if tuple(sources) != SLOT_NAMES:
        raise CheckpointError("config", "sources must be the twelve DeFormer slots in order")
    if _int(get("sample_rate"), 1, 384000, "sample_rate") != 44100:
        raise CheckpointError("config", "sample_rate must be 44100")
    if _int(get("audio_channels"), 1, 8, "audio_channels") != 2:
        raise CheckpointError("config", "audio_channels must be 2")
    segment = _int(get("segment_samples"), 1024, MAX_SEGMENT_SAMPLES, "segment_samples")
    dims = [_int(d, 1, MAX_WIDTH, "dims") for d in _list(get("dims"), (2, MAX_LEVELS + 1), "dims")]
    if dims[0] != 4:
        raise CheckpointError("config", "dims[0] must be 4 (re/im of two channels)")
    nfft = _int(get("nfft"), 16, MAX_NFFT, "nfft")
    hop = _int(get("hop_size"), 1, nfft, "hop_size")
    ratios = [_number(r, 0.0, 1.0, "band_ratios") for r in _list(get("band_ratios"), (3, 3), "band_ratios")]
    if abs(sum(ratios) - 1.0) > 1e-3:
        raise CheckpointError("config", "band_ratios must add up to 1")
    strides = [_int(s, 1, MAX_BAND_STEP, "band_strides") for s in _list(get("band_strides"), (3, 3), "band_strides")]
    kernels = [_int(k, 1, MAX_BAND_STEP, "band_kernels") for k in _list(get("band_kernels"), (3, 3), "band_kernels")]
    depths = [_int(d, 0, MAX_BAND_DEPTH, "band_depths") for d in _list(get("band_depths"), (3, 3), "band_depths")]
    compress = [_number(c, 0.0, MAX_RATIO, "band_compress")
                for c in _list(get("band_compress"), (3, 3), "band_compress")]
    conv_kernel = _int(get("conv_kernel"), 1, 31, "conv_kernel")
    if conv_kernel % 2 == 0:
        raise CheckpointError("config", "conv_kernel must be odd")
    slot_width = _int(get("slot_width"), 1, MAX_WIDTH, "slot_width")
    n_demix = _int(get("n_demix_layers"), 1, MAX_DEMIX_LAYERS, "n_demix_layers")
    mlp_ratio = _number(get("mlp_ratio"), 0.0, MAX_RATIO, "mlp_ratio")
    # Present only in a training checkpoint; checked, then built off (they never change outputs).
    _int(get("n_checkpointed"), 0, MAX_DEMIX_LAYERS, "n_checkpointed")
    if not isinstance(get("checkpoint_fusion"), bool):
        raise CheckpointError("config", "checkpoint_fusion must be true or false")
    return DeFormerConfig(
        sources=list(SLOT_NAMES), sample_rate=44100, audio_channels=2, segment_samples=segment,
        dims=dims, nfft=nfft, hop_size=hop, band_ratios=ratios, band_strides=strides,
        band_kernels=kernels, band_depths=depths, band_compress=compress, conv_kernel=conv_kernel,
        slot_width=slot_width, n_demix_layers=n_demix, mlp_ratio=mlp_ratio, n_checkpointed=0,
        checkpoint_fusion=False)


def load_model(checkpoint: tp.Union[str, Path], device: tp.Union[str, torch.device] = "cpu") -> DeFormer:
    """Build a DeFormer from a local release checkpoint, in eval mode on ``device``.

    Read with weights_only (tensors and plain containers, never arbitrary objects). The format
    version must be exactly 1, the config passes check_config, and the weights must be exactly
    the built model's (every key, every shape, floating point). Raises CheckpointError."""
    state = torch.load(str(checkpoint), map_location="cpu", weights_only=True)
    if not isinstance(state, dict) or set(state) != {"format_version", "config", "model"}:
        raise CheckpointError("format", "not a DeFormer release checkpoint")
    version = state["format_version"]
    if isinstance(version, bool) or not isinstance(version, int) or version != CHECKPOINT_FORMAT_VERSION:
        raise CheckpointError("format", "the checkpoint format version is not 1")
    cfg = check_config(state["config"])
    weights = state["model"]
    if not isinstance(weights, dict) or not all(
        isinstance(k, str) and isinstance(v, torch.Tensor) and v.is_floating_point()
        for k, v in weights.items()
    ):
        raise CheckpointError("weights", "the weights must be floating point tensors by name")
    model = DeFormer(cfg)
    try:
        model.load_state_dict({k: v.float() for k, v in weights.items()}, strict=True)
    except RuntimeError as exc:
        raise CheckpointError("weights", "the weights do not fit the architecture") from exc
    return model.eval().to(device)


def window_starts(n_samples: int, segment: int, overlap: float) -> tp.List[int]:
    """Start offsets of the windows covering [0, n_samples); the last one is flush with the end."""
    hop = max(1, int(round(segment * (1 - overlap))))
    starts = list(range(0, max(n_samples - segment, 0) + 1, hop))
    if starts[-1] + segment < n_samples:
        starts.append(n_samples - segment)
    return starts


def accumulator_shape(model: torch.nn.Module, n_samples: int, n_stems: int) -> tp.Tuple[int, int, int]:
    """The shape separate() sums ``n_stems`` slots of an ``n_samples`` input into: a short
    input is padded to one full window first."""
    cfg = model.cfg
    return (n_stems, cfg.audio_channels, max(n_samples, cfg.segment_samples))


@torch.no_grad()
def separate(
    model: torch.nn.Module,
    wav: torch.Tensor,
    *,
    stems: tp.Optional[tp.Sequence[str]] = None,
    overlap: float = 0.5,
    batch_size: int = 1,
    bf16: bool = True,
    on_progress: tp.Optional[tp.Callable[[int, int], None]] = None,
    should_cancel: tp.Optional[tp.Callable[[], bool]] = None,
    accumulator: tp.Optional[torch.Tensor] = None,
    slot_group: tp.Optional[int] = None,
) -> tp.Dict[str, torch.Tensor]:
    """[C, N] at the model's rate and channel count -> {slot name: [C, N]} float32 on the CPU.

    ``stems``: the slots to keep (all twelve when None); only those are accumulated, so a song
    costs one [len(stems), C, N] buffer, not twelve. ``bf16``: allow bf16 autocast in the body on
    a CUDA device (the model's body_bf16, put back afterwards). ``on_progress(done, total)``
    after every batch of windows. ``should_cancel()`` before every batch: True raises Cancelled.
    ``accumulator``: the buffer to sum into instead of a new one in memory (for example one
    backed by a file), float32 on the CPU, of accumulator_shape(), all zeros; the slots returned
    are then views of it. ``slot_group``: how many slots the decoder holds at once (all of
    ``stems`` when None): fewer need less GPU memory, for the same result. Slots that are not
    in ``stems`` are never decoded.
    """
    if not 0.0 <= overlap < 1.0:
        raise ValueError("overlap must be in [0, 1)")
    if batch_size < 1:
        raise ValueError("batch_size must be at least 1")
    if slot_group is not None and slot_group < 1:
        raise ValueError("slot_group must be at least 1")
    cfg = model.cfg
    if wav.dim() != 2 or wav.shape[0] != cfg.audio_channels:
        raise ValueError("wav must be [channels, samples] with the model's channel count")
    names = list(cfg.sources) if stems is None else list(stems)
    if not names or len(set(names)) != len(names) or any(n not in cfg.sources for n in names):
        raise ValueError("stems must be distinct slot names of the model")
    slots = [list(cfg.sources).index(n) for n in names]

    seg = cfg.segment_samples
    n = wav.shape[-1]
    # Inputs shorter than one window are zero-padded to a full window.
    wav = torch.nn.functional.pad(wav.float().cpu(), (0, max(0, seg - n)))
    starts = window_starts(wav.shape[-1], seg, overlap)
    # Overlap-add weight: a Hann window floored at 1e-2, so the first and last samples of the
    # song (covered by a single window edge) still get a non-zero weight.
    weight = torch.hann_window(seg, periodic=True).clamp_min(1e-2)
    shape = (len(names), wav.shape[0], wav.shape[-1])
    if accumulator is None:
        acc = torch.zeros(shape)
    elif (
        tuple(accumulator.shape) != shape
        or accumulator.dtype != torch.float32
        or accumulator.device.type != "cpu"
    ):
        raise ValueError("the accumulator must be float32 on the CPU, of accumulator_shape()")
    else:
        acc = accumulator
    norm = torch.zeros(wav.shape[-1])
    device = next(model.parameters()).device
    before = getattr(model, "body_bf16", True)
    model.body_bf16 = bool(bf16)
    try:
        total = len(starts)
        for i in range(0, total, batch_size):
            if should_cancel is not None and should_cancel():
                raise Cancelled()
            batch = starts[i:i + batch_size]
            chunks = torch.stack([wav[:, s:s + seg] for s in batch]).to(device)  # [b, C, seg]
            out = model(chunks, slots=slots, slot_group=slot_group).float().cpu()  # [b, k, C, seg]
            for s, kept in zip(batch, out):
                acc[..., s:s + seg] += kept * weight
                norm[s:s + seg] += weight
            del out, chunks
            if on_progress is not None:
                on_progress(min(i + batch_size, total), total)
    finally:
        model.body_bf16 = before
    # Dividing by the realised weight sum makes the result exact for any overlap; drop the padding.
    acc /= norm.clamp_min(1e-8)
    return {name: acc[k, :, :n].contiguous() for k, name in enumerate(names)}
