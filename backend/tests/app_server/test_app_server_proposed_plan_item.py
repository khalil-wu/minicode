from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from backend.app_server.protocol import JsonRpcSession
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, UsageInfo


class _ChunkedLLM(LLMAdapter):
    def __init__(self, chunks: list[str]) -> None:
        self._chunks = list(chunks)
        self.model = "orchard"
        self.provider = "openai"

    async def stream_chat(self, messages, tools=None, **kwargs):
        for chunk in self._chunks:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=chunk)
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=UsageInfo(input_tokens=10, output_tokens=20),
        )

    async def simple_chat(self, messages, **kwargs) -> str:
        return "".join(self._chunks)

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


def _run_plan_turn(
    tmp_path: Path,
    chunks: list[str],
    *,
    collaboration_mode: str = "plan",
) -> tuple[str, str, list[dict[str, Any]], dict[str, Any], dict[str, Any], dict[str, Any]]:
    async def scenario():
        store_dir = tmp_path / "store"
        repo = ConversationRepository(store_dir)
        ws = tmp_path / "workspace"
        ws.mkdir(parents=True, exist_ok=True)
        service = AppServerService(
            repository=repo,
            default_workspace=ws,
            llm_factory=lambda cfg, **kw: _ChunkedLLM(chunks),
        )
        harness = _RpcHarness(service)
        try:
            await harness.init()
            started = await harness.rpc(2, "thread/start", {"cwd": str(ws), "model": "orchard"})
            thread_id = started["thread"]["id"]
            before_idx = len(harness.transport.all_messages)
            turn_res = await harness.rpc(
                3,
                "turn/start",
                {
                    "threadId": thread_id,
                    "collaborationMode": {
                        "mode": collaboration_mode,
                        "settings": {
                            "model": "orchard",
                            "reasoning_effort": None,
                            "developer_instructions": None,
                        },
                    },
                    "input": [{"type": "text", "text": "Plan this orchard sampling."}],
                },
            )
            turn_id = turn_res["turn"]["id"]
            await harness.wait_for_notification("turn/completed", after_index=before_idx)
            notifications = [
                m for m in harness.transport.all_messages[before_idx:]
                if "method" in m and "id" not in m
            ]
            read_res = await harness.rpc(4, "thread/read", {"threadId": thread_id, "includeTurns": True})
        finally:
            await harness.close()
            await service.shutdown()

        # Reopen with a brand-new AppServerService instance backed by the same store.
        repo2 = ConversationRepository(store_dir)
        service2 = AppServerService(
            repository=repo2,
            default_workspace=ws,
            llm_factory=lambda cfg, **kw: _ChunkedLLM(chunks),
        )
        harness2 = _RpcHarness(service2)
        try:
            await harness2.init()
            resume_res = await harness2.rpc(2, "thread/resume", {"threadId": thread_id})
            reopened_read = await harness2.rpc(3, "thread/read", {"threadId": thread_id, "includeTurns": True})
        finally:
            await harness2.close()
            await service2.shutdown()

        return thread_id, turn_id, notifications, read_res, resume_res, reopened_read

    return asyncio.run(scenario())


def test_plan_mode_streams_plan_deltas_and_persists_typed_plan_item(tmp_path: Path) -> None:
    chunks = [
        "先确认采样范围。\n<proposed_plan>\n# 果园采样方案\n\n1. 记录苹",
        "果品种。\n2. 复核果实重量。\n</proposed_plan>\n以上为本轮方案。",
    ]
    expected_plan = "# 果园采样方案\n\n1. 记录苹果品种。\n2. 复核果实重量。\n"
    expected_prose = "先确认采样范围。\n以上为本轮方案。"

    thread_id, turn_id, notifications, read_res, resume_res, reopened_read = _run_plan_turn(tmp_path, chunks)
    expected_plan_id = f"{turn_id}-plan"

    plan_started = [
        n for n in notifications
        if n["method"] == "item/started" and n["params"]["item"]["type"] == "plan"
    ]
    assert len(plan_started) == 1
    assert isinstance(plan_started[0]["params"].get("startedAtMs"), int)
    started_item = plan_started[0]["params"]["item"]
    assert {k: started_item[k] for k in ("id", "type", "text")} == {"id": expected_plan_id, "type": "plan", "text": ""}
    assert isinstance(started_item.get("startedAtMs"), int)

    plan_deltas = [n for n in notifications if n["method"] == "item/plan/delta"]
    assert len(plan_deltas) >= 2
    assert all(n["params"]["threadId"] == thread_id for n in plan_deltas)
    assert all(n["params"]["turnId"] == turn_id for n in plan_deltas)
    assert all(n["params"]["itemId"] == expected_plan_id for n in plan_deltas)
    assert "".join(n["params"]["delta"] for n in plan_deltas) == expected_plan

    plan_completed = [
        n for n in notifications
        if n["method"] == "item/completed" and n["params"]["item"]["type"] == "plan"
    ]
    assert len(plan_completed) == 1
    assert isinstance(plan_completed[0]["params"].get("completedAtMs"), int)
    completed_item = plan_completed[0]["params"]["item"]
    assert {k: completed_item[k] for k in ("id", "type", "text")} == {
        "id": expected_plan_id,
        "type": "plan",
        "text": expected_plan,
    }
    assert isinstance(completed_item.get("completedAtMs"), int)

    agent_deltas = [n for n in notifications if n["method"] == "item/agentMessage/delta"]
    assert "".join(n["params"]["delta"] for n in agent_deltas) == expected_prose
    agent_completed = [
        n for n in notifications
        if n["method"] == "item/completed" and n["params"]["item"]["type"] == "agentMessage"
    ]
    assert len(agent_completed) == 1
    assert agent_completed[0]["params"]["item"]["text"] == expected_prose
    assert "<proposed_plan>" not in agent_completed[0]["params"]["item"]["text"]

    for label, payload in [("read", read_res), ("resume", resume_res), ("reopened", reopened_read)]:
        turns = payload["thread"]["turns"]
        assert len(turns) == 1, label
        items = turns[0]["items"]
        plan_items = [item for item in items if item["type"] == "plan"]
        assert plan_items == [{"id": expected_plan_id, "type": "plan", "text": expected_plan}], label
        agent_items = [item for item in items if item["type"] == "agentMessage"]
        assert len(agent_items) == 1, label
        assert agent_items[0]["text"] == expected_prose, label
        assert "<proposed_plan>" not in agent_items[0]["text"], label


def test_plan_mode_plan_only_reply_omits_empty_agent_message(tmp_path: Path) -> None:
    chunks = ["<proposed_plan>\n# Only Plan\n\n1. Step one.\n</proposed_plan>\n"]
    _, turn_id, notifications, read_res, _, reopened_read = _run_plan_turn(tmp_path, chunks)

    assert [n for n in notifications if n["method"] == "item/agentMessage/delta"] == []
    assert [
        n for n in notifications
        if n["method"] == "item/completed" and n["params"]["item"]["type"] == "agentMessage"
    ] == []
    plan_completed = [
        n for n in notifications
        if n["method"] == "item/completed" and n["params"]["item"]["type"] == "plan"
    ]
    assert len(plan_completed) == 1
    assert isinstance(plan_completed[0]["params"].get("completedAtMs"), int)
    completed_item = plan_completed[0]["params"]["item"]
    assert {k: completed_item[k] for k in ("id", "type", "text")} == {
        "id": f"{turn_id}-plan",
        "type": "plan",
        "text": "# Only Plan\n\n1. Step one.\n",
    }
    assert isinstance(completed_item.get("completedAtMs"), int)
    for payload in (read_res, reopened_read):
        items = payload["thread"]["turns"][0]["items"]
        assert [i for i in items if i["type"] == "agentMessage"] == []
        assert [i for i in items if i["type"] == "plan"] == [
            {"id": f"{turn_id}-plan", "type": "plan", "text": "# Only Plan\n\n1. Step one.\n"}
        ]


def test_plan_mode_ordinary_text_and_fenced_xml_emit_zero_plan_items(tmp_path: Path) -> None:
    ordinary_chunks = ["完成果园", "采样说明。"]
    _, _, ordinary_notifs, ordinary_read, _, ordinary_reopened = _run_plan_turn(
        tmp_path / "ordinary", ordinary_chunks
    )
    assert [n for n in ordinary_notifs if n["method"] == "item/plan/delta"] == []
    assert [
        n for n in ordinary_notifs
        if n["method"] in {"item/started", "item/completed"} and n["params"]["item"]["type"] == "plan"
    ] == []
    for payload in (ordinary_read, ordinary_reopened):
        items = payload["thread"]["turns"][0]["items"]
        assert [i for i in items if i["type"] == "plan"] == []
        assert [i["text"] for i in items if i["type"] == "agentMessage"] == ["完成果园采样说明。"]

    fenced_chunks = [
        "示例：\n```xml\n<proposed_plan>\n",
        "这是标签示例。\n</proposed_plan>\n```",
    ]
    _, _, fenced_notifs, fenced_read, _, fenced_reopened = _run_plan_turn(
        tmp_path / "fenced", fenced_chunks
    )
    assert [n for n in fenced_notifs if n["method"] == "item/plan/delta"] == []
    assert [
        n for n in fenced_notifs
        if n["method"] in {"item/started", "item/completed"} and n["params"]["item"]["type"] == "plan"
    ] == []
    for payload in (fenced_read, fenced_reopened):
        items = payload["thread"]["turns"][0]["items"]
        assert [i for i in items if i["type"] == "plan"] == []
        assert [i["text"] for i in items if i["type"] == "agentMessage"] == ["".join(fenced_chunks)]


def test_default_mode_does_not_split_proposed_plan_tags(tmp_path: Path) -> None:
    chunks = ["<proposed_plan>\n# Not plan mode\n</proposed_plan>\n"]
    _, _, notifications, read_res, _, _ = _run_plan_turn(
        tmp_path, chunks, collaboration_mode="default"
    )
    assert [n for n in notifications if n["method"] == "item/plan/delta"] == []
    items = read_res["thread"]["turns"][0]["items"]
    assert [i for i in items if i["type"] == "plan"] == []
    assert [i["text"] for i in items if i["type"] == "agentMessage"] == [chunks[0]]
