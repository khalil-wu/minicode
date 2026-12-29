from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from backend.lsp.client import LSPClient


@pytest.mark.asyncio
async def test_direct_lsp_start_cancellation_releases_process_and_readers(tmp_path):
    initialized = asyncio.Event()

    class Stream:
        async def read(self, size):
            await asyncio.Event().wait()

    process = SimpleNamespace(returncode=None, stdin=None, stdout=Stream(), stderr=Stream())

    class Runner:
        cleaned = False

        async def spawn_interactive(self, *args, **kwargs):
            return process

        async def cleanup(self):
            self.cleaned = True
            process.returncode = 0
            return True

    runner = Runner()
    client = LSPClient("audit-lsp", [], str(tmp_path), sandbox_runner=runner)

    async def initialize():
        initialized.set()
        await asyncio.Event().wait()

    client._initialize = initialize
    task = asyncio.create_task(client.start())
    await asyncio.wait_for(initialized.wait(), 2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, 2)
    assert runner.cleaned
    assert client._process is None
    assert client._reader_task is None
    assert client._stderr_task is None
