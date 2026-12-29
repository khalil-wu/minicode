from __future__ import annotations

import asyncio
import socket
import time
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest


ROOT = Path(__file__).resolve().parents[3]


async def _observe_dns_blocking():
    loop = asyncio.get_running_loop()
    started = time.perf_counter()
    fired = []
    heartbeat = loop.call_later(0.02, lambda: fired.append(time.perf_counter() - started))

    def slow_failed_dns(*_args, **_kwargs):
        time.sleep(0.15)
        raise socket.gaierror("audit DNS fixture; no request sent")

    with patch("backend.permissions.network.socket.getaddrinfo", slow_failed_dns):
        fetched = await _run_web_fetch()
        ticks_before_completion = len(fired)
        await asyncio.sleep(0.01)
    heartbeat.cancel()
    return fetched, ticks_before_completion


async def _run_web_fetch():
    from backend.tools.web_tools import WebFetchTool

    result = await WebFetchTool(artifact_store=object()).execute({"url": "https://audit.example/", "prompt": "audit"})
    return result


@pytest.mark.asyncio
async def test_web_fetch_dns_lookup_does_not_block_the_event_loop():
    fetched, ticks = await _observe_dns_blocking()
    assert ticks > 0
    assert fetched.is_error


@pytest.mark.asyncio
async def test_preview_navigation_dns_lookup_does_not_block_the_event_loop():
    from backend.ws.handlers import preview as preview_handler

    loop = asyncio.get_running_loop()
    started = time.perf_counter()
    fired = []
    delivered = []
    heartbeat = loop.call_later(0.02, lambda: fired.append(time.perf_counter() - started))

    def slow_failed_dns(*_args, **_kwargs):
        time.sleep(0.15)
        raise socket.gaierror("audit DNS fixture; no request sent")

    async def scope_boundary(*_args, **_kwargs):
        return SimpleNamespace(conversation_id="audit-preview-chat", workspace_root=str(tmp_path_value))

    async def capture_event(event):
        delivered.append(event.type)

    tmp_path_value = ROOT
    session = SimpleNamespace(session_id="audit-preview-session", send_event=capture_event)
    with patch("backend.permissions.network.socket.getaddrinfo", slow_failed_dns), \
            patch.object(preview_handler, "_resolve_scope", scope_boundary):
        completed = await preview_handler.handle_preview_navigate(session, {"url": "https://audit.example/"})
        ticks_before_completion = len(fired)
        await asyncio.sleep(0.01)
    heartbeat.cancel()
    assert completed is True
    assert ticks_before_completion > 0
    assert delivered
