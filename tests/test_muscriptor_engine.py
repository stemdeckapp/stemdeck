"""MuScriptor as a MIDI engine, everything but a real model: the safetensors
reader it loads through (app/core/tensor_file.py), the weights folder a
person points StemDeck at (app/core/muscriptor_weights.py), its settings and
routes, the run adapter (app/pipeline/midi.py), which notes a stem's file
keeps and how far they move (app/pipeline/muscriptor.py), and the rule that
nothing in a run reaches the network.

The real weights are gated and not available here: the runs use tiny
synthetic weights of the same architecture (dim 32, one layer), built with
the vendored code in a subprocess. test_muscriptor_vendor.py checks the
vendored files themselves.
"""

from __future__ import annotations

import asyncio
import json
import struct
import subprocess
import sys
import textwrap
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import numpy as np
import pytest
import soundfile as sf
import torch

from app.api import midi as midi_api  # noqa: F401 -- imported before JOBS_DIR is patched
from app.core import muscriptor_weights, settings, tensor_file
from app.core.config import MIDI_ENGINE_STEMS, MUSCRIPTOR_SIZES
from app.core.registry import _jobs, _procs
from app.pipeline import midi as midi_run
from app.pipeline import muscriptor
from tests.test_midi_vendor import _isolated_env

ROOT = Path(__file__).resolve().parent.parent
JOB = "a1b2c3d4e5f6"

# -- the safetensors reader


def _tensors():
    return {
        "w": torch.arange(12, dtype=torch.float32).reshape(3, 4) / 3,
        "half": torch.tensor([1.5, -2.25], dtype=torch.bfloat16),
        "ids": torch.tensor([7, 8, 9], dtype=torch.int64),
        "empty": torch.zeros((0, 2), dtype=torch.float32),
    }


def test_a_mapped_read_gives_back_every_tensor_exactly(tmp_path):
    path = tmp_path / "model.safetensors"
    tensor_file.write(path, _tensors(), {"format": "pt"})
    back, meta = tensor_file.read_mapped(path)
    assert meta == {"format": "pt"}
    assert set(back) == set(_tensors())
    for name, t in _tensors().items():
        assert back[name].dtype == t.dtype and torch.equal(back[name], t), name


def test_a_mapped_tensor_is_a_view_of_the_file_not_a_copy(tmp_path):
    """The 5.47 GB model is not read into this process's memory beside the
    model it loads into: each tensor's memory is the map of the file."""
    path = tmp_path / "model.safetensors"
    tensor_file.write(path, {"a": torch.ones(1024), "b": torch.full((1024,), 2.0)})
    before = path.read_bytes()
    back, _ = tensor_file.read_mapped(path)
    a, b = back["a"], back["b"]
    # Laid out in memory exactly as in the file, one after the other: the
    # map itself. Two copies would be two allocations, never back to back.
    assert b.data_ptr() - a.data_ptr() == 1024 * 4
    assert float(a[0]) == 1.0 and float(b[-1]) == 2.0
    # What a load does with them: copy each into the model's own memory.
    model = torch.zeros(1024)
    model.copy_(b)
    assert float(model[7]) == 2.0
    del back, a, b
    assert path.read_bytes() == before


def test_the_map_is_read_only_and_says_nothing(tmp_path, monkeypatch):
    """ACCESS_READ, never ACCESS_COPY: a copy-on-write map (FILE_MAP_COPY on
    Windows) charges the whole file to the commit limit at once, which fails
    the large model on a capped page file (WinError 1455). torch's warning
    that the buffer is read-only is expected there and kept out of the log."""
    import mmap
    import warnings

    path = tmp_path / "model.safetensors"
    tensor_file.write(path, {"a": torch.ones(8)})
    seen = []
    real = mmap.mmap

    def spy(fileno, length, **kwargs):
        seen.append(kwargs.get("access"))
        return real(fileno, length, **kwargs)

    monkeypatch.setattr(mmap, "mmap", spy)
    with warnings.catch_warnings():
        warnings.simplefilter("error")
        back, _ = tensor_file.read_mapped(path)
    assert seen == [mmap.ACCESS_READ]
    assert float(back["a"].sum()) == 8.0


def test_a_header_of_huge_numbers_is_refused_at_once(tmp_path):
    """1600 shape numbers of 4000 digits each took two minutes before (a
    product of big integers, digit by digit). Refused as they are read."""
    big = "9" * 4000
    shape = ",".join([big] * 1600)
    header = ('{"x":{"dtype":"F32","shape":[' + shape + '],"data_offsets":[0,4]}}').encode()
    path = _raw(tmp_path / "huge.safetensors", header, b"\0" * 4)
    started = time.monotonic()
    with pytest.raises(tensor_file.TensorFileError):
        tensor_file.header_of(path)
    # Many small numbers whose product passes the data stop at once too.
    shape = ",".join(["9999999999"] * 1600)
    header = ('{"x":{"dtype":"F32","shape":[' + shape + '],"data_offsets":[0,4]}}').encode()
    path = _raw(tmp_path / "many.safetensors", header, b"\0" * 4)
    with pytest.raises(tensor_file.TensorFileError):
        tensor_file.header_of(path)
    assert time.monotonic() - started < 2.0


def test_the_header_is_read_without_the_tensors(tmp_path):
    path = tmp_path / "model.safetensors"
    tensor_file.write(path, _tensors())
    header, meta, start, total = tensor_file.header_of(path)
    assert set(header) == set(_tensors()) and meta == {}
    assert total == path.stat().st_size and start % 8 == 0


def _raw(path: Path, header: bytes, body: bytes) -> Path:
    path.write_bytes(struct.pack("<Q", len(header)) + header + body)
    return path


@pytest.mark.parametrize(
    "header, body",
    [
        # Not JSON, or JSON that is not an object opening with "{".
        (b"not json", b""),
        (b' {"x":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}', b"\0" * 4),
        # A name given twice: json.loads would keep the second only.
        (
            b'{"x":{"dtype":"F32","shape":[1],"data_offsets":[0,4]},'
            b'"x":{"dtype":"F32","shape":[1],"data_offsets":[4,8]}}',
            b"\0" * 8,
        ),
        # A key given twice inside an entry.
        (b'{"x":{"dtype":"F32","dtype":"F16","shape":[1],"data_offsets":[0,4]}}', b"\0" * 4),
        # An unknown dtype, an empty name.
        (b'{"x":{"dtype":"F64","shape":[1],"data_offsets":[0,8]}}', b"\0" * 8),
        (b'{"":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}', b"\0" * 4),
        # Offsets past the end, overlapping, leaving a gap, or a short tail.
        (b'{"x":{"dtype":"F32","shape":[2],"data_offsets":[0,8]}}', b"\0" * 4),
        (
            b'{"x":{"dtype":"F32","shape":[2],"data_offsets":[0,8]},'
            b'"y":{"dtype":"F32","shape":[1],"data_offsets":[4,8]}}',
            b"\0" * 8,
        ),
        (b'{"x":{"dtype":"F32","shape":[1],"data_offsets":[4,8]}}', b"\0" * 8),
        (b'{"x":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}', b"\0" * 12),
        # A negative or boolean shape, offsets that are not two integers.
        (b'{"x":{"dtype":"F32","shape":[-1],"data_offsets":[0,4]}}', b"\0" * 4),
        (b'{"x":{"dtype":"F32","shape":[true],"data_offsets":[0,4]}}', b"\0" * 4),
        (b'{"x":{"dtype":"F32","shape":[1],"data_offsets":[0]}}', b"\0" * 4),
        # Metadata that is not strings.
        (b'{"__metadata__":{"a":1}}', b""),
        # No tensors at all.
        (b"{}", b""),
    ],
)
def test_a_file_that_breaks_the_format_is_refused_before_any_tensor(tmp_path, header, body):
    path = _raw(tmp_path / "bad.safetensors", header, body)
    with pytest.raises(tensor_file.TensorFileError):
        tensor_file.read_mapped(path)


def test_a_header_length_out_of_range_is_refused_without_reading_it(tmp_path):
    big = tmp_path / "big.safetensors"
    big.write_bytes(struct.pack("<Q", tensor_file.MAX_HEADER_BYTES + 1) + b"{}")
    longer = tmp_path / "longer.safetensors"
    longer.write_bytes(struct.pack("<Q", 10_000) + b"{}")
    short = tmp_path / "short.safetensors"
    short.write_bytes(b"\1\0")
    for path in (big, longer, short):
        with pytest.raises(tensor_file.TensorFileError):
            tensor_file.header_of(path)
        with pytest.raises(tensor_file.TensorFileError):
            tensor_file.read_mapped(path)


def test_an_unaligned_tensor_is_copied_out_and_still_exact(tmp_path):
    """The format pads its header to 8 bytes; a file that did not is read
    right all the same (copied rather than viewed at an odd address)."""
    raw = b'{"a":{"dtype":"BOOL","shape":[1],"data_offsets":[0,1]},'
    raw += b'"b":{"dtype":"F32","shape":[1],"data_offsets":[1,5]}}'
    raw += b" " * (-len(raw) % 8)
    path = _raw(tmp_path / "odd.safetensors", raw, b"\1" + struct.pack("<f", 2.5))
    back, _ = tensor_file.read_mapped(path)
    assert bool(back["a"][0]) is True and float(back["b"][0]) == 2.5


# -- the weights folder


def _weights(size: str) -> dict:
    """Weights whose header is ``size``'s architecture as the folder check
    reads it: the token embedding (card + 1 by dim) and one tensor per
    transformer layer. In half precision and nothing else: the check reads
    the header only, and a real load (strict) is the worker's."""
    arch = MUSCRIPTOR_SIZES[size]
    out = {"emb.weight": torch.zeros(arch["card"] + 1, arch["dim"], dtype=torch.float16)}
    for i in range(arch["num_layers"]):
        out[f"transformer.layers.{i}.norm2.weight"] = torch.zeros(1, dtype=torch.float16)
    return out


def _folder(
    path: Path, size: str = "small", config: object | None = None, weights: str | None = None
) -> Path:
    """A folder as Hugging Face hands it out: model.safetensors and
    config.json, the weights of ``weights`` (``size`` when None)."""
    path.mkdir(parents=True, exist_ok=True)
    tensor_file.write(path / "model.safetensors", _weights(weights or size))
    data = config if config is not None else {**MUSCRIPTOR_SIZES[size], "model_type": "x"}
    (path / "config.json").write_text(json.dumps(data), encoding="utf-8")
    return path


@pytest.mark.parametrize("size", ["small", "medium", "large"])
def test_the_size_is_read_from_config_json(tmp_path, size):
    weights = muscriptor_weights.check(str(_folder(tmp_path / size, size)), root=None)
    assert weights.size == size
    assert weights.folder == (tmp_path / size).resolve()
    assert weights.model_bytes == (tmp_path / size / "model.safetensors").stat().st_size


@pytest.mark.parametrize(
    "config",
    [
        # One number off any published size: a crafted file must not make the
        # worker build a model of any size it likes.
        {"dim": 768, "num_heads": 12, "num_layers": 15, "card": 1393},
        {"dim": 10**9, "num_heads": 12, "num_layers": 14, "card": 1393},
        {"dim": True, "num_heads": 12, "num_layers": 14, "card": 1393},
        {"dim": "768", "num_heads": 12, "num_layers": 14, "card": 1393},
        {"num_heads": 12, "num_layers": 14, "card": 1393},
        [768, 12, 14, 1393],
    ],
)
def test_a_config_that_is_not_a_published_size_is_refused(tmp_path, config):
    folder = _folder(tmp_path / "m", config=config)
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        muscriptor_weights.check(str(folder), root=None)
    assert err.value.code == "bad_config"


@pytest.mark.parametrize(
    "config_size, weights_size",
    [("medium", "large"), ("large", "medium"), ("small", "medium")],
)
def test_weights_of_another_size_than_config_json_are_refused(tmp_path, config_size, weights_size):
    """Before, a medium config.json beside the large weights read as ready,
    and every run then failed after loading 5 GB (twice: GPU, then CPU).
    Its own code, not bad_config: config.json is a published model, and
    saying it is not sent the person to the wrong file."""
    folder = _folder(tmp_path / "m", config_size, weights=weights_size)
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        muscriptor_weights.check(str(folder), root=None)
    assert err.value.code == "weights_mismatch"


def test_weights_with_a_layer_missing_are_refused(tmp_path):
    folder = _folder(tmp_path / "m", "small")
    tensors = _weights("small")
    del tensors["transformer.layers.13.norm2.weight"]
    tensor_file.write(folder / "model.safetensors", tensors)
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        muscriptor_weights.check(str(folder), root=None)
    assert err.value.code == "weights_mismatch"


def test_the_older_embedding_name_is_read_too(tmp_path):
    folder = _folder(tmp_path / "m", "small")
    tensors = _weights("small")
    tensors["emb.0.weight"] = tensors.pop("emb.weight")
    tensor_file.write(folder / "model.safetensors", tensors)
    assert muscriptor_weights.check(str(folder), root=None).size == "small"


def test_a_folder_that_resolves_to_a_network_share_is_refused_before_it_is_kept(
    tmp_path, monkeypatch
):
    """A mapped network drive (Z:\\muscriptor) passes by name and resolves to
    \\\\server\\share\\muscriptor. Before, that was kept, then refused as a
    network path on every later check while settings.json still held it."""
    folder = _folder(tmp_path / "mapped")
    real_resolve = Path.resolve

    def resolve(self, strict=False):
        if self == folder:
            return Path("//server/share/muscriptor")
        return real_resolve(self, strict=strict)

    monkeypatch.setattr(Path, "resolve", resolve)
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        settings.set_muscriptor_dir(str(folder), root=None)
    assert err.value.code == "network"
    assert settings.get_muscriptor_dir() is None


@pytest.mark.parametrize(
    "path, network",
    [
        ("\\\\server\\share\\m", True),
        ("//server/share/m", True),
        ("\\\\?\\UNC\\server\\share\\m", True),
        ("\\\\?\\C:\\models\\m", False),
        ("C:\\models\\m", False),
        ("/data/models/m", False),
    ],
)
def test_what_is_a_network_location(path, network):
    assert muscriptor_weights._is_network(path) is network


def test_a_huge_config_is_refused_before_it_is_parsed(tmp_path):
    folder = _folder(tmp_path / "m")
    (folder / "config.json").write_text(" " * (70 * 1024) + "{}", encoding="utf-8")
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        muscriptor_weights.check(str(folder), root=None)
    assert err.value.code == "bad_config"


def test_weights_that_are_not_safetensors_are_refused(tmp_path):
    folder = _folder(tmp_path / "m")
    (folder / "model.safetensors").write_bytes(b"\x80\x02pickle bytes, never loaded")
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        muscriptor_weights.check(str(folder), root=None)
    assert err.value.code == "bad_weights"


@pytest.mark.parametrize(
    "value, code",
    [
        ("", "not_a_folder"),
        ("relative/folder", "not_a_folder"),
        ("x" * 2000, "not_a_folder"),
        ("/tmp/has\0nul", "not_a_folder"),
        (None, "not_a_folder"),
        (42, "not_a_folder"),
        ("\\\\nas\\share\\muscriptor", "network"),
        ("//nas/share/muscriptor", "network"),
    ],
)
def test_a_path_is_checked_by_name_before_the_disk(value, code):
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        muscriptor_weights.check(value, root=None)
    assert err.value.code == code
    # The message never names the path.
    assert str(value) not in str(err.value) or not value


def test_a_folder_without_both_files_is_refused(tmp_path):
    folder = _folder(tmp_path / "m")
    (folder / "config.json").unlink()
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        muscriptor_weights.check(str(folder), root=None)
    assert err.value.code == "missing_files"
    with pytest.raises(muscriptor_weights.WeightsError) as err:
        muscriptor_weights.check(str(tmp_path / "nothing"), root=None)
    assert err.value.code == "not_a_folder"


def test_with_a_root_only_a_folder_inside_it_is_accepted(tmp_path):
    root = tmp_path / "models"
    inside = _folder(root / "muscriptor" / "small")
    outside = _folder(tmp_path / "elsewhere")
    assert muscriptor_weights.check(str(inside), root=root).size == "small"
    for value in (str(outside), str(root / ".." / "elsewhere")):
        with pytest.raises(muscriptor_weights.WeightsError) as err:
            muscriptor_weights.check(value, root=root)
        assert err.value.code == "outside"


def test_a_link_out_of_the_root_is_refused(tmp_path):
    """By name inside the models folder, by its link somewhere else: the
    folder, or one of its files, as a Hugging Face cache folder links them."""
    root = tmp_path / "models"
    root.mkdir()
    real = _folder(tmp_path / "elsewhere")
    try:
        (root / "linked").symlink_to(real, target_is_directory=True)
        files = root / "files"
        files.mkdir()
        (files / "model.safetensors").symlink_to(real / "model.safetensors")
        (files / "config.json").symlink_to(real / "config.json")
    except OSError:
        pytest.skip("this machine does not let a test make symbolic links")
    for folder in (root / "linked", files):
        with pytest.raises(muscriptor_weights.WeightsError) as err:
            muscriptor_weights.check(str(folder), root=root)
        assert err.value.code == "outside"
    # From the computer StemDeck runs on, a cache folder of links is fine.
    assert muscriptor_weights.check(str(files), root=None).size == "small"


# -- the settings


def test_the_folder_is_kept_resolved_and_forgotten(tmp_path):
    folder = _folder(tmp_path / "m", "medium")
    kept = settings.set_muscriptor_dir(str(folder / "." / ""), root=None)
    assert kept == str(folder.resolve()) == settings.get_muscriptor_dir()
    assert settings.set_muscriptor_dir("", root=None) is None
    assert settings.get_muscriptor_dir() is None


def test_a_refused_folder_keeps_the_one_set_before(tmp_path):
    good = _folder(tmp_path / "good")
    settings.set_muscriptor_dir(str(good), root=None)
    with pytest.raises(muscriptor_weights.WeightsError):
        settings.set_muscriptor_dir(str(tmp_path / "missing"), root=None)
    assert settings.get_muscriptor_dir() == str(good.resolve())


def test_only_a_stored_true_accepts_the_terms():
    assert settings.get_muscriptor_terms() is False
    settings.set_muscriptor_terms("yes")  # type: ignore[arg-type]
    assert settings.get_muscriptor_terms() is False
    settings.set_muscriptor_terms(True)
    assert settings.get_muscriptor_terms() is True


def test_the_engine_is_set_up_only_with_a_folder_and_the_terms(tmp_path):
    assert muscriptor.weights() == (None, "not_configured")
    folder = _folder(tmp_path / "m")
    settings.set_muscriptor_dir(str(folder), root=None)
    # A folder set (by hand in settings.json, say) without the terms.
    assert muscriptor.weights() == (None, "not_configured")
    settings.set_muscriptor_terms(True)
    weights, why = muscriptor.weights()
    assert why is None and weights.size == "small"
    # The files moved away after it was set: said, not run.
    (folder / "model.safetensors").unlink()
    assert muscriptor.weights() == (None, "weights")


# -- the adapter and the status


@pytest.fixture(autouse=True)
def _fresh_runs():
    midi_run._current = None
    midi_run._engine_broken.clear()
    midi_run.forget_installed()
    yield
    midi_run._current = None
    midi_run.forget_installed()


def test_the_status_says_why_it_cannot_run_until_it_is_set_up(tmp_path):
    assert midi_run.engine_availability("muscriptor") == (False, "not_configured")
    settings.set_muscriptor_dir(str(_folder(tmp_path / "m", "medium")), root=None)
    settings.set_muscriptor_terms(True)
    assert midi_run.engine_availability("muscriptor") == (True, None)
    entry = next(e for e in midi_run.status()["engines"] if e["id"] == "muscriptor")
    assert (entry["available"], entry["model"], entry["source"]) == (True, "downloaded", "user")
    folder = tmp_path / "m"
    expected = (folder / "model.safetensors").stat().st_size + (
        folder / "config.json"
    ).stat().st_size
    assert entry["disk_bytes"] == expected and entry["download_bytes"] is None
    (folder / "config.json").unlink()
    assert midi_run.engine_availability("muscriptor") == (False, "weights")


def test_every_stem_can_be_set_to_it_and_none_defaults_to_it():
    from app.core import midi_engines

    assert MIDI_ENGINE_STEMS["muscriptor"] == midi_engines.get("muscriptor").stems
    for stem in MIDI_ENGINE_STEMS["muscriptor"]:
        assert "muscriptor" in midi_engines.for_stem(stem)
        assert midi_engines.default_for(stem) != "muscriptor"
    settings.set_midi_setting("transcribe_vocals_engine", "muscriptor")
    assert settings.get_transcribe_engine("vocals") == "muscriptor"


def test_prepare_checks_the_folder_again_and_hands_it_to_the_worker(tmp_path):
    adapter = midi_run._ENGINES["muscriptor"]
    job = SimpleNamespace(id=JOB)
    run = midi_run.Run(JOB, "bass", "balanced", "muscriptor")
    # Not set up: the run ends as "weights", nothing is started.
    assert adapter.prepare(job, run) == "weights"
    with pytest.raises(RuntimeError):
        adapter.worker_args("cpu", tmp_path / "stems")
    folder = _folder(tmp_path / "m", "large")
    settings.set_muscriptor_dir(str(folder), root=None)
    settings.set_muscriptor_terms(True)
    assert adapter.prepare(job, run) is None
    # Without the song's stems folder there is no grid: refused, not guessed.
    with pytest.raises(RuntimeError):
        adapter.worker_args("cuda", None)
    args = adapter.worker_args("cuda", tmp_path / "stems")
    assert args[args.index("--muscriptor-weights") + 1] == str(folder.resolve())
    assert args[args.index("--grid") + 1] == str(tmp_path / "stems")
    assert adapter.gpu_min_free_mb() == 8192 and adapter.batch("cuda") == 1
    assert adapter.model_info()["size"] == "large"
    assert adapter.params("bass", "detailed") == {"class_filter": "bass"}


def _note(onset, offset, pitch, program, is_drum=False):
    return SimpleNamespace(
        onset=onset, offset=offset, pitch=pitch, program=program, is_drum=is_drum
    )


NOTES = [
    _note(1.00, 1.50, 40, 33),  # electric bass
    _note(1.02, 1.40, 60, 0),  # acoustic piano
    _note(1.10, 1.60, 64, 2),  # electric piano
    _note(1.20, 1.21, 36, 128, True),  # kick drum
    _note(1.30, 1.90, 67, 26),  # clean electric guitar
    _note(1.40, 2.00, 72, 52),  # voice
    _note(1.50, 2.10, 55, 48),  # string ensemble
    _note(1.60, 2.20, 76, 100),  # singing voice
]


@pytest.mark.parametrize(
    "stem, pitches, program",
    [
        ("bass", [40], 33),
        ("piano", [60, 64], 0),
        ("drums", [36], None),
        ("guitar", [67], 26),
        ("vocals", [72, 76], 52),
        ("other", [55], 48),
    ],
)
def test_a_stem_keeps_only_its_own_class(stem, pitches, program):
    events, prog = muscriptor.stem_notes(NOTES, stem)
    assert sorted(e[2] for e in events) == pitches
    assert prog == program
    assert all(e[4] is None and 0 < e[3] <= 1 for e in events)


def test_notes_move_back_by_the_lag_and_never_before_zero():
    events, _ = muscriptor.stem_notes(
        [_note(0.01, 0.5, 40, 33), _note(2.0, 2.5, 41, 33)], "bass", 0.02
    )
    assert events[0][:2] == (0.0, 0.48)
    assert events[1][:2] == pytest.approx((1.98, 2.48))


# -- the routes


def _song() -> Path:
    """A finished song with a bass stem, in the test library."""
    from app.core import config
    from app.core.models import Job

    job_dir = config.JOBS_DIR / JOB
    (job_dir / "stems").mkdir(parents=True)
    sf.write(str(job_dir / "stems" / "bass.wav"), np.zeros(44100, dtype="float32"), 44100)
    (job_dir / "metadata.json").write_text(json.dumps({"title": "Song"}), encoding="utf-8")
    job = Job(id=JOB, status="done", title="Song", source_url="local:Song")
    job.stems = [{"name": "bass", "url": f"/api/jobs/{JOB}/stems/bass.wav"}]
    _jobs[JOB] = job
    return job_dir


@pytest.fixture
def client():
    from app.main import app

    _procs.clear()
    yield httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://testserver")
    _jobs.pop(JOB, None)
    _procs.clear()


@pytest.fixture
def models_dir(tmp_path, monkeypatch):
    from app.core import config

    root = tmp_path / "models"
    monkeypatch.setattr(config, "MODELS_DIR", root)
    return root


def _host(monkeypatch, yes: bool) -> None:
    monkeypatch.setattr("app.main._is_host_request", lambda _host: yes)


async def test_the_folder_is_set_with_the_terms_and_read_back(
    client, tmp_path, models_dir, monkeypatch
):
    _host(monkeypatch, True)
    folder = _folder(tmp_path / "anywhere" / "muscriptor-medium", "medium")
    async with client as c:
        before = (await c.get("/api/transcribe/muscriptor")).json()
        r = await c.post(
            "/api/transcribe/muscriptor", json={"folder": str(folder), "accept_terms": True}
        )
        after = (await c.get("/api/transcribe/muscriptor")).json()
    assert before["state"] == "not_set" and before["terms_accepted"] is False
    assert before["suggested_folder"] == str(models_dir / "muscriptor")
    assert r.status_code == 200, r.text
    assert after == r.json()
    assert (after["state"], after["size"], after["terms_accepted"]) == ("ready", "medium", True)
    assert after["folder"] == str(folder.resolve()) and after["anywhere"] is True
    # Nothing was copied anywhere: the models folder was never made.
    assert not models_dir.exists()


async def test_without_the_terms_nothing_is_kept(client, tmp_path, monkeypatch):
    _host(monkeypatch, True)
    folder = _folder(tmp_path / "m")
    async with client as c:
        r = await c.post("/api/transcribe/muscriptor", json={"folder": str(folder)})
        r2 = await c.post(
            "/api/transcribe/muscriptor", json={"folder": str(folder), "accept_terms": False}
        )
    for res in (r, r2):
        assert (res.status_code, res.json()["code"]) == (400, "terms")
    assert settings.get_muscriptor_dir() is None and settings.get_muscriptor_terms() is False


async def test_another_device_may_choose_only_inside_the_models_folder(
    client, tmp_path, models_dir, monkeypatch
):
    _host(monkeypatch, False)
    outside = _folder(tmp_path / "elsewhere")
    inside = _folder(models_dir / "muscriptor" / "small")
    async with client as c:
        refused = await c.post(
            "/api/transcribe/muscriptor", json={"folder": str(outside), "accept_terms": True}
        )
        traversal = await c.post(
            "/api/transcribe/muscriptor",
            json={"folder": str(models_dir / ".." / "elsewhere"), "accept_terms": True},
        )
        kept = await c.post(
            "/api/transcribe/muscriptor", json={"folder": str(inside), "accept_terms": True}
        )
    for res in (refused, traversal):
        assert (res.status_code, res.json()["code"]) == (403, "outside")
        # A fixed sentence: never the path.
        assert "elsewhere" not in res.text
    assert kept.status_code == 200 and kept.json()["anywhere"] is False


@pytest.mark.parametrize(
    "folder, status, code",
    [
        ("relative", 422, "not_a_folder"),
        ("\\\\nas\\share", 422, "network"),
        ("", 422, None),
        ("x" * 1100, 422, None),
    ],
)
async def test_a_bad_folder_is_refused_with_its_reason(client, monkeypatch, folder, status, code):
    _host(monkeypatch, True)
    async with client as c:
        r = await c.post(
            "/api/transcribe/muscriptor", json={"folder": folder, "accept_terms": True}
        )
    assert r.status_code == status
    if code is not None:
        assert r.json()["code"] == code
    assert settings.get_muscriptor_dir() is None


def test_every_refusal_code_has_its_sentence_in_the_api():
    """A code the check raises with no entry in the route's table would be a
    KeyError, a 500, instead of the refusal."""
    assert set(muscriptor_weights.CODES) <= set(midi_api._MUSCRIPTOR_REFUSALS)


async def test_weights_of_another_size_are_refused_as_a_mismatch(client, tmp_path, monkeypatch):
    """config.json is a published size and the weights are another: the
    refusal says the two files disagree, never that config.json is wrong."""
    _host(monkeypatch, True)
    folder = _folder(tmp_path / "m", "medium", weights="large")
    async with client as c:
        r = await c.post(
            "/api/transcribe/muscriptor", json={"folder": str(folder), "accept_terms": True}
        )
    assert (r.status_code, r.json()["code"]) == (422, "weights_mismatch")
    assert "model.safetensors" in r.json()["detail"]
    assert settings.get_muscriptor_dir() is None


async def test_a_kept_folder_whose_weights_changed_size_reads_as_a_mismatch(
    client, tmp_path, monkeypatch
):
    _host(monkeypatch, True)
    folder = _folder(tmp_path / "m", "small")
    settings.set_muscriptor_dir(str(folder), root=None)
    tensor_file.write(folder / "model.safetensors", _weights("medium"))
    async with client as c:
        state = (await c.get("/api/transcribe/muscriptor")).json()
    assert (state["state"], state["error"]) == ("invalid", "weights_mismatch")


async def test_forgetting_the_folder_leaves_its_files(client, tmp_path, monkeypatch):
    _host(monkeypatch, True)
    folder = _folder(tmp_path / "m")
    async with client as c:
        await c.post(
            "/api/transcribe/muscriptor", json={"folder": str(folder), "accept_terms": True}
        )
        r = await c.delete("/api/transcribe/muscriptor")
    assert r.status_code == 200 and r.json()["state"] == "not_set"
    assert (folder / "model.safetensors").is_file() and (folder / "config.json").is_file()


async def test_a_run_is_refused_until_it_is_set_up(client, tmp_path):
    """The refusal names the engine and why, so the page can say MuScriptor
    needs setting up in Settings, Models, not that MIDI cannot be made here."""
    _song()
    settings.set_midi_setting("transcribe_bass_engine", "muscriptor")
    async with client as c:
        r = await c.post(f"/api/jobs/{JOB}/midi", json={"stem": "bass"})
    body = r.json()
    assert (r.status_code, body["code"]) == (503, "engine_unavailable")
    assert (body["engine"], body["reason"]) == ("muscriptor", "not_configured")
    assert "Settings, Models" in body["detail"]


async def test_a_run_whose_weights_left_their_folder_is_refused_with_that_reason(client, tmp_path):
    _song()
    folder = _folder(tmp_path / "m", "small")
    settings.set_muscriptor_dir(str(folder), root=None)
    settings.set_muscriptor_terms(True)
    settings.set_midi_setting("transcribe_bass_engine", "muscriptor")
    (folder / "model.safetensors").unlink()
    async with client as c:
        r = await c.post(f"/api/jobs/{JOB}/midi", json={"stem": "bass"})
    body = r.json()
    assert (r.status_code, body["code"]) == (503, "engine_unavailable")
    assert (body["engine"], body["reason"]) == ("muscriptor", "weights")
    # A fixed sentence: never the folder.
    assert str(folder) not in r.text


async def test_a_run_reads_the_weights_folder_off_the_event_loop(client, monkeypatch):
    """Whether MuScriptor can run reads the person's folder (config.json and
    the weights' header); on the event loop a disk that has spun down would
    hold every request and SSE stream. Each read of it in the routes runs in
    the thread pool."""
    import threading

    _song()
    settings.set_midi_setting("transcribe_bass_engine", "muscriptor")
    loop_thread = threading.current_thread()
    seen = []
    real_weights = muscriptor.weights

    def weights():
        seen.append(threading.current_thread())
        return real_weights()

    monkeypatch.setattr(muscriptor, "weights", weights)
    async with client as c:
        r = await c.post(f"/api/jobs/{JOB}/midi", json={"stem": "bass"})
        assert (r.status_code, r.json()["code"]) == (503, "engine_unavailable")
        await c.get("/api/transcribe/status")
        await c.get("/api/transcribe/muscriptor")
        await c.get("/api/models")
    assert seen, "the folder was never read"
    assert all(t is not loop_thread for t in seen)


async def test_a_run_writes_which_weights_made_the_file(client, tmp_path, monkeypatch):
    """Through the routes with a stand-in worker: the file, and midi.json
    names the engine and the model size it was made with, never the folder."""
    job_dir = _song()
    folder = _folder(tmp_path / "secret-folder-name", "small")
    settings.set_muscriptor_dir(str(folder), root=None)
    settings.set_muscriptor_terms(True)
    settings.set_midi_setting("transcribe_bass_engine", "muscriptor")
    stub = tmp_path / "stub.py"
    stub.write_text(
        textwrap.dedent(
            """
            import json, sys
            out = sys.argv[1]
            open(out, "wb").write(b"MThd")
            print(json.dumps({"event": "done", "notes": 4, "seconds_audio": 1.0,
                              "device": "cpu", "onset_delay_ms": 12.5}), flush=True)
            """
        ),
        encoding="utf-8",
    )
    seen = []

    def cmd(audio, out, stem, params, plan, engine="basic_pitch", device="cpu", stems_dir=None):
        seen.append((engine, params))
        return [sys.executable, str(stub), str(out)]

    monkeypatch.setattr(midi_run, "_spawn_worker_cmd", cmd)
    async with client as c:
        r = await c.post(f"/api/jobs/{JOB}/midi", json={"stem": "bass"})
        assert r.status_code == 202, r.text
        for _ in range(200):
            entry = (await c.get(f"/api/jobs/{JOB}")).json()["midi"]["bass"]
            if entry["state"] != "running":
                break
            await asyncio.sleep(0.05)
    assert entry["state"] == "done" and entry["engine"] == "muscriptor"
    assert seen == [("muscriptor", {"class_filter": "bass"})]
    info = json.loads((job_dir / "midi.json").read_text(encoding="utf-8"))["stems"]["bass"]
    assert info["model"] == {
        "source": "user",
        "size": "small",
        "bytes": folder.joinpath("model.safetensors").stat().st_size,
    }
    assert info["onset_delay_ms"] == 12.5 and info["model_sha256"] is None
    assert "secret-folder-name" not in json.dumps(info)


async def test_an_opus_stem_runs_on_a_decoded_wav_with_the_songs_grid(
    client, tmp_path, monkeypatch
):
    """A song stored as Opus (#1178): the worker reads a WAV decoded from the
    stem, which lives in a temporary folder, and --grid is still the song's
    stems folder, where beats.json is. Taken from the audio file's folder, it
    pointed at the temporary one and MuScriptor ran with no grid at all."""
    from tests.ffmpeg_probe import skip_without_opus

    skip_without_opus()
    from app.core.config import ffmpeg_executable

    job_dir = _song()
    stems = job_dir / "stems"
    wav = stems / "bass.wav"
    sf.write(str(wav), 0.1 * np.sin(np.arange(44100) / 10.0).astype("float32"), 44100)
    (stems / "beats.json").write_text(json.dumps({"beats": [0.5, 1.0]}), encoding="utf-8")
    subprocess.run(
        [ffmpeg_executable(), "-v", "error", "-i", str(wav), "-c:a", "libopus", "-b:a", "96k"]
        + ["-metadata", "STEMDECK_SOURCE_RATE=44100", "-metadata", "STEMDECK_SOURCE_CHANNELS=1"]
        + ["-metadata", "STEMDECK_SOURCE_FRAMES=44100", "-f", "opus", str(stems / "bass.opus")],
        check=True,
    )
    wav.unlink()
    folder = _folder(tmp_path / "w", "small")
    settings.set_muscriptor_dir(str(folder), root=None)
    settings.set_muscriptor_terms(True)
    settings.set_midi_setting("transcribe_bass_engine", "muscriptor")
    stub = tmp_path / "stub.py"
    stub.write_text(
        textwrap.dedent(
            """
            import json, sys
            open(sys.argv[1], "wb").write(b"MThd")
            print(json.dumps({"event": "done", "notes": 1, "seconds_audio": 1.0,
                              "device": "cpu", "onset_delay_ms": 0.0}), flush=True)
            """
        ),
        encoding="utf-8",
    )
    real = midi_run._spawn_worker_cmd
    seen = []

    def cmd(audio, out, stem, params, plan, engine="basic_pitch", device="cpu", stems_dir=None):
        built = real(audio, out, stem, params, plan, engine, device, stems_dir=stems_dir)
        seen.append((Path(audio), built, Path(audio).is_file() and sf.info(str(audio)).frames))
        return [sys.executable, str(stub), str(out)]

    monkeypatch.setattr(midi_run, "_spawn_worker_cmd", cmd)
    async with client as c:
        r = await c.post(f"/api/jobs/{JOB}/midi", json={"stem": "bass"})
        assert r.status_code == 202, r.text
        for _ in range(200):
            entry = (await c.get(f"/api/jobs/{JOB}")).json()["midi"]["bass"]
            if entry["state"] != "running":
                break
            await asyncio.sleep(0.05)
    assert entry["state"] == "done"
    ((audio, built, frames),) = seen
    assert audio.suffix == ".wav" and audio.parent != stems
    assert frames == 44100
    assert built[built.index("--audio") + 1] == str(audio)
    assert built[built.index("--grid") + 1] == str(stems)
    assert not audio.exists()  # the decoded WAV is removed after the run


# -- no network, ever

_TINY = {"dim": 32, "num_heads": 2, "num_layers": 1, "card": 1393}

# Builds tiny weights of MuScriptor's own architecture with the vendored code,
# in a subprocess: the vendored package never enters the test process.
_BUILD = textwrap.dedent(
    """
    import json, sys
    from pathlib import Path
    sys.path.insert(0, {root!r})
    from app.pipeline import midi_file, midi_worker, muscriptor
    folders = [muscriptor.VENDOR_DIR / "shim", muscriptor.VENDOR_DIR / "src"]
    midi_worker._install_engine(midi_file.VENDOR_DIR, folders, "muscriptor")
    midi_worker._import_engine("muscriptor", folders)
    import torch
    from muscriptor.transcription_model import _build_model, _ModelConfig
    from app.core import tensor_file
    out = Path({out!r})
    out.mkdir(parents=True, exist_ok=True)
    torch.manual_seed(0)
    model = _build_model(torch.device("cpu"), _ModelConfig(**{tiny!r}))
    state = {{k: v.detach().clone().contiguous() for k, v in model.state_dict().items()}}
    tensor_file.write(out / "model.safetensors", state)
    (out / "config.json").write_text(json.dumps({tiny!r}), encoding="utf-8")
    print(len(state))
    """
)


@pytest.fixture(scope="module")
def tiny_weights(tmp_path_factory):
    out = tmp_path_factory.mktemp("tiny") / "weights"
    code = _BUILD.format(root=str(ROOT), out=str(out), tiny=_TINY)
    done = subprocess.run(
        [sys.executable, "-I", "-c", code], capture_output=True, text=True, timeout=300
    )
    assert done.returncode == 0, done.stderr[-3000:]
    return out


# Patches every way the vendored code ever reached the network, so a call
# is recorded (and fails) instead of fetching.
_TRAPS = textwrap.dedent(
    """
    import json, sys, urllib.request
    calls = []
    def trap(name):
        def called(*args, **kwargs):
            calls.append(name)
            raise OSError("network trap: " + name)
        return called
    urllib.request.urlretrieve = trap("urllib.request.urlretrieve")
    urllib.request.urlopen = trap("urllib.request.urlopen")
    import huggingface_hub
    huggingface_hub.hf_hub_download = trap("huggingface_hub.hf_hub_download")
    huggingface_hub.snapshot_download = trap("huggingface_hub.snapshot_download")
    """
)


def test_the_vendored_package_never_reaches_a_downloader(tiny_weights, tmp_path):
    """MuScriptor's own entry points, with huggingface_hub importable and
    trapped: loading local weights and transcribing calls no downloader, and
    every remote location (a size keyword, hf://, https://, the beat_this
    checkpoint) is a clear error, not a download."""
    audio = tmp_path / "a.wav"
    sf.write(str(audio), np.zeros(16000, dtype="float32"), 16000)
    code = _TRAPS + textwrap.dedent(
        f"""
        sys.path.insert(0, {str(muscriptor.SHIM_DIR)!r})
        sys.path.insert(0, {str(muscriptor.SRC_DIR)!r})
        sys.path.insert(0, {str(ROOT)!r})
        sys.path.insert(0, {str(ROOT / "app" / "_vendor" / "transcribe")!r})
        from pathlib import Path
        from muscriptor.transcription_model import TranscriptionModel
        from muscriptor.utils.download import ModelDownloadError
        from muscriptor.utils.beats import detect_grid, BEAT_CHECKPOINT_URL
        import torch
        model = TranscriptionModel.load_model(Path({str(tiny_weights)!r}) / "model.safetensors", device="cpu")
        events = list(model.transcribe({str(audio)!r}))
        refused = []
        for where in ("medium", "hf://MuScriptor/muscriptor-large/model.safetensors",
                      "https://example.invalid/model.safetensors"):
            try:
                TranscriptionModel.load_model(where, device="cpu")
            except ModelDownloadError:
                refused.append(where)
        try:
            detect_grid(torch.zeros(1, 16000 * 4), 16000)
        except ModelDownloadError:
            refused.append(BEAT_CHECKPOINT_URL)
        import safetensors
        print(json.dumps({{"calls": calls, "refused": len(refused), "events": len(events),
                          "shim": safetensors.__file__}}))
        """
    )
    done = subprocess.run(
        [sys.executable, "-I", "-c", code], capture_output=True, text=True, timeout=300
    )
    assert done.returncode == 0, done.stderr[-3000:]
    said = json.loads(done.stdout.strip().splitlines()[-1])
    assert said["calls"] == []
    assert said["refused"] == 4
    assert said["events"] >= 2  # at least the two progress anchors
    assert "shim" in said["shim"]


def test_a_worker_run_reaches_no_network_and_writes_the_file(tiny_weights, tmp_path):
    """The real worker, --engine muscriptor, on tiny weights: it writes the
    file and says done, and no downloader was called (they are trapped
    before the worker starts, and the worker also blocks huggingface_hub and
    every socket)."""
    stems = tmp_path / "stems"
    stems.mkdir()
    audio = stems / "bass.wav"
    sf.write(
        str(audio),
        (np.random.default_rng(3).standard_normal(16000 * 2) * 0.1).astype("float32"),
        16000,
    )
    # A beat_this grid, so the onset measurement runs too.
    (stems / "beats.json").write_text(
        json.dumps({"detector": "beat_this", "beats": [0.5 * i for i in range(1, 12)]}),
        encoding="utf-8",
    )
    out = tmp_path / "bass.mid"
    result = tmp_path / "calls.json"
    args = [
        "--audio", str(audio), "--out", str(out), "--stem", "bass",
        "--params", json.dumps({"class_filter": "bass"}),
        "--tempo", json.dumps({"source": "default", "bpm": 120.0, "beats_per_bar": 4, "bar_start": 0.0}),
        "--max-seconds", "1200",
        "--vendor", str(ROOT / "app" / "_vendor" / "transcribe"),
        "--model", str(ROOT / "app" / "_vendor" / "transcribe" / "missing.onnx"),
        "--engine", "muscriptor",
        "--muscriptor-vendor", str(muscriptor.VENDOR_DIR),
        "--muscriptor-weights", str(tiny_weights),
        "--grid", str(stems),
        "--device", "cpu", "--batch", "1", "--gpu-min-free-mb", "0",
    ]  # fmt: skip
    code = _TRAPS + textwrap.dedent(
        f"""
        sys.path.insert(0, {str(ROOT)!r})
        from app.pipeline import midi_worker
        try:
            rc = midi_worker.main({args!r})
        finally:
            open({str(result)!r}, "w").write(json.dumps(calls))
        sys.exit(rc)
        """
    )
    done = subprocess.run(
        [sys.executable, "-I", "-c", code],
        capture_output=True,
        text=True,
        timeout=300,
        env=_isolated_env(tmp_path),
    )
    events = [json.loads(line) for line in done.stdout.splitlines() if line.startswith("{")]
    assert done.returncode == 0, (events, done.stderr[-3000:])
    assert json.loads(result.read_text()) == []
    final = events[-1]
    assert final["event"] == "done" and final["device"] == "cpu"
    assert isinstance(final["onset_delay_ms"], float)
    assert out.is_file() and out.read_bytes().startswith(b"MThd")
