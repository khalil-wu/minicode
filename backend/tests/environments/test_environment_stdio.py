from __future__ import annotations

import asyncio
import json
import os
import sys

import pytest

from backend.environments import EnvironmentManager, ExecutorProtocolError, ExecutorRpcError
from backend.tests.support.environment_peer import PEER, configure


@pytest.mark.asyncio
async def test_stdio_actual_fs_process_stdin_output_and_normal_owned_close(tmp_path):
    configure(tmp_path, [{"id": "test", "program": sys.executable, "args": [str(PEER)], "cwd": str(tmp_path)}])
    manager = EnvironmentManager(tmp_path)
    environment = manager.get_environment("test")
    assert (await environment.status())["status"] == "pending" and environment.client.connection is None
    info = await environment.info()
    assert info["providerId"] == "owned-stdio-test-peer"
    assert (await environment.status())["status"] == "ready"
    target = (tmp_path / "读写文件.bin").as_uri()
    await environment.filesystem.write_file(target, b"first\x00\xff", sandbox=None)
    assert await environment.filesystem.read_file(target, sandbox=None) == b"first\x00\xff"
    assert await environment.filesystem.read_bytes(target, sandbox=None, limit=7) == b"first\x00\xff"
    with pytest.raises(ValueError, match="limit is 6 bytes"):
        await environment.filesystem.read_bytes(target, sandbox=None, limit=6)
    assert not environment.client.files
    with pytest.raises(TypeError):
        await environment.filesystem.read_file(target)
    with pytest.raises(ExecutorRpcError, match="sandbox denied"):
        await environment.filesystem.write_file(target, b"forbidden", sandbox={"deny": True})
    assert await environment.filesystem.read_file(target, sandbox=None) == b"first\x00\xff"
    async with await environment.filesystem.open(target, sandbox=None, mode="replace") as handle:
        await handle.write_block(0, b"stream-content")
    stream = await environment.filesystem.open(target, sandbox=None)
    assert b"".join([chunk async for chunk in stream.chunks()]) == b"stream-content"
    async with await environment.process.start([sys.executable, "-u", "-c", "print(input());print('err',file=__import__('sys').stderr)"],
                                               tmp_path.as_uri(), sandbox=None, pipe_stdin=True) as process:
        assert await process.write(b"from-original-session\n") == "accepted"
        events = []
        async with asyncio.timeout(10):
            while True:
                event = await process.next_event()
                events.append(event)
                if event["method"] == "process/closed":
                    break
        assert [event["seq"] for event in events] == list(range(1, len(events) + 1))
        assert b"from-original-session" in b"".join(event["chunk"] for event in events if event["method"] == "process/output")
        assert events[-2]["method"] == "process/exited" and events[-1]["method"] == "process/closed"
        assert process.exit_code == 0
    child = environment.client.connection.transport.child
    receipts = await manager.close()
    assert child.returncode == 0 and receipts[0][-1].exit_code == 0 and not receipts[0][-1].forced
    assert not environment.client.connection.pending


@pytest.mark.asyncio
async def test_startup_failure_is_observed_without_status_restarting_stdio(tmp_path):
    # Let the client send initialize before the peer rejects it. Otherwise
    # a fast process exit can close stdin before the client even writes.
    configure(tmp_path, [{"id": "test", "program": sys.executable,
                          "args": ["-c", "input(); print('not-json', flush=True)"]}])
    manager = EnvironmentManager(tmp_path)
    environment = manager.get_environment("test")
    try:
        with pytest.raises(ExecutorProtocolError):
            await environment.info()
        task = environment.client.connect_task
        assert (await environment.status())["status"] == "disconnected"
        assert environment.client.connect_task is task
    finally:
        await manager.close()


@pytest.mark.asyncio
@pytest.mark.skipif(not os.environ.get("MINICODE_SOURCE_EXECUTOR"), reason="requires explicitly configured owned Source exec-server peer")
async def test_source_executable_interop_with_new_python_client(tmp_path):
    codex_home = tmp_path / "owned-codex-home"
    codex_home.mkdir()
    configure(tmp_path, [{"id": "test", "program": os.environ["MINICODE_SOURCE_EXECUTOR"],
                          "args": ["exec-server", "--listen", "stdio", "--concurrent-requests", "4"],
                          "env": {"CODEX_HOME": str(codex_home)}, "cwd": str(tmp_path)}])
    manager = EnvironmentManager(tmp_path)
    environment = manager.get_environment("test")
    try:
        info = await environment.info()
        # Source omits providerId for unstamped builds; release version and
        # actual shell metadata are still present in environment/info.
        assert info["executorVersion"] and info["shell"]["path"]
        assert (await environment.status())["status"] == "ready"
        target = (tmp_path / "source-python-client.bin").as_uri()
        await environment.filesystem.write_file(target, b"Source\x00\xffUTF8", sandbox=None)
        assert await environment.filesystem.read_file(target, sandbox=None) == b"Source\x00\xffUTF8"
        handle = await environment.filesystem.open(target, sandbox=None)
        assert b"".join([chunk async for chunk in handle.chunks()]) == b"Source\x00\xffUTF8"
        process = await environment.process.start([sys.executable, "-u", "-c", "print(input());print('source-stderr',file=__import__('sys').stderr)"],
                                                   tmp_path.as_uri(), sandbox=None, pipe_stdin=True)
        assert await process.write(b"PYTHON_SOURCE_INTEROP\n") == "accepted"
        chunks, cursor = [], None
        async with asyncio.timeout(15):
            while True:
                state = await process.read(after_seq=cursor, wait_ms=1000)
                chunks.extend(state.chunks)
                cursor = state.next_seq - 1
                if state.closed:
                    assert state.exited and state.exit_code == 0 and state.failure is None
                    break
        assert b"PYTHON_SOURCE_INTEROP" in b"".join(chunk.chunk for chunk in chunks)
        assert b"source-stderr" in b"".join(chunk.chunk for chunk in chunks)
        await process.aclose()
    finally:
        receipts = await manager.close()
    assert receipts[0][-1].kind == "stdio" and receipts[0][-1].exit_code == 0 and not receipts[0][-1].forced


@pytest.mark.asyncio
async def test_stdio_transport_close_reaps_inherited_pipe_descendant_after_launcher_exits(tmp_path):
    import signal
    import psutil

    def is_pid_alive(pid: int) -> bool:
        try:
            proc = psutil.Process(pid)
            return proc.is_running() and proc.status() != psutil.STATUS_ZOMBIE
        except psutil.NoSuchProcess:
            return False

    marker = tmp_path / "marker.json"
    peer = tmp_path / "descendant_peer.py"
    peer.write_text(
        "import json,os,subprocess,sys\n"
        "from pathlib import Path\n"
        "child = subprocess.Popen([sys.executable, '-c', "
        "\"import os,signal,time; os.name!='nt' and signal.signal(signal.SIGTERM, lambda *_: None); time.sleep(60)\"])\n"
        "Path(sys.argv[1]).write_text(json.dumps({'launcher': os.getpid(), 'child': child.pid, "
        "'pgid': os.getpgrp() if os.name != 'nt' else os.getpid()}))\n"
        "for line in sys.stdin:\n"
        "    message = json.loads(line)\n"
        "    if message.get('method') == 'initialize':\n"
        "        print(json.dumps({'id': message['id'], 'result': {'sessionId': 'stdio-descendant'}}), flush=True)\n",
        encoding="utf-8",
    )
    configure(tmp_path, [{"id": "test", "program": sys.executable, "args": [str(peer), str(marker)]}])
    manager = EnvironmentManager(tmp_path, environ={"CODEX_EXEC_SERVER_URL": "none"})
    environment = manager.get_environment("test")
    ids = None
    try:
        await environment.wait_until_ready()
        ids = json.loads(marker.read_text(encoding="utf-8"))
        assert is_pid_alive(ids["child"])
        receipts = await asyncio.wait_for(manager.close(), timeout=6.0)
        receipt = receipts[0][-1]
        assert receipt.kind == "stdio"
        assert receipt.forced is True
        assert receipt.cleanup_completed is True
        assert receipt.cleanup_error == ""
        assert not is_pid_alive(ids["launcher"])
        assert not is_pid_alive(ids["child"])
        assert environment.client.cleanup_errors == []
    finally:
        if ids is not None:
            if os.name != "nt":
                try:
                    os.killpg(ids["pgid"], signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                for key in ("child", "launcher"):
                    try:
                        psutil.Process(ids[key]).kill()
                    except psutil.NoSuchProcess:
                        pass


@pytest.mark.asyncio
async def test_stdio_transport_close_surfaces_unconfirmed_descendant_cleanup_and_bounds_startup_close(tmp_path, monkeypatch):
    import signal
    import psutil
    from backend.environments import transport as transport_mod

    monkeypatch.setattr(transport_mod, "STDIO_TERMINATION_GRACE_SECONDS", 0.05)
    monkeypatch.setattr(transport_mod, "STDIO_KILL_WAIT_SECONDS", 0.05)
    monkeypatch.setattr(transport_mod, "STDIO_STDERR_DRAIN_SECONDS", 0.05)

    marker = tmp_path / "stuck-marker.json"
    peer = tmp_path / "stuck_peer.py"
    peer.write_text(
        "import json,os,subprocess,sys,time\n"
        "from pathlib import Path\n"
        "child = subprocess.Popen([sys.executable, '-c', \"import time; time.sleep(60)\"])\n"
        "Path(sys.argv[1]).write_text(json.dumps({'launcher': os.getpid(), 'child': child.pid, "
        "'pgid': os.getpgrp() if os.name != 'nt' else os.getpid()}))\n"
        "for line in sys.stdin:\n"
        "    message = json.loads(line)\n"
        "    if message.get('method') == 'initialize':\n"
        "        print(json.dumps({'id': message['id'], 'result': {'sessionId': 'stdio-stuck'}}), flush=True)\n",
        encoding="utf-8",
    )
    configure(tmp_path, [{"id": "test", "program": sys.executable, "args": [str(peer), str(marker)]}])
    manager = EnvironmentManager(tmp_path, environ={"CODEX_EXEC_SERVER_URL": "none"})
    environment = manager.get_environment("test")

    async def fail_signal(self, *, force: bool) -> str:
        return "permission denied during forced teardown"

    monkeypatch.setattr(transport_mod.StdioTransport, "_terminate_tree", fail_signal)
    ids = None
    try:
        await environment.wait_until_ready()
        ids = json.loads(marker.read_text(encoding="utf-8"))
        with pytest.raises(ExceptionGroup, match="environment host close was not confirmed"):
            await asyncio.wait_for(manager.close(), timeout=3.0)
        receipt = environment.client.transport_receipts[-1]
        assert receipt.cleanup_completed is False
        assert receipt.cleanup_error
        assert environment.client.cleanup_errors
    finally:
        if ids is not None:
            if os.name != "nt":
                try:
                    os.killpg(ids["pgid"], signal.SIGKILL)
                except ProcessLookupError:
                    pass
            else:
                for key in ("child", "launcher"):
                    try:
                        psutil.Process(ids[key]).kill()
                    except psutil.NoSuchProcess:
                        pass

    launch_dir = tmp_path / "launch-cancel"
    launch_dir.mkdir()
    slow_peer = launch_dir / "slow_init_peer.py"
    slow_peer.write_text(
        "import json,os,sys,time\n"
        "for line in sys.stdin:\n"
        "    message = json.loads(line)\n"
        "    if message.get('method') == 'initialize':\n"
        "        time.sleep(5)\n"
        "        print(json.dumps({'id': message['id'], 'result': {'sessionId': 'slow'}}), flush=True)\n",
        encoding="utf-8",
    )
    configure(launch_dir, [{"id": "slow", "program": sys.executable, "args": [str(slow_peer)]}], default="slow")
    slow_manager = EnvironmentManager(launch_dir, environ={"CODEX_EXEC_SERVER_URL": "none"})
    slow_env = slow_manager.get_environment("slow")
    monkeypatch.undo()
    monkeypatch.setattr(transport_mod, "STDIO_TERMINATION_GRACE_SECONDS", 0.05)
    monkeypatch.setattr(transport_mod, "STDIO_KILL_WAIT_SECONDS", 0.05)
    connect_task = asyncio.create_task(slow_env.wait_until_ready())
    await asyncio.sleep(0.05)
    close_receipts = await asyncio.wait_for(slow_manager.close(), timeout=3.0)
    assert slow_env.closed is True
    assert close_receipts is not None
    await asyncio.gather(connect_task, return_exceptions=True)
