"""Batch 12 parity tests for codex-rs runtime flags, descendant archive cleanup, and thread/start permissions.

Covers:
1. ConversationThreadRuntime declares typed `auto_compaction_disabled: bool = False`
   and `mcp_servers_disabled: bool = False` fields.
2. build_restored_context_builder propagates `auto_compaction_disabled` onto the builder,
   and run_thread_turn propagates both `auto_compaction_disabled` onto `context_builder`
   and `mcp_servers_disabled` onto `RunContext` (defaulting to False when unset).
3. _archive_descendant_best_effort stops WS runs, subagent tasks, and background shell
   processes (plus cleans command execution entries) for spawned descendants with bounded
   deadline handling and best-effort abort without archiving on failure.
4. handle_thread_start (supplied_history is None) validates and persists `permissions`
   into `app_server_settings.active_permission_profile`, returns `activePermissionProfile`
   on start/resume, rejects `permissions` combined with `sandbox`/`sandboxPolicy` with
   INVALID_REQUEST, and rejects non-object `permissions` with INVALID_PARAMS.
"""
from __future__ import annotations

import asyncio
import dataclasses
import time
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcError
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import build_restored_context_builder
from backend.conversations.repository import ConversationRepository
from backend.tests.app_server.test_app_server_fork_lineage import _server, _turn
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
from backend.ws.execution_context import ConversationThreadRuntime


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    return AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)


# ---------------------------------------------------------------------------
# 1. ConversationThreadRuntime typed fields
# ---------------------------------------------------------------------------


def test_conversation_thread_runtime_declares_typed_policy_flags() -> None:
    fields_by_name = {f.name: f for f in dataclasses.fields(ConversationThreadRuntime)}
    assert "auto_compaction_disabled" in fields_by_name
    assert "mcp_servers_disabled" in fields_by_name
    assert fields_by_name["auto_compaction_disabled"].default is False
    assert fields_by_name["mcp_servers_disabled"].default is False
    # Annotations may be stringified due to `from __future__ import annotations`.
    assert fields_by_name["auto_compaction_disabled"].type in (bool, "bool")
    assert fields_by_name["mcp_servers_disabled"].type in (bool, "bool")

    rt = ConversationThreadRuntime(store_identity="store-1", conversation_id="conv-1")
    assert rt.auto_compaction_disabled is False
    assert rt.mcp_servers_disabled is False


# ---------------------------------------------------------------------------
# 2. turn_bridge propagation of auto_compaction_disabled & mcp_servers_disabled
# ---------------------------------------------------------------------------


def test_build_restored_context_builder_propagates_auto_compaction_disabled(tmp_path: Path) -> None:
    record = SimpleNamespace(
        id="conv-1",
        context_snapshot={},
        transcript=[],
    )
    rt_default = ConversationThreadRuntime(store_identity="s", conversation_id="conv-1")
    builder_default = build_restored_context_builder(
        record,
        llm=None,
        workspace_root=tmp_path,
        config=None,
        thread_runtime=rt_default,
    )
    assert builder_default.auto_compaction_disabled is False

    rt_disabled = ConversationThreadRuntime(
        store_identity="s",
        conversation_id="conv-1",
        auto_compaction_disabled=True,
    )
    builder_disabled = build_restored_context_builder(
        record,
        llm=None,
        workspace_root=tmp_path,
        config=None,
        thread_runtime=rt_disabled,
    )
    assert builder_disabled.auto_compaction_disabled is True


@pytest.mark.asyncio
async def test_run_thread_turn_propagates_compaction_and_mcp_flags(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    captured_turns: list[tuple[bool, bool]] = []
    from backend.app_server import turn_bridge as tb
    from backend.agent import run_context as rc_mod

    orig_run_context_cls = rc_mod.RunContext
    orig_builder_fn = tb.build_restored_context_builder
    orig_service_init = AppServerService.__init__

    captured_services: list[AppServerService] = []
    captured_builders: list[Any] = []
    captured_run_contexts: list[Any] = []

    def spy_init(self: AppServerService, *args: Any, **kwargs: Any) -> None:
        orig_service_init(self, *args, **kwargs)
        captured_services.append(self)

    def spy_build(*args: Any, **kwargs: Any) -> Any:
        builder = orig_builder_fn(*args, **kwargs)
        captured_builders.append(builder)
        return builder

    class _SpyRunContext(orig_run_context_cls):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            super().__init__(*args, **kwargs)
            captured_run_contexts.append(self)

    monkeypatch.setattr(AppServerService, "__init__", spy_init)
    monkeypatch.setattr(tb, "build_restored_context_builder", spy_build)
    monkeypatch.setattr(rc_mod, "RunContext", _SpyRunContext)

    calls: list[Any] = []
    async with _server(tmp_path, calls) as rpc:
        service = captured_services[-1]
        # First thread: defaults (both False)
        t1 = (await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        await _turn(rpc, 3, t1, "Default flags turn")
        assert captured_builders and captured_run_contexts
        captured_turns.append((
            bool(captured_builders[-1].auto_compaction_disabled),
            bool(captured_run_contexts[-1].mcp_servers_disabled),
        ))

        # Second thread: set both flags on ConversationThreadRuntime before turning
        t2 = (await rpc.rpc(4, "thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        rt2 = service.thread_runtime(service._store_id(), t2)
        rt2.auto_compaction_disabled = True
        rt2.mcp_servers_disabled = True
        await _turn(rpc, 5, t2, "Disabled flags turn")
        captured_turns.append((
            bool(captured_builders[-1].auto_compaction_disabled),
            bool(captured_run_contexts[-1].mcp_servers_disabled),
        ))

    assert captured_turns == [(False, False), (True, True)]


# ---------------------------------------------------------------------------
# 3. _archive_descendant_best_effort stops WS runs, subagents, background cmds
# ---------------------------------------------------------------------------


def _create_spawn_child(svc: AppServerService, parent_id: str, title: str = "child") -> Any:
    return svc.repository.create_conversation(
        title=title,
        workspace_root=str(svc.default_workspace),
        execution_cwd=str(svc.default_workspace),
        parent_conversation_id=parent_id,
        branch_kind="subagent",
        context_snapshot={"app_server_meta": {"session_source_kind": "subAgentThreadSpawn"}},
    )


@pytest.mark.asyncio
async def test_archive_descendant_stops_ws_subagents_and_background_processes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    parent = svc.repository.create_conversation(title="parent", workspace_root=str(svc.default_workspace))
    child = _create_spawn_child(svc, parent.id)
    events: list[tuple[str, str, str]] = []

    matching_owner = SimpleNamespace(
        conversation_repo=SimpleNamespace(store_instance_id=lambda: store_id)
    )
    other_owner = SimpleNamespace(
        conversation_repo=SimpleNamespace(store_instance_id=lambda: "other-store")
    )

    class _FakeWsManager:
        execution_contexts = SimpleNamespace(context_for=lambda _cid: None)

        def iter_sessions(self) -> list[Any]:
            return [matching_owner, other_owner]

        async def unload_conversation_execution(self, _cid: str, *, reason: str = "") -> None:
            events.append(("unload", _cid, reason))

    async def fake_stop_ws_run(owner: Any, cid: str, *, reason: str) -> bool:
        assert owner is matching_owner
        events.append(("ws_stop", cid, reason))
        return True

    class _FakeSubagentRuntime:
        async def stop_subagent_tasks_for_conversation(self, cid: str, *, reason: str) -> bool:
            events.append(("subagent_stop", cid, reason))
            return True

    class _FakeBgManager:
        async def destroy_for_conversation(self, cid: str) -> None:
            events.append(("bg_destroy", cid, ""))

    svc._background_manager = _FakeBgManager()
    svc._command_executions["cmd-child"] = {"thread_id": child.id}
    svc._command_executions["cmd-other"] = {"thread_id": parent.id}
    svc._command_finalize_locks["cmd-child"] = asyncio.Lock()
    svc._command_finalize_locks["cmd-other"] = asyncio.Lock()

    import backend.ws.handlers.conversation as ws_conv
    import backend.agent.runtime as agent_runtime_mod

    monkeypatch.setattr(ws_conv, "_stop_conversation_run", fake_stop_ws_run)
    monkeypatch.setattr(agent_runtime_mod, "default_runtime_if_initialized", lambda: _FakeSubagentRuntime())

    archived = await svc._archive_descendant_best_effort(
        child.id,
        store_id=store_id,
        ws_manager=_FakeWsManager(),
        deadline=time.monotonic() + 5.0,
    )
    assert archived is True
    assert ("ws_stop", child.id, "conversation_archived") in events
    assert ("subagent_stop", child.id, "conversation_archived") in events
    assert ("bg_destroy", child.id, "") in events
    assert "cmd-child" not in svc._command_executions
    assert "cmd-child" not in svc._command_finalize_locks
    assert "cmd-other" in svc._command_executions
    assert "cmd-other" in svc._command_finalize_locks
    assert svc.repository.get_conversation_summary(child.id).archived is True


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_stage", ["ws_false", "ws_error", "subagent_false", "bg_error", "deadline"])
async def test_archive_descendant_best_effort_aborts_without_archiving_on_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fail_stage: str
) -> None:
    svc = _make_service(tmp_path)
    store_id = svc._store_id()
    parent = svc.repository.create_conversation(title="parent", workspace_root=str(svc.default_workspace))
    child = _create_spawn_child(svc, parent.id)

    matching_owner = SimpleNamespace(
        conversation_repo=SimpleNamespace(store_instance_id=lambda: store_id)
    )

    class _FakeWsManager:
        execution_contexts = SimpleNamespace(context_for=lambda _cid: None)

        def iter_sessions(self) -> list[Any]:
            return [matching_owner]

    async def fake_stop_ws_run(_owner: Any, _cid: str, *, reason: str) -> bool:
        if fail_stage == "ws_false":
            return False
        if fail_stage == "ws_error":
            raise RuntimeError("ws stop boom")
        return True

    class _FakeSubagentRuntime:
        async def stop_subagent_tasks_for_conversation(self, _cid: str, *, reason: str) -> bool:
            return fail_stage != "subagent_false"

    class _FakeBgManager:
        async def destroy_for_conversation(self, _cid: str) -> None:
            if fail_stage == "bg_error":
                raise RuntimeError("bg destroy boom")

    svc._background_manager = _FakeBgManager()
    svc._command_executions["cmd-child"] = {"thread_id": child.id}
    svc._command_finalize_locks["cmd-child"] = asyncio.Lock()

    import backend.ws.handlers.conversation as ws_conv
    import backend.agent.runtime as agent_runtime_mod

    monkeypatch.setattr(ws_conv, "_stop_conversation_run", fake_stop_ws_run)
    monkeypatch.setattr(agent_runtime_mod, "default_runtime_if_initialized", lambda: _FakeSubagentRuntime())

    deadline = time.monotonic() - 1.0 if fail_stage == "deadline" else time.monotonic() + 5.0
    archived = await svc._archive_descendant_best_effort(
        child.id,
        store_id=store_id,
        ws_manager=_FakeWsManager(),
        deadline=deadline,
    )
    assert archived is False
    assert svc.repository.get_conversation_summary(child.id).archived is False
    assert "cmd-child" in svc._command_executions


# ---------------------------------------------------------------------------
# 4. handle_thread_start (supplied_history is None) permissions -> activePermissionProfile
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_thread_start_persists_and_returns_active_permission_profile(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    ws = str(svc.default_workspace)
    profile = {"network": {"enabled": False}, "file_system": {"write": [ws]}}

    started = await svc.handle_thread_start({"cwd": ws, "permissions": profile}, session)
    tid = started["thread"]["id"]
    assert started["activePermissionProfile"] == profile

    # Verify persisted in repository snapshot.
    saved = svc.repository.get_conversation(tid)
    assert saved is not None
    assert saved.context_snapshot["app_server_settings"]["active_permission_profile"] == profile

    # Mutating caller dict must not mutate persisted/returned profile.
    profile["network"]["enabled"] = True
    resumed = await svc.handle_thread_resume({"threadId": tid}, session)
    assert resumed["activePermissionProfile"]["network"]["enabled"] is False

    # Mutually exclusive with sandbox / sandboxPolicy -> INVALID_REQUEST.
    for conflict in ({"sandbox": "read-only"}, {"sandboxPolicy": {"type": "readOnly"}}):
        with pytest.raises(JsonRpcError) as exc_info:
            await svc.handle_thread_start(
                {"cwd": ws, "permissions": {"network": {"enabled": False}}, **conflict},
                session,
            )
        assert exc_info.value.code == INVALID_REQUEST

    # Non-object permissions -> INVALID_PARAMS.
    with pytest.raises(JsonRpcError) as exc_info:
        await svc.handle_thread_start({"cwd": ws, "permissions": "restricted"}, session)
    assert exc_info.value.code == INVALID_PARAMS
