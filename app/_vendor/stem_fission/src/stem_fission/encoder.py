# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.

"""Audio encoder: a transformer over log-mel patches whose features condition the separator."""

import math
from dataclasses import dataclass

import torch
import torch.nn.functional as F
from torch import Tensor, nn
from torchaudio.functional import melscale_fbanks, resample

from stem_fission import separator
from stem_fission.rotary import apply_rotary, rotary_embedding

SAMPLE_RATE = 24000
N_FFT = 1024
HOP_LENGTH = 240
N_MELS = 128
MEL_MEAN = -4.089994845986366
MEL_STD = 2.0242277159094813

# Each token covers a patch of 4 spectrogram frames by 16 mel bins.
PATCH_SIZE = (4, 16)
PATCHES_PER_STEP = N_MELS // PATCH_SIZE[1]
STEP_LENGTH = PATCH_SIZE[0] * HOP_LENGTH

POOLED_DIM = 128
FEATURE_DIM = PATCHES_PER_STEP * POOLED_DIM


@dataclass(frozen=True)
class EncoderConfig:
    dim: int
    depth: int
    heads: int = 16
    loudest_channel: bool = False  # encode the louder channel instead of the mean of both


def log_mel_spectrogram(audio: Tensor) -> Tensor:
    """Maps mono ``audio`` [batch, samples] at ``SAMPLE_RATE`` to [batch, samples // HOP_LENGTH, N_MELS]."""
    padding = (N_FFT - HOP_LENGTH) // 2
    audio = F.pad(audio, (padding, padding), mode="reflect")
    window = torch.hann_window(N_FFT, device=audio.device)
    spectrum = torch.stft(audio, N_FFT, HOP_LENGTH, window=window, center=False, return_complex=True)
    magnitude = torch.view_as_real(spectrum).square().sum(-1).add(1e-9).sqrt()
    with audio.device:
        filters = melscale_fbanks(N_FFT // 2 + 1, 0.0, SAMPLE_RATE / 2, N_MELS, SAMPLE_RATE, "slaney", "slaney")
    mel = magnitude.transpose(1, 2) @ filters
    return (mel.clamp(min=1e-5).log() - MEL_MEAN) / MEL_STD


class EncoderBlock(nn.Module):
    """Pre-norm self-attention followed by a gated feed-forward layer."""

    def __init__(self, dim: int, heads: int) -> None:
        super().__init__()
        self.heads = heads
        self.attention_norm = nn.LayerNorm(dim)
        self.qkv = nn.Linear(dim, 3 * dim)
        self.attention_out = nn.Linear(dim, dim)
        self.feed_forward_norm = nn.LayerNorm(dim)
        self.feed_forward_in = nn.Linear(dim, 8 * dim)
        self.feed_forward_out = nn.Linear(4 * dim, dim)

    def forward(self, x: Tensor, rotary: Tensor) -> Tensor:
        qkv = self.qkv(self.attention_norm(x)).unflatten(-1, (3, self.heads, -1))
        q, k, v = qkv.permute(2, 0, 3, 1, 4)
        attended = F.scaled_dot_product_attention(apply_rotary(q, rotary), apply_rotary(k, rotary), v)
        x = x + self.attention_out(attended.transpose(1, 2).flatten(-2))

        gate, value = self.feed_forward_in(self.feed_forward_norm(x)).chunk(2, dim=-1)
        return x + self.feed_forward_out(F.silu(gate) * value)


class AudioEncoder(nn.Module):
    """Encodes stereo audio into the features of every layer at the separator's frame rate."""

    def __init__(self, config: EncoderConfig) -> None:
        super().__init__()
        self.config = config
        self.patch_embedding = nn.Conv2d(1, config.dim, kernel_size=PATCH_SIZE, stride=PATCH_SIZE)
        self.patch_norm = nn.LayerNorm(config.dim)
        self.blocks = nn.ModuleList(EncoderBlock(config.dim, config.heads) for _ in range(config.depth))
        self.norm = nn.LayerNorm(config.dim)

    def forward(self, audio: Tensor) -> Tensor:
        """Encodes ``audio`` [batch, channels, samples] at the separator's sample rate.

        Returns layer-normalized features [batch, frames, layers, FEATURE_DIM] for the
        separator frames that start within the audio.
        """
        frames = math.ceil(audio.shape[-1] / separator.HOP_LENGTH)
        mono = resample(self._downmix(audio), separator.SAMPLE_RATE, SAMPLE_RATE)
        mono = F.pad(mono, (0, max(0, STEP_LENGTH - mono.shape[-1])))  # at least one step
        features = self._encode(log_mel_spectrogram(mono).to(self.norm.weight.dtype))
        return F.layer_norm(self._interpolate(features, frames), (FEATURE_DIM,))

    def _downmix(self, audio: Tensor) -> Tensor:
        if self.config.loudest_channel:
            loudest = audio.square().sum(-1).argmax(1)
            return audio[torch.arange(len(audio), device=audio.device), loudest]
        return audio.mean(1)

    def _encode(self, mel: Tensor) -> Tensor:
        """Maps ``mel`` [batch, frames, N_MELS] to [batch, steps, layers, FEATURE_DIM]."""
        x = self.patch_embedding(mel.unsqueeze(1)).permute(0, 2, 3, 1)  # [batch, steps, patches, dim]
        rotary = self._rotary(x.shape[1], x.device)
        x = self.patch_norm(x.flatten(1, 2))
        features = [self._pool(x)]
        for block in self.blocks[:-1]:
            x = block(x, rotary)
            features.append(self._pool(x))
        x = self.norm(self.blocks[-1](x, rotary))
        features.append(self._pool(x))
        return torch.stack(features, dim=2)

    def _rotary(self, steps: int, device: torch.device) -> Tensor:
        """Rotary embedding of the (step, patch) grid.

        Half of each head encodes either axis, at frequencies of 1 to 112 turns over the grid.
        """
        head_dim = self.config.dim // self.config.heads
        exponents = torch.linspace(0, math.log2(112), head_dim // 4, device=device)
        frequencies = torch.pi * 2**exponents
        step = torch.linspace(-1, 1, steps, device=device)[:, None, None] * frequencies
        patch = torch.linspace(-1, 1, PATCHES_PER_STEP, device=device)[None, :, None] * frequencies
        return rotary_embedding(torch.cat(torch.broadcast_tensors(step, patch), dim=-1).flatten(0, 1))

    def _pool(self, x: Tensor) -> Tensor:
        """Averages the channels of each patch down to ``POOLED_DIM`` and joins the patches of a step."""
        pooled = x.unflatten(-1, (POOLED_DIM, -1)).mean(-1)
        return pooled.unflatten(1, (-1, PATCHES_PER_STEP)).flatten(-2)

    def _interpolate(self, features: Tensor, frames: int) -> Tensor:
        """Linearly interpolates ``features`` from encoder steps to separator frames."""
        last_step = features.shape[1] - 1
        seconds = torch.arange(frames, device=features.device) * (separator.HOP_LENGTH / separator.SAMPLE_RATE)
        position = (seconds * SAMPLE_RATE - (STEP_LENGTH - 1) / 2) / STEP_LENGTH
        position = position.clamp(0, last_step)
        left = position.long()
        right = (left + 1).clamp(max=last_step)
        weight = (position - left).to(features.dtype)
        return torch.lerp(features[:, left], features[:, right], weight[:, None, None])
