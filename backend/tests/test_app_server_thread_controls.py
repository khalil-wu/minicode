from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from backend.app_server.protocol import JsonRpcSession
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, UsageInfo


class _RecordingLLM(LLMAdapter):
    def __init__(self, captured_efforts: list[str | None], effort: str | None) -> None:
        self._captured_efforts = captured_efforts
        self._effort = effort
        self.model = "gpt-5.4"
        self.provider = "openai"

    async def stream_chat(
        self,
        messages,
        tools=None,
        **kwargs,
    ):
        self._captured_efforts.append(self._effort)
        yield StreamEvent(type=StreamEventType.TEXT_DELTA, content="ok")
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=UsageInfo(input_tokens=5, output_tokens=2),
        )

    async def simple_chat(self, messages, **kwargs) -> str:
        return "ok"

    def count_tokens(self, text: str) -> int:
        return max(1, len(text) // 4)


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

    async def init(self) -> None:
        await self.rpc(1, "initialize", {"clientInfo": {"name": "test", "version": "1.0"}, "capabilities": {"experimentalApi": True}})
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}})
        )
        await asyncio.sleep(0.01)

    async def rpc(self, req_id: int, method: str, params: dict[str, Any]) -> dict[str, Any]:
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
                return msg["result"]

    async def wait_for_notification(self, method: str, *, after_index: int = 0, timeout: float = 5.0) -> dict[str, Any]:
        deadline = asyncio.get_running_loop().time() + timeout
        while asyncio.get_running_loop().time() < deadline:
            for msg in self.transport.all_messages[after_index:]:
                if msg.get("method") == method:
                    return msg
            await asyncio.sleep(0.01)
        raise AssertionError(f"Timed out waiting for notification {method}")

    async def close(self) -> None:
        await self.transport.incoming.put(None)
        await asyncio.wait_for(self._task, timeout=5.0)


def test_thread_settings_effort_persists_across_restart_and_drives_turn(tmp_path: Path) -> None:
    store_dir = tmp_path / "store"
    ws_a = tmp_path / "ws_a"
    ws_b = tmp_path / "ws_b"
    ws_a.mkdir()
    ws_b.mkdir()

    captured_efforts: list[str | None] = []

    def _factory(cfg: Any) -> LLMAdapter:
        return _RecordingLLM(captured_efforts, getattr(cfg.llm, "reasoning_effort", None))

    async def _run() -> None:
        repo1 = ConversationRepository(store_dir)
        svc1 = AppServerService(repository=repo1, default_workspace=ws_a, llm_factory=_factory)
        h1 = _RpcHarness(svc1)
        await h1.init()

        started = await h1.rpc(
            2,
            "thread/start",
            {"cwd": str(ws_a), "model": "gpt-5.4", "reasoningEffort": "low"},
        )
        tid = started["thread"]["id"]
        assert started["reasoningEffort"] == "low"

        # Desktop wire field: `effort: "high"` + cwd change.
        await h1.rpc(
            3,
            "thread/settings/update",
            {"threadId": tid, "effort": "high", "cwd": str(ws_b)},
        )
        await h1.close()
        await svc1.shutdown()

        # Cold restart: new repository + new AppServerService.
        repo2 = ConversationRepository(store_dir)
        svc2 = AppServerService(repository=repo2, default_workspace=ws_a, llm_factory=_factory)
        h2 = _RpcHarness(svc2)
        await h2.init()

        resumed = await h2.rpc(4, "thread/resume", {"threadId": tid})
        assert resumed["reasoningEffort"] == "high"
        assert repo2.get_conversation(tid).model_selection["reasoning_effort"] == "high"
        assert resumed["cwd"] == str(ws_b.resolve())

        # Start a turn without per-turn effort override -> must use "high".
        mark = len(h2.transport.all_messages)
        await h2.rpc(
            5,
            "turn/start",
            {"threadId": tid, "input": [{"type": "text", "text": "hello"}]},
        )
        await h2.wait_for_notification("turn/completed", after_index=mark)
        assert captured_efforts == ["high"]

        # Switch back to low via `effort`, then update cwd only -> effort stays low.
        await h2.rpc(6, "thread/settings/update", {"threadId": tid, "effort": "low"})
        await h2.rpc(7, "thread/settings/update", {"threadId": tid, "cwd": str(ws_a)})
        resumed2 = await h2.rpc(8, "thread/resume", {"threadId": tid})
        assert resumed2["reasoningEffort"] == "low"

        # Legacy alias `reasoningEffort` still works.
        await h2.rpc(9, "thread/settings/update", {"threadId": tid, "reasoningEffort": "medium"})
        resumed3 = await h2.rpc(10, "thread/resume", {"threadId": tid})
        assert resumed3["reasoningEffort"] == "medium"

        await h2.close()
        await svc2.shutdown()

    asyncio.run(_run())


def test_turn_approval_policy_alone_is_retained_without_changing_sandbox(tmp_path, monkeypatch):
    from backend.tests.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env
    from backend.tests.test_app_server_wave43_parity import _ScriptedLLM, _Step

    _isolate_settings_env(monkeypatch, tmp_path)
    model = _ScriptedLLM([_Step(content=f"answer {i}") for i in range(6)])

    async def run():
        thread_id = None
        for cold in [False, True]:
            repo = ConversationRepository(tmp_path / "store")
            service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=lambda _: model)
            rpc = _RpcHarness(service)
            try:
                await rpc.init()
                if cold:
                    resumed = await rpc.rpc(2, "thread/resume", {"threadId": thread_id})
                    assert resumed["approvalPolicy"] == "never" and resumed["sandbox"] == sandbox
                    assert len(resumed["thread"]["turns"]) == 3
                else:
                    started = await rpc.rpc(2, "thread/start", {"cwd": str(tmp_path),
                        "approvalPolicy": "on-request", "sandbox": "read-only"})
                    thread_id = started["thread"]["id"]
                    sandbox = started["sandbox"]
                    assert sandbox == {"type": "readOnly", "networkAccess": False}
                before = repo.get_conversation(thread_id)
                original = before.context_snapshot["app_server_policy"]
                for i, override in enumerate([None, "on-request" if cold else "never", None], 3):
                    mark = len(rpc.transport.all_messages)
                    params = {"threadId": thread_id, "input": [{"type": "text", "text": f"question {i}"}]}
                    if override:
                        params["approvalPolicy"] = override
                    await rpc.rpc(i, "turn/start", params)
                    terminal = await rpc.wait_for_notification("turn/completed", after_index=mark)
                    assert terminal["params"]["turn"]["status"] == "completed"
                    current = repo.get_conversation(thread_id)
                    active = ("never" if cold else "on-request") if i == 3 else ("on-request" if cold else "never")
                    assert current.permission_mode == before.permission_mode
                    assert current.context_snapshot["app_server_policy"] == {**original, "approval_policy": active}
                    assert current.context_snapshot["reference_context_item"]["approval_policy"] == active
            finally:
                await rpc.close()
                await service.shutdown()

    asyncio.run(run())
    permissions = [[msg.content for msg in call if msg.content.startswith("<permissions instructions>")]
                   for call in model.calls]
    assert [len(parts) for parts in permissions] == [1, 2, 2, 2, 3, 3]
    assert permissions[1] == permissions[2] == permissions[3]
    assert permissions[4] == permissions[5] == permissions[1] + permissions[0]
    assert permissions[1][0] != permissions[1][1]


def test_thread_settings_updated_notification_shape_and_broadcast(tmp_path: Path) -> None:
    store_dir = tmp_path / "store"
    ws_a = tmp_path / "ws_a"
    ws_b = tmp_path / "ws_b"
    ws_a.mkdir()
    ws_b.mkdir()

    async def _run() -> None:
        repo = ConversationRepository(store_dir)
        svc = AppServerService(repository=repo, default_workspace=ws_a)
        h_owner = _RpcHarness(svc)
        h_ext = _RpcHarness(svc)
        await h_owner.init()
        await h_ext.init()

        started = await h_owner.rpc(
            2,
            "thread/start",
            {"cwd": str(ws_a), "model": "gpt-5.4", "reasoningEffort": "low"},
        )
        tid = started["thread"]["id"]

        mark = len(h_owner.transport.all_messages)
        res = await h_ext.rpc(
            3,
            "thread/settings/update",
            {
                "threadId": tid,
                "cwd": str(ws_b),
                "effort": "high",
                "disabledPluginIds": ["slack@openai"],
            },
        )
        assert res == {}

        notif = await h_owner.wait_for_notification("thread/settings/updated", after_index=mark)
        params = notif["params"]
        assert params["threadId"] == tid
        settings = params["threadSettings"]
        assert settings["disabledPluginIds"] == ["slack@openai"]
        assert settings["cwd"] == str(ws_b.resolve())
        assert settings["model"] == "gpt-5.4"
        assert settings["effort"] == "high"
        assert settings["approvalsReviewer"] == "user"
        assert settings["multiAgentMode"] == "explicitRequestOnly"
        assert settings["sandboxPolicy"] == started["sandbox"] == {
            "type": "workspaceWrite", "writableRoots": [], "networkAccess": False,
            "excludeTmpdirEnvVar": False, "excludeSlashTmp": False,
        }
        collab = settings["collaborationMode"]
        assert collab["mode"] in {"default", "plan"}
        assert collab["settings"]["model"] == "gpt-5.4"
        assert collab["settings"]["reasoning_effort"] == "high"

        await h_owner.close()
        await h_ext.close()
        await svc.shutdown()

    asyncio.run(_run())


def test_sandbox_policy_wire_tracks_thread_settings_without_rewriting_permissions(tmp_path, monkeypatch):
    """Codex 37103d7f v2/permissions.rs:541–566, thread_summary.rs:175–196."""
    from backend.tests.test_app_server_prompt_and_shell_lifecycle import _isolate_settings_env

    _isolate_settings_env(monkeypatch, tmp_path)
    workspace, extra, codex_home = (tmp_path / name for name in ("workspace", "extra", "codex-home"))
    for directory in (workspace, extra, codex_home):
        directory.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    (codex_home / "config.toml").write_text(
        '[sandbox_workspace_write]\nnetwork_access = true\nexclude_slash_tmp = true\n'
        f'exclude_tmpdir_env_var = true\nwritable_roots = [{json.dumps(str(extra))}]\n'
    )
    configured = {"type": "workspaceWrite", "writableRoots": [str(extra)], "networkAccess": True,
                  "excludeTmpdirEnvVar": True, "excludeSlashTmp": True}
    defaults = {"type": "workspaceWrite", "writableRoots": [str(extra)], "networkAccess": False,
                "excludeTmpdirEnvVar": False, "excludeSlashTmp": False}
    child = str(workspace / "child")
    cases = [
        ({"type": "workspaceWrite", "writableRoots": [child, str(workspace), child, str(extra)],
          "excludeSlashTmp": True, "readOnlyAccess": {"type": "fullAccess"}},
         {**defaults, "writableRoots": [str(extra), child], "excludeSlashTmp": True}),
        ({"type": "workspaceWrite"}, defaults),
        ({"type": "readOnly", "networkAccess": True}, {"type": "readOnly", "networkAccess": True}),
        ({"type": "readOnly"}, {"type": "readOnly", "networkAccess": False}),
        ({"type": "externalSandbox"}, {"type": "externalSandbox", "networkAccess": "restricted"}),
        ({"type": "externalSandbox", "networkAccess": "enabled"}, {"type": "externalSandbox", "networkAccess": "enabled"}),
        ({"type": "dangerFullAccess"}, {"type": "dangerFullAccess"}),
    ]

    async def run():
        repo = ConversationRepository(tmp_path / "store")
        service = AppServerService(repository=repo, default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            started = await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "sandbox": "workspace-write"})
            tid = started["thread"]["id"]
            assert started["sandbox"] == configured
            assert "sandbox" not in started["thread"]
            for index, (requested, expected) in enumerate(cases):
                mark = len(rpc.transport.all_messages)
                assert await rpc.rpc(3 + 2 * index, "thread/settings/update", {
                    "threadId": tid, "sandboxPolicy": requested}) == {}
                notification = await rpc.wait_for_notification("thread/settings/updated", after_index=mark)
                assert notification["params"]["threadSettings"]["sandboxPolicy"] == expected
                before = repo.get_conversation(tid)
                assert before.context_snapshot["app_server_settings"]["sandbox_policy"] == requested
                resumed = await rpc.rpc(4 + 2 * index, "thread/resume", {"threadId": tid, "sandbox": "read-only"})
                assert resumed["sandbox"] == expected
                assert "sandbox" not in resumed["thread"]
                after = repo.get_conversation(tid)
                assert after.revision == before.revision
                assert after.context_snapshot["app_server_policy"] == before.context_snapshot["app_server_policy"]
            forked = await rpc.rpc(20, "thread/fork", {"threadId": tid, "sandbox": "workspace-write"})
            assert forked["sandbox"] == configured
            assert "sandbox" not in forked["thread"]
        finally:
            await rpc.close()
            await service.shutdown()

    asyncio.run(run())


def test_disabled_plugin_ids_replace_preserve_fork_and_clear(tmp_path: Path) -> None:
    store_dir = tmp_path / "store"
    ws = tmp_path / "ws"
    ws.mkdir()

    async def _run() -> None:
        repo1 = ConversationRepository(store_dir)
        svc1 = AppServerService(repository=repo1, default_workspace=ws)
        h1 = _RpcHarness(svc1)
        await h1.init()

        started = await h1.rpc(2, "thread/start", {"cwd": str(ws)})
        tid = started["thread"]["id"]
        assert started["disabledPluginIds"] == []

        for req_id, payload, expected in [
            (3, {"disabledPluginIds": ["slack@openai", "notion@openai"]}, ["slack@openai", "notion@openai"]),
            (4, {"disabledPluginIds": ["slack@openai"]}, ["slack@openai"]),
            (5, {"model": "gpt-5.4"}, ["slack@openai"]),
            (6, {"disabledPluginIds": None, "model": "gpt-5.4-mini"}, ["slack@openai"]),
        ]:
            mark = len(h1.transport.all_messages)
            await h1.rpc(req_id, "thread/settings/update", {"threadId": tid, **payload})
            notif = await h1.wait_for_notification("thread/settings/updated", after_index=mark)
            assert notif["params"]["threadSettings"]["disabledPluginIds"] == expected

        await h1.close()
        await svc1.shutdown()

        # Cold restart: resume & fork both carry `["slack@openai"]`.
        repo2 = ConversationRepository(store_dir)
        svc2 = AppServerService(repository=repo2, default_workspace=ws)
        h2 = _RpcHarness(svc2)
        await h2.init()

        resumed = await h2.rpc(7, "thread/resume", {"threadId": tid})
        assert resumed["disabledPluginIds"] == ["slack@openai"]

        forked = await h2.rpc(8, "thread/fork", {"threadId": tid})
        assert forked["disabledPluginIds"] == ["slack@openai"]

        # Explicit empty array clears.
        await h2.rpc(9, "thread/settings/update", {"threadId": tid, "disabledPluginIds": []})
        resumed_after_clear = await h2.rpc(10, "thread/resume", {"threadId": tid})
        assert resumed_after_clear["disabledPluginIds"] == []

        await h2.close()
        await svc2.shutdown()

    asyncio.run(_run())


def test_thread_git_metadata_three_state_persistence_and_sanitization(tmp_path: Path) -> None:
    store_dir = tmp_path / "store"
    ws = tmp_path / "ws"
    ws.mkdir()
    sha = "a" * 40

    async def _run() -> None:
        repo1 = ConversationRepository(store_dir)
        svc1 = AppServerService(repository=repo1, default_workspace=ws)
        h1 = _RpcHarness(svc1)
        await h1.init()

        started = await h1.rpc(2, "thread/start", {"cwd": str(ws)})
        tid = started["thread"]["id"]
        assert started["thread"]["gitInfo"] is None

        upd1 = await h1.rpc(
            3,
            "thread/metadata/update",
            {
                "threadId": tid,
                "gitInfo": {
                    "branch": "main",
                    "sha": sha,
                    "originUrl": "https://alice:secret@example.invalid/org/repo.git",
                },
            },
        )
        assert upd1["thread"]["gitInfo"] == {
            "branch": "main",
            "sha": sha,
            "originUrl": "https://example.invalid/org/repo.git",
        }

        # Update branch only -> sha & originUrl preserved.
        upd2 = await h1.rpc(
            4,
            "thread/metadata/update",
            {"threadId": tid, "gitInfo": {"branch": "summer"}},
        )
        assert upd2["thread"]["gitInfo"] == {
            "branch": "summer",
            "sha": sha,
            "originUrl": "https://example.invalid/org/repo.git",
        }
        await h1.close()
        await svc1.shutdown()

        # Cold restart -> still preserved.
        repo2 = ConversationRepository(store_dir)
        svc2 = AppServerService(repository=repo2, default_workspace=ws)
        h2 = _RpcHarness(svc2)
        await h2.init()

        read_back = await h2.rpc(5, "thread/read", {"threadId": tid})
        assert read_back["thread"]["gitInfo"] == {
            "branch": "summer",
            "sha": sha,
            "originUrl": "https://example.invalid/org/repo.git",
        }

        # Clear sha only -> branch & originUrl remain.
        upd3 = await h2.rpc(
            6,
            "thread/metadata/update",
            {"threadId": tid, "gitInfo": {"sha": None}},
        )
        assert upd3["thread"]["gitInfo"] == {
            "branch": "summer",
            "sha": None,
            "originUrl": "https://example.invalid/org/repo.git",
        }

        # Clear remaining fields -> gitInfo becomes None.
        upd4 = await h2.rpc(
            7,
            "thread/metadata/update",
            {"threadId": tid, "gitInfo": {"branch": None, "originUrl": None}},
        )
        assert upd4["thread"]["gitInfo"] is None

        await h2.close()
        await svc2.shutdown()

    asyncio.run(_run())


def test_thread_goal_clear_receipt_and_conditional_notification(tmp_path: Path) -> None:
    store_dir = tmp_path / "store"
    ws = tmp_path / "ws"
    ws.mkdir()

    async def _run() -> None:
        repo1 = ConversationRepository(store_dir)
        svc1 = AppServerService(repository=repo1, default_workspace=ws)
        h1 = _RpcHarness(svc1)
        await h1.init()

        started = await h1.rpc(2, "thread/start", {"cwd": str(ws)})
        tid = started["thread"]["id"]

        # 1) Clear empty goal -> cleared: False, 0 notifications.
        c1 = await h1.rpc(3, "thread/goal/clear", {"threadId": tid})
        assert c1 == {"cleared": False}
        assert sum(1 for m in h1.transport.all_messages if m.get("method") == "thread/goal/cleared") == 0

        # 2) Set goal + pause + clear -> cleared: True, 1 notification.
        await h1.rpc(
            4,
            "thread/goal/set",
            {"threadId": tid, "objective": "Finish audit", "tokenBudget": 4000},
        )
        await h1.rpc(5, "thread/goal/set", {"threadId": tid, "status": "paused"})
        c2 = await h1.rpc(6, "thread/goal/clear", {"threadId": tid})
        assert c2 == {"cleared": True}
        assert sum(1 for m in h1.transport.all_messages if m.get("method") == "thread/goal/cleared") == 1

        # 3) Clear again -> cleared: False, still 1 notification total.
        c3 = await h1.rpc(7, "thread/goal/clear", {"threadId": tid})
        assert c3 == {"cleared": False}
        assert sum(1 for m in h1.transport.all_messages if m.get("method") == "thread/goal/cleared") == 1

        await h1.close()
        await svc1.shutdown()

        # Cold restart -> empty goal.
        repo2 = ConversationRepository(store_dir)
        svc2 = AppServerService(repository=repo2, default_workspace=ws)
        h2 = _RpcHarness(svc2)
        await h2.init()
        read_goal = await h2.rpc(8, "thread/goal/get", {"threadId": tid})
        assert read_goal == {"goal": None}

        await h2.close()
        await svc2.shutdown()

    asyncio.run(_run())
