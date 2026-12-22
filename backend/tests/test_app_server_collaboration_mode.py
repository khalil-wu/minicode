from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any, AsyncIterator

import pytest

from backend.agent.codex_prompts import codex_collaboration_mode
from backend.app_server.protocol import JsonRpcSession
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, LLMMessage, StreamEvent, StreamEventType, UsageInfo


class _QueueTransport:
    def __init__(self) -> None:
        self.incoming: asyncio.Queue[str | None] = asyncio.Queue()
        self.outgoing: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

    async def read_message(self) -> str | None:
        return await self.incoming.get()

    async def write_message(self, message: str) -> None:
        await self.outgoing.put(json.loads(message))

    async def close(self) -> None:
        pass


class _RpcHarness:
    def __init__(self, service: AppServerService) -> None:
        self.transport = _QueueTransport()
        self.session = JsonRpcSession(self.transport)
        service.bind(self.session)
        self._task = asyncio.create_task(self.session.serve_forever())
        self._next_id = 1
        self.notifications: list[dict[str, Any]] = []

    async def init(self) -> None:
        await self.rpc("initialize", {"clientInfo": {"name": "test", "version": "1.0"}, "capabilities": {"experimentalApi": True}})
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}})
        )
        await asyncio.sleep(0.01)

    async def rpc(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        req_id = self._next_id
        self._next_id += 1
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        )
        deadline = asyncio.get_running_loop().time() + 10.0
        while True:
            remaining = max(0.05, deadline - asyncio.get_running_loop().time())
            msg = await asyncio.wait_for(self.transport.outgoing.get(), timeout=remaining)
            if msg.get("id") == req_id:
                if "error" in msg:
                    raise AssertionError(f"RPC {method} failed: {msg['error']}")
                return msg["result"]
            self.notifications.append(msg)

    async def wait_for_turn_completed(self, turn_id: str) -> dict[str, Any]:
        for existing in list(self.notifications):
            if (
                existing.get("method") == "turn/completed"
                and (existing.get("params") or {}).get("turn", {}).get("id") == turn_id
            ):
                return existing["params"]
        deadline = asyncio.get_running_loop().time() + 15.0
        while True:
            remaining = max(0.05, deadline - asyncio.get_running_loop().time())
            msg = await asyncio.wait_for(self.transport.outgoing.get(), timeout=remaining)
            self.notifications.append(msg)
            if (
                msg.get("method") == "turn/completed"
                and (msg.get("params") or {}).get("turn", {}).get("id") == turn_id
            ):
                return msg["params"]

    async def close(self) -> None:
        await self.transport.incoming.put(None)
        await self._task


class _CapturingLLM(LLMAdapter):
    def __init__(self) -> None:
        self.captured_requests: list[list[LLMMessage]] = []

    def model_id(self) -> str:
        return "gpt-5"

    def provider_name(self) -> str:
        return "openai"

    async def simple_chat(
        self,
        messages: list[LLMMessage],
        temperature: float = 0.0,
        max_tokens: int = 256,
    ) -> str:
        return "ok"

    async def stream_chat(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        temperature: float = 0.0,
        max_tokens: int = 4096,
        metadata: dict[str, Any] | None = None,
        **kwargs: Any,
    ) -> AsyncIterator[StreamEvent]:
        self.captured_requests.append(list(messages))
        idx = len(self.captured_requests)
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=f"ack-{idx}")
        yield StreamEvent(
            type=StreamEventType.DONE,
            finish_reason="stop",
            usage=UsageInfo(input_tokens=10, output_tokens=5),
        )


def _extract_collaboration_blocks(messages: list[LLMMessage]) -> list[str]:
    blocks: list[str] = []
    for msg in messages:
        if msg.role == "developer" and isinstance(msg.content, str) and "<collaboration_mode>" in msg.content:
            blocks.append(msg.content)
    return blocks


def _extract_last_user_text(messages: list[LLMMessage]) -> str:
    for msg in reversed(messages):
        if msg.role == "user" and isinstance(msg.content, str):
            return msg.content
    return ""


@pytest.mark.asyncio
async def test_collaboration_mode_list_presets_codex_parity_and_config_invariance(tmp_path: Path) -> None:
    ws_a = tmp_path / "ws-a"
    ws_b = tmp_path / "ws-b"
    ws_a.mkdir()
    ws_b.mkdir()
    (ws_a / ".minicode").mkdir()
    (ws_a / ".minicode" / "settings.json").write_text(
        json.dumps({"llm": {"model": "gpt-5", "reasoning_effort": "low"}}),
        encoding="utf-8",
    )
    (ws_b / ".minicode").mkdir()
    (ws_b / ".minicode" / "settings.json").write_text(
        json.dumps({"llm": {"model": "orchard-alt", "reasoning_effort": "high"}}),
        encoding="utf-8",
    )

    repo = ConversationRepository(tmp_path / "conversations")
    service = AppServerService(repository=repo, default_workspace=ws_a)
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        expected = [
            {
                "name": "Plan",
                "mode": "plan",
                "model": None,
                "reasoning_effort": "medium",
            },
            {
                "name": "Default",
                "mode": "default",
                "model": None,
                "reasoning_effort": None,
            },
        ]

        res_default = await rpc.rpc("collaborationMode/list", {})
        res_ws_a = await rpc.rpc("collaborationMode/list", {"cwd": str(ws_a)})
        res_ws_b = await rpc.rpc(
            "collaborationMode/list",
            {"cwd": str(ws_b), "model": "orchard-alt", "reasoningEffort": "high"},
        )

        assert res_default["data"] == expected
        assert res_ws_a["data"] == expected
        assert res_ws_b["data"] == expected
        for preset in res_default["data"]:
            assert "reasoningEffort" not in preset
            assert set(preset.keys()) == {"name", "mode", "model", "reasoning_effort"}
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_turn_start_collaboration_mode_prompt_and_custom_developer_instructions(tmp_path: Path) -> None:
    llm = _CapturingLLM()
    repo = ConversationRepository(tmp_path / "conversations")
    service = AppServerService(
        repository=repo,
        default_workspace=tmp_path,
        llm_factory=lambda _cfg: llm,
    )
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        started = await rpc.rpc("thread/start", {"cwd": str(tmp_path)})
        thread_id = started["thread"]["id"]

        user_prompt = "Same user prompt across all collaboration mode turns."
        # Both desktop app-server binaries omit the built-in Default body
        # before the first Plan turn, even if settings carry the full preset.
        turns: list[tuple[dict[str, Any] | None, str | None]] = [
            (None, None),
            (
                {
                    "mode": "default",
                    "settings": {
                        "model": "gpt-5",
                        "reasoning_effort": "low",
                        "developer_instructions": None,
                    },
                },
                None,
            ),
            (
                {
                    "mode": "plan",
                    "settings": {
                        "model": "gpt-5",
                        "reasoning_effort": "medium",
                        "developer_instructions": None,
                    },
                },
                codex_collaboration_mode("plan", update_plan_enabled=False),
            ),
            (
                {
                    "mode": "plan",
                    "settings": {
                        "model": "gpt-5",
                        "reasoning_effort": "medium",
                        "developer_instructions": "CUSTOM_PLAN_MARKER: obey custom collaboration policy.",
                    },
                },
                "<collaboration_mode>CUSTOM_PLAN_MARKER: obey custom collaboration policy.</collaboration_mode>",
            ),
            (
                {
                    "mode": "default",
                    "settings": {
                        "model": "gpt-5",
                        "reasoning_effort": "low",
                        "developer_instructions": "CUSTOM_DEFAULT_MARKER: terse answers only.",
                    },
                },
                "<collaboration_mode>CUSTOM_DEFAULT_MARKER: terse answers only.</collaboration_mode>",
            ),
            (
                {
                    "mode": "default",
                    "settings": {
                        "model": "gpt-5",
                        "reasoning_effort": "low",
                        "developer_instructions": None,
                    },
                },
                codex_collaboration_mode("default"),
            ),
        ]

        expected_blocks = []
        for idx, (collab_param, expected_block) in enumerate(turns):
            req: dict[str, Any] = {
                "threadId": thread_id,
                "input": [{"type": "text", "text": user_prompt}],
            }
            if collab_param is not None:
                req["collaborationMode"] = collab_param
            turn_res = await rpc.rpc("turn/start", req)
            completed = await rpc.wait_for_turn_completed(turn_res["turn"]["id"])
            assert completed["turn"]["status"] == "completed"

            captured = llm.captured_requests[idx]
            collab_blocks = _extract_collaboration_blocks(captured)
            if expected_block is not None:
                expected_blocks.append(expected_block)
                assert captured[-2].content == expected_block
            assert collab_blocks == expected_blocks, f"Turn {idx + 1} changed the cached blocks or active mode"
            assert user_prompt in _extract_last_user_text(captured)
            item = repo.get_execution_context(thread_id).context_snapshot["reference_context_item"]
            if idx < 2:
                assert "collaboration_mode" not in item
            else:
                assert item["collaboration_mode"]["mode"] == collab_param["mode"]
    finally:
        await rpc.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("first_mode", ["default", "plan"])
async def test_collaboration_changes_precede_their_input_and_clear_once_on_resume(tmp_path, first_mode):
    llm = _CapturingLLM()
    repo = ConversationRepository(tmp_path / "conversations")
    rpc = _RpcHarness(AppServerService(repository=repo, default_workspace=tmp_path, llm_factory=lambda _: llm))
    await rpc.init()
    thread_id = (await rpc.rpc("thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
    cached = []

    async def send(mode, instructions, emitted):
        text = f"Question {len(llm.captured_requests)}"
        params = {"threadId": thread_id, "input": [{"type": "text", "text": text}]}
        if mode:
            params["collaborationMode"] = {"mode": mode, "settings": {
                "model": "gpt-5", "reasoning_effort": "medium", "developer_instructions": instructions}}
        turn_id = (await rpc.rpc("turn/start", params))["turn"]["id"]
        assert (await rpc.wait_for_turn_completed(turn_id))["turn"]["status"] == "completed"
        messages = llm.captured_requests[-1]
        if emitted is not None:
            cached.append(f"<collaboration_mode>{emitted}</collaboration_mode>")
            if len(llm.captured_requests) > 1:
                assert messages[-2].content == cached[-1]
        assert messages[-1].role == "user" and messages[-1].content.endswith(text)
        assert _extract_collaboration_blocks(messages) == cached

    try:
        await send(first_mode, "CUSTOM", "CUSTOM")
        await send(first_mode, "CUSTOM", None)
        await send("plan" if first_mode == "default" else "default", "CUSTOM", "CUSTOM")
        await send("default", "  ", "  ")
        await send("default", "", "")
        snapshot = repo.get_execution_context(thread_id).context_snapshot
        assert snapshot["app_server_settings"]["collaboration_mode"]["settings"]["developer_instructions"] == ""
        assert snapshot["world_state"]["collaboration_mode"] == {
            "mode": "default", "model": "gpt-5", "instructions": "dfd53114f5f6f9f5fd7816370d0bf2847806246d"}
        await rpc.close()
        rpc = _RpcHarness(AppServerService(repository=ConversationRepository(tmp_path / "conversations"),
            default_workspace=tmp_path, llm_factory=lambda _: llm))
        await rpc.init()
        resumed = await rpc.rpc("thread/resume", {"threadId": thread_id})
        assert len(resumed["thread"]["turns"]) == 5
        await send(None, None, None)
        await send("plan", "", None)
        await send("default", "", None)
        await send("plan", "AFTER", "AFTER")
    finally:
        await rpc.close()
