from __future__ import annotations

import asyncio
import errno
import json
import signal
import subprocess
import sys
import time
from contextlib import suppress
from types import SimpleNamespace

import psutil
import pytest

from backend.subprocesses import (
    SubprocessTimeoutError,
    communicate,
    process_group_kwargs,
    signal_process_group,
    spawn_exec,
    terminate_process_tree,
)


def _wait_until_gone(pid: int, timeout: float = 3.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not psutil.pid_exists(pid):
            return True
        try:
            process = psutil.Process(pid)
            if not process.is_running() or process.status() == psutil.STATUS_ZOMBIE:
                return True
        except psutil.NoSuchProcess:
            return True
        time.sleep(0.02)
    return False


def test_communicate_timeout_kills_the_complete_process_tree() -> None:
    async def scenario() -> tuple[int, int]:
        child_script = "import time; time.sleep(60)"
        parent_script = (
            "import json, subprocess, sys, time; "
            "child=subprocess.Popen([sys.executable, '-c', sys.argv[1]]); "
            "print(json.dumps({'child_pid': child.pid}), flush=True); "
            "time.sleep(60)"
        )
        proc = await spawn_exec(
            sys.executable,
            "-c",
            parent_script,
            child_script,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        assert proc.stdout is not None
        child_line = await asyncio.wait_for(proc.stdout.readline(), timeout=3.0)
        child_pid = int(json.loads(child_line)["child_pid"])

        with pytest.raises(asyncio.TimeoutError):
            await communicate(proc, timeout=0.05)
        return proc.pid, child_pid

    parent_pid, child_pid = asyncio.run(scenario())
    assert _wait_until_gone(parent_pid)
    assert _wait_until_gone(child_pid)


def test_communicate_timeout_reports_the_proof_of_exit_verdict() -> None:
    """The wrapper must not discard ``terminate_process_tree``'s bool.

    ``False`` means the tree may still be running, so the caller owns an
    unfinished cleanup; the verdict travels on the raised exception.
    """

    async def scenario() -> SubprocessTimeoutError:
        proc = await spawn_exec(
            sys.executable,
            "-c",
            "import time; time.sleep(60)",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        with pytest.raises(asyncio.TimeoutError) as excinfo:
            await communicate(proc, timeout=0.05)
        return excinfo.value  # type: ignore[return-value]

    error = asyncio.run(scenario())
    assert isinstance(error, SubprocessTimeoutError)
    assert error.cleanup_pending is False
    assert error.cleanup_reason == ""
    assert error.cleanup_receipt["completed"] is True
    assert error.cleanup_receipt["pending"] == 0


def test_communicate_reports_unproven_cleanup_when_the_tree_survives(monkeypatch) -> None:
    async def scenario() -> SubprocessTimeoutError:
        import backend.subprocesses as subprocesses

        async def never_reaped(_proc):
            return False

        monkeypatch.setattr(subprocesses, "terminate_process_tree", never_reaped)
        proc = await spawn_exec(
            sys.executable,
            "-c",
            "import time; time.sleep(60)",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            with pytest.raises(asyncio.TimeoutError) as excinfo:
                await communicate(proc, timeout=0.05)
            return excinfo.value  # type: ignore[return-value]
        finally:
            proc.kill()
            with suppress(ProcessLookupError):
                await proc.wait()

    error = asyncio.run(scenario())
    assert error.cleanup_pending is True
    assert "subprocess_tree_survived_kill" in error.cleanup_reason
    assert error.cleanup_receipt["resource_kind"] == "process"
    assert int(error.cleanup_receipt["resource_id"]) > 0
    assert error.cleanup_receipt["reason"] == error.cleanup_reason
    assert error.cleanup_receipt["pending"] == 1
    assert error.cleanup_receipt["completed"] is False
    assert error.cleanup_receipt["manual_recovery_required"] is True


def test_terminate_process_tree_supports_threaded_subprocess_fallbacks() -> None:
    child_script = "import time; time.sleep(60)"
    parent_script = (
        "import json, subprocess, sys, time; "
        "child=subprocess.Popen([sys.executable, '-c', sys.argv[1]]); "
        "print(json.dumps({'child_pid': child.pid}), flush=True); "
        "time.sleep(60)"
    )
    proc = subprocess.Popen(
        [sys.executable, "-c", parent_script, child_script],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        **process_group_kwargs(),
    )
    assert proc.stdout is not None
    child_pid = int(json.loads(proc.stdout.readline())["child_pid"])

    asyncio.run(terminate_process_tree(proc))

    assert _wait_until_gone(proc.pid)
    assert _wait_until_gone(child_pid)


def test_windows_exit_during_tree_capture_still_reaps_the_owned_child(monkeypatch) -> None:
    import backend.subprocesses as subprocesses

    async def scenario() -> None:
        process = await spawn_exec(sys.executable, "-c", "pass")
        await process.wait()

        class ExitedParent:
            def children(self, *, recursive):
                assert recursive is True
                raise psutil.NoSuchProcess(process.pid)

        monkeypatch.setattr(subprocesses, "os", SimpleNamespace(name="nt"))
        monkeypatch.setattr(subprocesses.psutil, "Process", lambda pid: ExitedParent())
        assert await terminate_process_tree(process) is True
        assert process.returncode == 0

    asyncio.run(scenario())


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform != "darwin", reason="Codex macOS denied process-group signal lifecycle")
async def test_denied_group_signal_still_escalates_and_reaps_the_actual_process_tree(monkeypatch):
    import backend.subprocesses as subprocesses

    code = (
        "import json,signal,subprocess,sys,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);"
        "children=[subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)']) for _ in range(2)];"
        "print(json.dumps([child.pid for child in children]),flush=True);time.sleep(60)"
    )
    process = await spawn_exec(sys.executable, "-c", code,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    descendants, signals = [], []
    try:
        line = await asyncio.wait_for(process.stdout.readline(), timeout=5)
        descendants = [psutil.Process(pid) for pid in json.loads(line)]

        def deny_group(group_id, signal_number):
            assert group_id == process.pid
            signals.append(signal_number)
            raise PermissionError(errno.EPERM, "actual macOS group signal denied")

        with monkeypatch.context() as patch:
            patch.setattr(subprocesses.os, "killpg", deny_group)
            async with asyncio.timeout(15):
                assert await terminate_process_tree(process)
        assert signal.SIGTERM in signals and signal.SIGKILL in signals
        gone, alive = await asyncio.to_thread(psutil.wait_procs, descendants, timeout=5)
        assert not alive and len(gone) == len(descendants)
        assert process.returncode is not None and not psutil.pid_exists(process.pid)
    finally:
        await terminate_process_tree(process)
        for child in descendants:
            if child.is_running():
                child.kill()
                await asyncio.to_thread(child.wait, timeout=5)


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform != "darwin", reason="Codex macOS denied process-group signal lifecycle")
async def test_denied_member_signals_preserve_the_actual_permission_error(monkeypatch):
    import backend.subprocesses as subprocesses

    process = await spawn_exec(sys.executable, "-c", "import time;time.sleep(60)")
    try:
        def deny_signal(*_arguments):
            raise PermissionError(errno.EPERM, "original owned member signal denied")

        with monkeypatch.context() as patch:
            patch.setattr(subprocesses.os, "killpg", deny_signal)
            patch.setattr(subprocesses.os, "kill", deny_signal)
            with pytest.raises(PermissionError, match="owned member signal denied"):
                signal_process_group(process.pid, signal.SIGKILL)
        assert process.returncode is None
    finally:
        await terminate_process_tree(process)
