from __future__ import annotations

import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile

from backend import atomic_io


def _expected_lock_name(target: Path) -> str:
    key = atomic_io.canonical_file_path_key(target)
    return hashlib.sha256(key.encode("utf-8", errors="replace")).hexdigest() + ".lock"


def test_mutation_lock_root_defaults_to_none_and_resolves_dynamically(tmp_path, monkeypatch):
    assert atomic_io._MUTATION_LOCK_ROOT is None

    first_tmp = tmp_path / "tmp-a"
    second_tmp = tmp_path / "tmp-b"
    first_tmp.mkdir()
    second_tmp.mkdir()
    target = tmp_path / "payload.txt"
    lock_name = _expected_lock_name(target)

    created_paths: list[Path] = []
    real_file_lock = atomic_io.FileLock

    def recording_file_lock(path, *args, **kwargs):
        created_paths.append(Path(path))
        return real_file_lock(path, *args, **kwargs)

    monkeypatch.setattr(atomic_io, "FileLock", recording_file_lock)

    monkeypatch.setenv("TMPDIR", str(first_tmp))
    monkeypatch.setenv("TMP", str(first_tmp))
    monkeypatch.setenv("TEMP", str(first_tmp))
    monkeypatch.setattr(tempfile, "tempdir", None)
    assert atomic_io._mutation_lock_root() == first_tmp / "minicode-mutation-locks"
    atomic_io.atomic_write_text(target, "first", sync_file=False, sync_parent=False)

    with atomic_io.file_mutation_locks([target]):
        assert (first_tmp / "minicode-mutation-locks" / lock_name).exists()

    monkeypatch.setenv("TMPDIR", str(second_tmp))
    monkeypatch.setenv("TMP", str(second_tmp))
    monkeypatch.setenv("TEMP", str(second_tmp))
    monkeypatch.setattr(tempfile, "tempdir", None)
    assert atomic_io._mutation_lock_root() == second_tmp / "minicode-mutation-locks"

    with atomic_io.file_mutation_locks([target]):
        assert (second_tmp / "minicode-mutation-locks" / lock_name).exists()

    assert created_paths == [
        first_tmp / "minicode-mutation-locks" / lock_name,
        first_tmp / "minicode-mutation-locks" / lock_name,
        second_tmp / "minicode-mutation-locks" / lock_name,
    ]
    assert target.read_text(encoding="utf-8") == "first"


def test_mutation_lock_root_preserves_monkeypatch_seam(tmp_path, monkeypatch):
    default_tmp = tmp_path / "default-tmp"
    override_root = tmp_path / "override-locks"
    default_tmp.mkdir()
    target = tmp_path / "seam.txt"
    lock_name = _expected_lock_name(target)

    monkeypatch.setenv("TMPDIR", str(default_tmp))
    monkeypatch.setenv("TMP", str(default_tmp))
    monkeypatch.setenv("TEMP", str(default_tmp))
    monkeypatch.setattr(tempfile, "tempdir", None)
    monkeypatch.setattr(atomic_io, "_MUTATION_LOCK_ROOT", override_root)

    assert atomic_io._mutation_lock_root() == override_root
    with atomic_io.file_mutation_locks([target]):
        assert (override_root / lock_name).exists()
    assert not (default_tmp / "minicode-mutation-locks").exists()

    monkeypatch.setattr(atomic_io, "_MUTATION_LOCK_ROOT", None)
    assert atomic_io._mutation_lock_root() == default_tmp / "minicode-mutation-locks"
    with atomic_io.file_mutation_locks([target]):
        assert (default_tmp / "minicode-mutation-locks" / lock_name).exists()


def test_mutation_lock_root_redirects_in_subprocess_when_tmpdir_changes(tmp_path):
    tmp_a = tmp_path / "sub-a"
    tmp_b = tmp_path / "sub-b"
    tmp_a.mkdir()
    tmp_b.mkdir()
    target = tmp_path / "target.txt"
    script = (
        "import os, tempfile\n"
        "from pathlib import Path\n"
        "from backend import atomic_io\n"
        "target = Path(os.environ['TARGET_PATH'])\n"
        "first = Path(os.environ['TMP_A'])\n"
        "second = Path(os.environ['TMP_B'])\n"
        "os.environ['TMPDIR'] = os.environ['TMP'] = os.environ['TEMP'] = str(first)\n"
        "tempfile.tempdir = None\n"
        "with atomic_io.file_mutation_locks([target]):\n"
        "    assert any((first / 'minicode-mutation-locks').glob('*.lock'))\n"
        "os.environ['TMPDIR'] = os.environ['TMP'] = os.environ['TEMP'] = str(second)\n"
        "tempfile.tempdir = None\n"
        "with atomic_io.file_mutation_locks([target]):\n"
        "    assert any((second / 'minicode-mutation-locks').glob('*.lock'))\n"
        "print(atomic_io._mutation_lock_root())\n"
    )
    env = {
        **os.environ,
        "PYTHONPATH": str(Path(__file__).resolve().parents[3]),
        "TMPDIR": str(tmp_a),
        "TMP": str(tmp_a),
        "TEMP": str(tmp_a),
        "TARGET_PATH": str(target),
        "TMP_A": str(tmp_a),
        "TMP_B": str(tmp_b),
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
    assert Path(completed.stdout.strip()) == tmp_b / "minicode-mutation-locks"
    assert (tmp_a / "minicode-mutation-locks").is_dir()
    assert (tmp_b / "minicode-mutation-locks").is_dir()
