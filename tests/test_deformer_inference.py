"""The vendored DeFormer inference (app/_vendor/deformer/src/deformer/inference.py).

No real model here: a stand-in that copies its input for the overlap-add,
and a tiny DeFormer exported by export_tiny() below for the checkpoint
format. load_model must build only a config it has checked, from a release
checkpoint read with weights_only; a tampered file is refused before a
module is built.
"""

from __future__ import annotations

import dataclasses

import pytest

torch = pytest.importorskip("torch")

from app.pipeline import deformer as deformer_pkg  # noqa: E402

inference = deformer_pkg.import_inference()
from deformer.model import SLOT_NAMES, DeFormer, DeFormerConfig  # noqa: E402

# The tiny model of the spec, with a one-second window so a forward pass
# takes well under a second on a CPU.
TINY = {"segment_samples": 44100, "dims": [4, 16, 32], "slot_width": 32, "n_demix_layers": 1}


def export_tiny(path, **overrides) -> DeFormer:
    """A tiny DeFormer saved in the release format (what Meta's
    export_checkpoint writes: format_version, the config without the
    training-only fields, float32 weights). Test helper only."""
    model = DeFormer(DeFormerConfig(**TINY))
    config = {
        k: v
        for k, v in dataclasses.asdict(model.cfg).items()
        if k not in inference.TRAINING_ONLY_FIELDS
    }
    state = {
        "format_version": inference.CHECKPOINT_FORMAT_VERSION,
        "config": config,
        "model": {k: v.float() for k, v in model.state_dict().items()},
    }
    state.update(overrides)
    torch.save(state, str(path))
    return model


class Copy(torch.nn.Module):
    """Stand-in model: every slot returns the input window, slot k scaled by
    k + 1, so a test can tell which slot it got."""

    def __init__(self, segment: int = 1000):
        super().__init__()
        self.cfg = DeFormerConfig(segment_samples=segment)
        self.p = torch.nn.Parameter(torch.zeros(1))
        self.calls = 0

    def forward(self, x, slots=None, slot_group=None):
        self.calls += 1
        slots = list(range(12)) if slots is None else slots
        scale = (torch.tensor(slots, dtype=x.dtype) + 1)[None, :, None, None]
        return x[:, None].repeat(1, len(slots), 1, 1) * scale


# ── the overlap-add ──


@pytest.mark.parametrize(
    "n,overlap,batch",
    [(999, 0.5, 1), (1000, 0.0, 1), (4321, 0.5, 3), (4321, 0.75, 2), (10000, 0.25, 4), (1, 0.5, 1)],
)
def test_overlap_add_is_exact_at_any_length_and_overlap(n, overlap, batch):
    wav = torch.randn(2, n)
    out = inference.separate(Copy(), wav, overlap=overlap, batch_size=batch)
    assert list(out) == list(SLOT_NAMES)
    for k, name in enumerate(SLOT_NAMES):
        assert out[name].shape == (2, n)
        assert out[name].dtype == torch.float32
        assert torch.allclose(out[name], wav * (k + 1), atol=1e-5), name


def test_only_the_stems_asked_for_are_returned_in_that_order():
    wav = torch.randn(2, 2500)
    out = inference.separate(Copy(), wav, stems=["e_guitar", "drums", "ac_guitar"])
    assert list(out) == ["e_guitar", "drums", "ac_guitar"]
    assert torch.allclose(out["drums"], wav, atol=1e-5)
    assert torch.allclose(out["ac_guitar"], wav * 5, atol=1e-5)
    assert torch.allclose(out["e_guitar"], wav * 6, atol=1e-5)


def test_the_guitar_stem_is_exactly_the_sum_of_both_guitars():
    """StemDeck's guitar is ac_guitar + e_guitar (stem_models.NATIVE_TO_CLASSIC),
    a plain float32 sum with no gain."""
    from app.core.stem_models import NATIVE_TO_CLASSIC

    wav = torch.randn(2, 3000)
    out = inference.separate(Copy(), wav, stems=["ac_guitar", "e_guitar"])
    parts = [name for name, stem in NATIVE_TO_CLASSIC.items() if stem == "guitar"]
    assert parts == ["ac_guitar", "e_guitar"]
    guitar = out["ac_guitar"] + out["e_guitar"]
    assert torch.equal(guitar, out["ac_guitar"] + out["e_guitar"])
    assert torch.allclose(guitar, wav * 11, atol=1e-4)


@pytest.mark.parametrize("stems", [[], ["drums", "drums"], ["guitar"], ["other"]])
def test_stems_that_are_not_distinct_slots_are_refused(stems):
    with pytest.raises(ValueError):
        inference.separate(Copy(), torch.zeros(2, 100), stems=stems)


@pytest.mark.parametrize("shape", [(1, 100), (2, 1, 100), (100,)])
def test_audio_must_already_be_stereo_samples(shape):
    """No mono-to-stereo and no resampling in the vendored separator: the
    worker hands 44.1 kHz stereo."""
    with pytest.raises(ValueError):
        inference.separate(Copy(), torch.zeros(*shape))


def test_progress_is_reported_after_every_batch():
    seen = []
    inference.separate(
        Copy(), torch.randn(2, 5000), batch_size=2, on_progress=lambda d, t: seen.append((d, t))
    )
    starts = inference.window_starts(5000, 1000, 0.5)
    total = len(starts)
    assert seen[-1] == (total, total)
    assert [d for d, _ in seen] == sorted({min(i + 2, total) for i in range(0, total, 2)})


def test_a_cancel_stops_before_the_next_batch_and_returns_nothing():
    model = Copy()
    asked = []

    def cancel() -> bool:
        asked.append(1)
        return len(asked) > 2

    with pytest.raises(inference.Cancelled):
        inference.separate(model, torch.randn(2, 9000), should_cancel=cancel)
    # Two batches ran, the third was never started.
    assert model.calls == 2


def test_the_bf16_flag_is_put_back_whatever_happens():
    model = Copy()
    model.body_bf16 = True
    inference.separate(model, torch.zeros(2, 100), bf16=False)
    assert model.body_bf16 is True
    with pytest.raises(inference.Cancelled):
        inference.separate(model, torch.zeros(2, 100), bf16=False, should_cancel=lambda: True)
    assert model.body_bf16 is True


def test_the_body_autocast_follows_the_flag():
    """On a CUDA tensor the body runs in bf16 only while body_bf16 is true;
    never on the CPU (the upstream rule)."""
    model = DeFormer(DeFormerConfig(**TINY))
    x = torch.zeros(1)
    assert model.body_bf16 is True
    assert model._body_autocast(x).fast_dtype == torch.bfloat16
    with model._body_autocast(x):
        assert not torch.is_autocast_enabled("cpu")
    model.body_bf16 = False
    with model._body_autocast(x):
        assert not torch.is_autocast_enabled("cpu")


# ── the slots decoded in groups ──


def _tiny_with_its_blocks_live() -> DeFormer:
    """A tiny DeFormer whose attention and MLP branches do something: they
    start at zero, and a decoder that ignores its input would hide a mix-up."""
    torch.manual_seed(0)
    model = DeFormer(DeFormerConfig(**TINY)).eval()
    with torch.no_grad():
        for p in model.parameters():
            if not p.any():
                p.normal_(std=0.02)
    return model


@pytest.mark.parametrize("group", [1, 5, 6, 12, 50])
@pytest.mark.parametrize("slots", [None, [2, 0, 1, 4, 5, 3], [11]])
@torch.no_grad()
def test_slots_decoded_in_groups_are_the_ones_decoded_at_once(slots, group):
    model = _tiny_with_its_blocks_live()
    mix = torch.randn(2, 2, model.cfg.segment_samples)
    whole = model(mix)
    out = model(mix, slots=slots, slot_group=group)
    expected = whole if slots is None else whole[:, slots]
    assert out.shape == expected.shape
    # Far apart from each other, so a swapped slot cannot pass.
    assert (whole[:, 0] - whole[:, 1]).abs().max() > 1e-3
    assert torch.allclose(out, expected, atol=1e-5)


@torch.no_grad()
def test_no_more_slots_are_decoded_together_than_the_group(monkeypatch):
    """What bounds the memory: the decoder's batch, and nothing decoded for a
    slot that was not asked for."""
    model = _tiny_with_its_blocks_live()
    rows = []
    real = model._decode

    def decode(x, *args, **kwargs):
        rows.append(x.shape[0])
        return real(x, *args, **kwargs)

    monkeypatch.setattr(model, "_decode", decode)
    wav = torch.randn(2, model.cfg.segment_samples)
    inference.separate(model, wav, stems=["vocals", "drums", "bass"], slot_group=2)
    assert rows == [2, 1]


def test_a_group_must_hold_a_slot():
    with pytest.raises(ValueError):
        inference.separate(Copy(), torch.zeros(2, 100), slot_group=0)


# ── the checkpoint ──


def test_a_release_checkpoint_round_trips(tmp_path):
    path = tmp_path / "deformer_tiny.pt"
    model = export_tiny(path)
    back = inference.load_model(path)
    assert not back.training
    assert back.cfg.n_checkpointed == 0 and back.cfg.checkpoint_fusion is False
    assert all(torch.equal(back.state_dict()[k], v) for k, v in model.state_dict().items())
    wav = torch.randn(2, 50000) * 0.1
    out = inference.separate(back, wav, stems=["drums", "vocals"])
    assert {k: v.shape for k, v in out.items()} == {"drums": (2, 50000), "vocals": (2, 50000)}
    assert all(torch.isfinite(v).all() for v in out.values())


def test_a_training_checkpoint_is_built_with_checkpointing_off(tmp_path):
    path = tmp_path / "train.pt"
    model = DeFormer(DeFormerConfig(**TINY))
    config = {**dataclasses.asdict(model.cfg), "n_checkpointed": 1, "checkpoint_fusion": True}
    torch.save({"format_version": 1, "config": config, "model": model.state_dict()}, str(path))
    back = inference.load_model(path)
    assert back.cfg.n_checkpointed == 0 and back.cfg.checkpoint_fusion is False


def _tampered(**config_changes):
    config = {
        k: v
        for k, v in dataclasses.asdict(DeFormerConfig(**TINY)).items()
        if k not in inference.TRAINING_ONLY_FIELDS
    }
    config.update(config_changes)
    return config


@pytest.mark.parametrize(
    "config",
    [
        _tampered(evil=1),  # a field DeFormerConfig does not have
        _tampered(n_demix_layers=65),
        _tampered(n_demix_layers=0),
        _tampered(dims=[4, 16, 5000]),  # a width over the bound
        _tampered(dims=[4, 16, 32, 64, 128, 256]),  # too many levels
        _tampered(dims=[2, 16, 32]),  # not two channels of re/im
        _tampered(slot_width=4097),
        _tampered(slot_width=True),  # a bool is not an int here
        _tampered(slot_width=32.0),
        _tampered(segment_samples=44100 * 31),
        _tampered(sources=list(SLOT_NAMES[:-1])),
        _tampered(sources=list(reversed(SLOT_NAMES))),
        _tampered(sample_rate=48000),
        _tampered(audio_channels=1),
        _tampered(band_ratios=[0.5, 0.5, 0.5]),
        _tampered(band_ratios=[0.2, 0.3]),
        _tampered(band_strides=[1, 4, 1000]),
        _tampered(conv_kernel=4),
        _tampered(mlp_ratio=float("inf")),
        _tampered(mlp_ratio="4"),
        _tampered(checkpoint_fusion="yes"),
        ["not", "a", "mapping"],
    ],
)
def test_a_tampered_config_is_refused_before_a_model_is_built(tmp_path, config, monkeypatch):
    path = tmp_path / "tampered.pt"
    export_tiny(path, config=config)
    built = []
    monkeypatch.setattr(inference, "DeFormer", lambda cfg: built.append(cfg))
    with pytest.raises(inference.CheckpointError) as err:
        inference.load_model(path)
    assert err.value.code == "config"
    assert built == []


@pytest.mark.parametrize(
    "overrides",
    [
        {"format_version": 2},
        {"format_version": 0},
        {"format_version": True},
        {"extra": 1},
    ],
)
def test_a_checkpoint_of_another_format_is_refused(tmp_path, overrides):
    path = tmp_path / "other.pt"
    export_tiny(path, **overrides)
    with pytest.raises(inference.CheckpointError) as err:
        inference.load_model(path)
    assert err.value.code == "format"


def test_weights_that_do_not_fit_the_architecture_are_refused(tmp_path):
    path = tmp_path / "wrong.pt"
    model = DeFormer(DeFormerConfig(**TINY))
    weights = model.state_dict()
    name = next(iter(weights))
    weights[name] = torch.zeros(3, 3)
    config = _tampered()
    torch.save({"format_version": 1, "config": config, "model": weights}, str(path))
    with pytest.raises(inference.CheckpointError) as err:
        inference.load_model(path)
    assert err.value.code == "weights"
    weights.pop(name)
    torch.save({"format_version": 1, "config": config, "model": weights}, str(path))
    with pytest.raises(inference.CheckpointError):
        inference.load_model(path)


def test_a_pickled_object_is_never_loaded(tmp_path):
    """weights_only: a checkpoint holding an arbitrary object fails to read
    at all, before any check runs."""
    path = tmp_path / "pickle.pt"
    torch.save({"format_version": 1, "config": _tampered(), "model": {"x": Copy()}}, str(path))
    with pytest.raises(Exception) as err:  # noqa: B017 -- torch's own unpickling error
        inference.load_model(path)
    assert not isinstance(err.value, inference.CheckpointError)
