# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.

"""Rotary position embeddings shared by the encoder and the separator."""

import torch
from torch import Tensor


def rotary_embedding(angles: Tensor) -> Tensor:
    """Returns the complex numbers that rotate by ``angles`` [length, head_dim / 2]."""
    return torch.polar(torch.ones_like(angles), angles)


def apply_rotary(x: Tensor, rotary: Tensor) -> Tensor:
    """Rotates each pair of adjacent channels of ``x`` [..., length, head_dim]."""
    pairs = torch.view_as_complex(x.float().unflatten(-1, (-1, 2)))
    return torch.view_as_real(pairs * rotary).flatten(-2).type_as(x)
