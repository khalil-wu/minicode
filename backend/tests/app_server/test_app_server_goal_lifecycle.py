from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from backend.app_server.protocol import INVALID_PARAMS, INVALID_REQUEST, JsonRpcSession
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent, UsageInfo


class _ScriptedLLM(LLMAdapter):
    """Drives real AgentLoop tool execution and real UsageInfo accounting."""

    def __init__(self, turns: list[dict[str, Any]]) -> None:
        self._turns = list(turns)
        self.observed_tool_results: list[dict[str, Any]] = []
        self.model = "gpt-5.4"
        self.provider = "openai"

    async def stream_chat(self, messages, tools=None, **kwargs):
        for msg in messages:
            role = msg.get("role") if isinstance(msg, dict) else getattr(msg, "role", None)
            if role == "tool":
                entry = {
                    "tool_call_id": msg.get("tool_call_id") if isinstance(msg, dict) else getattr(msg, "tool_call_id", None),
                    "content": msg.get("content") if isinstance(msg, dict) else getattr(msg, "content", None),
                }
                if entry not in self.observed_tool_results:
                    self.observed_tool_results.append(entry)
        step = self._turns.pop(0) if self._turns else {"text": "done", "usage": UsageInfo()}
        usage = step.get("usage", UsageInfo())
        tool_call = step.get("tool_call")
        if tool_call is not None:
            tc = ToolCallEvent(
                id=tool_call["id"],
                name=tool_call["name"],
                arguments=dict(tool_call.get("arguments") or {}),
            )
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[tc], tool_calls_final=True)
            yield StreamEvent(type=StreamEventType.DONE, usage=usage)
            return
        text = step.get("text", "done")
        if text:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=text)
        yield StreamEvent(type=StreamEventType.DONE, usage=usage)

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
        self._next_id = 1

    async def init(self) -> None:
        await self.rpc("initialize", {"clientInfo": {"name": "test", "version": "1.0"}})
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}})
        )
        await asyncio.sleep(0.01)

    async def rpc_raw(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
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
                return msg

    async def rpc(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        msg = await self.rpc_raw(method, params)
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

    def notifications(self, method: str, *, after_index: int = 0) -> list[dict[str, Any]]:
        return [m for m in self.transport.all_messages[after_index:] if m.get("method") == method]

    async def close(self) -> None:
        await self.transport.incoming.put(None)
        await asyncio.wait_for(self._task, timeout=5.0)


@pytest.mark.asyncio
async def test_goal_status_wire_enum_roundtrip_and_desktop_consumer(tmp_path: Path) -> None:
    store_dir = tmp_path / "store"
    repo = ConversationRepository(store_dir)
    service = AppServerService(repository=repo, default_workspace=tmp_path)
    rpc = _RpcHarness(service)

    # Mirror Codex Desktop's pure si/sa goal status switch helpers
    def desktop_needs_resume_confirmation(status: str) -> bool | None:
        if status in {"active", "budgetLimited", "complete"}:
            return False
        if status in {"paused", "blocked", "usageLimited"}:
            return True
        return None

    def desktop_next_toggle_status(status: str) -> str | None | object:
        if status == "active":
            return "paused"
        if status in {"paused", "blocked", "usageLimited"}:
            return "active"
        if status in {"budgetLimited", "complete"}:
            return None
        return object()  # fallthrough / undefined

    try:
        await rpc.init()
        tid = (await rpc.rpc("thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]

        for wire_status in ("active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"):
            before = len(rpc.transport.all_messages)
            set_res = await rpc.rpc(
                "thread/goal/set",
                {"threadId": tid, "objective": f"Goal {wire_status}", "status": wire_status, "tokenBudget": 500},
            )
            get_res = await rpc.rpc("thread/goal/get", {"threadId": tid})
            notifs = rpc.notifications("thread/goal/updated", after_index=before)

            assert set_res["goal"]["status"] == wire_status
            assert get_res["goal"]["status"] == wire_status
            assert len(notifs) == 1
            assert notifs[0]["params"]["threadId"] == tid
            assert notifs[0]["params"]["goal"]["status"] == wire_status

            # Cold repository read via fresh AppServerService
            cold_service = AppServerService(repository=ConversationRepository(store_dir), default_workspace=tmp_path)
            cold_goal = cold_service._serialize_thread_goal(
                cold_service.repository.get_conversation(tid).goal,
                thread_id=tid,
            )
            assert cold_goal is not None and cold_goal["status"] == wire_status

            # Verify Desktop switch branches never fall through to undefined
            assert desktop_needs_resume_confirmation(wire_status) is not None
            next_toggle = desktop_next_toggle_status(wire_status)
            assert next_toggle in {"active", "paused", None}

        # Legacy snake_case input still serializes as canonical camelCase on wire
        legacy_budget = await rpc.rpc("thread/goal/set", {"threadId": tid, "status": "budget_limited"})
        assert legacy_budget["goal"]["status"] == "budgetLimited"
        assert (await rpc.rpc("thread/goal/get", {"threadId": tid}))["goal"]["status"] == "budgetLimited"

        legacy_usage = await rpc.rpc("thread/goal/set", {"threadId": tid, "status": "usage_limited"})
        assert legacy_usage["goal"]["status"] == "usageLimited"
        assert (await rpc.rpc("thread/goal/get", {"threadId": tid}))["goal"]["status"] == "usageLimited"

        # Invalid status fails with INVALID_PARAMS and leaves existing goal untouched
        bad = await rpc.rpc_raw("thread/goal/set", {"threadId": tid, "status": "notAValidStatus"})
        assert bad["error"]["code"] == INVALID_PARAMS
        assert (await rpc.rpc("thread/goal/get", {"threadId": tid}))["goal"]["status"] == "usageLimited"
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_goal_tools_owner_and_updated_notifications_end_to_end(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MINICODE_FEATURE_GOALS", "true")
    store_dir = tmp_path / "store"
    active_llm: list[_ScriptedLLM] = []

    def _factory(_cfg: Any) -> LLMAdapter:
        return active_llm[0]

    repo = ConversationRepository(store_dir)
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=_factory)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws = str(tmp_path)
        tid_a = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        tid_b = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]

        # Seed thread A with a paused goal via RPC so post-turn auto-continuation does not race Thread B
        await rpc.rpc("thread/goal/set", {"threadId": tid_a, "objective": "Thread A goal", "status": "paused", "tokenBudget": 600})

        # 1. Thread A calls get_goal (0 tokens) -> succeeds, no spurious thread/goal/updated
        llm_get = _ScriptedLLM([
            {"tool_call": {"id": "tc-get", "name": "get_goal", "arguments": {}}},
            {"text": "Read goal ok"},
        ])
        active_llm[:] = [llm_get]
        before = len(rpc.transport.all_messages)
        await rpc.rpc("turn/start", {"threadId": tid_a, "input": [{"type": "text", "text": "Check goal"}]})
        await rpc.wait_for_notification("turn/completed", after_index=before)
        assert len(llm_get.observed_tool_results) == 1
        raw_get_result = str(llm_get.observed_tool_results[0]["content"] or "")
        json_line = next(line for line in raw_get_result.splitlines() if line.strip().startswith("{"))
        get_payload = json.loads(json_line)
        assert get_payload["goal"]["objective"] == "Thread A goal"
        assert get_payload["goal"]["token_budget"] == 600
        assert rpc.notifications("thread/goal/updated", after_index=before) == []

        # 2. Thread B (empty) calls create_goal -> succeeds, persists, emits thread/goal/updated for B only
        llm_create = _ScriptedLLM([
            {
                "tool_call": {
                    "id": "tc-create",
                    "name": "create_goal",
                    "arguments": {"objective": "Thread B budget goal", "token_budget": 500},
                }
            },
            {"text": "Created goal"},
        ])
        active_llm[:] = [llm_create]
        before = len(rpc.transport.all_messages)
        await rpc.rpc("turn/start", {"threadId": tid_b, "input": [{"type": "text", "text": "Create goal"}]})
        await rpc.wait_for_notification("turn/completed", after_index=before)
        create_notifs = rpc.notifications("thread/goal/updated", after_index=before)
        assert len(create_notifs) == 1
        assert create_notifs[0]["params"]["threadId"] == tid_b
        assert create_notifs[0]["params"]["goal"]["objective"] == "Thread B budget goal"
        assert create_notifs[0]["params"]["goal"]["status"] == "active"
        assert create_notifs[0]["params"]["goal"]["tokenBudget"] == 500
        # Cancel any scheduled post-turn continuation on Thread B and drain before resuming it on a fresh service
        await rpc.rpc("turn/interrupt", {"threadId": tid_b})
        for _ in range(50):
            if service._active_turn_for_thread(tid_b) is None:
                break
            await asyncio.sleep(0.01)
        # Verify persistence via RPC and cold repo, and isolation of Thread A
        assert (await rpc.rpc("thread/goal/get", {"threadId": tid_b}))["goal"]["objective"] == "Thread B budget goal"
        assert (await rpc.rpc("thread/goal/get", {"threadId": tid_a}))["goal"]["objective"] == "Thread A goal"
        cold_repo = ConversationRepository(store_dir)
        assert cold_repo.get_conversation(tid_b).goal["text"] == "Thread B budget goal"

        # 3. Failed tool call (create_goal on Thread A which already has unfinished goal) -> emits 0 goal/updated
        llm_fail = _ScriptedLLM([
            {
                "tool_call": {
                    "id": "tc-fail",
                    "name": "create_goal",
                    "arguments": {"objective": "Duplicate goal"},
                }
            },
            {"text": "Could not create duplicate"},
        ])
        active_llm[:] = [llm_fail]
        before = len(rpc.transport.all_messages)
        await rpc.rpc("turn/start", {"threadId": tid_a, "input": [{"type": "text", "text": "Create duplicate"}]})
        await rpc.wait_for_notification("turn/completed", after_index=before)
        fail_entry = next(item for item in llm_fail.observed_tool_results if item["tool_call_id"] == "tc-fail")
        assert "unfinished goal" in str(fail_entry["content"]).lower()
        assert rpc.notifications("thread/goal/updated", after_index=before) == []
    finally:
        await rpc.close()

    # 4. Resume Thread B on a brand new AppServerService instance: pause then complete via update_goal
    resumed_service = AppServerService(
        repository=ConversationRepository(store_dir),
        default_workspace=tmp_path,
        llm_factory=_factory,
    )
    resumed_rpc = _RpcHarness(resumed_service)
    try:
        await resumed_rpc.init()
        await resumed_rpc.rpc("thread/resume", {"threadId": tid_b})

        llm_pause = _ScriptedLLM([
            {"tool_call": {"id": "tc-pause", "name": "update_goal", "arguments": {"status": "paused"}}},
            {"text": "Paused goal"},
        ])
        active_llm[:] = [llm_pause]
        before = len(resumed_rpc.transport.all_messages)
        await resumed_rpc.rpc("turn/start", {"threadId": tid_b, "input": [{"type": "text", "text": "Pause"}]})
        await resumed_rpc.wait_for_notification("turn/completed", after_index=before)
        pause_notifs = resumed_rpc.notifications("thread/goal/updated", after_index=before)
        assert len(pause_notifs) == 1
        assert pause_notifs[0]["params"]["goal"]["status"] == "paused"

        llm_complete = _ScriptedLLM([
            {"tool_call": {"id": "tc-complete", "name": "update_goal", "arguments": {"status": "complete"}}},
            {"text": "Completed goal"},
        ])
        active_llm[:] = [llm_complete]
        before = len(resumed_rpc.transport.all_messages)
        await resumed_rpc.rpc("turn/start", {"threadId": tid_b, "input": [{"type": "text", "text": "Complete"}]})
        await resumed_rpc.wait_for_notification("turn/completed", after_index=before)
        complete_notifs = resumed_rpc.notifications("thread/goal/updated", after_index=before)
        assert len(complete_notifs) == 1
        assert complete_notifs[0]["params"]["threadId"] == tid_b
        assert complete_notifs[0]["params"]["goal"]["status"] == "complete"
        assert (await resumed_rpc.rpc("thread/goal/get", {"threadId": tid_b}))["goal"]["status"] == "complete"
        assert ConversationRepository(store_dir).get_conversation(tid_b).goal["status"] == "complete"
    finally:
        await resumed_rpc.close()


@pytest.mark.asyncio
async def test_goal_ordinary_turn_accounting_budget_and_isolation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MINICODE_FEATURE_GOALS", "true")
    store_dir = tmp_path / "store"
    active_llm: list[_ScriptedLLM] = []

    def _factory(_cfg: Any) -> LLMAdapter:
        return active_llm[0]

    repo = ConversationRepository(store_dir)
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=_factory)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws = str(tmp_path)
        tid_budget = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        tid_unbounded = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        tid_no_goal = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]

        # 1. Explicit budget=50, ordinary turn consumes input=200, output=20, cached=0 -> 220 & budgetLimited
        await rpc.rpc("thread/goal/set", {"threadId": tid_budget, "objective": "Tight budget", "tokenBudget": 50})
        active_llm[:] = [
            _ScriptedLLM([{"text": "Ordinary reply", "usage": UsageInfo(input_tokens=200, output_tokens=20, cache_read_input_tokens=0)}])
        ]
        before = len(rpc.transport.all_messages)
        await rpc.rpc("turn/start", {"threadId": tid_budget, "input": [{"type": "text", "text": "Work"}]})
        await rpc.wait_for_notification("turn/completed", after_index=before)

        budget_goal = (await rpc.rpc("thread/goal/get", {"threadId": tid_budget}))["goal"]
        assert budget_goal["tokensUsed"] == 220
        assert budget_goal["status"] == "budgetLimited"
        cold_budget = ConversationRepository(store_dir).get_conversation(tid_budget).goal
        assert cold_budget["tokens_used"] == 220
        assert cold_budget["status"] == "budget_limited"
        budget_notifs = rpc.notifications("thread/goal/updated", after_index=before)
        assert len(budget_notifs) == 1
        assert budget_notifs[0]["params"]["goal"]["tokensUsed"] == 220
        assert budget_notifs[0]["params"]["goal"]["status"] == "budgetLimited"

        # 2. Unbounded active goal accumulates across automatic continuation (220 -> 360, excluding cached tokens)
        await rpc.rpc("thread/goal/set", {"threadId": tid_unbounded, "objective": "Unbounded goal"})
        active_llm[:] = [
            _ScriptedLLM([
                {"text": "Step 1 done", "usage": UsageInfo(input_tokens=200, output_tokens=20, cache_read_input_tokens=0)},
                {"tool_call": {"id": "tc-pause-unbounded", "name": "update_goal", "arguments": {"status": "paused"}}, "usage": UsageInfo(input_tokens=200, output_tokens=20, cache_read_input_tokens=80)},
                {"text": "Step 2 paused"},
            ])
        ]
        before = len(rpc.transport.all_messages)
        await rpc.rpc("turn/start", {"threadId": tid_unbounded, "input": [{"type": "text", "text": "Start goal"}]})
        # Wait for initial turn + automatic continuation turn to both complete
        first_done = await rpc.wait_for_notification("turn/completed", after_index=before)
        first_idx = rpc.transport.all_messages.index(first_done, before)
        await rpc.wait_for_notification("turn/completed", after_index=first_idx + 1)
        g = (await rpc.rpc("thread/goal/get", {"threadId": tid_unbounded}))["goal"]
        assert g["tokensUsed"] == 360
        assert g["status"] == "paused"
        # Resume to active for the disabled-goals check below (interrupt prevents immediate continuation)
        await rpc.rpc("thread/goal/set", {"threadId": tid_unbounded, "status": "active"})

        # 3. Thread with NO goal does not emit goal updates or touch other threads' goals
        active_llm[:] = [
            _ScriptedLLM([{"text": "No goal reply", "usage": UsageInfo(input_tokens=500, output_tokens=50, cache_read_input_tokens=0)}])
        ]
        before = len(rpc.transport.all_messages)
        await rpc.rpc("turn/start", {"threadId": tid_no_goal, "input": [{"type": "text", "text": "Hello"}]})
        await rpc.wait_for_notification("turn/completed", after_index=before)
        assert rpc.notifications("thread/goal/updated", after_index=before) == []
        assert (await rpc.rpc("thread/goal/get", {"threadId": tid_unbounded}))["goal"]["tokensUsed"] == 360

        # 4. With goals feature disabled, ordinary turn does NOT charge an existing active goal
        monkeypatch.setenv("MINICODE_FEATURE_GOALS", "false")
        active_llm[:] = [
            _ScriptedLLM([{"text": "Disabled goals reply", "usage": UsageInfo(input_tokens=300, output_tokens=30, cache_read_input_tokens=0)}])
        ]
        before = len(rpc.transport.all_messages)
        await rpc.rpc("turn/start", {"threadId": tid_unbounded, "input": [{"type": "text", "text": "No charge"}]})
        await rpc.wait_for_notification("turn/completed", after_index=before)
        assert rpc.notifications("thread/goal/updated", after_index=before) == []
        # codex-rs thread_goal_processor.rs:258-260: thread/goal/get rejects while goals feature is disabled.
        disabled_get = await rpc.rpc_raw("thread/goal/get", {"threadId": tid_unbounded})
        assert disabled_get["error"]["code"] == INVALID_REQUEST
        assert disabled_get["error"]["message"] == "goals feature is disabled"
        monkeypatch.setenv("MINICODE_FEATURE_GOALS", "true")
        assert (await rpc.rpc("thread/goal/get", {"threadId": tid_unbounded}))["goal"]["tokensUsed"] == 360
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_goal_debug_tools_are_suppressed_from_live_and_persisted_items(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """H-APP-GOAL-DEBUG-ITEMS: debug/model-only goal tools must never emit commandExecution items or appear in thread/read."""
    monkeypatch.setenv("MINICODE_FEATURE_GOALS", "true")
    store_dir = tmp_path / "store"
    active_llm: list[_ScriptedLLM] = []

    def _factory(_cfg: Any) -> LLMAdapter:
        return active_llm[0]

    repo = ConversationRepository(store_dir)
    service = AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=_factory)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        ws = str(tmp_path)
        tid = (await rpc.rpc("thread/start", {"cwd": ws}))["thread"]["id"]
        await rpc.rpc("thread/goal/set", {"threadId": tid, "objective": "Initial goal", "tokenBudget": 800})

        llm = _ScriptedLLM([
            {"tool_call": {"id": "tc-get-goal", "name": "get_goal", "arguments": {}}},
            {"tool_call": {"id": "tc-update-goal", "name": "update_goal", "arguments": {"status": "paused"}}},
            {"text": "Goal updated cleanly."},
        ])
        active_llm[:] = [llm]
        before = len(rpc.transport.all_messages)
        await rpc.rpc("turn/start", {"threadId": tid, "input": [{"type": "text", "text": "Update the goal"}]})
        completed = await rpc.wait_for_notification("turn/completed", after_index=before)
        assert completed["params"]["turn"]["status"] == "completed"
        assert len(llm.observed_tool_results) == 2

        live_started = rpc.notifications("item/started", after_index=before)
        live_completed = rpc.notifications("item/completed", after_index=before)
        live_deltas = rpc.notifications("item/commandExecution/outputDelta", after_index=before)
        assert live_deltas == []
        for notif in live_started + live_completed:
            item = notif["params"]["item"]
            assert item["id"] not in {"tc-get-goal", "tc-update-goal"}
            assert item["type"] != "commandExecution"

        read_res = await rpc.rpc("thread/read", {"threadId": tid, "includeTurns": True})
        turns = read_res["thread"]["turns"]
        assert len(turns) == 1
        item_types = [item["type"] for item in turns[0]["items"]]
        assert item_types == ["userMessage", "agentMessage"]
        assert all(item["id"] not in {"tc-get-goal", "tc-update-goal"} for item in turns[0]["items"])
    finally:
        await rpc.close()

