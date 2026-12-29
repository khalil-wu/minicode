from __future__ import annotations

import asyncio
import sys

import pytest

from backend.environments import EnvironmentManager
from backend.tests.support.environment_peer import PEER, configure


@pytest.mark.asyncio
async def test_registry_replacement_keeps_original_thread_borrower_then_closes_last_owner(tmp_path):
    configure(tmp_path, [{"id": "test", "program": sys.executable, "args": [str(PEER)], "cwd": str(tmp_path)}])
    manager = EnvironmentManager(tmp_path)
    lease = manager.borrow("test")
    old = lease.environment
    await old.info()
    old_child = old.client.connection.transport.child
    replacement = manager.upsert({"id": "test", "program": sys.executable, "args": [str(PEER)], "cwd": str(tmp_path)})
    assert replacement is not old and not old.closed
    assert (await old.status())["status"] == "ready"
    await lease.aclose()
    assert old.closed and old_child.returncode == 0
    await replacement.info()
    replaced_again = manager.upsert({"id": "test", "program": sys.executable, "args": [str(PEER)], "cwd": str(tmp_path)})
    await replacement.close_task
    assert replacement.closed and replacement.client.connection.transport.child.returncode == 0
    assert replaced_again.client.connection is None  # stdio remains lazy
    await manager.close()


@pytest.mark.asyncio
async def test_sdk_lease_and_original_process_file_handles_outlive_the_thread_lease(tmp_path):
    configure(tmp_path, [{"id": "test", "program": sys.executable, "args": [str(PEER)], "cwd": str(tmp_path)}])
    manager = EnvironmentManager(tmp_path)
    thread_lease = manager.borrow("test")
    sdk_lease = thread_lease.clone()
    original = sdk_lease.environment
    target = (tmp_path / "retained-file").as_uri()
    await original.filesystem.write_file(target, b"original SDK owner", sandbox=None)
    file = await original.filesystem.open(target, sandbox=None)
    process = await original.process.start([sys.executable, "-u", "-c", "print(input())"],
                                           tmp_path.as_uri(), sandbox=None, pipe_stdin=True)
    old_child = original.client.connection.transport.child
    replacement = manager.upsert({"id": "test", "program": sys.executable, "args": [str(PEER)]})
    await thread_lease.aclose()
    assert not original.closed and sdk_lease.environment is original
    await sdk_lease.aclose()
    assert not original.closed and old_child.returncode is None
    await process.write(b"original-process\n")
    async with asyncio.timeout(5):
        while (await process.next_event())["method"] != "process/closed":
            pass
    await process.aclose()
    assert not original.closed  # the original file handle still borrows it
    assert (await file.read_block(0))[0] == b"original SDK owner"
    await file.aclose()
    await original.close_task
    assert original.closed and old_child.returncode == 0
    assert replacement.client.connection is None
    await manager.close()
