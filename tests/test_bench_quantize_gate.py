"""The Quantize join-quality gate script (#1423) runs end to end on a small song."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path

import numpy as np
import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "bench_quantize_gate.py"
SR = 22050


@pytest.fixture
def gate():
    spec = importlib.util.spec_from_file_location("bench_quantize_gate", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _song(folder: Path, seconds: float = 24.0) -> None:
    import soundfile as sf

    rng = np.random.default_rng(3)
    t = 0.5
    beats = []
    while t < seconds - 1:
        beats.append(round(t, 4))
        t += 0.5 + float(rng.normal(0, 0.004))
    drums = np.zeros(round(seconds * SR), dtype=np.float32)
    for b in beats:
        i = round(b * SR)
        n = round(0.05 * SR)
        drums[i : i + n] += (rng.uniform(-1, 1, n) * np.exp(-np.arange(n) / (0.01 * SR))).astype(
            np.float32
        )
    folder.mkdir(parents=True, exist_ok=True)
    sf.write(str(folder / "drums.wav"), drums, SR, subtype="FLOAT")
    sf.write(
        str(folder / "bass.wav"), 0.2 * np.sin(np.arange(len(drums)) / 20.0), SR, subtype="FLOAT"
    )
    (folder / "beats.json").write_text(
        json.dumps(
            {
                "beats": beats,
                "bars": [{"beat": 0, "beats_per_bar": 4}],
                "duration": seconds,
                "irregularity": 0.02,
            }
        ),
        encoding="utf-8",
    )


def test_the_gate_script_reports_timing_joins_and_speed(gate, tmp_path, monkeypatch, capsys):
    stems = tmp_path / "song" / "stems"
    _song(stems)
    monkeypatch.setattr(gate, "REPO", tmp_path)
    out = tmp_path / "data" / "gate"
    monkeypatch.setattr(
        "sys.argv",
        ["gate", str(stems), "--out", str(out), "--bpm", "116", "--tolerance-ms", "1.5"],
    )
    assert gate.main() == 0
    report = json.loads((out / "report.json").read_text(encoding="utf-8"))
    assert report["stems_rendered"] == ["bass", "drums"]
    assert len(report["output_lengths"]) == 1
    assert report["output_lengths"][0] == report["expected_length"]
    assert report["timing_drums"]["beats_measured"] > 10
    assert report["timing_drums"]["total_vs_grid_ms_max"] < 3.0
    assert report["gate_a_timing_pass"] is True
    assert report["joins_by_stem"]["drums"]["join_step_over_file_max_max"] < 1.0
    assert isinstance(report["gate_b_joins_pass"], bool)
    assert report["gate_c_speed_pass"] is False  # fewer than 8 stems were rendered


def test_the_gate_script_refuses_an_output_folder_outside_data(gate, tmp_path, monkeypatch):
    monkeypatch.setattr(gate, "REPO", tmp_path)
    monkeypatch.setattr("sys.argv", ["gate", str(tmp_path), "--out", str(tmp_path / "elsewhere")])
    assert gate.main() == 2


def test_a_song_the_plan_refuses_is_reported_not_rendered(gate, tmp_path, monkeypatch, capsys):
    stems = tmp_path / "song" / "stems"
    _song(stems)
    monkeypatch.setattr(gate, "REPO", tmp_path)
    monkeypatch.setattr(
        "sys.argv", ["gate", str(stems), "--out", str(tmp_path / "data" / "g"), "--bpm", "200"]
    )
    assert gate.main() == 3
    assert "REFUSED ratio" in capsys.readouterr().out
