import json
import os
from pathlib import Path
import shlex
import subprocess


ROOT = Path(__file__).resolve().parents[2]


def test_desktop_dev_scripts_force_utf8_console_and_python_output() -> None:
    package_json = json.loads((ROOT / "desktop" / "package.json").read_text(encoding="utf-8"))
    scripts = package_json["scripts"]

    for script_name in ("dev", "start", "start:client", "start:client:devfrontend"):
        command = shlex.split(scripts[script_name])
        assert command[:2] == ["node", "scripts/run-desktop.js"]
        launch = json.loads(subprocess.check_output(
            command,
            cwd=ROOT / "desktop",
            env={**os.environ, "MINICODE_DESKTOP_DRY_RUN": "1", "ELECTRON_RUN_AS_NODE": "1"},
            text=True,
        ))
        assert launch["env"]["PYTHONUTF8"] == "1"
        assert launch["env"]["PYTHONIOENCODING"] == "utf-8"
        assert launch["env"]["ELECTRON_RUN_AS_NODE_PRESENT"] is False

    launcher = (ROOT / "desktop" / "scripts" / "run-desktop.js").read_text(encoding="utf-8")
    assert 'if (process.platform === "win32")' in launcher
    assert 'spawnSync("chcp.com", ["65001"]' in launcher


def test_desktop_manual_launchers_force_utf8() -> None:
    ps1 = (ROOT / "desktop" / "run-desktop.ps1").read_text(encoding="utf-8").lower()
    bat = (ROOT / "desktop" / "run-desktop.bat").read_text(encoding="utf-8").lower()

    assert "chcp.com 65001" in ps1
    assert "pythonutf8" in ps1
    assert "pythonioencoding" in ps1
    assert 'powershell -noprofile -executionpolicy bypass -file "%~dp0run-desktop.ps1"' in bat
    assert "exit /b %errorlevel%" in bat


def test_desktop_backend_sidecar_decodes_utf8_incrementally() -> None:
    sidecar = (ROOT / "desktop" / "backend-sidecar.js").read_text(encoding="utf-8")

    assert 'require("node:string_decoder")' in sidecar
    assert 'new StringDecoder("utf8")' in sidecar
    assert 'PYTHONUTF8: "1"' in sidecar
    assert 'PYTHONIOENCODING: "utf-8"' in sidecar


def test_desktop_pty_has_no_child_process_fallback_needing_manual_decoding() -> None:
    """node-pty is the single authoritative terminal path.

    The child_process pipe fallback -- the thing that needed its own
    ``StringDecoder`` because it received raw Buffers -- was deliberately
    removed: a missing/broken node-pty runtime is now an explicit startup
    failure instead of a silently degraded pipe session with different
    semantics. node-pty defaults to ``encoding: "utf8"`` and hands back
    already-decoded strings (via the socket's own boundary-safe decoder), so
    this module must not reintroduce manual chunk decoding.
    """
    pty_manager = (ROOT / "desktop" / "pty-manager.js").read_text(encoding="utf-8")

    assert "pty.spawn(" in pty_manager
    assert "ptyProcess.onData(" in pty_manager
    # Fail closed rather than degrade to a pipe session.
    assert "native PTY owner unavailable" in pty_manager
    assert 'require("node:child_process")' not in pty_manager
    # A raw Buffer -> string conversion would split multi-byte UTF-8 sequences
    # at chunk boundaries; neither it nor a hand-rolled decoder may come back.
    assert '.toString("utf8")' not in pty_manager
    assert "StringDecoder" not in pty_manager
