# Copyright (c) Meta Platforms, Inc. and affiliates.
#
# This source code is licensed under the MIT license found in the
# LICENSE file in the root directory of this source tree.

"""Separator: a transformer over time and frequency that masks the mixture's spectrogram."""

import math
from dataclasses import dataclass

import torch
import torch.nn.functional as F
from torch import Tensor, nn

from stem_fission.rotary import apply_rotary, rotary_embedding

SAMPLE_RATE = 44100
CHANNELS = 2
N_FFT = 2048
HOP_LENGTH = 441
N_FREQS = N_FFT // 2 + 1
HEAD_DIM = 64


@dataclass(frozen=True)
class SeparatorConfig:
    """Configuration of a :class:`Separator`.

    Attributes:
        stems: Number of stems the separator returns.
        dim: Width of the band tokens.
        heads: Attention heads of the transformer blocks.
        bands: Band tokens per spectrogram frame.
        spectral_dim: Width of the attention between frequency bins and bands.
        spectral_heads: Heads of the attention between frequency bins and bands.
        feature_layers: Encoder layers that condition the separator.
        feature_dim: Width of the encoder features.
        refinement_passes: Number of refinement passes with their own embedding, or 0
            for a separator that estimates the stems in a single pass.
        strides: Time stride of each axial layer.
        conv_kernel: Kernel size of the convolution in the time blocks, or 0 for none.
        value_gain: Whether attention heads add a multiple of their own values.
        band_bias: Whether attention across bands has a learned bias per pair of bands.
    """

    stems: int
    dim: int
    heads: int
    bands: int
    spectral_dim: int
    spectral_heads: int
    feature_layers: int
    feature_dim: int = 1024
    refinement_passes: int = 0
    strides: tuple[int, ...] = (1,) * 8
    conv_kernel: int = 0
    value_gain: bool = False
    band_bias: bool = False


def rms_norm(dim: int, eps: float = 1e-24) -> nn.RMSNorm:
    return nn.RMSNorm(dim, eps=eps)


class Attention(nn.Module):
    """Rotary self-attention with a sigmoid gate on the output of each head."""

    def __init__(self, dim: int, heads: int, value_gain: bool, bias_length: int = 0) -> None:
        super().__init__()
        self.heads = heads
        self.norm = rms_norm(dim)
        self.qkv = nn.Linear(dim, 3 * heads * HEAD_DIM, bias=False)
        self.gate = nn.Linear(dim, heads)
        self.out = nn.Linear(heads * HEAD_DIM, dim, bias=False)
        self.value_gain = nn.Parameter(torch.zeros(heads, 1, 1)) if value_gain else None
        self.bias = nn.Parameter(torch.zeros(heads, bias_length, bias_length)) if bias_length else None

    def forward(self, x: Tensor, rotary: Tensor) -> Tensor:
        x = self.norm(x)
        q, k, v = self.qkv(x).unflatten(-1, (3, self.heads, HEAD_DIM)).permute(2, 0, 3, 1, 4)
        attended = F.scaled_dot_product_attention(
            apply_rotary(q, rotary), apply_rotary(k, rotary), v, attn_mask=self.bias
        )
        if self.value_gain is not None:
            attended = attended + self.value_gain * v
        gated = attended.transpose(1, 2) * self.gate(x).sigmoid().unsqueeze(-1)
        return self.out(gated.flatten(-2))


class GatedConv(nn.Module):
    """Depthwise convolution along the sequence between two pointwise projections."""

    def __init__(self, dim: int, kernel_size: int) -> None:
        super().__init__()
        self.norm_in = rms_norm(dim)
        self.proj_in = nn.Linear(dim, 2 * dim)
        self.conv = nn.Conv1d(dim, dim, kernel_size, padding=kernel_size // 2, groups=dim)
        self.norm_out = rms_norm(dim)
        self.proj_out = nn.Linear(dim, dim)

    def forward(self, x: Tensor) -> Tensor:
        x = F.glu(self.proj_in(self.norm_in(x)), dim=-1)
        x = self.conv(x.transpose(1, 2)).transpose(1, 2)
        return self.proj_out(F.silu(self.norm_out(x)))


class TransformerBlock(nn.Module):
    """Residual attention, optional convolution and feed-forward layers over a sequence."""

    def __init__(self, config: SeparatorConfig, conv_kernel: int = 0, bias_length: int = 0) -> None:
        super().__init__()
        dim = config.dim
        self.attention = Attention(dim, config.heads, config.value_gain, bias_length)
        self.conv = GatedConv(dim, conv_kernel) if conv_kernel else None
        self.feed_forward = nn.Sequential(rms_norm(dim), nn.Linear(dim, 4 * dim), nn.GELU(), nn.Linear(4 * dim, dim))
        self.norm = rms_norm(dim)

    def forward(self, x: Tensor, rotary: Tensor) -> Tensor:
        x = x + self.attention(x, rotary)
        if self.conv is not None:
            x = x + self.conv(x)
        x = x + self.feed_forward(x)
        return self.norm(x)


class AxialLayer(nn.Module):
    """A transformer block along time followed by one along the bands."""

    def __init__(self, config: SeparatorConfig) -> None:
        super().__init__()
        self.time = TransformerBlock(config, conv_kernel=config.conv_kernel)
        self.band = TransformerBlock(config, bias_length=config.bands if config.band_bias else 0)

    def forward(self, x: Tensor, time_rotary: Tensor, band_rotary: Tensor) -> Tensor:
        """Updates the tokens ``x`` [batch, frames, bands, dim]."""
        batch, frames, bands, _ = x.shape
        x = self.time(x.transpose(1, 2).flatten(0, 1), time_rotary)
        x = x.unflatten(0, (batch, bands)).transpose(1, 2)
        x = self.band(x.flatten(0, 1), band_rotary)
        return x.unflatten(0, (batch, frames))


class Downsample(nn.Module):
    """Halves the frame rate of band tokens."""

    def __init__(self, dim: int) -> None:
        super().__init__()
        self.conv = nn.Conv1d(dim, dim, kernel_size=5, stride=2, padding=2, groups=dim)
        self.proj = nn.Linear(dim, dim)
        self.norm = rms_norm(dim)

    def forward(self, x: Tensor) -> Tensor:
        batch, _, bands, _ = x.shape
        x = self.conv(x.permute(0, 2, 3, 1).flatten(0, 1)).transpose(1, 2)
        x = F.silu(self.norm(self.proj(x)))
        return x.unflatten(0, (batch, bands)).transpose(1, 2)


class Upsample(nn.Module):
    """Doubles the frame rate of band tokens and adds a projection of ``skip``."""

    def __init__(self, dim: int) -> None:
        super().__init__()
        self.proj = nn.Linear(dim, dim)

    def forward(self, x: Tensor, skip: Tensor) -> Tensor:
        following = torch.cat((x[:, 1:], x[:, -1:]), dim=1)
        x = torch.stack((x, (x + following) / 2), dim=2).flatten(1, 2)
        return x[:, : skip.shape[1]] + self.proj(skip)


class SpectralAttention(nn.Module):
    """Learned queries attending over the frequency axis, followed by a gated feed-forward layer."""

    def __init__(self, dim: int, heads: int, queries: int, keys: int) -> None:
        super().__init__()
        self.heads = heads
        self.queries = nn.Parameter(torch.zeros(heads, queries, dim // heads))
        self.bias = nn.Parameter(torch.zeros(heads, queries, keys))
        self.norm = rms_norm(dim, eps=1e-6)
        self.key_value = nn.Linear(dim, 2 * dim, bias=False)
        self.out = nn.Linear(dim, dim, bias=False)
        self.feed_forward_norm = rms_norm(dim, eps=1e-6)
        self.feed_forward_in = nn.Linear(dim, 4 * dim)
        self.feed_forward_out = nn.Linear(2 * dim, dim)

    def forward(self, x: Tensor) -> Tensor:
        """Maps ``x`` [batch, frames, keys, dim] to [batch, frames, queries, dim]."""
        batch, frames, _, _ = x.shape
        key_value = self.key_value(self.norm(x)).flatten(0, 1).unflatten(-1, (self.heads, 2, -1))
        k, v = key_value.permute(3, 0, 2, 1, 4)
        q = self.queries.expand(batch * frames, -1, -1, -1)
        x = F.scaled_dot_product_attention(q, k, v, attn_mask=self.bias)
        x = self.out(x.transpose(1, 2).flatten(-2)).unflatten(0, (batch, frames))

        value, gate = self.feed_forward_in(self.feed_forward_norm(x)).chunk(2, dim=-1)
        return x + self.feed_forward_out(value * F.silu(gate))


class SpectralEncoder(nn.Module):
    """Compresses the frequency bins of each spectrogram frame into band tokens."""

    def __init__(self, config: SeparatorConfig, channels: int) -> None:
        super().__init__()
        dim = config.spectral_dim
        self.conv_in = nn.Conv2d(channels, dim, kernel_size=3, padding=1)
        self.norm_in = rms_norm(dim, eps=1e-6)
        self.attention = SpectralAttention(dim, config.spectral_heads, queries=config.bands, keys=N_FREQS)
        self.conv_out = nn.Conv2d(dim, config.dim, kernel_size=3, padding=1)
        self.norm_out = rms_norm(config.dim, eps=1e-6)

    def forward(self, spectrum: Tensor) -> Tensor:
        """Maps ``spectrum`` [batch, channels, frames, freqs] to [batch, frames, bands, dim]."""
        x = self.norm_in(self.conv_in(spectrum).permute(0, 2, 3, 1))
        x = self.attention(x).permute(0, 3, 1, 2)
        return self.norm_out(self.conv_out(x).permute(0, 2, 3, 1))


class SpectralDecoder(nn.Module):
    """Expands band tokens into the frequency bins of each spectrogram frame."""

    def __init__(self, config: SeparatorConfig, channels: int) -> None:
        super().__init__()
        dim = config.spectral_dim
        self.conv_in = nn.Conv2d(config.dim, dim, kernel_size=3, padding=1)
        self.attention = SpectralAttention(dim, config.spectral_heads, queries=N_FREQS, keys=config.bands)
        self.conv_out = nn.Conv2d(dim, channels, kernel_size=3, padding=1)

    def forward(self, x: Tensor) -> Tensor:
        """Maps ``x`` [batch, frames, bands, dim] to [batch, channels, frames, freqs]."""
        x = self.conv_in(x.permute(0, 3, 1, 2)).permute(0, 2, 3, 1)
        return self.conv_out(self.attention(x).permute(0, 3, 1, 2))


class Adapter(nn.Module):
    """Projects encoder features to a residual that is added to every band of a frame."""

    def __init__(self, config: SeparatorConfig) -> None:
        super().__init__()
        self.layer_weight = nn.Parameter(torch.zeros(config.feature_layers, config.feature_dim))
        self.layer_bias = nn.Parameter(torch.zeros(config.feature_dim))
        self.proj_in = nn.Linear(config.feature_dim, config.dim)
        self.proj_out = nn.Linear(config.dim, config.dim)
        self.conv = nn.Conv1d(config.dim, config.dim, kernel_size=3, padding=1, groups=config.dim)

    def forward(self, features: Tensor) -> Tensor:
        """Maps ``features`` [batch, frames, layers, feature_dim] to [batch, frames, 1, dim]."""
        x = (features * self.layer_weight).sum(2) + self.layer_bias
        x = self.proj_out(F.gelu(self.proj_in(x)))
        return self.conv(x.transpose(1, 2)).transpose(1, 2).unsqueeze(2)


class Separator(nn.Module):
    """Separates chunks of a stereo mixture, given the encoder's features.

    A separator with refinement passes works on estimates of the stems and of the rest
    of the mixture. It starts from equal shares of the mixture, and every pass maps the
    current estimates to better ones that again add up to the mixture.
    """

    def __init__(self, config: SeparatorConfig) -> None:
        super().__init__()
        self.config = config
        iterative = config.refinement_passes > 0
        self.outputs = config.stems + 1 if iterative else config.stems
        self.inputs = self.outputs if iterative else 1
        channels = 2 * CHANNELS * self.inputs  # real and imaginary parts
        self.encoder = SpectralEncoder(config, channels)
        self.decoder = SpectralDecoder(config, channels * self.outputs)
        self.pass_embedding = nn.Parameter(torch.zeros(config.refinement_passes, config.dim)) if iterative else None
        self.adapters = nn.ModuleList(Adapter(config) for _ in range(len(config.strides) + 1))
        self.layers = nn.ModuleList(AxialLayer(config) for _ in config.strides)
        levels = int(math.log2(max(config.strides)))
        self.downsample = nn.ModuleList(Downsample(config.dim) for _ in range(levels))
        self.upsample = nn.ModuleList(Upsample(config.dim) for _ in range(levels))

    def forward(self, mixture: Tensor, features: Tensor, passes: int = 1) -> Tensor:
        """Separates ``mixture`` [batch, channels, samples] into [batch, stems, channels, samples].

        ``features`` [batch, frames, layers, feature_dim] may end before the mixture does.
        ``passes`` sets the refinement passes of an iterative separator.
        """
        strides = (1, *self.config.strides)
        residuals = [adapter(features[:, ::stride]) for adapter, stride in zip(self.adapters, strides)]
        mixture = mixture.unsqueeze(1)
        if self.pass_embedding is None:
            return self._estimate(mixture, residuals)

        estimates = (mixture / self.outputs).expand(-1, self.outputs, -1, -1)
        for step in range(passes):
            embedding = self.pass_embedding[min(step, len(self.pass_embedding) - 1)]
            estimates = self._estimate(estimates, residuals, embedding)
            estimates = estimates + (mixture - estimates.sum(1, keepdim=True)) / self.outputs
        return estimates[:, : self.config.stems]

    def _estimate(self, sources: Tensor, residuals: list[Tensor], embedding: Tensor | None = None) -> Tensor:
        """Masks ``sources`` [batch, inputs, channels, samples] into [batch, outputs, channels, samples]."""
        batch, inputs, channels, samples = sources.shape
        window = torch.hann_window(N_FFT, device=sources.device)
        spectrum = torch.stft(sources.flatten(0, 2), N_FFT, HOP_LENGTH, window=window, return_complex=True)
        spectrum = spectrum.transpose(1, 2).unflatten(0, (batch, inputs, channels))

        x = torch.view_as_real(spectrum).movedim(-1, 3).flatten(1, 3)
        masks = self._transform(x.to(residuals[0].dtype), residuals, embedding).float()
        real, imaginary = masks.unflatten(1, (2, self.outputs, inputs, channels)).unbind(1)
        spectrum = (torch.complex(real, imaginary) * spectrum.unsqueeze(1)).sum(2)

        spectrum = spectrum.flatten(0, 2).transpose(1, 2)
        estimates = torch.istft(spectrum, N_FFT, HOP_LENGTH, window=window, length=samples)
        return estimates.unflatten(0, (batch, self.outputs, channels))

    def _transform(self, spectrum: Tensor, residuals: list[Tensor], embedding: Tensor | None) -> Tensor:
        """Predicts masks from ``spectrum`` [batch, channels, frames, freqs]."""
        x = self.encoder(spectrum)
        if embedding is not None:
            x = x + embedding
        x = _add_residual(x, residuals[0])
        band_rotary = _rotary(self.config.bands, x.device)
        skips: list[Tensor] = []
        stride = 1
        for layer, next_stride, residual in zip(self.layers, self.config.strides, residuals[1:]):
            if next_stride > stride:
                skips.append(x)
                x = self.downsample[len(skips) - 1](x)
            elif next_stride < stride:
                skip = skips.pop()
                x = self.upsample[len(skips)](x, skip)
            stride = next_stride
            x = layer(x, _rotary(x.shape[1], x.device), band_rotary)
            x = _add_residual(x, residual)
        return self.decoder(x)


def _add_residual(x: Tensor, residual: Tensor) -> Tensor:
    """Adds ``residual`` to the first frames of ``x``; the remaining ones have no encoder features."""
    return x + F.pad(residual, (0, 0, 0, 0, 0, x.shape[1] - residual.shape[1]))


def _rotary(length: int, device: torch.device) -> Tensor:
    frequencies = 10000 ** (-torch.arange(0, HEAD_DIM, 2, device=device) / HEAD_DIM)
    return rotary_embedding(torch.outer(torch.arange(length, device=device), frequencies))
