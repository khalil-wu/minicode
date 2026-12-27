"""Parent/subagent shared `McpBoards` ownership, isolation, cancellation, and default-OFF tests.

Also verifies dynamic resolution of workspace trust / data root seams in
`plugins.package`, `services.plugin_editor_service`, `desktop_remote.native`,
and `services.dictation_history`.
"""
from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest

from backend.agent.environment_runtime import (
    _resolve_shared_message_board_mcp,
    bind_message_board_mcp_for_turn,
    stop_message_board_mcp_for_turn,
)
from backend.agent.message_board import MessageBoards
from backend.agent.message_board_mcp import MCP_CONTRIBUTOR_ID, MCP_SERVER_NAME, McpBoards
from backend.agent.run_context import RunContext
from backend.feature_flags import FeatureFlags
from backend.mcp.environment_runtime import prepare_environment_capabilities
from backend.mcp.manager import MCPServerManager
from backend.permissions.context import ToolExecutionContext


def _make_manager(
    tmp_path: Path,
    *,
    enabled: bool = True,
    source_manager: MCPServerManager | None = None,
) -> MCPServerManager:
    config_path = tmp_path / ".mcp.json"
    if not config_path.exists():
        config_path.write_text("{}", encoding="utf-8")
    return MCPServerManager(
        config_path=config_path,
        workspace_root=tmp_path,
        feature_flags=FeatureFlags({"agent_message_board_mcp": enabled}),
        source_manager=source_manager,
    )


async def _rpc_call(
    client: httpx.AsyncClient,
    url: str,
    authorization: str,
    caller_id: str,
    tool_name: str,
    arguments: dict[str, Any] | None = None,
    *,
    meta: dict[str, Any] | None = None,
) -> dict[str, Any]:
    params: dict[str, Any] = {"name": tool_name, "arguments": arguments or {}}
    if meta is not None:
        params["_meta"] = meta
    resp = await client.post(
        url,
        headers={
            "Authorization": authorization,
            "X-Codex-Caller-Id": caller_id,
        },
        json={
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": params,
        },
    )
    assert resp.status_code == 200
    return resp.json()


def test_default_off_zero_startup_invariant(tmp_path: Path):
    async def run() -> None:
        host = _make_manager(tmp_path, enabled=True)
        parent = _make_manager(tmp_path, enabled=True, source_manager=host)
        off_child = _make_manager(tmp_path, enabled=False, source_manager=host)
        off_standalone = _make_manager(tmp_path, enabled=False)
        try:
            srv = await parent.bind_message_board_thread(
                tree_id="tree-off",
                caller_id="parent",
                handler=lambda c, t, a: {"caller": c},
            )
            assert srv is not None
            assert host.message_board_mcp is srv_boards if (srv_boards := parent.message_board_mcp) else False
            # Default-OFF child MUST NOT inherit or attach McpBoards.
            assert off_child.message_board_mcp is None
            assert (
                await off_child.bind_message_board_thread(
                    tree_id="tree-off",
                    caller_id="child-off",
                    handler=lambda c, t, a: {"caller": c},
                )
                is None
            )
            assert off_child.message_board_mcp is None
            assert off_child.message_board_contributor_configs("child-off") == []

            # Default-OFF standalone manager creates zero servers/registries.
            assert (
                await off_standalone.bind_message_board_thread(
                    tree_id="tree-none",
                    caller_id="solo",
                    handler=lambda c, t, a: {"caller": c},
                )
                is None
            )
            assert off_standalone.message_board_mcp is None

            # prepare_environment_capabilities with flag OFF leaves board unbound.
            prepared = await prepare_environment_capabilities(
                turn_environments=None,
                host_skill_manager=None,
                host_mcp_manager=off_standalone,
                feature_flags=FeatureFlags({"agent_message_board_mcp": False}),
                thread_id="t1",
                turn_id="turn1",
                session_source="desktop",
                isolated=False,
                environment_manager=None,
                local_cwd=str(tmp_path),
                message_board_tree_id="tree-none",
                message_board_caller_id="solo",
                message_board_handler=lambda c, t, a: {"caller": c},
            )
            assert prepared.message_board_caller_id == ""
            assert off_standalone.message_board_mcp is None
            await prepared.aclose()
        finally:
            await parent.stop_message_board_thread("parent")
            await host.stop_all()
            await off_child.stop_all()
            await off_standalone.stop_all()

    asyncio.run(run())


def test_shared_boards_across_source_manager_chain_and_sibling_reuse(tmp_path: Path):
    async def run() -> None:
        host = _make_manager(tmp_path, enabled=False)  # host itself may have default OFF
        parent_t1 = _make_manager(tmp_path, enabled=True, source_manager=host)
        child1 = _make_manager(tmp_path, enabled=True, source_manager=host)
        child2 = _make_manager(tmp_path, enabled=True, source_manager=host)

        posts: list[dict[str, str]] = []

        def make_handler(label: str):
            async def handle(caller_id: str, tool_name: str, args: Any):
                if tool_name == "post":
                    entry = {"from": label, "caller": caller_id, "text": str(args.get("text") or "")}
                    posts.append(entry)
                    return entry
                return {"viewer": label, "caller": caller_id, "posts": list(posts)}

            return handle

        try:
            srv_p = await parent_t1.bind_message_board_thread(
                tree_id="tree-shared", caller_id="parent-1", handler=make_handler("parent")
            )
            srv_c1 = await child1.bind_message_board_thread(
                tree_id="tree-shared", caller_id="child-1", handler=make_handler("child1")
            )
            assert srv_p is not None and srv_p is srv_c1
            boards = parent_t1.message_board_mcp
            assert boards is not None
            assert child1.message_board_mcp is boards
            assert host.message_board_mcp is boards
            assert boards.active_server_count == 1
            assert boards.manager_ref_count == 2
            assert boards.binding_count == 2

            # Each manager resolves ONLY its own caller_id in contributor configs.
            p_cfgs = parent_t1.message_board_contributor_configs("parent-1")
            c1_cfgs = child1.message_board_contributor_configs("child-1")
            assert len(p_cfgs) == 1 and p_cfgs[0].headers["X-Codex-Caller-Id"] == "parent-1"
            assert len(c1_cfgs) == 1 and c1_cfgs[0].headers["X-Codex-Caller-Id"] == "child-1"
            assert parent_t1.message_board_contributor_configs("child-1") == []

            async with httpx.AsyncClient(timeout=5.0) as client:
                # Parent posts, child1 reads on the SAME loopback server.
                res_post = await _rpc_call(
                    client, srv_p.url, srv_p.authorization, "parent-1", "post", {"text": "hello child"}
                )
                assert res_post["result"]["structuredContent"]["from"] == "parent"
                res_read = await _rpc_call(
                    client, srv_p.url, srv_p.authorization, "child-1", "get_channels"
                )
                assert res_read["result"]["structuredContent"]["viewer"] == "child1"
                assert res_read["result"]["structuredContent"]["posts"][0]["text"] == "hello child"

                # Parent finishes Turn 1 while child1 is still running: server MUST stay alive!
                await parent_t1.stop_message_board_thread("parent-1")
                assert srv_p.is_running is True
                assert boards.active_server_count == 1
                assert boards.manager_ref_count == 1
                assert boards.binding_count == 1

                # Parent caller is rejected; child1 still works.
                bad = await _rpc_call(client, srv_p.url, srv_p.authorization, "parent-1", "get_channels")
                assert bad["error"]["code"] == -32602
                ok = await _rpc_call(client, srv_p.url, srv_p.authorization, "child-1", "get_channels")
                assert ok["result"]["structuredContent"]["viewer"] == "child1"

                # Sibling child2 started AFTER parent_t1 stopped reuses the SAME server.
                srv_c2 = await child2.bind_message_board_thread(
                    tree_id="tree-shared", caller_id="child-2", handler=make_handler("child2")
                )
                assert srv_c2 is srv_p
                assert boards.manager_ref_count == 2
                assert boards.binding_count == 2

                # host.stop_all() while children are still bound MUST NOT stop their server!
                await host.stop_all()
                assert srv_p.is_running is True
                ok2 = await _rpc_call(client, srv_p.url, srv_p.authorization, "child-2", "get_channels")
                assert ok2["result"]["structuredContent"]["viewer"] == "child2"

                # Stopping child1 leaves child2 alive; stopping child2 closes the server cleanly.
                await child1.stop_message_board_thread("child-1")
                assert srv_p.is_running is True
                assert boards.binding_count == 1
                await child2.stop_message_board_thread("child-2")
                assert srv_p.is_running is False
                assert boards.active_server_count == 0
                assert boards.binding_count == 0
                assert boards.manager_ref_count == 0
        finally:
            await parent_t1.stop_all()
            await child1.stop_all()
            await child2.stop_all()
            await host.stop_all()

    asyncio.run(run())


def test_owning_manager_stop_and_stop_all_never_kill_borrowed_subagent_server(tmp_path: Path):
    async def run() -> None:
        owner = _make_manager(tmp_path, enabled=True)
        borrower = _make_manager(tmp_path, enabled=True)
        try:
            srv_o = await owner.bind_message_board_thread(
                tree_id="tree-own", caller_id="owner-agent", handler=lambda c, t, a: {"caller": c}
            )
            assert srv_o is not None
            boards = owner.message_board_mcp
            assert boards is not None
            assert owner._message_board_mcp_owned is True

            srv_b = await borrower.bind_message_board_thread(
                tree_id="tree-own",
                caller_id="borrower-agent",
                handler=lambda c, t, a: {"caller": c},
                boards=boards,
            )
            assert srv_b is srv_o
            assert borrower._message_board_mcp_owned is False
            assert boards.manager_ref_count == 2

            # Owner calling stop_message_board_thread MUST preserve borrower's server.
            await owner.stop_message_board_thread("owner-agent")
            assert srv_o.is_running is True
            assert boards.active_server_count == 1
            assert boards.binding_count == 1
            assert boards.manager_ref_count == 1

            async with httpx.AsyncClient(timeout=5.0) as client:
                still_ok = await _rpc_call(
                    client, srv_o.url, srv_o.authorization, "borrower-agent", "get_channels"
                )
                assert still_ok["result"]["structuredContent"] == {"caller": "borrower-agent"}
                gone = await _rpc_call(
                    client, srv_o.url, srv_o.authorization, "owner-agent", "get_channels"
                )
                assert gone["error"]["code"] == -32602

            # Rebind owner and call owner.stop_all() while borrower is still bound.
            srv_o2 = await owner.bind_message_board_thread(
                tree_id="tree-own",
                caller_id="owner-agent-2",
                handler=lambda c, t, a: {"caller": c},
                boards=boards,
            )
            assert srv_o2 is srv_o
            await owner.stop_all()
            assert srv_o.is_running is True
            assert boards.binding_count == 1
            assert boards.manager_ref_count == 1

            # Stopping borrower closes the last binding and shuts down the loopback server.
            await borrower.stop_message_board_thread("borrower-agent")
            assert srv_o.is_running is False
            assert boards.active_server_count == 0
            assert boards.binding_count == 0
            assert boards.manager_ref_count == 0
        finally:
            await owner.stop_all()
            await borrower.stop_all()

    asyncio.run(run())


def test_shared_single_manager_preserves_parent_caller_id_isolation(tmp_path: Path):
    async def run() -> None:
        shared = _make_manager(tmp_path, enabled=True)
        empty_snapshot = SimpleNamespace(plugins=(), enabled_plugins=(), payload={})
        try:
            srv_p = await shared.bind_message_board_thread(
                tree_id="tree-one-mgr", caller_id="parent", handler=lambda c, t, a: {"caller": c}
            )
            srv_c = await shared.bind_message_board_thread(
                tree_id="tree-one-mgr", caller_id="child", handler=lambda c, t, a: {"caller": c}
            )
            assert srv_p is srv_c

            # Subagent binding MUST NOT hijack parent's default contributor X-Codex-Caller-Id.
            loaded = {c.name: c for c in shared.load_config(plugin_snapshot=empty_snapshot)}
            assert loaded[MCP_SERVER_NAME].headers["X-Codex-Caller-Id"] == "parent"
            assert loaded[MCP_SERVER_NAME].source == MCP_CONTRIBUTOR_ID

            # Per-caller lookup returns exact isolated caller headers.
            assert shared.message_board_contributor_configs("parent")[0].headers["X-Codex-Caller-Id"] == "parent"
            assert shared.message_board_contributor_configs("child")[0].headers["X-Codex-Caller-Id"] == "child"

            # Stopping parent promotes remaining caller (child) and keeps server alive.
            await shared.stop_message_board_thread("parent")
            assert srv_p.is_running is True
            loaded_after = {c.name: c for c in shared.load_config(plugin_snapshot=empty_snapshot)}
            assert loaded_after[MCP_SERVER_NAME].headers["X-Codex-Caller-Id"] == "child"

            # Stopping child tears down server.
            await shared.stop_message_board_thread("child")
            assert srv_p.is_running is False
            assert shared.message_board_mcp is None
        finally:
            await shared.stop_all()

    asyncio.run(run())


def test_cancellation_teardown_cleans_up_without_breaking_sibling(tmp_path: Path, monkeypatch):
    async def run() -> None:
        # 1. Cancellation during stop_message_board_mcp_for_turn still finishes unbinding.
        parent = _make_manager(tmp_path, enabled=True)
        child = _make_manager(tmp_path, enabled=True)
        boards = McpBoards()
        try:
            srv = await parent.bind_message_board_thread(
                tree_id="tree-cancel", caller_id="parent", handler=lambda c, t, a: {"ok": "parent"}, boards=boards
            )
            await child.bind_message_board_thread(
                tree_id="tree-cancel", caller_id="child", handler=lambda c, t, a: {"ok": "child"}, boards=boards
            )
            # Force an async suspension inside on_thread_stop so cancel() hits mid-flight.
            entered_stop = asyncio.Event()
            release_stop = asyncio.Event()
            orig_stop = boards.on_thread_stop

            async def delayed_stop(caller_id: str) -> None:
                entered_stop.set()
                await release_stop.wait()
                await orig_stop(caller_id)

            monkeypatch.setattr(boards, "on_thread_stop", delayed_stop)
            stop_task = asyncio.create_task(stop_message_board_mcp_for_turn(child, "child"))
            await asyncio.wait_for(entered_stop.wait(), timeout=2.0)
            stop_task.cancel()
            await asyncio.sleep(0.02)
            release_stop.set()
            # await_task_despite_cancellation absorbs outer cancel until unbind settles.
            assert await stop_task is True
            # Unbind still completed cleanly despite cancellation, and parent stays alive.
            assert boards.is_bound("child") is False
            assert boards.is_bound("parent") is True
            assert srv.is_running is True
            assert boards.manager_ref_count == 1
        finally:
            await parent.stop_all()
            await child.stop_all()
            await boards.aclose()

        # 2. Cancellation inside McpBoards.open during bind_agent closes the newly started server.
        boards2 = McpBoards()
        from backend.agent.message_board_mcp import InMemoryMessageBoardMcpServer

        async def cancel_bind(self, caller_id, handler):
            raise asyncio.CancelledError("aborted mid-open")

        monkeypatch.setattr(InMemoryMessageBoardMcpServer, "bind_agent", cancel_bind)
        mgr = _make_manager(tmp_path, enabled=True)
        try:
            with pytest.raises(asyncio.CancelledError):
                await mgr.bind_message_board_thread(
                    tree_id="tree-open-cancel",
                    caller_id="aborted-caller",
                    handler=lambda c, t, a: {},
                    boards=boards2,
                )
            assert boards2.active_server_count == 0
            assert boards2.binding_count == 0
            assert boards2.manager_ref_count == 0
            assert mgr.message_board_mcp is None
        finally:
            await mgr.stop_all()
            await boards2.aclose()

    asyncio.run(run())


def test_bind_message_board_mcp_for_turn_parent_subagent_roundtrip(tmp_path: Path, monkeypatch):
    """End-to-end parent + subagent messaging using real `BoardActor` + SQLite `MessageBoards`."""

    class _FakeRuntime:
        def __init__(self, state_root: Path):
            self.state_root = state_root
            self.message_boards = MessageBoards(state_root)
            self.delivered: list[tuple[str, str, str]] = []
            self.runs = {
                "run-root": SimpleNamespace(
                    run_id="run-root", parent_run_id="", role="main", conversation_id="tree-e2e"
                )
            }
            self.subagents = {
                "run-sub": SimpleNamespace(
                    subagent_id="run-sub",
                    parent_run_id="run-root",
                    agent_path="/root/worker",
                    conversation_id="tree-e2e",
                )
            }

        def get_run(self, run_id: str):
            return self.runs.get(run_id)

        def get_subagent(self, agent_id: str):
            return self.subagents.get(agent_id)

    monkeypatch.setattr(
        "backend.agents.source_roles.source_agent_options",
        lambda *_a, **_kw: {"message_board_enabled": True, "message_board_backend": "local"},
    )

    async def run() -> None:
        runtime = _FakeRuntime(tmp_path / "state")
        host = _make_manager(tmp_path, enabled=False)
        parent_mgr = _make_manager(tmp_path, enabled=True, source_manager=host)
        sub_mgr = _make_manager(tmp_path, enabled=True, source_manager=host)

        flags_on = FeatureFlags({"agent_message_board_mcp": True})
        parent_snapshot = SimpleNamespace(
            config=SimpleNamespace(feature_flags=flags_on, config_layer_stack=None),
            model="test-model",
            model_info={},
        )
        parent_rc = RunContext(
            mcp_manager=parent_mgr,
            environment_host_mcp_manager=host,
            agent_runtime=runtime,
            model_execution=parent_snapshot,
            multi_agent_version="v2",
        )
        from backend.permissions.context import PermissionContext

        parent_ctx = ToolExecutionContext(
            permission=PermissionContext(mode="default"),
            conversation_id="tree-e2e",
            turn_id="turn-p1",
            run_context=parent_rc,
            model_execution=parent_snapshot,
            metadata={"run_id": "run-root"},
        )
        parent_rc.coordination_root_context = parent_ctx

        sub_rc = RunContext(
            mcp_manager=sub_mgr,
            environment_host_mcp_manager=host,
            agent_runtime=runtime,
            model_execution=parent_snapshot,
            multi_agent_version="v2",
            is_subagent=True,
            coordination_root_context=parent_ctx,
        )
        sub_ctx = ToolExecutionContext(
            permission=PermissionContext(mode="default"),
            conversation_id="tree-e2e",
            turn_id="turn-s1",
            run_context=sub_rc,
            model_execution=parent_snapshot,
            metadata={"run_id": "run-sub", "subagent_id": "run-sub", "parent_run_id": "run-root"},
        )

        # Fake minimal AgentControlPlane resolution for isolated unit runtime.
        class _FakeControl:
            def __init__(self, context, source_v2=True):
                del source_v2
                self.runtime = runtime
                self.conversation_id = context.conversation_id
                self.actor_id = str(context.metadata.get("subagent_id") or context.metadata.get("run_id"))
                self.has_actor_identity = bool(self.actor_id)
                self.actor_is_subagent = bool(context.metadata.get("subagent_id"))

            @staticmethod
            def normalize_public_tree_path(path: str, strict: bool = False):
                del strict
                return path

            def root_tree_record(self):
                return {"run_id": "run-root"}

            def resolve_target(self, path: str, scope: str = "tree"):
                del scope
                if path == "/root/worker":
                    return SimpleNamespace(subagent_id="run-sub")
                return None

        monkeypatch.setattr("backend.tools.agent_control_plane.AgentControlPlane", _FakeControl)

        try:
            parent_caller = await bind_message_board_mcp_for_turn(parent_ctx)
            assert parent_caller == "run-root"
            assert _resolve_shared_message_board_mcp(sub_rc, sub_mgr) is parent_mgr.message_board_mcp

            sub_caller = await bind_message_board_mcp_for_turn(sub_ctx)
            assert sub_caller == "run-sub"
            assert sub_mgr.message_board_mcp is parent_mgr.message_board_mcp
            boards = parent_mgr.message_board_mcp
            assert boards.active_server_count == 1

            p_cfg = parent_mgr.message_board_contributor_configs("run-root")[0]
            s_cfg = sub_mgr.message_board_contributor_configs("run-sub")[0]
            assert p_cfg.url == s_cfg.url
            assert p_cfg.headers["Authorization"] == s_cfg.headers["Authorization"]
            assert p_cfg.headers["X-Codex-Caller-Id"] == "run-root"
            assert s_cfg.headers["X-Codex-Caller-Id"] == "run-sub"

            async with httpx.AsyncClient(timeout=5.0) as client:
                # Parent creates channel & posts to SQLite board via loopback MCP.
                r1 = await _rpc_call(
                    client,
                    p_cfg.url,
                    p_cfg.headers["Authorization"],
                    "run-root",
                    "create_channel",
                    {"channel_name": "updates", "description": "coordination"},
                )
                assert r1["result"]["isError"] is False, r1
                r2 = await _rpc_call(
                    client,
                    p_cfg.url,
                    p_cfg.headers["Authorization"],
                    "run-root",
                    "post",
                    {"channel_name": "updates", "text": "hello from parent"},
                )
                assert r2["result"]["isError"] is False, r2

                # Subagent reads the parent's post through the shared MCP server.
                r3 = await _rpc_call(
                    client,
                    s_cfg.url,
                    s_cfg.headers["Authorization"],
                    "run-sub",
                    "list_threads",
                    {"channel_name": "updates"},
                )
                assert r3["result"]["isError"] is False, r3
                threads = r3["result"]["structuredContent"]["results"]
                assert len(threads) == 1
                assert "hello from parent" in str(threads[0])

                # Subagent closes via PreparedEnvironmentCapabilities.aclose().
                await sub_rc.environment_capabilities.aclose()
                assert boards.is_bound("run-sub") is False
                assert boards.is_bound("run-root") is True
                assert boards.active_server_count == 1

                # Parent remains healthy and can still query the channel.
                r4 = await _rpc_call(
                    client,
                    p_cfg.url,
                    p_cfg.headers["Authorization"],
                    "run-root",
                    "get_channels",
                )
                assert r4["result"]["isError"] is False

                # Parent closes -> loopback server shuts down completely.
                await parent_rc.environment_capabilities.aclose()
                assert boards.active_server_count == 0
                assert boards.binding_count == 0
                assert boards.manager_ref_count == 0
        finally:
            await parent_mgr.stop_all()
            await sub_mgr.stop_all()
            await host.stop_all()
            runtime.message_boards.close()

    asyncio.run(run())


def test_dynamic_trust_and_data_root_seams(tmp_path: Path, monkeypatch):
    from backend import config as cfg
    from backend.desktop_remote import native as remote_native
    from backend.plugins import package as pkg
    from backend.services.dictation_history import DictationHistory
    from backend.workspace import trust

    # 1. backend.plugins.package reads trust helpers dynamically.
    allowed_dir = tmp_path / "pkg-out"
    allowed_dir.mkdir()
    monkeypatch.setattr(trust, "is_workspace_trusted", lambda p: Path(p).resolve() == allowed_dir.resolve())
    monkeypatch.setattr(trust, "trusted_workspace_roots", lambda: (allowed_dir.resolve(),))
    assert (
        pkg._validate_package_output_dir(
            allowed_dir, source=tmp_path / "src", restrict_to_trusted=True
        )
        == allowed_dir.resolve()
    )

    # 2. backend.services.plugin_editor_service reads trust dynamically.
    import json
    from backend.services import plugin_editor_service as editor

    plugin_dir = tmp_path / "my-plugin"
    plugin_dir.mkdir()
    (plugin_dir / ".codex-plugin").mkdir()
    (plugin_dir / ".codex-plugin" / "plugin.json").write_text(
        json.dumps({"name": "my-plugin"}), encoding="utf-8"
    )
    monkeypatch.setattr(
        editor,
        "PluginManager",
        lambda *_a, **_kw: SimpleNamespace(
            resolve=lambda _id, require_enabled=False: {
                "id": "my-plugin",
                "name": "my-plugin",
                "path": str(plugin_dir),
            }
        ),
    )
    monkeypatch.setattr(trust, "is_workspace_trusted", lambda _p: False)
    _, _, editable_false = editor.resolve_editable_plugin_root(
        "my-plugin", require_writable=False, config_stack=None
    )
    assert editable_false is False
    monkeypatch.setattr(trust, "is_workspace_trusted", lambda _p: True)
    _, _, editable_true = editor.resolve_editable_plugin_root(
        "my-plugin", require_writable=False, config_stack=None
    )
    assert editable_true is True

    # 3. backend.desktop_remote.native reads TRUSTED_WORKSPACES_FILE and trusted_workspace_roots dynamically.
    ws_dir = tmp_path / "remote-ws"
    ws_dir.mkdir()
    ledger = tmp_path / "custom-trusted.json"
    monkeypatch.setattr(trust, "TRUSTED_WORKSPACES_FILE", ledger)
    monkeypatch.setattr(trust, "trusted_workspace_roots", lambda: (ws_dir.resolve(),))
    svc, target = remote_native._service(str(ws_dir / "file.txt"))
    assert target == (ws_dir / "file.txt").resolve()
    assert svc is not None
    remote_native._trust(str(ws_dir), state_root=tmp_path / "state")
    assert ledger.exists()
    assert str(ws_dir.resolve()) in json.loads(ledger.read_text(encoding="utf-8"))

    # 4. DictationHistory resolves DATA_ROOT at instantiation time, not import time.
    alt_data = tmp_path / "alt-data"
    monkeypatch.setattr(cfg, "DATA_ROOT", alt_data)
    history = DictationHistory()
    assert history.root == alt_data / "dictation"
    assert history.index == alt_data / "dictation" / "recordings.json"
