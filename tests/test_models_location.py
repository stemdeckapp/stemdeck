"""Moving the models folder to a different place (#1252).

The move is the part that can cost a person several GB of downloads, or a
model in neither folder. Most of what follows is about the order (copy, check,
save, then remove), about refusing a folder that is not a safe home for the
models, and about the window until the restart, when this process still reads
the old folder.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import app.core.config as config
import app.core.settings as settings_mod
from app.core import models_location as ml
from app.core.models import Job
from app.core.registry import _jobs

REPO = Path(__file__).resolve().parent.parent


@pytest.fixture(autouse=True)
def _no_system_folders(monkeypatch):
    """The real list holds /private and /var, where macOS and some Linux
    hosts keep tmp_path. The tests that are about it set their own."""
    monkeypatch.setattr(ml, "_system_folders", lambda: [])
    _jobs.clear()
    yield
    _jobs.clear()


def _models(root: Path) -> dict[str, bytes]:
    """A models folder as StemDeck lays it out, smaller."""
    files = {
        "torch/hub/checkpoints/5c90dfd2-34c22ccb.th": b"D" * 4096,
        "torch/whisper/small.pt": b"W" * 2048,
        "audio-separator/model.ckpt": b"A" * 1024,
        "user/abc/model.safetensors": b"U" * 512,
        "muscriptor/config.json": b"{}",
    }
    for rel, data in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    return files


def _tree(root: Path) -> dict[str, bytes]:
    return {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in root.rglob("*")
        if p.is_file() and p.name != ml.MARKER_NAME
    }


def _move(current: Path, target: Path, *, copy: bool = True) -> ml.MoveResult:
    plan = ml.plan_move(current, ml.validate_target(str(target), current, []))
    ml.prepare_target(plan)
    if copy:
        plan.link = False
    ml.check_space(plan, 0)
    ml.begin_move()
    return ml.run_move(plan)


# ── which folders may hold the models ────────────────────────────────────────


def test_accepts_an_empty_folder(tmp_path):
    (tmp_path / "new").mkdir()
    assert (
        ml.validate_target(str(tmp_path / "new"), tmp_path / "old", [])
        == (tmp_path / "new").resolve()
    )


def test_accepts_a_folder_that_does_not_exist_yet_and_creates_nothing(tmp_path):
    target = tmp_path / "brand" / "new"
    assert ml.validate_target(str(target), tmp_path / "old", []) == target.resolve()
    assert not target.exists(), "validation creates nothing; the move does"


@pytest.mark.parametrize("raw", ["", "   ", "relative/models", "models"])
def test_refuses_an_empty_or_relative_path(tmp_path, raw):
    with pytest.raises(ml.ModelsLocationError) as e:
        ml.validate_target(raw, tmp_path / "old", [])
    assert e.value.code == ml.BAD_FOLDER_CODE


def test_refuses_a_null_byte(tmp_path):
    with pytest.raises(ml.ModelsLocationError) as e:
        ml.validate_target(str(tmp_path / "a\x00b"), tmp_path / "old", [])
    assert e.value.code == ml.BAD_FOLDER_CODE


def test_refuses_the_current_folder_and_one_inside_or_around_it(tmp_path):
    current = tmp_path / "models"
    (current / "inner").mkdir(parents=True)
    for raw in (current, current / "inner", tmp_path, current / "inner" / ".." / ".."):
        with pytest.raises(ml.ModelsLocationError) as e:
            ml.validate_target(str(raw), current, [])
        assert e.value.code == ml.SAME_FOLDER_CODE, raw


def test_refuses_a_file(tmp_path):
    f = tmp_path / "file.bin"
    f.write_bytes(b"x")
    with pytest.raises(ml.ModelsLocationError) as e:
        ml.validate_target(str(f), tmp_path / "old", [])
    assert e.value.code == ml.BAD_FOLDER_CODE


def test_refuses_the_top_of_a_drive(tmp_path):
    root = Path(tmp_path.anchor)
    with pytest.raises(ml.ModelsLocationError) as e:
        ml.validate_target(str(root), tmp_path / "old", [])
    assert e.value.code == ml.BAD_FOLDER_CODE


def test_refuses_the_home_folder(tmp_path):
    with pytest.raises(ml.ModelsLocationError) as e:
        ml.validate_target(str(Path.home()), tmp_path / "old", [])
    assert e.value.code in (ml.BAD_FOLDER_CODE, ml.SAME_FOLDER_CODE)


def test_refuses_a_system_folder_and_any_folder_inside_it(tmp_path, monkeypatch):
    system = tmp_path / "Windows"
    monkeypatch.setattr(ml, "_system_folders", lambda: [system])
    for raw in (system, system / "Temp" / "models"):
        with pytest.raises(ml.ModelsLocationError) as e:
            ml.validate_target(str(raw), tmp_path / "old", [])
        assert e.value.code == ml.BAD_FOLDER_CODE


def test_the_real_system_list_names_the_systems_own_folders():
    """Read in a fresh process: the fixture above replaces it in this one."""
    real = _real_system_folders()
    if os.name == "nt":
        assert any(p.endswith("/windows") for p in real), real
    else:
        assert "/usr" in real and "/etc" in real


def _real_system_folders() -> set[str]:
    out = subprocess.run(
        [
            sys.executable,
            "-c",
            "from app.core.models_location import _system_folders;"
            "print('\\n'.join(p.as_posix().lower() for p in _system_folders()))",
        ],
        cwd=str(REPO),
        capture_output=True,
        text=True,
        check=True,
    )
    return set(out.stdout.split())


def test_refuses_stemdecks_own_folders_and_one_around_them(tmp_path):
    jobs = tmp_path / "data" / "jobs"
    jobs.mkdir(parents=True)
    for raw in (jobs, jobs / "models", tmp_path / "data"):
        with pytest.raises(ml.ModelsLocationError) as e:
            ml.validate_target(str(raw), tmp_path / "old", [jobs])
        assert e.value.code == ml.BAD_FOLDER_CODE, raw


def test_refuses_a_folder_holding_the_users_own_files(tmp_path):
    target = tmp_path / "Desktop"
    target.mkdir()
    (target / "holiday.jpg").write_bytes(b"\xff\xd8")
    with pytest.raises(ml.ModelsLocationError) as e:
        ml.validate_target(str(target), tmp_path / "old", [])
    assert e.value.code == ml.NOT_EMPTY_CODE


@pytest.mark.parametrize("name", [".DS_Store", "desktop.ini", "Thumbs.db"])
def test_accepts_a_folder_holding_only_what_the_os_leaves(tmp_path, name):
    target = tmp_path / "new"
    target.mkdir()
    (target / name).write_bytes(b"x")
    assert ml.validate_target(str(target), tmp_path / "old", []) == target.resolve()


def test_accepts_a_folder_stemdeck_already_keeps_models_in(tmp_path):
    target = tmp_path / "new"
    (target / "torch").mkdir(parents=True)
    (target / ml.MARKER_NAME).write_bytes(b"x")
    assert ml.validate_target(str(target), tmp_path / "old", []) == target.resolve()


@pytest.mark.skipif(os.name == "nt", reason="a symlink needs privileges on Windows")
def test_refuses_the_current_folder_under_another_name(tmp_path):
    current = tmp_path / "models"
    current.mkdir()
    alias = tmp_path / "alias"
    alias.symlink_to(current, target_is_directory=True)
    # resolve() would see through it; the file id check is for the names it
    # does not see through (a UNC path, a subst drive). Simulated here by
    # comparing against the alias unresolved.
    with pytest.raises(ml.ModelsLocationError) as e:
        ml._refuse_another_name(alias, current)
    assert e.value.code == ml.SAME_FOLDER_CODE


# ── the move ─────────────────────────────────────────────────────────────────


@pytest.fixture
def isolated_settings(tmp_path, monkeypatch):
    monkeypatch.setattr(settings_mod, "_SETTINGS_PATH", tmp_path / "settings.json")
    settings_mod._state = None
    yield
    settings_mod._state = None


def test_a_move_copies_checks_saves_then_removes_the_originals(tmp_path, isolated_settings):
    current = tmp_path / "models"
    files = _models(current)
    target = tmp_path / "elsewhere" / "Models"

    result = _move(current, target)

    assert _tree(target) == files, "every model is in the new folder, byte for byte"
    assert _tree(current) == {}, "and none is left in the old one"
    assert (target / ml.MARKER_NAME).is_file()
    assert result.files == len(files)
    assert result.bytes_moved == sum(len(v) for v in files.values())
    assert result.kept == 0
    assert settings_mod.get_models_dir() == str(target.resolve())
    assert ml.state() == "moved", "the door stays shut until the restart"
    # On the disk, not only in memory.
    on_disk = json.loads((tmp_path / "settings.json").read_text(encoding="utf-8"))
    assert on_disk["models_dir"] == str(target.resolve())


def test_a_move_on_one_drive_shares_the_files_rather_than_copying(tmp_path, isolated_settings):
    current = tmp_path / "models"
    files = _models(current)
    target = tmp_path / "new"
    plan = ml.plan_move(current, ml.validate_target(str(target), current, []))
    ml.prepare_target(plan)
    if not plan.link:
        pytest.skip("this file system has no hard links")
    assert ml.bytes_needed(plan) == 0, "a second name takes no space"
    ml.begin_move()
    ml.run_move(plan)
    assert _tree(target) == files
    assert _tree(current) == {}


def test_the_muscriptor_folder_inside_the_models_moves_with_them(tmp_path, isolated_settings):
    current = tmp_path / "models"
    _models(current)
    outside = tmp_path / "my-weights"
    settings_mod._ensure()["muscriptor_dir"] = str((current / "muscriptor").resolve())
    target = tmp_path / "new"

    _move(current, target)

    assert settings_mod.get_muscriptor_dir() == str(target.resolve() / "muscriptor")
    settings_mod._ensure()["muscriptor_dir"] = str(outside)
    settings_mod._ensure().pop("models_dir")
    ml.reset_state()
    _move(target, tmp_path / "third")
    assert settings_mod.get_muscriptor_dir() == str(outside), "a folder outside is left alone"


def test_a_copy_that_fails_partway_removes_its_copies_and_changes_nothing(
    tmp_path, isolated_settings, monkeypatch
):
    current = tmp_path / "models"
    files = _models(current)
    target = tmp_path / "new"
    real = ml._copy_checked
    calls = []

    def failing(src, dst):
        calls.append(src)
        if len(calls) == 3:
            raise OSError(5, "device error")
        real(src, dst)

    monkeypatch.setattr(ml, "_copy_checked", failing)
    with pytest.raises(ml.ModelsLocationError) as e:
        _move(current, target)

    assert e.value.code == ml.MOVE_FAILED_CODE
    assert _tree(current) == files, "the old folder is whole"
    assert not target.exists(), "the folder the move made is gone again"
    assert settings_mod.get_models_dir() is None


def test_a_copy_that_does_not_match_is_never_kept(tmp_path, isolated_settings, monkeypatch):
    current = tmp_path / "models"
    files = _models(current)
    target = tmp_path / "new"
    monkeypatch.setattr(ml.filecmp, "cmp", lambda a, b, shallow=True: False)

    with pytest.raises(ml.ModelsLocationError) as e:
        _move(current, target)

    assert e.value.code == ml.MOVE_FAILED_CODE
    assert _tree(current) == files
    assert not target.exists() or _tree(target) == {}
    assert settings_mod.get_models_dir() is None


def test_a_location_that_cannot_be_saved_removes_the_copies(
    tmp_path, isolated_settings, monkeypatch
):
    """#403 for the models: a 200 that a restart would undo is worse than a
    refusal. The old folder is still the one a restart reads, so it must
    stay whole, and the copies go."""
    current = tmp_path / "models"
    files = _models(current)
    target = tmp_path / "new"
    monkeypatch.setattr(settings_mod, "_save", lambda: False)

    with pytest.raises(ml.ModelsLocationError) as e:
        _move(current, target)

    assert e.value.code == ml.NOT_SAVED_CODE
    assert _tree(current) == files
    assert not target.exists()
    assert settings_mod.get_models_dir() is None, "nor kept in memory"


def test_not_enough_space_is_said_before_anything_is_copied(
    tmp_path, isolated_settings, monkeypatch
):
    current = tmp_path / "models"
    _models(current)
    target = tmp_path / "new"
    plan = ml.plan_move(current, ml.validate_target(str(target), current, []))
    ml.prepare_target(plan)
    plan.link = False

    class Usage:
        free = 100

    monkeypatch.setattr(ml.shutil, "disk_usage", lambda p: Usage)
    with pytest.raises(ml.ModelsLocationError) as e:
        ml.check_space(plan, 50)
    assert e.value.code == ml.NO_SPACE_CODE
    assert e.value.extra == {"needed_bytes": plan.total_bytes, "free_bytes": 100}
    assert _tree(target) == {}, "nothing was copied"


@pytest.mark.skipif(os.name == "nt", reason="a symlink needs privileges on Windows")
def test_a_link_in_the_models_folder_is_refused(tmp_path):
    current = tmp_path / "models"
    _models(current)
    (current / "elsewhere").symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(ml.ModelsLocationError) as e:
        ml.plan_move(current, tmp_path / "new")
    assert e.value.code == ml.MOVE_FAILED_CODE


def test_an_original_the_system_will_not_let_go_of_is_kept_and_counted(
    tmp_path, isolated_settings, monkeypatch
):
    current = tmp_path / "models"
    files = _models(current)
    target = tmp_path / "new"
    real_unlink = Path.unlink

    def held(self, missing_ok=False):
        if self.name == "small.pt" and current in self.parents:
            raise PermissionError(13, "in use")
        return real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", held)
    result = _move(current, target)

    assert result.kept == 1
    assert _tree(target) == files, "the new folder is whole"
    assert _tree(current) == {"torch/whisper/small.pt": files["torch/whisper/small.pt"]}
    assert settings_mod.get_models_dir() == str(target.resolve())


def test_a_move_that_stopped_partway_picks_up_where_it_was(tmp_path, isolated_settings):
    """A crash during the copy leaves the target marked, with some files and
    a partial one. Picking the same folder again copies only what is missing."""
    current = tmp_path / "models"
    files = _models(current)
    target = tmp_path / "new"
    done = target / "torch" / "whisper" / "small.pt"
    done.parent.mkdir(parents=True)
    done.write_bytes(files["torch/whisper/small.pt"])
    (target / "audio-separator").mkdir()
    (target / "audio-separator" / ("model.ckpt" + ml._PARTIAL_SUFFIX)).write_bytes(b"A" * 10)
    (target / ml.MARKER_NAME).write_bytes(b"x")

    plan = ml.plan_move(current, ml.validate_target(str(target), current, []))
    ml.prepare_target(plan)
    plan.link = False
    assert ml.bytes_needed(plan) == plan.total_bytes - len(files["torch/whisper/small.pt"])
    ml.begin_move()
    ml.run_move(plan)

    assert "torch/whisper/small.pt" not in plan.placed
    assert _tree(target) == files
    assert _tree(current) == {}


def test_an_empty_models_folder_moves_and_saves(tmp_path, isolated_settings):
    current = tmp_path / "models"
    current.mkdir()
    target = tmp_path / "new"
    result = _move(current, target)
    assert result.files == 0
    assert settings_mod.get_models_dir() == str(target.resolve())


# ── the endpoint ─────────────────────────────────────────────────────────────


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A desktop backend, its models folder a temporary one (conftest points
    config.MODELS_DIR there) and TORCH_HOME inside it, as the shell passes."""
    import app.main as main_mod

    monkeypatch.setenv("STEMDECK_DESKTOP", "1")
    monkeypatch.setenv("TORCH_HOME", str(config.MODELS_DIR / "torch"))
    monkeypatch.setattr(config, "MODELS_DIR_PINNED", None)
    monkeypatch.setattr(main_mod, "_is_host_request", lambda host: True)
    monkeypatch.setattr(settings_mod, "_SETTINGS_PATH", tmp_path / "settings.json")
    settings_mod._state = None
    with TestClient(main_mod.app) as c:
        c.models = config.MODELS_DIR
        yield c
    settings_mod._state = None


def test_reports_the_current_folder_and_size(client):
    files = _models(client.models)
    body = client.get("/api/settings/models-location").json()
    assert body["path"] == str(client.models)
    assert body["bytes"] == sum(len(v) for v in files.values())
    assert body["editable"] is True
    assert body["is_default"] is True
    assert body["restart_required"] is False
    assert body["missing"] is None
    assert body["moving"] is False
    assert body["busy"] is False


def test_moving_answers_what_moved_and_asks_for_a_restart(client, tmp_path):
    files = _models(client.models)
    target = tmp_path / "Models"

    r = client.post("/api/settings/models-location", json={"path": str(target)})

    assert r.status_code == 200, r.text
    body = r.json()
    assert body["path"] == str(target.resolve())
    assert body["files"] == len(files)
    assert body["kept"] == 0
    assert body["restart_required"] is True
    assert _tree(target) == files
    assert _tree(client.models) == {}
    again = client.get("/api/settings/models-location").json()
    assert again["path"] == str(target.resolve()), "where the models are now"
    assert again["restart_required"] is True
    assert again["is_default"] is False


def test_after_a_move_every_write_waits_for_the_restart(client, tmp_path):
    """This process still reads the old, now empty, folder: a separation or
    a download now would fetch every model again, into it."""
    _models(client.models)
    assert (
        client.post(
            "/api/settings/models-location", json={"path": str(tmp_path / "Models")}
        ).status_code
        == 200
    )

    r = client.put("/api/jobs/aaaaaaaaaaaa/favorite", json={"favorite": True})
    assert r.status_code == 409
    assert r.json()["code"] == ml.RESTART_CODE
    second = client.post("/api/settings/models-location", json={"path": str(tmp_path / "x")})
    assert second.status_code == 409
    assert second.json()["code"] == ml.RESTART_CODE
    # The settings live outside the models folder.
    assert client.post("/api/settings", json={}).status_code == 200


def test_while_a_move_runs_every_write_is_refused_as_moving(client):
    assert ml.begin_move()
    r = client.put("/api/jobs/aaaaaaaaaaaa/favorite", json={"favorite": True})
    assert r.status_code == 409
    assert r.json()["code"] == ml.MOVING_CODE
    assert client.get("/api/settings/models-location").json()["moving"] is True


def test_a_refused_move_opens_the_door_again(client, tmp_path):
    _models(client.models)
    occupied = tmp_path / "Desktop"
    occupied.mkdir()
    (occupied / "holiday.jpg").write_bytes(b"\xff\xd8")

    r = client.post("/api/settings/models-location", json={"path": str(occupied)})

    assert r.status_code == 422
    assert r.json()["code"] == ml.NOT_EMPTY_CODE
    assert ml.state() == "idle"
    assert settings_mod.get_models_dir() is None
    assert (occupied / "holiday.jpg").is_file()


@pytest.mark.parametrize("status", ["queued", "separating"])
def test_refuses_while_a_song_is_queued_or_separating(client, tmp_path, status):
    files = _models(client.models)
    job = Job(id="aaaaaaaaaaaa")
    job.status = status
    _jobs[job.id] = job

    r = client.post("/api/settings/models-location", json={"path": str(tmp_path / "Models")})

    assert r.status_code == 409
    assert r.json()["code"] == ml.BUSY_CODE
    assert _tree(client.models) == files
    assert not (tmp_path / "Models").exists()
    assert ml.state() == "idle"


def test_refuses_while_a_download_runs(client, tmp_path, monkeypatch):
    from app.core import model_get

    monkeypatch.setattr(model_get, "is_running", lambda: True)
    _models(client.models)
    r = client.post("/api/settings/models-location", json={"path": str(tmp_path / "Models")})
    assert r.status_code == 409
    assert r.json()["code"] == ml.BUSY_CODE


def test_refuses_while_the_stems_folder_moves(client, tmp_path):
    from app.core import stems_location

    stems_location.begin_relocation()
    try:
        r = client.post("/api/settings/models-location", json={"path": str(tmp_path / "Models")})
        assert r.status_code == 409
    finally:
        stems_location.abandon_relocation()
    assert ml.state() == "idle"


def test_unloads_the_loaded_models_before_moving(client, tmp_path, monkeypatch):
    from app.pipeline import idle_unload

    unloaded = []
    monkeypatch.setattr(idle_unload, "unload_all", lambda: unloaded.append(True) or [])
    _models(client.models)
    assert (
        client.post(
            "/api/settings/models-location", json={"path": str(tmp_path / "Models")}
        ).status_code
        == 200
    )
    assert unloaded == [True]


@pytest.mark.parametrize(
    "body",
    [{}, {"path": ""}, {"path": 5}, {"path": "D:\\a\x00b"}],
)
def test_a_missing_or_malformed_path_is_a_422(client, body):
    assert client.post("/api/settings/models-location", json=body).status_code == 422
    assert ml.state() == "idle"


@pytest.mark.parametrize("raw", ["../../etc", "models/../../x", "~/Models", "~someone/../x"])
def test_a_relative_or_traversing_path_is_refused_with_nothing_written(client, raw):
    """A folder picker answers an absolute path. Anything else, "~" included
    (never expanded: "~user" reaches into another user's home), is refused
    before anything is made."""
    r = client.post("/api/settings/models-location", json={"path": raw})
    assert r.status_code == 422
    assert r.json()["code"] == ml.BAD_FOLDER_CODE
    assert settings_mod.get_models_dir() is None
    assert ml.state() == "idle"


def test_a_path_that_climbs_back_into_the_models_folder_is_refused(client):
    inside = client.models / "torch" / ".." / "torch"
    r = client.post("/api/settings/models-location", json={"path": str(inside)})
    assert r.status_code == 422
    assert r.json()["code"] == ml.SAME_FOLDER_CODE


def test_not_enough_space_answers_both_sizes(client, tmp_path, monkeypatch):
    _models(client.models)
    monkeypatch.setattr(ml, "_links_work", lambda target: False)

    class Usage:
        free = 10

    monkeypatch.setattr(ml.shutil, "disk_usage", lambda p: Usage)
    target = tmp_path / "Models"
    r = client.post("/api/settings/models-location", json={"path": str(target)})
    assert r.status_code == 422
    body = r.json()
    assert body["code"] == ml.NO_SPACE_CODE
    assert body["free_bytes"] == 10
    assert body["needed_bytes"] > 0
    assert not target.exists(), "the folder the check made is removed again"
    assert ml.state() == "idle"


def test_a_missing_chosen_folder_is_said_and_the_default_is_read(client, tmp_path):
    """A drive that is not plugged in: config.py falls back to the default
    and never creates the chosen folder; the page says why."""
    gone = tmp_path / "unplugged" / "Models"
    settings_mod._ensure()["models_dir"] = str(gone)
    body = client.get("/api/settings/models-location").json()
    assert body["missing"] == str(gone)
    assert body["path"] == str(client.models)
    assert body["restart_required"] is False
    assert not gone.exists()


def test_a_relative_saved_folder_is_ignored_here_as_at_start(client):
    """config.py never uses it; reporting it would ask for a restart that
    changes nothing."""
    settings_mod._ensure()["models_dir"] = "tests"
    body = client.get("/api/settings/models-location").json()
    assert body["path"] == str(client.models)
    assert body["restart_required"] is False
    assert body["missing"] is None


# ── who may move it ──────────────────────────────────────────────────────────


def test_not_editable_outside_the_desktop_app(client, monkeypatch, tmp_path):
    monkeypatch.delenv("STEMDECK_DESKTOP")
    assert client.get("/api/settings/models-location").json()["editable"] is False
    _models(client.models)
    r = client.post("/api/settings/models-location", json={"path": str(tmp_path / "Models")})
    assert r.status_code == 403
    assert not (tmp_path / "Models").exists()


def test_not_editable_when_the_deployment_pins_the_folder(client, monkeypatch, tmp_path):
    monkeypatch.setattr(config, "MODELS_DIR_PINNED", client.models)
    assert client.get("/api/settings/models-location").json()["editable"] is False
    r = client.post("/api/settings/models-location", json={"path": str(tmp_path / "Models")})
    assert r.status_code == 403


def test_not_editable_when_torch_keeps_its_models_elsewhere(client, monkeypatch, tmp_path):
    """The Demucs checkpoints would not move with the folder, and after the
    restart they would be looked for inside it and downloaded again."""
    monkeypatch.setenv("TORCH_HOME", str(tmp_path / "torch-elsewhere"))
    assert client.get("/api/settings/models-location").json()["editable"] is False


def test_another_device_cannot_move_it(client, monkeypatch, tmp_path):
    import app.main as main_mod

    monkeypatch.setattr(main_mod, "_is_host_request", lambda host: False)
    _models(client.models)
    r = client.post("/api/settings/models-location", json={"path": str(tmp_path / "Models")})
    assert r.status_code == 403
    assert not (tmp_path / "Models").exists()
    assert ml.state() == "idle"


# ── settings ─────────────────────────────────────────────────────────────────


def test_set_models_dir_keeps_both_settings_or_neither(tmp_path, isolated_settings, monkeypatch):
    old = (tmp_path / "old").resolve()
    settings_mod._ensure()["muscriptor_dir"] = str(old / "muscriptor")
    monkeypatch.setattr(settings_mod, "_save", lambda: False)
    assert settings_mod.set_models_dir(tmp_path / "new", moved_from=old) is False
    assert settings_mod.get_models_dir() is None
    assert settings_mod.get_muscriptor_dir() == str(old / "muscriptor")


def test_unload_all_unloads_every_resource(monkeypatch):
    from app.pipeline import idle_unload

    stopped = []
    resources = [
        idle_unload.IdleResource("a", lambda: True, lambda: stopped.append("a")),
        idle_unload.IdleResource("b", lambda: True, lambda: 1 / 0),
        idle_unload.IdleResource("c", lambda: False, lambda: stopped.append("c")),
    ]
    monkeypatch.setattr(idle_unload, "_resources", resources)
    assert idle_unload.unload_all() == ["a", "c"]
    assert stopped == ["a", "c"], "one failing does not keep the others loaded"


# ── where MODELS_DIR and TORCH_HOME come from ───────────────────────────────
#
# Bound at import time across the app, so these run in a subprocess, as the
# stems folder's precedence tests do.

_PROBE = (
    "import json, os\n"
    "from app.core import config\n"
    "config.configure_portable_environment()\n"
    "from app.pipeline.transcribe import whisper_models_dir\n"
    "from app.core.redact import redact\n"
    "print(json.dumps({'models': str(config.MODELS_DIR), 'chosen': config.MODELS_DIR_CHOSEN,"
    " 'torch_home': os.environ.get('TORCH_HOME'), 'whisper': str(whisper_models_dir()),"
    " 'redacted': redact(str(config.MODELS_DIR / 'torch' / 'x.th'))}))\n"
)


def _probe(tmp_path: Path, env_extra: dict, settings: dict | None) -> dict:
    data = tmp_path / "data"
    data.mkdir(exist_ok=True)
    settings_file = data / "settings.json"
    if settings is None:
        settings_file.unlink(missing_ok=True)
    else:
        settings_file.write_text(json.dumps(settings), encoding="utf-8")
    env = {**os.environ, "STEMDECK_DATA_DIR": str(data)}
    for name in ("STEMDECK_MODELS_DIR", "TORCH_HOME", "XDG_CACHE_HOME", "STEMDECK_JOBS_DIR"):
        env.pop(name, None)
    env["STEMDECK_JOBS_DIR"] = str(tmp_path / "jobs")
    env.update(env_extra)
    out = subprocess.run(
        [sys.executable, "-c", _PROBE],
        env=env,
        capture_output=True,
        text=True,
        cwd=str(REPO),
        check=True,
    )
    return json.loads(out.stdout.strip().splitlines()[-1])


def test_the_default_is_the_data_folders_models(tmp_path):
    got = _probe(tmp_path, {}, None)
    assert got["models"] == str((tmp_path / "data").resolve() / "models")
    assert got["chosen"] is False


def test_a_stored_choice_wins_and_torch_follows_it(tmp_path):
    """The desktop shell passes TORCH_HOME in the default folder; the chosen
    folder overrides it, or every separation would look for the Demucs
    checkpoints where they no longer are and download them again."""
    chosen = tmp_path / "chosen"
    chosen.mkdir()
    default_torch = tmp_path / "data" / "models" / "torch"
    got = _probe(tmp_path, {"TORCH_HOME": str(default_torch)}, {"models_dir": str(chosen)})
    assert got["models"] == str(chosen.resolve())
    assert got["chosen"] is True
    assert got["torch_home"] == str(chosen.resolve() / "torch")
    assert got["whisper"] == str(chosen.resolve() / "torch" / "whisper")


def test_the_chosen_folder_is_labelled_in_logs_and_reports(tmp_path):
    chosen = tmp_path / "chosen"
    chosen.mkdir()
    got = _probe(tmp_path, {}, {"models_dir": str(chosen)})
    assert got["redacted"].startswith("<models>")


def test_without_a_choice_torch_home_is_left_as_it_was_given(tmp_path):
    given = tmp_path / "somewhere" / "torch"
    got = _probe(tmp_path, {"TORCH_HOME": str(given)}, None)
    assert got["torch_home"] == str(given)


def test_an_explicit_pin_beats_the_stored_choice(tmp_path):
    chosen = tmp_path / "chosen"
    chosen.mkdir()
    mount = tmp_path / "mount"
    got = _probe(tmp_path, {"STEMDECK_MODELS_DIR": str(mount)}, {"models_dir": str(chosen)})
    assert got["models"] == str(mount.resolve())
    assert got["chosen"] is False


def test_a_chosen_folder_that_is_not_there_falls_back_and_is_never_made(tmp_path):
    """An unplugged drive. Creating the folder would put a real directory at
    the mount point on macOS and stop the drive mounting under its name."""
    gone = tmp_path / "unplugged" / "Models"
    got = _probe(tmp_path, {}, {"models_dir": str(gone)})
    assert got["models"] == str((tmp_path / "data").resolve() / "models")
    assert got["chosen"] is False
    assert not gone.exists()


def test_a_relative_stored_folder_is_ignored(tmp_path):
    # "tests" exists relative to the probe's working folder, the repository.
    got = _probe(tmp_path, {}, {"models_dir": "tests"})
    assert got["chosen"] is False


def test_the_setup_warmup_follows_the_chosen_folder(monkeypatch):
    """The shell starts the warmup itself, with TORCH_HOME in the default
    folder: it must point it at the chosen one before it downloads."""
    from app.pipeline import warmup

    seen = []
    monkeypatch.setattr(warmup, "align_torch_home", lambda: seen.append("aligned"))
    monkeypatch.setattr(warmup, "_enough_space", lambda: seen.append("space") or False)
    assert warmup.main() == 0
    assert seen == ["aligned", "space"], "aligned before anything is measured or fetched"
