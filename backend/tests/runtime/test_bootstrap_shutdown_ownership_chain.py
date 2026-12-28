from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from backend.bootstrap.app import AppBootstrap
from backend.mcp.manager import MCPServerConfig, MCPServerManager, MCPServerState


@pytest.fixture
def shutdown_services(monkeypatch):
    import backend.lsp.client as lsp
    import backend.memory.generation as memory
    import backend.preview.launcher as preview

    calls = []

    async def drain_memory(*, timeout):
        calls.append("memory")
        return []

    async def close_lsp():
        calls.append("lsp")

    async def close_previews():
        calls.append("preview")

    monkeypatch.setattr(memory, "drain_memory_background_tasks", drain_memory)
    monkeypatch.setattr(lsp, "get_lsp_manager", lambda: SimpleNamespace(shutdown_all=close_lsp))
    monkeypatch.setattr(preview, "stop_all_preview_launches", close_previews)
    return calls


def bootstrap():
    async def on_status(*args):
        return None

    return AppBootstrap(
        build_tool_registry=lambda *args, **kwargs: None,
        create_session_llm=lambda *args, **kwargs: None,
        ws_manager=SimpleNamespace(_sessions={}),
        on_mcp_status_change=on_status,
    )


def controlled_manager(monkeypatch, name, results):
    manager = MCPServerManager(workspace_root=None)
    manager._servers[name] = MCPServerState(MCPServerConfig(name=name))

    async def stop_server(server_name):
        assert server_name == name
        return results.pop(0)

    monkeypatch.setattr(manager, "stop_server", stop_server)
    return manager


@pytest.mark.asyncio
async def test_failed_pr_monitor_cannot_skip_other_service_shutdown(shutdown_services):
    owner = bootstrap()

    async def failed_poll():
        raise RuntimeError("controlled PR poll failure")

    owner._pr_monitor_task = asyncio.create_task(failed_poll())
    await asyncio.sleep(0)
    await owner.shutdown()
    assert shutdown_services == ["memory", "lsp", "preview"]
    assert owner._pr_monitor_task is None


@pytest.mark.asyncio
@pytest.mark.parametrize("blocked_is_active", [False, True])
async def test_incomplete_real_mcp_stop_retains_only_its_owner_until_retry(
    monkeypatch, shutdown_services, blocked_is_active,
):
    owner = bootstrap()
    pending = controlled_manager(monkeypatch, "pending", [False, True])
    stopped = controlled_manager(monkeypatch, "stopped", [True])
    owner._mcp_managers = {"pending-a": pending, "pending-b": pending, "stopped": stopped}
    owner.mcp_manager = pending if blocked_is_active else stopped

    await owner.shutdown()
    assert owner._mcp_managers == {"pending-a": pending, "pending-b": pending}
    assert owner.mcp_manager is (pending if blocked_is_active else None)
    assert shutdown_services == ["memory", "lsp", "preview"]

    await owner.shutdown()
    assert owner._mcp_managers == {}
    assert owner.mcp_manager is None
    assert shutdown_services == ["memory", "lsp", "preview"] * 2


@pytest.mark.asyncio
async def test_successful_mcp_shutdown_releases_aliases_and_active_owner(monkeypatch, shutdown_services):
    owner = bootstrap()
    stopped = controlled_manager(monkeypatch, "stopped", [True])
    owner._mcp_managers = {"a": stopped, "b": stopped}
    owner.mcp_manager = stopped
    await owner.shutdown()
    assert owner._mcp_managers == {}
    assert owner.mcp_manager is None
    assert shutdown_services == ["memory", "lsp", "preview"]


@pytest.mark.asyncio
async def test_late_stdio_reply_during_shutdown_does_not_abort_or_raise(tmp_path):
    import sys
    from backend.mcp.client import MCPClient
    from backend.mcp.connections import MCPConnectionPool

    peer = tmp_path / "late_reply_peer.py"
    peer.write_text(
        "import json, sys, time\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        "    if 'id' not in msg:\n"
        "        continue\n"
        "    method = msg['method']\n"
        "    if method == 'initialize':\n"
        "        result = {'protocolVersion': msg['params']['protocolVersion'], 'capabilities': {'tools': {}}, 'serverInfo': {'name': 'late', 'version': '1'}}\n"
        "    elif method == 'tools/list':\n"
        "        result = {'tools': [{'name': 'slow', 'description': 'slow', 'inputSchema': {'type': 'object'}}]}\n"
        "    elif method == 'tools/call':\n"
        "        time.sleep(0.18)\n"
        "        result = {'content': [{'type': 'text', 'text': 'LATE_REPLY'}]}\n"
        "    else:\n"
        "        result = {}\n"
        "    print(json.dumps({'jsonrpc': '2.0', 'id': msg['id'], 'result': result}), flush=True)\n",
        encoding="utf-8",
    )
    client = MCPClient("late-peer", command=sys.executable, args=["-u", str(peer)], request_timeout=1.0)
    pool = MCPConnectionPool()
    try:
        async def start_client(_connection=None):
            return client

        view = pool.acquire(
            name="late-peer",
            identity="late-peer",
            catalog_identity=None,
            capture=lambda: (start_client, lambda _c: client.close()),
            on_disconnect=lambda _n: asyncio.sleep(0),
            on_tools_changed=lambda _n: asyncio.sleep(0),
        )
        await view.wait_for_startup()
        timed_out = await client.call_tool(
            "slow",
            {},
            request_owner={"mcp_tool_timeout_sec": 0.05},
        )
        assert timed_out.is_error and "timed out" in timed_out.content[0]["text"].lower()
        # Immediately close while peer is still about to emit its late reply during stream teardown.
        await asyncio.wait_for(pool.aclose(), timeout=5.0)
        assert pool.closed and not pool.connections
        assert await client.close() is True
    finally:
        await client.close()


@pytest.mark.asyncio
async def test_bootstrap_shutdown_isolates_thread_failure_closes_siblings_and_retains_failed_owners(
    monkeypatch, shutdown_services,
):
    from backend.agent import runtime as agent_runtime
    import backend.main as main
    from backend.ws.execution_context import ConversationExecutionRegistry

    registry = ConversationExecutionRegistry()
    runtime_a = registry.thread_runtime("store-1", "conv_fail_a")
    runtime_b = registry.thread_runtime("store-1", "conv_ok_b")

    closed_steps: list[str] = []

    class _FailingConn:
        async def aclose(self):
            raise RuntimeError("broken late reply in thread A")

    class _OkConn:
        async def aclose(self):
            closed_steps.append("thread_b_mcp")

    class _Env:
        def __init__(self, label: str):
            self.label = label

        async def aclose(self):
            closed_steps.append(self.label)

    class _GlobalEnv:
        async def close(self):
            closed_steps.append("env_mgr")

    runtime_a.mcp_connections = _FailingConn()
    runtime_a.thread_environments = _Env("thread_a_env")
    runtime_b.mcp_connections = _OkConn()
    runtime_b.thread_environments = _Env("thread_b_env")

    owner = AppBootstrap(
        build_tool_registry=lambda *args, **kwargs: None,
        create_session_llm=lambda *args, **kwargs: None,
        ws_manager=SimpleNamespace(_sessions={}, execution_contexts=registry),
        on_mcp_status_change=lambda *_a: asyncio.sleep(0),
    )
    owner.environment_manager = _GlobalEnv()

    with pytest.raises(RuntimeError, match="broken late reply in thread A"):
        await owner.shutdown()

    # Thread A's sibling resource, thread B, global environment_manager, and global services all ran!
    assert "thread_a_env" in closed_steps
    assert "thread_b_mcp" in closed_steps
    assert "thread_b_env" in closed_steps
    assert "env_mgr" in closed_steps
    assert shutdown_services == ["memory", "lsp", "preview"]
    assert owner.environment_manager is None
    # Failed thread A stays owned in execution_contexts while succeeded thread B was released.
    remaining = registry.thread_runtimes()
    assert remaining == (runtime_a,)
    assert runtime_a.mcp_connections is not None
    assert runtime_a.thread_environments is None

    # Lifespan retains _state.bootstrap when bootstrap.shutdown() raises!
    class _BrokenBootstrap:
        def __init__(self, **_kwargs):
            pass

        def begin_drain(self):
            pass

        async def startup(self):
            pass

        async def shutdown(self):
            raise RuntimeError("unsettled owner")

    monkeypatch.setattr(main, "AppBootstrap", _BrokenBootstrap)
    monkeypatch.setattr(main, "start_import_sync", lambda: asyncio.sleep(0))
    monkeypatch.setattr(main, "stop_import_sync", lambda: asyncio.sleep(0))
    monkeypatch.setattr(agent_runtime, "default_runtime_if_initialized", lambda: None)
    monkeypatch.setattr(main._state, "ws_manager", SimpleNamespace(shutdown=lambda **_kw: asyncio.sleep(0)))
    with pytest.raises(RuntimeError, match="unsettled owner"):
        async with main.lifespan(main.app):
            pass
    assert main._state.bootstrap is not None
    main._state.bootstrap = None
