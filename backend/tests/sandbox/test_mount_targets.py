from __future__ import annotations

import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from backend.sandbox import mount_targets


def _entry_dir(registry_root: Path, target: Path) -> Path:
    key = hashlib.sha256(os.fsencode(target.expanduser().absolute())).hexdigest()
    return registry_root / key


def test_mount_target_registry_root_defaults_to_none_and_resolves_dynamically(tmp_path, monkeypatch):
    assert mount_targets.MOUNT_TARGET_REGISTRY_ROOT is None

    first_tmp = tmp_path / "tmp-a"
    second_tmp = tmp_path / "tmp-b"
    first_tmp.mkdir()
    second_tmp.mkdir()
    file_target = tmp_path / "synthetic-file"
    dir_target = tmp_path / "synthetic-dir"

    monkeypatch.setenv("TMPDIR", str(first_tmp))
    monkeypatch.setenv("TMP", str(first_tmp))
    monkeypatch.setenv("TEMP", str(first_tmp))
    monkeypatch.setattr(tempfile, "tempdir", None)
    expected_first = first_tmp / "minicode-bwrap-mount-targets"
    assert mount_targets._mount_target_registry_root() == expected_first

    owner_a = mount_targets.BubblewrapMountTargets()
    assert owner_a.registry_root == expected_first
    try:
        assert owner_a.acquire(file_target, kind="file", protected_metadata=True)
        entry_a = _entry_dir(expected_first, file_target)
        assert file_target.is_file()
        assert (entry_a / "target.json").is_file()
        assert (entry_a / owner_a.token).is_file()
    finally:
        owner_a.close()
    assert not file_target.exists()
    assert not entry_a.exists()

    monkeypatch.setenv("TMPDIR", str(second_tmp))
    monkeypatch.setenv("TMP", str(second_tmp))
    monkeypatch.setenv("TEMP", str(second_tmp))
    monkeypatch.setattr(tempfile, "tempdir", None)
    expected_second = second_tmp / "minicode-bwrap-mount-targets"
    assert mount_targets._mount_target_registry_root() == expected_second

    owner_b = mount_targets.BubblewrapMountTargets()
    assert owner_b.registry_root == expected_second
    try:
        assert owner_b.acquire(dir_target, kind="directory", protected_metadata=True)
        entry_b = _entry_dir(expected_second, dir_target)
        assert dir_target.is_dir()
        assert (entry_b / "target.json").is_file()
        assert (entry_b / owner_b.token).is_file()
    finally:
        owner_b.close()
    assert not dir_target.exists()
    assert not entry_b.exists()


def test_mount_target_registry_root_preserves_monkeypatch_seam(tmp_path, monkeypatch):
    default_tmp = tmp_path / "default-tmp"
    override_root = tmp_path / "override-registry"
    default_tmp.mkdir()
    target = tmp_path / "seam-target"

    monkeypatch.setenv("TMPDIR", str(default_tmp))
    monkeypatch.setenv("TMP", str(default_tmp))
    monkeypatch.setenv("TEMP", str(default_tmp))
    monkeypatch.setattr(tempfile, "tempdir", None)
    monkeypatch.setattr(mount_targets, "MOUNT_TARGET_REGISTRY_ROOT", override_root)

    assert mount_targets._mount_target_registry_root() == override_root
    owner = mount_targets.BubblewrapMountTargets()
    assert owner.registry_root == override_root
    try:
        assert owner.acquire(target, kind="file", protected_metadata=True)
        assert (_entry_dir(override_root, target) / "target.json").is_file()
        assert not (default_tmp / "minicode-bwrap-mount-targets").exists()
    finally:
        owner.close()
    assert not target.exists()

    monkeypatch.setattr(mount_targets, "MOUNT_TARGET_REGISTRY_ROOT", None)
    expected_default = default_tmp / "minicode-bwrap-mount-targets"
    assert mount_targets._mount_target_registry_root() == expected_default
    owner_default = mount_targets.BubblewrapMountTargets()
    assert owner_default.registry_root == expected_default
    try:
        assert owner_default.acquire(target, kind="file", protected_metadata=True)
        assert (_entry_dir(expected_default, target) / "target.json").is_file()
    finally:
        owner_default.close()
    assert not target.exists()


def test_instance_keeps_captured_registry_root_across_tmpdir_change(tmp_path, monkeypatch):
    tmp_a = tmp_path / "cap-a"
    tmp_b = tmp_path / "cap-b"
    tmp_a.mkdir()
    tmp_b.mkdir()
    target = tmp_path / "captured-target"

    monkeypatch.setenv("TMPDIR", str(tmp_a))
    monkeypatch.setenv("TMP", str(tmp_a))
    monkeypatch.setenv("TEMP", str(tmp_a))
    monkeypatch.setattr(tempfile, "tempdir", None)
    expected_a = tmp_a / "minicode-bwrap-mount-targets"
    owner = mount_targets.BubblewrapMountTargets()
    assert owner.registry_root == expected_a
    assert owner.acquire(target, kind="file", protected_metadata=True)
    entry_a = _entry_dir(expected_a, target)
    assert entry_a.is_dir()

    monkeypatch.setenv("TMPDIR", str(tmp_b))
    monkeypatch.setenv("TMP", str(tmp_b))
    monkeypatch.setenv("TEMP", str(tmp_b))
    monkeypatch.setattr(tempfile, "tempdir", None)
    assert owner.registry_root == expected_a
    owner.close()
    assert not target.exists()
    assert not entry_a.exists()
    assert not (tmp_b / "minicode-bwrap-mount-targets").exists()


def test_mount_target_registry_root_redirects_in_subprocess_when_tmpdir_changes(tmp_path):
    tmp_a = tmp_path / "sub-a"
    tmp_b = tmp_path / "sub-b"
    tmp_a.mkdir()
    tmp_b.mkdir()
    target_a = tmp_path / "target-a"
    target_b = tmp_path / "target-b"
    script = (
        "import os, tempfile\n"
        "from pathlib import Path\n"
        "from backend.sandbox import mount_targets\n"
        "assert mount_targets.MOUNT_TARGET_REGISTRY_ROOT is None\n"
        "first = Path(os.environ['TMP_A'])\n"
        "second = Path(os.environ['TMP_B'])\n"
        "target_a = Path(os.environ['TARGET_A'])\n"
        "target_b = Path(os.environ['TARGET_B'])\n"
        "owner_a = mount_targets.BubblewrapMountTargets()\n"
        "assert owner_a.registry_root == first / 'minicode-bwrap-mount-targets'\n"
        "assert owner_a.acquire(target_a, kind='file', protected_metadata=True)\n"
        "assert (first / 'minicode-bwrap-mount-targets' / 'lock').exists()\n"
        "owner_a.close()\n"
        "assert not target_a.exists()\n"
        "os.environ['TMPDIR'] = os.environ['TMP'] = os.environ['TEMP'] = str(second)\n"
        "tempfile.tempdir = None\n"
        "owner_b = mount_targets.BubblewrapMountTargets()\n"
        "assert owner_b.registry_root == second / 'minicode-bwrap-mount-targets'\n"
        "assert owner_b.acquire(target_b, kind='directory', protected_metadata=True)\n"
        "assert (second / 'minicode-bwrap-mount-targets' / 'lock').exists()\n"
        "owner_b.close()\n"
        "assert not target_b.exists()\n"
        "print(mount_targets._mount_target_registry_root())\n"
    )
    env = {
        **os.environ,
        "PYTHONPATH": str(Path(__file__).resolve().parents[3]),
        "TMPDIR": str(tmp_a),
        "TMP": str(tmp_a),
        "TEMP": str(tmp_a),
        "TMP_A": str(tmp_a),
        "TMP_B": str(tmp_b),
        "TARGET_A": str(target_a),
        "TARGET_B": str(target_b),
    }
    completed = subprocess.run(
        [sys.executable, "-c", script],
        env=env,
        capture_output=True,
        text=True,
        check=False,
        timeout=20,
    )
    assert completed.returncode == 0, completed.stderr or completed.stdout
    assert Path(completed.stdout.strip()) == tmp_b / "minicode-bwrap-mount-targets"
    assert (tmp_a / "minicode-bwrap-mount-targets").is_dir()
    assert (tmp_b / "minicode-bwrap-mount-targets").is_dir()
    assert not target_a.exists()
    assert not target_b.exists()
