"""Isolated subprocesses for recovery and official-agent tests."""
from __future__ import annotations

import os
from pathlib import Path


def recovery_process_env(root: Path) -> dict[str, str]:
    """Share persisted state across restarts within one pytest case."""
    home = root / "worker-home"
    temp = root / "worker-tmp"
    home.mkdir(exist_ok=True)
    temp.mkdir(mode=0o700, exist_ok=True)
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "LANG": "en_US.UTF-8",
        "PYTHONPATH": str(Path(__file__).resolve().parents[3]),
        "PYTHONUNBUFFERED": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONNOUSERSITE": "1",
        "HOME": str(home),
        "USERPROFILE": str(home),
        "CFFIXED_USER_HOME": str(home),
        "TMPDIR": str(temp),
        "TMP": str(temp),
        "TEMP": str(temp),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "XDG_DATA_HOME": str(home / ".local" / "share"),
        "XDG_STATE_HOME": str(home / ".local" / "state"),
        "XDG_CACHE_HOME": str(home / ".cache"),
        "XDG_RUNTIME_DIR": str(temp),
        "CODEX_HOME": str(home / ".codex"),
        "MINICODE_STATE_ROOT": str(root / "isolated-app-state"),
    }
    # A worktree may use the native network binary from a shared build.
    if network_dir := os.environ.get("MINICODE_NETWORK_DIR"):
        env["MINICODE_NETWORK_DIR"] = str(Path(network_dir).resolve())
    return env
