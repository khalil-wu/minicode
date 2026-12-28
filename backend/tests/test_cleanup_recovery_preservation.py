from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.fixture
def cleanup(tmp_path, record_property):
    git = shutil.which("git")
    if not git:
        pytest.skip("Git is not available")
    if os.name == "nt":
        bash = Path(git).resolve().parent.parent / "bin/bash.exe"
    else:
        bash = shutil.which("bash")
    record_property("cleanup_interpreter", str(bash) if bash is not None else "")
    if bash is None or not Path(bash).is_file():
        pytest.skip("Git Bash/bash is not available")

    repository = Path(__file__).resolve().parents[2]
    script = tmp_path / "scripts/clean.sh"
    script.parent.mkdir()
    shutil.copyfile(repository / "scripts/clean.sh", script)
    shutil.copyfile(repository / ".gitignore", tmp_path / ".gitignore")
    subprocess.run([git, "init", "-q"], cwd=tmp_path, check=True)

    def run(*args, cwd=tmp_path):
        result = subprocess.run(
            [bash, str(script), *args], cwd=cwd, stdin=subprocess.DEVNULL,
            capture_output=True, encoding="utf-8",
        )
        assert result.returncode == 0, result.stderr
        return result.stdout

    return run


def test_cleanup_preserves_recovery_and_backup_files(tmp_path, cleanup):
    recovery = ("draft.py.swp", "source.py.bak", "notes.txt~")
    for name in (*recovery, "source.py", "keep.log"):
        (tmp_path / name).write_text(name, encoding="utf-8")
    (tmp_path / "generated.py").touch()
    subprocess.run(["git", "add", "source.py", "generated.py"], cwd=tmp_path, check=True)
    cache = tmp_path / "__pycache__"
    cache.mkdir()
    (cache / "generated.pyc").write_bytes(b"owned cache")
    bytecode = cache / "source.cpython-312.pyc"
    bytecode.write_bytes(b"owned cache")
    assert bytecode.name in cleanup()
    assert bytecode.name in cleanup("--dry-run")
    assert bytecode.read_bytes() == b"owned cache"
    assert bytecode.name in cleanup("--apply")
    assert all((tmp_path / name).read_text(encoding="utf-8") == name for name in recovery)
    assert (tmp_path / "source.py").exists() and (tmp_path / "keep.log").exists()
    assert not cache.exists()
    assert cleanup("--apply") == ""


def test_cleanup_stays_in_its_checkout_and_skips_protected_files(tmp_path, cleanup):
    module = tmp_path / "backend/example package"
    cache = module / "__pycache__"
    cache.mkdir(parents=True)
    (module / "source.py").touch()
    tracked = cache / "source.cpython-311.pyc"
    tracked.write_bytes(b"tracked")
    subprocess.run(["git", "add", "-f", "backend"], cwd=tmp_path, check=True)
    generated = cache / "source.cpython-312-pytest-8.4.2.pyc"
    generated.touch()
    unrelated = [cache / "notes.txt", cache / "untracked.cpython-312.pyc", cache / "source.cpython-312.backup.pyc"]
    for name in ("output", "data", ".tmp", ".venv", "node_modules", "vendor/vscode", "backend/local"):
        unrelated.append(tmp_path / name / "__pycache__/source.cpython-312.pyc")
    for path in unrelated:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"keep")
    cleanup("--apply", cwd=tmp_path / "output")
    assert not generated.exists()
    assert tracked.read_bytes() == b"tracked"
    assert all(path.read_bytes() == b"keep" for path in unrelated)


def test_cleanup_skips_nested_checkout(tmp_path, cleanup):
    nested = tmp_path / "backend/nested"
    nested.mkdir(parents=True)
    (nested / "source.py").touch()
    subprocess.run(["git", "add", "backend"], cwd=tmp_path, check=True)
    subprocess.run(["git", "init", "-q"], cwd=nested, check=True)
    cache = nested / "__pycache__"
    cache.mkdir()
    (cache / "source.cpython-311.pyc").touch()
    cleanup("--apply")
    assert (cache / "source.cpython-311.pyc").exists()


def test_cleanup_skips_linked_cache(tmp_path, cleanup):
    (tmp_path / "backend").mkdir()
    (tmp_path / "backend/main.py").touch()
    subprocess.run(["git", "add", "backend/main.py"], cwd=tmp_path, check=True)
    shared = tmp_path / "shared"
    shared.mkdir()
    (shared / "main.cpython-312.pyc").touch()
    link = tmp_path / "backend/__pycache__"
    try:
        link.symlink_to(shared, target_is_directory=True)
    except OSError as exc:
        pytest.skip(f"Cannot create test symlink: {exc}")
    cleanup("--apply")
    assert link.is_symlink() and (shared / "main.cpython-312.pyc").is_file()
