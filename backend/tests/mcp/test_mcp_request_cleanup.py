from __future__ import annotations

import asyncio

import pytest

from backend.mcp.client import MCPClient


@pytest.mark.asyncio
async def test_mcp_delayed_request_cleanup_signals_lifecycle_before_join(monkeypatch):
    monkeypatch.setattr("backend.mcp.client.CANCELLATION_DRAIN_TIMEOUT_SECONDS", 0.02)
    client = MCPClient("audit-cleanup", command="not-launched")
    release, entered, close = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def request():
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            await release.wait()

    request_task = asyncio.create_task(request())
    client._active_request_tasks.add(request_task)
    client._close_event = close
    client._lifecycle_task = asyncio.create_task(close.wait())
    await entered.wait()
    assert await client.close() is False
    reaper = asyncio.create_task(client.finish_pending_cleanup())
    release.set()
    assert await asyncio.wait_for(reaper, timeout=1)
    assert close.is_set() and client._lifecycle_task is None
    assert not client.cleanup_status["pending"]
