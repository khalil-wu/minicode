from __future__ import annotations

import asyncio
import errno
import json
import os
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


def test_uses_uvloop_socketpair_pipes_predicate(monkeypatch) -> None:
    import backend.subprocesses as subprocesses

    uvloop_loop = type("Loop", (), {})()
    uvloop_loop.__class__.__module__ = "uvloop.loop"
    asyncio_loop = type("Loop", (), {})()
    asyncio_loop.__class__.__module__ = "asyncio.unix_events"

    monkeypatch.setattr(subprocesses.sys, "platform", "linux")
    assert subprocesses._uses_uvloop_socketpair_pipes(uvloop_loop, {"stdin": asyncio.subprocess.PIPE}) is False
    assert subprocesses._uses_uvloop_socketpair_pipes(uvloop_loop, {"stdin": asyncio.subprocess.PIPE}, posix_pipes=True) is True
    assert subprocesses._uses_uvloop_socketpair_pipes(uvloop_loop, {"stdout": asyncio.subprocess.PIPE}, posix_pipes=True) is True
    assert subprocesses._uses_uvloop_socketpair_pipes(uvloop_loop, {"stderr": asyncio.subprocess.PIPE}, posix_pipes=True) is True
    assert subprocesses._uses_uvloop_socketpair_pipes(uvloop_loop, {"stdin": asyncio.subprocess.DEVNULL}, posix_pipes=True) is False
    assert subprocesses._uses_uvloop_socketpair_pipes(asyncio_loop, {"stdin": asyncio.subprocess.PIPE}, posix_pipes=True) is False

    monkeypatch.setattr(subprocesses.sys, "platform", "darwin")
    assert subprocesses._uses_uvloop_socketpair_pipes(uvloop_loop, {"stdin": asyncio.subprocess.PIPE}, posix_pipes=True) is False


@pytest.mark.skipif(os.name != "posix", reason="POSIX pipes")
@pytest.mark.parametrize("loop_kind", ["asyncio", "uvloop"])
def test_spawn_with_posix_pipes_provides_real_fifos_and_lifecycle(loop_kind: str) -> None:
    import os
    import shutil
    from backend.subprocesses import _spawn_with_posix_pipes

    if loop_kind == "uvloop":
        runner = pytest.importorskip("uvloop").run
    else:
        runner = asyncio.run

    async def scenario() -> None:
        exited = asyncio.Event()
        p = await _spawn_with_posix_pipes(
            sys.executable,
            "-c",
            (
                "import os, stat, sys; "
                "fds=[(fd, stat.S_ISFIFO(os.fstat(fd).st_mode), stat.S_ISSOCK(os.fstat(fd).st_mode)) for fd in (0,1,2)]; "
                "line=sys.stdin.readline().strip(); "
                "sys.stdout.write(f'{fds}:{line}\\n'); sys.stdout.flush(); "
                "sys.stderr.write('ERR_OK\\n'); sys.stderr.flush()"
            ),
            shell=False,
            on_exit=exited.set,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        p.stdin.write(b"ping\n")
        await p.stdin.drain()
        p.stdin.close()
        await p.stdin.wait_closed()
        out = await p.stdout.read()
        err = await p.stderr.read()
        rc = await p.wait()
        assert rc == 0
        await asyncio.wait_for(exited.wait(), timeout=2)
        assert p._transport._pipes[1].is_closing() is True
        assert p._transport._pipes[2].is_closing() is True
        assert "[(0, True, False), (1, True, False), (2, True, False)]:ping" in out.decode()
        assert err.decode().strip() == "ERR_OK"

        pr, pw = os.pipe()
        os.write(pw, b"EXTRA_FD_OK")
        os.close(pw)
        try:
            p2 = await _spawn_with_posix_pipes(
                (
                    f"{sys.executable} -c \"import os, stat, sys; "
                    "assert all(stat.S_ISFIFO(os.fstat(fd).st_mode) for fd in (0,1,2)); "
                    f"print(sys.stdin.read().strip(), os.read({pr}, 64).decode())\""
                ),
                shell=True,
                pass_fds=(pr,),
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        finally:
            os.close(pr)
        out2, _err2 = await p2.communicate(b"FROM_COMM")
        assert p2.returncode == 0
        assert out2.decode().strip() == "FROM_COMM EXTRA_FD_OK"

        p3 = await _spawn_with_posix_pipes(
            sys.executable,
            "-c",
            "import sys; print('OUT'); print('ERR', file=sys.stderr)",
            shell=False,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
        )
        out3, err3 = await p3.communicate()
        assert p3.returncode == 0 and err3 is None
        assert "OUT" in out3.decode() and "ERR" in out3.decode()

        node = shutil.which("node")
        if node:
            p4 = await _spawn_with_posix_pipes(
                node,
                "-e",
                (
                    "const fs=require('fs'); const rl=require('readline').createInterface({input:process.stdin}); "
                    "rl.once('line', l => { console.log(JSON.stringify({l, s0:fs.fstatSync(0).isFIFO(), "
                    "s1:fs.fstatSync(1).isFIFO(), s2:fs.fstatSync(2).isFIFO(), "
                    "h0:process.stdin._handle?.constructor?.name})); process.exit(0); });"
                ),
                shell=False,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            p4.stdin.write(b"hello-node\n")
            await p4.stdin.drain()
            out4, err4 = await p4.communicate()
            assert p4.returncode == 0, (out4, err4)
            assert json.loads(out4.decode().strip()) == {
                "l": "hello-node",
                "s0": True,
                "s1": True,
                "s2": True,
                "h0": "Pipe",
            }

        p5 = await _spawn_with_posix_pipes(
            sys.executable,
            "-c",
            "import time; time.sleep(10)",
            shell=False,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        p5.kill()
        await p5.wait()
        p5._transport.close()

        if loop_kind == "uvloop":
            import gc
            import threading

            stop = threading.Event()
            churn_errors: list[BaseException] = []

            def churn() -> None:
                while not stop.is_set():
                    try:
                        a, b = os.pipe()
                        os.write(b, b"z")
                        assert os.read(a, 1) == b"z"
                        os.close(a)
                        os.close(b)
                    except BaseException as exc:
                        churn_errors.append(exc)
                        stop.set()
                        return

            async def one(idx: int) -> None:
                proc = await _spawn_with_posix_pipes(
                    sys.executable,
                    "-c",
                    f"import sys; sys.stdout.write('X'*1024 + ':{idx}\\n'); sys.stdout.flush()",
                    shell=False,
                    stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                data = await proc.stdout.read()
                await proc.stderr.read()
                await proc.wait()
                assert proc.returncode == 0
                assert data.decode().strip() == "X" * 1024 + f":{idx}"
                assert proc._transport._pipes[1].is_closing() is True

            threads = [threading.Thread(target=churn) for _ in range(2)]
            for thread in threads:
                thread.start()
            try:
                for batch in range(2):
                    await asyncio.gather(*(one(batch * 20 + i) for i in range(20)))
                    gc.collect()
            finally:
                stop.set()
                for thread in threads:
                    thread.join()
            assert not churn_errors, churn_errors

    runner(scenario())

