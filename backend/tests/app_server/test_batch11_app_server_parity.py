"""Batch 11 parity tests for codex-rs thread lifecycle RPC contracts.

Covers:
1. thread/archive: include_archived=false check, concurrent double-archive,
   and spawned-subtree cascading archive (excluding forks and already-archived descendants).
2. thread/unarchive: archived-only check, concurrent double-unarchive,
   and spawned-subtree cascading unarchive (excluding forks and non-archived descendants).
3. thread/fork & _build_thread_lifecycle_response: activePermissionProfile and
   multiAgentMode on start/resume/fork, sandbox override clearing activePermissionProfile,
   and experimentalPredictionMode runtime inheritance (loaded parent, thread_unload_delay_secs,
   auto_compaction_disabled, mcp_servers_disabled).
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_REQUEST, JsonRpcError, JsonRpcSession
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository


class _DummySession:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        self.notifications.append((method, params))


class _QueueTransport:
    def __init__(self) -> None:
        self.incoming: asyncio.Queue[str | None] = asyncio.Queue()
        self.outgoing: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self.all_messages: list[dict[str, Any]] = []

    async def read_message(self) -> str | None:
        return await self.incoming.get()

    async def write_message(self, message: str) -> None:
        parsed = json.loads(message)
        self.all_messages.append(parsed)
        await self.outgoing.put(parsed)

    async def close(self) -> None:
        pass


class _RpcHarness:
    def __init__(self, service: AppServerService) -> None:
        self.transport = _QueueTransport()
        self.session = JsonRpcSession(self.transport)
        service.bind(self.session)
        self._task = asyncio.create_task(self.session.serve_forever())
        self._next_id = 1

    async def init(self) -> None:
        await self.rpc("initialize", {"clientInfo": {"name": "test", "version": "1.0"}})
        await self.transport.incoming.put(json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}}))
        await asyncio.sleep(0.01)

    async def rpc(self, method: str, params: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        req_id = self._next_id
        self._next_id += 1
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        )
        deadline = asyncio.get_running_loop().time() + 5.0
        while True:
            remaining = max(0.05, deadline - asyncio.get_running_loop().time())
            msg = await asyncio.wait_for(self.transport.outgoing.get(), timeout=remaining)
            if msg.get("id") == req_id:
                if "error" in msg:
                    raise AssertionError(f"RPC {method} failed: {msg['error']}")
                return req_id, msg["result"]

    async def wait_for_notifications(
        self, method: str, *, count: int, after_index: int = 0
    ) -> list[tuple[int, dict[str, Any]]]:
        deadline = asyncio.get_running_loop().time() + 5.0
        while asyncio.get_running_loop().time() < deadline:
            found = [
                (idx, msg)
                for idx in range(after_index, len(self.transport.all_messages))
                if (msg := self.transport.all_messages[idx]).get("method") == method
            ]
            if len(found) >= count:
                return found
            await asyncio.sleep(0.005)
        raise AssertionError(f"Timed out waiting for {count} {method} notifications")

    async def close(self) -> None:
        await self.transport.incoming.put(None)
        await self._task


def _make_service(tmp_path: Path) -> AppServerService:
    ws = tmp_path / "ws"
    ws.mkdir(exist_ok=True)
    return AppServerService(repository=ConversationRepository(tmp_path / "repo"), default_workspace=ws)


# ---------------------------------------------------------------------------
# 1 & 2. thread/archive include_archived=false & thread/unarchive archived-only
#        (codex-rs thread_processor.rs:1855-1868, 2221-2258;
#         thread-store/src/local/archive_thread.rs:77, unarchive_thread.rs:64)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_archive_rejects_already_archived_and_missing_conv_id(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    ws = str(svc.default_workspace)

    missing_conv = "conv_0000000000000000000000000000dead"
    with pytest.raises(JsonRpcError) as missing_arch:
        await svc.handle_thread_archive({"threadId": missing_conv}, session)  # type: ignore[arg-type]
    assert missing_arch.value.code == INVALID_REQUEST
    assert missing_arch.value.message == f"no rollout found for thread id {missing_conv}"

    with pytest.raises(JsonRpcError) as missing_unarch:
        await svc.handle_thread_unarchive({"threadId": missing_conv}, session)  # type: ignore[arg-type]
    assert missing_unarch.value.code == INVALID_REQUEST
    assert missing_unarch.value.message == f"no archived rollout found for thread id {missing_conv}"

    started = await svc.handle_thread_start({"cwd": ws}, session)  # type: ignore[arg-type]
    tid = started["thread"]["id"]

    # Unarchiving a non-archived thread must fail with INVALID_REQUEST.
    with pytest.raises(JsonRpcError) as not_archived:
        await svc.handle_thread_unarchive({"threadId": tid}, session)  # type: ignore[arg-type]
    assert not_archived.value.code == INVALID_REQUEST
    assert not_archived.value.message == f"no archived rollout found for thread id {tid}"

    # Concurrent double archive: exactly one succeeds, one fails with include_archived=false error.
    arch_results = await asyncio.gather(
        svc.handle_thread_archive({"threadId": tid}, session),  # type: ignore[arg-type]
        svc.handle_thread_archive({"threadId": tid}, session),  # type: ignore[arg-type]
        return_exceptions=True,
    )
    arch_ok = [r for r in arch_results if not isinstance(r, BaseException)]
    arch_err = [r for r in arch_results if isinstance(r, JsonRpcError)]
    assert arch_ok == [{}]
    assert len(arch_err) == 1
    assert arch_err[0].code == INVALID_REQUEST
    assert arch_err[0].message == f"no rollout found for thread id {tid}"

    # Sequential double archive also fails.
    with pytest.raises(JsonRpcError) as already_arch:
        await svc.handle_thread_archive({"threadId": tid}, session)  # type: ignore[arg-type]
    assert already_arch.value.code == INVALID_REQUEST
    assert already_arch.value.message == f"no rollout found for thread id {tid}"

    # Concurrent double unarchive: exactly one succeeds, one fails with archived-only error.
    unarch_results = await asyncio.gather(
        svc.handle_thread_unarchive({"threadId": tid}, session),  # type: ignore[arg-type]
        svc.handle_thread_unarchive({"threadId": tid}, session),  # type: ignore[arg-type]
        return_exceptions=True,
    )
    unarch_ok = [r for r in unarch_results if not isinstance(r, BaseException)]
    unarch_err = [r for r in unarch_results if isinstance(r, JsonRpcError)]
    assert len(unarch_ok) == 1
    assert unarch_ok[0]["thread"]["id"] == tid
    assert unarch_ok[0]["thread"]["archived"] is False
    assert len(unarch_err) == 1
    assert unarch_err[0].code == INVALID_REQUEST
    assert unarch_err[0].message == f"no archived rollout found for thread id {tid}"


@pytest.mark.asyncio
async def test_archive_and_unarchive_cascade_spawn_subtree_only(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    rpc = _RpcHarness(svc)
    try:
        await rpc.init()
        ws = str(svc.default_workspace)

        _, started = await rpc.rpc("thread/start", {"cwd": ws})
        root_id = started["thread"]["id"]

        # Two direct spawned children, one grandchild, and one already-archived spawned child.
        child_1 = svc.repository.create_conversation(
            title="Child 1",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=root_id,
            thread_source="subagent",
        )
        child_2 = svc.repository.create_conversation(
            title="Child 2",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=root_id,
            thread_source="subagent_thread_spawn",
        )
        grandchild = svc.repository.create_conversation(
            title="Grandchild",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=child_1.id,
            thread_source="subagent:thread_spawn",
        )
        pre_archived_child = svc.repository.create_conversation(
            title="Pre-archived Child",
            workspace_root=ws,
            execution_cwd=ws,
            parent_conversation_id=root_id,
            thread_source="subagent",
        )
        svc.repository.set_archived(pre_archived_child.id, True)

        # Forked thread shares parent_conversation_id but has branch_kind="fork" -> must NOT cascade.
        _, fork_res = await rpc.rpc("thread/fork", {"threadId": root_id, "excludeTurns": True})
        fork_id = fork_res["thread"]["id"]

        # Mark descendants loaded so we verify teardown on archive.
        for did in (child_1.id, child_2.id, grandchild.id):
            svc._loaded_threads[did] = 60
            svc._thread_status_cache[did] = {"type": "idle"}

        sorted_children = sorted([child_1.id, child_2.id])
        expected_arch_order = [root_id, grandchild.id, sorted_children[1], sorted_children[0]]

        mark = len(rpc.transport.all_messages)
        arch_id, arch_res = await rpc.rpc("thread/archive", {"threadId": root_id})
        assert arch_res == {}
        arch_notifs = await rpc.wait_for_notifications(
            "thread/archived", count=len(expected_arch_order), after_index=mark
        )
        resp_idx = next(i for i, m in enumerate(rpc.transport.all_messages) if m.get("id") == arch_id)
        assert all(idx > resp_idx for idx, _ in arch_notifs)
        assert [m["params"]["threadId"] for _, m in arch_notifs] == expected_arch_order

        # Verify durable archive state and loaded teardown.
        for archived_id in (root_id, child_1.id, child_2.id, grandchild.id, pre_archived_child.id):
            summary = svc.repository.get_conversation_summary(archived_id)
            assert summary is not None and summary.archived is True
            assert archived_id not in svc._loaded_threads
            assert archived_id not in svc._thread_status_cache

        # Forked thread remains unarchived and loaded.
        fork_summary = svc.repository.get_conversation_summary(fork_id)
        assert fork_summary is not None and fork_summary.archived is False
        assert fork_id in svc._loaded_threads

        # Archive the fork separately and unarchive child_2 so we verify unarchive skips non-archived
        # descendants and leaves forked threads untouched.
        svc.repository.set_archived(fork_id, True)
        svc.repository.set_archived(child_2.id, False)

        # Unarchive root: cascades in BFS (depth ASC, child_thread_id ASC) order.
        expected_unarch_order = [
            root_id,
            *sorted([child_1.id, pre_archived_child.id]),
            grandchild.id,
        ]
        mark = len(rpc.transport.all_messages)
        unarch_id, unarch_res = await rpc.rpc("thread/unarchive", {"threadId": root_id})
        assert unarch_res["thread"]["id"] == root_id
        assert unarch_res["thread"]["archived"] is False
        unarch_notifs = await rpc.wait_for_notifications(
            "thread/unarchived", count=len(expected_unarch_order), after_index=mark
        )
        resp_idx = next(i for i, m in enumerate(rpc.transport.all_messages) if m.get("id") == unarch_id)
        assert all(idx > resp_idx for idx, _ in unarch_notifs)
        assert [m["params"]["threadId"] for _, m in unarch_notifs] == expected_unarch_order

        for restored_id in expected_unarch_order:
            summary = svc.repository.get_conversation_summary(restored_id)
            assert summary is not None and summary.archived is False

        # Forked thread stays archived.
        assert svc.repository.get_conversation_summary(fork_id).archived is True  # type: ignore[union-attr]
    finally:
        await rpc.close()


# ---------------------------------------------------------------------------
# 3. _build_thread_lifecycle_response & thread/fork activePermissionProfile,
#    multiAgentMode, and experimentalPredictionMode runtime inheritance
#    (codex-rs thread_processor.rs:1752-1770, 4537-4599, 5404-5465, 5958-5975)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_lifecycle_responses_include_active_permission_profile_and_multi_agent_mode(
    tmp_path: Path,
) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    ws = str(svc.default_workspace)

    started = await svc.handle_thread_start({"cwd": ws}, session)  # type: ignore[arg-type]
    assert "activePermissionProfile" in started
    assert started["activePermissionProfile"] is None
    assert started["multiAgentMode"] == "explicitRequestOnly"

    tid = started["thread"]["id"]
    resumed = await svc.handle_thread_resume({"threadId": tid}, session)  # type: ignore[arg-type]
    assert "activePermissionProfile" in resumed
    assert resumed["activePermissionProfile"] is None
    assert resumed["multiAgentMode"] == "explicitRequestOnly"

    profile = {"id": "workspace-custom", "label": "Custom"}
    forked = await svc.handle_thread_fork(
        {"threadId": tid, "permissions": profile},
        session,  # type: ignore[arg-type]
    )
    assert forked["activePermissionProfile"] == profile
    assert forked["multiAgentMode"] == "explicitRequestOnly"

    # Forking a thread with activePermissionProfile inherits it when no sandbox override is passed.
    inherited_fork = await svc.handle_thread_fork(
        {"threadId": forked["thread"]["id"], "excludeTurns": True},
        session,  # type: ignore[arg-type]
    )
    assert inherited_fork["activePermissionProfile"] == profile
    assert inherited_fork["multiAgentMode"] == "explicitRequestOnly"

    # Forking with explicit sandbox clears inherited activePermissionProfile.
    cleared_fork = await svc.handle_thread_fork(
        {"threadId": forked["thread"]["id"], "sandbox": "read-only", "excludeTurns": True},
        session,  # type: ignore[arg-type]
    )
    assert "activePermissionProfile" in cleared_fork
    assert cleared_fork["activePermissionProfile"] is None
    assert cleared_fork["multiAgentMode"] == "explicitRequestOnly"


@pytest.mark.asyncio
async def test_thread_fork_prediction_mode_runtime_inheritance(tmp_path: Path) -> None:
    svc = _make_service(tmp_path)
    session = _DummySession()
    ws = str(svc.default_workspace)

    # Unloaded parent must be rejected (thread_processor.rs:5411-5421).
    unloaded = svc.repository.create_conversation(
        title="Unloaded Parent",
        workspace_root=ws,
        execution_cwd=ws,
    )
    with pytest.raises(JsonRpcError) as unloaded_err:
        await svc.handle_thread_fork(
            {
                "threadId": unloaded.id,
                "experimentalPredictionMode": True,
                "ephemeral": True,
                "excludeTurns": True,
            },
            session,  # type: ignore[arg-type]
        )
    assert unloaded_err.value.code == INVALID_REQUEST
    assert unloaded_err.value.message == "`experimentalPredictionMode` requires a loaded parent"

    started = await svc.handle_thread_start({"cwd": ws}, session)  # type: ignore[arg-type]
    tid = started["thread"]["id"]

    # Validate thread_unload_delay_secs (thread_processor.rs:5426-5437).
    for bad_delay in (-1, True, "30", 1.5):
        with pytest.raises(JsonRpcError) as delay_err:
            await svc.handle_thread_fork(
                {
                    "threadId": tid,
                    "experimentalPredictionMode": True,
                    "ephemeral": True,
                    "excludeTurns": True,
                    "config": {"thread_unload_delay_secs": bad_delay},
                },
                session,  # type: ignore[arg-type]
            )
        assert delay_err.value.code == INVALID_REQUEST
        assert delay_err.value.message == "`thread_unload_delay_secs` must be a non-negative integer"

    with pytest.raises(JsonRpcError) as huge_delay_err:
        await svc.handle_thread_fork(
            {
                "threadId": tid,
                "experimentalPredictionMode": True,
                "ephemeral": True,
                "excludeTurns": True,
                "config": {"thread_unload_delay_secs": 1 << 60},
            },
            session,  # type: ignore[arg-type]
        )
    assert huge_delay_err.value.code == INVALID_REQUEST
    assert huge_delay_err.value.message == "`thread_unload_delay_secs` is too large"

    # Without AdditionalTools in parent history, mcp_servers_disabled stays False even when requested.
    class _FakeModelRuntime:
        def __init__(self, lite: bool) -> None:
            self._lite = lite

        def get_model(self, _provider: str, _model: str) -> SimpleNamespace:
            return SimpleNamespace(extra={"use_responses_lite": self._lite})

    svc.model_runtime = _FakeModelRuntime(lite=True)
    fork_no_at = await svc.handle_thread_fork(
        {
            "threadId": tid,
            "experimentalPredictionMode": True,
            "experimentalDisablePredictionMcp": True,
            "ephemeral": True,
            "excludeTurns": True,
            "config": {"thread_unload_delay_secs": 42},
        },
        session,  # type: ignore[arg-type]
    )
    fork_no_at_id = fork_no_at["thread"]["id"]
    assert svc._loaded_threads[fork_no_at_id] == 42
    rt_no_at = svc.thread_runtime(svc._store_id(), fork_no_at_id)
    assert getattr(rt_no_at, "auto_compaction_disabled", False) is True
    assert getattr(rt_no_at, "mcp_servers_disabled", False) is False

    # Add an additional_tools item to parent history; verify use_responses_lite gates mcp_servers_disabled.
    parent_rec = svc.repository.get_conversation(tid)
    assert parent_rec is not None
    snapshot = dict(parent_rec.context_snapshot or {})
    snapshot["history"] = [{"type": "additional_tools", "role": "developer", "tools": []}]
    parent_rec.context_snapshot = snapshot
    parent_rec.model_selection = {"model": "gpt-5", "provider": "openai"}
    svc.repository.save_conversation(parent_rec)

    svc.model_runtime = _FakeModelRuntime(lite=False)
    fork_non_lite = await svc.handle_thread_fork(
        {
            "threadId": tid,
            "experimentalPredictionMode": True,
            "experimentalDisablePredictionMcp": True,
            "ephemeral": True,
            "excludeTurns": True,
        },
        session,  # type: ignore[arg-type]
    )
    rt_non_lite = svc.thread_runtime(svc._store_id(), fork_non_lite["thread"]["id"])
    assert getattr(rt_non_lite, "auto_compaction_disabled", False) is True
    assert getattr(rt_non_lite, "mcp_servers_disabled", False) is False

    svc.model_runtime = _FakeModelRuntime(lite=True)
    fork_lite = await svc.handle_thread_fork(
        {
            "threadId": tid,
            "experimentalPredictionMode": True,
            "experimentalDisablePredictionMcp": True,
            "ephemeral": True,
            "excludeTurns": True,
        },
        session,  # type: ignore[arg-type]
    )
    rt_lite = svc.thread_runtime(svc._store_id(), fork_lite["thread"]["id"])
    assert getattr(rt_lite, "auto_compaction_disabled", False) is True
    assert getattr(rt_lite, "mcp_servers_disabled", False) is True
