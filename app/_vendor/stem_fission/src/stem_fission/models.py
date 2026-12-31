# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.

"""The released models and their weights.

Rewritten for StemDeck from upstream stem_fission/models.py: MODELS and Model
are unchanged; load_pretrained reads a local file only (it downloads nothing).
StemDeck has already verified each file by size and SHA-256 before the
worker gets here.
"""

from dataclasses import dataclass
from pathlib import Path
from typing import TypeVar

import torch
from torch import nn

from stem_fission.encoder import EncoderConfig
from stem_fission.separator import SeparatorConfig

Module = TypeVar("Module", bound=nn.Module)


@dataclass(frozen=True)
class Model:
    """A released model.

    Attributes:
        stems: Names of the stems, in the order they are returned.
        encoder: Configuration of the audio encoder.
        encoder_weights: Checkpoint of the audio encoder.
        separator: Configuration shared by the model's separators.
        separator_weights: Checkpoint of each separator, keyed by its output stems in order.
        residual: Stem computed as the input minus every separated stem, if any.
        extend_edges: Whether songs are extended by reflection beyond both ends.
        default_quality: Quality setting used unless another one is chosen.
    """

    stems: tuple[str, ...]
    encoder: EncoderConfig
    encoder_weights: str
    separator: SeparatorConfig
    separator_weights: dict[tuple[str, ...], str]
    residual: str | None = None
    extend_edges: bool = True
    default_quality: str = "highest"


MODELS = {
    "v1-Large": Model(
        stems=("vocals", "drums", "bass", "other"),
        encoder=EncoderConfig(dim=1280, depth=32),
        encoder_weights="stem-fission-v1-Large-encoder-8045edcd.pt",
        separator=SeparatorConfig(
            stems=1,
            dim=512,
            heads=8,
            bands=256,
            spectral_dim=192,
            spectral_heads=8,
            feature_layers=33,
            refinement_passes=3,
        ),
        separator_weights={
            ("vocals",): "stem-fission-v1-Large-vocals-9b7b98a7.pt",
            ("drums",): "stem-fission-v1-Large-drums-d6cba0a7.pt",
            ("bass",): "stem-fission-v1-Large-bass-ebeedc44.pt",
        },
        residual="other",
    ),
    "v1-Small": Model(
        stems=("vocals", "drums", "bass", "other"),
        encoder=EncoderConfig(dim=1024, depth=24),
        encoder_weights="stem-fission-v1-Small-encoder-da2aaa09.pt",
        separator=SeparatorConfig(
            stems=4,
            dim=384,
            heads=6,
            bands=128,
            spectral_dim=128,
            spectral_heads=4,
            feature_layers=25,
            strides=(1, 2, 4, 8, 8, 4, 2, 1),
            conv_kernel=9,
            value_gain=True,
        ),
        separator_weights={
            ("drums", "bass", "other", "vocals"): "stem-fission-v1-Small-separator-967e9642.pt",
        },
        default_quality="medium",
    ),
    "dereverb-v1-Large": Model(
        stems=("vocals", "reverb"),
        encoder=EncoderConfig(dim=1280, depth=32, loudest_channel=True),
        encoder_weights="stem-fission-dereverb-v1-Large-encoder-1b0c2502.pt",
        separator=SeparatorConfig(
            stems=1,
            dim=512,
            heads=8,
            bands=256,
            spectral_dim=192,
            spectral_heads=8,
            feature_layers=33,
            value_gain=True,
            band_bias=True,
        ),
        separator_weights={("vocals",): "stem-fission-dereverb-v1-Large-separator-c089cc9b.pt"},
        residual="reverb",
        extend_edges=False,
    ),
}


def load_pretrained(
    module: type[Module],
    config: EncoderConfig | SeparatorConfig,
    weights: str,
    *,
    device: torch.device,
    dtype: torch.dtype,
    weights_dir: str | Path | None = None,
) -> Module:
    """Builds ``module(config)`` with the released weights file ``weights`` in ``weights_dir``."""
    if weights_dir is None:
        raise ValueError("weights_dir is required: StemDeck never downloads these weights here")
    checkpoint = Path(weights_dir) / weights
    state = torch.load(str(checkpoint), map_location="cpu", weights_only=True)
    with torch.device("meta"):
        model = module(config)
    model.load_state_dict({name: tensor.to(device, dtype) for name, tensor in state.items()}, assign=True)
    return model.eval().requires_grad_(False)
