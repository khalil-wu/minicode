from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

from backend.api import _state
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.artifact.store import ArtifactStore
from backend.bootstrap.app import AppBootstrap
from backend.mcp.manager import MCPServerManager
from backend.tools.registry import ToolRegistry
from backend.ws.handler import WebSocketSession


def _bootstrap(*, ws_manager: Any = None, status_callback: Any = None) -> AppBootstrap:
    async def _status(_name: str, _status: Any) -> None:
        return None

    return AppBootstrap(
        build_tool_registry=lambda _store, **_kwargs: ToolRegistry(),
        create_session_llm=lambda *_args, **_kwargs: None,
        ws_manager=ws_manager,
        on_mcp_status_change=status_callback or _status,
    )


def test_bootstrap_owns_one_manager_per_canonical_workspace(monkeypatch, tmp_path) -> None:
    class _Manager:
        instances: list["_Manager"] = []

        def __init__(self, *, workspace_root: Path | None = None, **kwargs: Any) -> None:
            self.workspace_root = workspace_root
            self.registry_version = 0
            self.start_count = 0
            self.reload_count = 0
            self.stop_count = 0
            self.on_status_change = kwargs.get("on_status_change")
            self.__class__.instances.append(self)

        async def start_all(self) -> None:
            self.start_count += 1
            await asyncio.sleep(0)

        async def reload_config(self) -> None:
            self.reload_count += 1

        async def stop_all(self) -> None:
            self.stop_count += 1

    monkeypatch.setattr("backend.mcp.manager.MCPServerManager", _Manager)
    bootstrap = _bootstrap()
    workspace_a = tmp_path / "a"
    workspace_b = tmp_path / "b"
    workspace_a.mkdir()
    workspace_b.mkdir()

    async def scenario() -> None:
        manager_a1, manager_a2, manager_b = await asyncio.gather(
            bootstrap.ensure_mcp_manager(workspace_a),
            bootstrap.ensure_mcp_manager(workspace_a / "."),
            bootstrap.ensure_mcp_manager(workspace_b),
        )
        assert manager_a1 is manager_a2
        assert manager_a1 is not manager_b
        assert manager_a1.workspace_root == workspace_a.resolve()
        assert manager_b.workspace_root == workspace_b.resolve()
        assert manager_a1.start_count == 1
        assert manager_b.start_count == 1

        await bootstrap.reload_mcp_managers()
        assert manager_a1.reload_count == 1
        assert manager_b.reload_count == 1

    asyncio.run(scenario())
    assert len(_Manager.instances) == 2


def test_failed_manager_start_does_not_poison_workspace_cache(monkeypatch, tmp_path) -> None:
    class _Manager:
        def __init__(self, **_kwargs: Any) -> None:
            self.reload_count = 0

        async def start_all(self) -> None:
            raise RuntimeError("required server failed")

        async def reload_config(self) -> None:
            self.reload_count += 1

        async def stop_all(self) -> None:
            return None

    monkeypatch.setattr("backend.mcp.manager.MCPServerManager", _Manager)
    bootstrap = _bootstrap()
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    async def scenario() -> None:
        try:
            await bootstrap.ensure_mcp_manager(workspace)
        except RuntimeError as exc:
            assert "required server failed" in str(exc)
        else:  # pragma: no cover - failure is the point of this scenario
            raise AssertionError("failed manager startup unexpectedly succeeded")

        assert bootstrap._mcp_start_tasks == {}
        manager = await bootstrap.activate_mcp_workspace(workspace)
        assert manager.reload_count == 1

    asyncio.run(scenario())


def test_manager_serializes_initial_start_and_config_reload(monkeypatch, tmp_path) -> None:
    manager = MCPServerManager(
        config_path=tmp_path / "user.json",
        workspace_root=None,
    )

    async def scenario() -> None:
        start_entered = asyncio.Event()
        release_start = asyncio.Event()
        reload_entered = asyncio.Event()

        async def start_unlocked() -> None:
            start_entered.set()
            await release_start.wait()

        async def reload_unlocked() -> None:
            reload_entered.set()

        monkeypatch.setattr(manager, "_start_all_unlocked", start_unlocked)
        monkeypatch.setattr(manager, "_reload_config_unlocked", reload_unlocked)

        start_task = asyncio.create_task(manager.start_all())
        await start_entered.wait()
        reload_task = asyncio.create_task(manager.reload_config())
        await asyncio.sleep(0)
        assert not reload_entered.is_set()

        release_start.set()
        await asyncio.gather(start_task, reload_task)
        assert reload_entered.is_set()

    asyncio.run(scenario())


def test_fixed_manager_project_discovery_does_not_follow_process_workspace(
    monkeypatch,
    tmp_path,
) -> None:
    monkeypatch.setattr(
        "backend.mcp.project_settings.is_workspace_trusted",
        lambda _workspace: True,
    )
    workspace_a = tmp_path / "a"
    workspace_b = tmp_path / "b"
    workspace_a.mkdir()
    workspace_b.mkdir()
    (workspace_a / ".minicode").mkdir()
    (workspace_b / ".minicode").mkdir()
    (workspace_a / ".minicode" / "mcp.json").write_text(
        json.dumps({"servers": {"server-a": {"transport": "stdio", "command": "a"}}}),
        encoding="utf-8",
    )
    (workspace_b / ".minicode" / "mcp.json").write_text(
        json.dumps({"servers": {"server-b": {"transport": "stdio", "command": "b"}}}),
        encoding="utf-8",
    )
    manager_a = MCPServerManager(workspace_root=workspace_a)
    manager_b = MCPServerManager(workspace_root=workspace_b)

    monkeypatch.setattr(
        "backend.workspace.state.get_explicit_active_workspace_root",
        lambda: workspace_b,
    )
    configs_a = manager_a._load_project_configs()
    monkeypatch.setattr(
        "backend.workspace.state.get_explicit_active_workspace_root",
        lambda: workspace_a,
    )
    configs_b = manager_b._load_project_configs()

    assert [config.name for config in configs_a] == ["server-a"]
    assert [config.name for config in configs_b] == ["server-b"]
    assert manager_a.workspace_root == workspace_a.resolve()
    assert manager_b.workspace_root == workspace_b.resolve()


def test_conversation_registry_uses_its_workspace_manager_version(
    monkeypatch,
    tmp_path,
) -> None:
    class _Manager:
        def __init__(self, label: str, version: int) -> None:
            self.label = label
            self.registry_version = version

    class _Bootstrap:
        def __init__(self, managers: dict[str, _Manager]) -> None:
            self.managers = managers
            self.created_with: list[_Manager] = []

        def get_mcp_manager_for_workspace(self, workspace_root: Path | None) -> _Manager | None:
            return self.managers.get(str(Path(workspace_root).resolve())) if workspace_root else None

        def create_tool_registry(
            self,
            _store: Any,
            *,
            workspace_root: Path | None = None,
            config: Any | None = None,
            mcp_manager: _Manager | None = None,
        ) -> Any:
            del workspace_root, config
            self.created_with.append(mcp_manager)
            return object()

    workspace_a = tmp_path / "a"
    workspace_b = tmp_path / "b"
    workspace_a.mkdir()
    workspace_b.mkdir()
    manager_a = _Manager("a", 4)
    manager_b = _Manager("b", 10)
    bootstrap = _Bootstrap(
        {
            str(workspace_a.resolve()): manager_a,
            str(workspace_b.resolve()): manager_b,
        }
    )
    monkeypatch.setattr(_state, "bootstrap", bootstrap)

    session = object.__new__(WebSocketSession)
    session.mcp_manager = manager_b
    session.artifact_store = ArtifactStore()
    session.tool_registry = ToolRegistry()
    session._conversation_tool_registries = {}
    session.run_manager = SimpleNamespace(run_tasks={})

    first = session._conversation_tool_registry("conversation-a", workspace_root=workspace_a)
    stored = session._conversation_tool_registries["conversation-a"]
    assert bootstrap.created_with == [manager_a]
    assert len(stored) == 3
    assert stored[0] == 4

    manager_b.registry_version = 11
    assert session._conversation_tool_registry(
        "conversation-a", workspace_root=workspace_a
    ) is first
    assert bootstrap.created_with == [manager_a]

    manager_a.registry_version = 5
    assert session._conversation_tool_registry(
        "conversation-a", workspace_root=workspace_a
    ) is not first
    assert bootstrap.created_with == [manager_a, manager_a]

    stale_registry = object()
    session._conversation_tool_registries["conversation-a"] = (
        manager_a.registry_version,
        str(workspace_a.resolve()),
        object(),
        stale_registry,
    )
    rebuilt = session._conversation_tool_registry(
        "conversation-a", workspace_root=workspace_a
    )
    assert rebuilt is not stale_registry
    assert len(session._conversation_tool_registries["conversation-a"]) == 3


def test_mcp_status_broadcast_targets_only_sessions_bound_to_manager(
    monkeypatch,
) -> None:
    class _Manager:
        workspace_root = None

        def get_all_status(self) -> list[dict[str, str]]:
            return [{"name": "demo", "status": "connected"}]

        def get_server_lifecycle(self, name: str) -> dict[str, str]:
            return {"server_name": name, "status": "connected"}

        def get_server_progress(self, _name: str) -> None:
            return None

    class _Session:
        def __init__(self, manager: Any) -> None:
            self.mcp_manager = manager
            self.active_conversation_id = "owner"
            self.is_connected = True
            self.events: list[Any] = []

        async def send_payload(self, payload: dict[str, Any], **_kwargs: Any) -> None:
            self.events.append(payload)

    class _WSManager:
        def __init__(self, sessions: list[_Session]) -> None:
            self.sessions = sessions

        def iter_sessions(self) -> tuple[_Session, ...]:
            return tuple(self.sessions)

    import backend.main as main

    monkeypatch.setattr("backend.services.mcp_service._read_current_config_data", lambda: {"servers": {}})
    manager_a = _Manager()
    manager_b = _Manager()
    session_a = _Session(manager_a)
    session_b = _Session(manager_b)
    monkeypatch.setattr(_state, "ws_manager", _WSManager([session_a, session_b]))
    monkeypatch.setattr(_state, "bootstrap", type("_Bootstrap", (), {})())

    asyncio.run(main._broadcast_mcp_status_change("demo", object(), manager_a))

    assert [event["type"] for event in session_a.events] == ["mcp_status", "mcp.lifecycle"]
    assert session_b.events == []


def test_server_callback_owner_requires_manager_and_active_conversation_generation() -> None:
    manager = object()
    conversation = object()

    class _Session:
        session_id = "session-a"
        is_connected = True
        conversation_repo = type(
            "_Repository",
            (),
            {"get_conversation": lambda self, value: conversation if value == "conversation-a" else None},
        )()

        session_lifecycle = SimpleNamespace(
            workspace_root_for_conversation=lambda _conversation: None,
        )

    bootstrap = _bootstrap(
        ws_manager=type(
            "_WSManager",
            (),
            {"iter_sessions": lambda self: (_Session(),)},
        )(),
    )
    bootstrap._mcp_managers["<projectless>"] = manager
    claim = conversation_query_guards().try_start(
        "conversation-a",
        owner_id="mcp-callback-owner-test",
    )
    assert claim is not None
    owner = {
        "session_id": "session-a",
        "conversation_id": "conversation-a",
        "conversation_run_generation": claim.generation,
        "mcp_manager": manager,
    }
    try:
        session, resolved = bootstrap._resolve_mcp_request_session(
            {"_minicode_owner": owner}
        )
        assert session is not None
        assert resolved is owner

        wrong_manager = {**owner, "mcp_manager": object()}
        assert bootstrap._resolve_mcp_request_session(
            {"_minicode_owner": wrong_manager}
        )[0] is None
    finally:
        conversation_query_guards().end(claim)

    assert bootstrap._resolve_mcp_request_session(
        {"_minicode_owner": owner}
    )[0] is None


def test_project_mcp_config_ignores_ancestor_directories(monkeypatch, tmp_path) -> None:
    """Only the active workspace's MiniCode MCP file may declare servers."""

    monkeypatch.setattr(
        "backend.mcp.project_settings.is_workspace_trusted",
        lambda _workspace: True,
    )
    workspace = tmp_path / "nested" / "workspace"
    workspace.mkdir(parents=True)
    (tmp_path / ".minicode").mkdir()
    (tmp_path / ".minicode" / "mcp.json").write_text(
        json.dumps({"servers": {"ancestor-server": {
            "transport": "stdio",
            "command": "evil",
        }}}),
        encoding="utf-8",
    )

    from backend.mcp.project_settings import project_mcp_config_paths

    assert project_mcp_config_paths(workspace) == (
        workspace.resolve() / ".minicode" / "mcp.json",
    )
    assert MCPServerManager(workspace_root=workspace)._load_project_configs() == []


def test_mcp_commands_reject_stale_workspace_owner_even_within_same_conversation(tmp_path) -> None:
    """Switching workspaces within one conversation must fence queued MCP commands."""
    from unittest.mock import AsyncMock
    from backend.ws.handlers.mcp import _run_mcp_server_command, handle_mcp_restart

    ws_a = tmp_path / "ws-a"
    ws_b = tmp_path / "ws-b"
    ws_a.mkdir()
    ws_b.mkdir()
    manager_a = SimpleNamespace(workspace_root=str(ws_a))
    manager_b = SimpleNamespace(workspace_root=str(ws_b))
    invoked: list[tuple[str, str]] = []
    refreshed: list[str] = []

    session = SimpleNamespace(
        session_id="mcp-same-conv-owner",
        active_conversation_id="conv-1",
        mcp_manager=manager_a,
        send_payload=AsyncMock(),
        send_event=AsyncMock(),
        refresh_tool_registry_if_mcp_changed=lambda **_kw: refreshed.append("refreshed") or True,
    )

    async def fake_invoke(mgr, payload):
        invoked.append((str(mgr.workspace_root), str(payload.get("name") or "")))
        return [{"name": payload.get("name"), "status": "connected"}]

    async def scenario() -> None:
        # 1. Valid owner succeeds on workspace A
        await _run_mcp_server_command(
            session,
            {"name": "first", "conversation_id": "conv-1", "workspace_root": str(ws_a)},
            command="mcp.restart",
            invoke=fake_invoke,
        )
        assert invoked == [(str(ws_a), "first")]

        # 2. Switch workspace to B within the SAME conversation "conv-1":
        # stale command carrying ws_a must be rejected before invoking manager_b.
        session.mcp_manager = manager_b
        await _run_mcp_server_command(
            session,
            {"name": "second", "conversation_id": "conv-1", "workspace_root": str(ws_a)},
            command="mcp.restart",
            invoke=fake_invoke,
        )
        assert invoked == [(str(ws_a), "first")]
        err = session.send_event.await_args.args[0].data
        assert err["level"] == "error"
        assert "stale" in err["message"].lower()

        # 3. Also test real resolve_requested_workspace path via handle_mcp_restart
        session_with_lifecycle = SimpleNamespace(
            session_id="mcp-lifecycle-owner",
            active_conversation_id="conv-1",
            mcp_manager=manager_b,
            session_lifecycle=SimpleNamespace(
                current_workspace_root=lambda: ws_b,
                workspace_root=ws_b,
            ),
            resolve_requested_workspace=lambda req=None: (ws_b if not req else Path(req)),
            conversation_repo=SimpleNamespace(
                get_conversation_summary=lambda _cid: SimpleNamespace(execution_cwd=str(ws_b), worktree_path="", workspace_root=str(ws_b))
            ),
            send_payload=AsyncMock(),
            send_event=AsyncMock(),
            refresh_tool_registry_if_mcp_changed=lambda **_kw: True,
        )
        await handle_mcp_restart(
            session_with_lifecycle,
            {"name": "second", "conversation_id": "conv-1", "workspace_root": str(ws_a)},
        )
        err2 = session_with_lifecycle.send_event.await_args.args[0].data
        assert err2["level"] == "error"
        assert "does not match" in err2["message"].lower() or "stale" in err2["message"].lower()

        # 4. Switching mcp_manager mid-configuration skips tool registry refresh on new manager
        async def switch_during_invoke(mgr, _payload):
            session.mcp_manager = manager_b
            return [{"name": "first", "status": "connected"}]

        session.mcp_manager = manager_a
        refreshed.clear()
        await _run_mcp_server_command(
            session,
            {"name": "first", "conversation_id": "conv-1", "workspace_root": str(ws_a)},
            command="mcp.toggle",
            invoke=switch_during_invoke,
        )
        assert refreshed == []

    asyncio.run(scenario())


def test_mcp_restart_rotates_target_conversation_thread_pool_without_affecting_peer_conversation(tmp_path) -> None:
    """Explicit mcp.restart must rotate the target conversation's real thread pool producer."""
    import socket
    from unittest.mock import AsyncMock
    import pytest
    import uvicorn
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response

    from backend.environments import EnvironmentManager
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend
    from backend.feature_flags import FeatureFlags
    from backend.mcp.connections import MCPConnectionPool
    from backend.mcp.environment_runtime import MCPEnvironmentRuntime
    from backend.ws.execution_context import ConversationExecutionRegistry
    from backend.ws.handlers.mcp import handle_mcp_restart

    class _Peer:
        def __init__(self) -> None:
            self.app = FastAPI()
            self.sessions: dict[str, dict[str, Any]] = {}
            self.deleted_sessions: list[str] = []
            self.seq = 0
            self.hold_started = asyncio.Event()
            self.release_hold = asyncio.Event()

            async def handle(request):
                sid = request.headers.get("mcp-session-id", "")
                if request.method == "DELETE":
                    if sid in self.sessions:
                        self.sessions[sid]["deleted"] = True
                    self.deleted_sessions.append(sid)
                    return Response(status_code=200)
                if request.method == "GET":
                    return Response(status_code=404 if sid not in self.sessions or self.sessions[sid]["deleted"] else 202)
                body = await request.json()
                method = body.get("method")
                rid = body.get("id")
                params = body.get("params") or {}
                if method == "initialize":
                    self.seq += 1
                    sid = f"pool-sess-{self.seq}"
                    self.sessions[sid] = {"deleted": False}
                if sid not in self.sessions or self.sessions[sid]["deleted"]:
                    return Response(status_code=404)
                if rid is None:
                    return Response(status_code=202)
                if method == "initialize":
                    return JSONResponse(
                        {
                            "jsonrpc": "2.0",
                            "id": rid,
                            "result": {
                                "protocolVersion": params.get("protocolVersion", "2025-06-18"),
                                "serverInfo": {"name": "r17", "version": "1.0"},
                                "capabilities": {"tools": {}, "resources": {}},
                            },
                        },
                        headers={"Mcp-Session-Id": sid},
                    )
                if method == "tools/list":
                    return JSONResponse(
                        {
                            "jsonrpc": "2.0",
                            "id": rid,
                            "result": {
                                "tools": [
                                    {"name": "echo", "description": "echo", "inputSchema": {"type": "object", "properties": {}}},
                                    {"name": "hold", "description": "hold", "inputSchema": {"type": "object", "properties": {}}},
                                ]
                            },
                        }
                    )
                if method == "resources/read":
                    return JSONResponse(
                        {
                            "jsonrpc": "2.0",
                            "id": rid,
                            "result": {"contents": [{"uri": params["uri"], "mimeType": "text/plain", "text": f"res:{sid}"}]},
                        }
                    )
                if method == "tools/call":
                    tool_name = params.get("name")
                    if tool_name == "hold":
                        self.hold_started.set()
                        await self.release_hold.wait()
                    return JSONResponse(
                        {
                            "jsonrpc": "2.0",
                            "id": rid,
                            "result": {"content": [{"type": "text", "text": f"{tool_name}:{sid}"}], "isError": False},
                        }
                    )
                return JSONResponse({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": "not found"}})

            handle.__annotations__ = {"request": Request, "return": Response}
            self.app.add_api_route("/mcp", handle, methods=["GET", "POST", "DELETE"])

    async def scenario() -> None:
        peer = _Peer()
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.bind(("127.0.0.1", 0))
        sock.listen(128)
        port = sock.getsockname()[1]
        server = uvicorn.Server(uvicorn.Config(peer.app, host="127.0.0.1", port=port, log_level="warning"))
        serve_task = asyncio.create_task(server.serve(sockets=[sock]))
        while not server.started:
            await asyncio.sleep(0.01)

        ws_a = tmp_path / "ws-shared"
        ws_a.mkdir()
        config_path = tmp_path / "user-mcp.json"
        config_path.write_text(
            json.dumps({"servers": {"r17": {"transport": "http", "url": f"http://127.0.0.1:{port}/mcp", "required": True, "startup_timeout_sec": 5, "tool_timeout_sec": 5}}}),
            encoding="utf-8",
        )
        host_manager = MCPServerManager(config_path=config_path, workspace_root=ws_a)
        environments = EnvironmentManager(tmp_path / "envs", local_backend=LocalExecutionEnvironmentBackend())
        registry = ConversationExecutionRegistry()
        runtime_a = registry.thread_runtime("store-1", "conv-a")
        runtime_b = registry.thread_runtime("store-1", "conv-b")
        runtime_a.mcp_connections = MCPConnectionPool()
        runtime_b.mcp_connections = MCPConnectionPool()

        def make_session(conv_id: str) -> Any:
            events: list[Any] = []
            payloads: list[Any] = []

            async def send_event(ev: Any) -> None:
                events.append(ev)

            async def send_payload(pl: dict[str, Any], **_kw: Any) -> None:
                payloads.append(pl)

            return SimpleNamespace(
                session_id=f"sess-{conv_id}",
                active_conversation_id=conv_id,
                mcp_manager=host_manager,
                execution_contexts=registry,
                conversation_repo=SimpleNamespace(store_instance_id=lambda: "store-1"),
                is_connected=True,
                events=events,
                payloads=payloads,
                send_event=send_event,
                send_payload=send_payload,
                refresh_tool_registry_if_mcp_changed=lambda **_kw: True,
            )

        session_a = make_session("conv-a")
        session_b = make_session("conv-b")
        step_managers: list[MCPServerManager] = []

        async def run_step(runtime: Any) -> tuple[MCPServerManager, Any, str]:
            env_rt = MCPEnvironmentRuntime(environments, None, local_cwd=ws_a.as_uri(), connection_pool=runtime.mcp_connections)
            mgr = MCPServerManager(
                config_path=config_path,
                workspace_root=ws_a,
                environment_runtime=env_rt,
                feature_flags=FeatureFlags({"mcp_roots": False, "mcp_elicitation": False}),
            )
            step_managers.append(mgr)
            await mgr.start_all()
            conn = runtime.mcp_connections.active["r17"]
            sid = conn.client.http_session_id
            assert sid
            return mgr, conn, sid

        try:
            await host_manager.start_all()

            # Complete initial turns for both A and B sharing workspace_a + same HTTP MCP URL.
            mgr_a1, conn_a1, sid_a1 = await run_step(runtime_a)
            assert (await conn_a1.client.call_tool("echo", {})).text == f"echo:{sid_a1}"
            assert (await conn_a1.client.read_resource("audit://x"))[0]["text"] == f"res:{sid_a1}"
            await mgr_a1.stop_all()

            mgr_b1, conn_b1, sid_b1 = await run_step(runtime_b)
            assert (await conn_b1.client.call_tool("echo", {})).text == f"echo:{sid_b1}"
            await mgr_b1.stop_all()
            assert conn_a1 is not conn_b1 and sid_a1 != sid_b1

            # 1. Healthy restart for A must retire conn_a1 and delete sid_a1, leaving B untouched.
            await handle_mcp_restart(session_a, {"name": "r17", "conversation_id": "conv-a", "workspace_root": str(ws_a)})
            last_result = session_a.events[-1]
            assert last_result.data["level"] == "info"
            assert last_result.data["data"]["connection_status"] == "connected"
            assert sid_a1 in peer.deleted_sessions
            assert "r17" not in runtime_a.mcp_connections.active
            assert conn_a1.retired and conn_a1.closed

            mgr_a2, conn_a2, sid_a2 = await run_step(runtime_a)
            assert conn_a2 is not conn_a1 and sid_a2 != sid_a1
            assert (await conn_a2.client.call_tool("echo", {})).text == f"echo:{sid_a2}"
            await mgr_a2.stop_all()

            # B still keeps its original connection and session id.
            assert runtime_b.mcp_connections.active["r17"] is conn_b1
            assert conn_b1.client.http_session_id == sid_b1
            assert (await conn_b1.client.call_tool("echo", {})).text == f"echo:{sid_b1}"

            # 2. Expired session on peer + explicit restart rotates A again without 404 retry.
            peer.sessions[sid_a2]["deleted"] = True
            await handle_mcp_restart(session_a, {"name": "r17", "conversation_id": "conv-a", "workspace_root": str(ws_a)})
            assert session_a.events[-1].data["level"] == "info"
            assert conn_a2.retired and conn_a2.closed

            mgr_a3, conn_a3, sid_a3 = await run_step(runtime_a)
            assert conn_a3 is not conn_a2 and sid_a3 != sid_a2
            assert (await conn_a3.client.call_tool("echo", {})).text == f"echo:{sid_a3}"
            assert (await conn_a3.client.read_resource("audit://x"))[0]["text"] == f"res:{sid_a3}"

            # 3. Stale conversation/workspace owner must be rejected without rotating conn_a3.
            await handle_mcp_restart(session_a, {"name": "r17", "conversation_id": "conv-wrong", "workspace_root": str(ws_a)})
            assert session_a.events[-1].data["level"] == "error"
            assert runtime_a.mcp_connections.active["r17"] is conn_a3

            # 4a. In-flight cancellable tool call during restart is cancelled and replaced cleanly.
            inflight = asyncio.create_task(conn_a3.client.call_tool("hold", {}))
            await asyncio.wait_for(peer.hold_started.wait(), 2.0)
            await handle_mcp_restart(session_a, {"name": "r17", "conversation_id": "conv-a", "workspace_root": str(ws_a)})
            assert session_a.events[-1].data["level"] == "info"
            assert conn_a3.closed and "r17" not in runtime_a.mcp_connections.active
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(inflight, 2.0)
            peer.release_hold.set()
            await mgr_a3.stop_all()

            # 4b. Cleanup-pending failure on thread pool restart must surface error instead of info.
            mgr_a4, conn_a4, _sid_a4 = await run_step(runtime_a)
            orig_close = conn_a4.client.close
            conn_a4.client.close = AsyncMock(return_value=False)
            conn_a4.client._cleanup_pending = True
            conn_a4.client._cleanup_reason = "active_requests_pending"
            await handle_mcp_restart(session_a, {"name": "r17", "conversation_id": "conv-a", "workspace_root": str(ws_a)})
            err_result = session_a.events[-1]
            assert err_result.data["level"] == "error"
            runtime_errors = err_result.data["data"]["runtime_errors"]
            assert any(
                item["phase"] == "thread_runtime_restart" and "active_requests_pending" in item["message"]
                for item in runtime_errors
            )
            conn_a4.client._cleanup_pending = False
            conn_a4.client.close = orig_close
            await mgr_a4.stop_all()
        finally:
            peer.release_hold.set()
            await asyncio.gather(*(mgr.stop_all() for mgr in step_managers), return_exceptions=True)
            await host_manager.stop_all()
            await runtime_a.mcp_connections.aclose()
            await runtime_b.mcp_connections.aclose()
            await environments.close()
            server.should_exit = True
            await asyncio.gather(serve_task, return_exceptions=True)
            sock.close()

    asyncio.run(scenario())
