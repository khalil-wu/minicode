from __future__ import annotations

import asyncio
import json
import os
import re
import shlex
from pathlib import Path
from typing import Any, AsyncIterator

import pytest

from backend.app_server.protocol import JsonRpcSession
from backend.app_server.service import AppServerService
from backend.artifact.store import ArtifactStore
from backend.config import load_config
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, LLMMessage, StreamEvent, StreamEventType, ToolCallEvent, UsageInfo
from backend.llm.openai_adapter import OpenAIAdapter
from backend.services.tool_registry_factory import build_tool_registry
from backend.tools.schema import code_mode_tool_name
from backend.tools.sleep_tool import CurrentTimeTool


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
        await self.rpc("initialize", {"clientInfo": {"name": "test", "version": "1.0"}})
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


class _ClockScriptedLLM(LLMAdapter):
    def __init__(self, script: list[list[ToolCallEvent]], *, tool_mode: str = "code_mode") -> None:
        self._script = list(script)
        self._tool_mode = tool_mode
        self.captured_tools: list[list[dict[str, Any]]] = []
        self.captured_tool_results: list[dict[str, str]] = []

    def configured_tool_mode(self) -> str:
        return self._tool_mode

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
        self.captured_tools.append(list(tools or []))
        results_by_id: dict[str, str] = {}
        for msg in messages:
            if msg.role == "tool" and msg.tool_call_id:
                results_by_id[msg.tool_call_id] = str(msg.content or "")
        self.captured_tool_results.append(results_by_id)

        if self._script:
            calls = self._script.pop(0)
            if calls:
                yield StreamEvent(
                    type=StreamEventType.TOOL_CALL,
                    tool_calls=calls,
                    tool_calls_final=True,
                )
                yield StreamEvent(
                    type=StreamEventType.DONE,
                    finish_reason="tool_calls",
                    usage=UsageInfo(input_tokens=10, output_tokens=5),
                )
                return

        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="done")
        yield StreamEvent(
            type=StreamEventType.DONE,
            finish_reason="stop",
            usage=UsageInfo(input_tokens=10, output_tokens=5),
        )


def test_clock_responses_api_serialization_and_code_mode_shape(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MINICODE_FEATURE_CURRENT_TIME_REMINDER", "true")
    cfg = load_config(cwd=tmp_path, resolve_credentials=False)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"), workspace_root=tmp_path, config=cfg)

    assert registry.get_tool("clock__curr_time") is not None
    assert registry.get_tool("curr_time") is None

    schemas = registry.get_schemas()
    clock_schema = next(s for s in schemas if s["function"]["name"] == "clock__curr_time")
    assert clock_schema["_minicode_namespace"] == {
        "name": "clock",
        "description": "Tools for reading and waiting on time.",
        "tool_name": "curr_time",
    }
    assert code_mode_tool_name(clock_schema) == "clock__curr_time"
    assert clock_schema["_minicode_output_schema"] == CurrentTimeTool.output_schema

    responses_tools = OpenAIAdapter._convert_tools_to_responses_format(schemas)
    top_level_names = {t.get("name") for t in responses_tools if t.get("type") == "function"}
    assert "curr_time" not in top_level_names
    assert "clock__curr_time" not in top_level_names

    clock_ns = next(t for t in responses_tools if t.get("type") == "namespace" and t.get("name") == "clock")
    assert clock_ns["description"] == "Tools for reading and waiting on time."
    assert clock_ns["tools"] == [
        {
            "type": "function",
            "name": "curr_time",
            "description": "Return the current time in UTC.",
            "parameters": {"type": "object", "properties": {}, "additionalProperties": False},
            "strict": False,
        }
    ]

    # Disabled feature: neither clock namespace nor curr_time appears.
    monkeypatch.setenv("MINICODE_FEATURE_CURRENT_TIME_REMINDER", "false")
    ws_off = tmp_path / "off"
    ws_off.mkdir()
    cfg_off = load_config(cwd=ws_off, resolve_credentials=False)
    reg_off = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts-off"), workspace_root=ws_off, config=cfg_off)
    assert reg_off.get_tool("clock__curr_time") is None
    assert reg_off.get_tool("curr_time") is None
    resp_off = OpenAIAdapter._convert_tools_to_responses_format(reg_off.get_schemas())
    assert not any(t.get("type") == "namespace" and t.get("name") == "clock" for t in resp_off)
    assert not any(t.get("name") in {"curr_time", "clock__curr_time"} for t in resp_off)


@pytest.mark.asyncio
async def test_clock_tool_execute_returns_utc_and_code_mode_result() -> None:
    result = await CurrentTimeTool().execute({})
    assert not result.is_error
    code_mode = result.runtime_metadata["code_mode_result"]
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC", code_mode["current_time"])
    assert result.content == f"It is {code_mode['current_time']}."


@pytest.mark.asyncio
async def test_app_server_turn_dispatches_clock_namespace_and_rejects_unnamespaced_curr_time(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MINICODE_FEATURE_CURRENT_TIME_REMINDER", "true")
    sample_file = tmp_path / "hello.txt"
    sample_file.write_text("clock-parity-check\n", encoding="utf-8")

    # Turn 1: call namespaced clock.curr_time and native exec_command together.
    # Turn 2: call un-namespaced curr_time -> must fail with "does not exist".
    llm = _ClockScriptedLLM(
        [
            [
                ToolCallEvent(
                    id="call_clock_ns",
                    name="clock__curr_time",
                    arguments={},
                    native_namespace="clock",
                    native_name="curr_time",
                ),
                ToolCallEvent(
                    id="call_exec_command",
                    name="exec_command",
                    arguments={"cmd": ("Get-Content -LiteralPath '" + str(sample_file).replace("'", "''") + "'"
                        if os.name == "nt" else "cat -- " + shlex.quote(str(sample_file))), "login": False},
                ),
            ],
            [],
            [
                ToolCallEvent(
                    id="call_bare_curr_time",
                    name="curr_time",
                    arguments={},
                    native_namespace="",
                    native_name="curr_time",
                ),
            ],
            [],
        ]
    )

    repo = ConversationRepository(tmp_path / "conversations")
    service = AppServerService(
        repository=repo,
        default_workspace=tmp_path,
        llm_factory=lambda _cfg: llm,
    )
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        thread_id = (await rpc.rpc("thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]

        t1 = await rpc.rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "check clock"}]})
        c1 = await rpc.wait_for_turn_completed(t1["turn"]["id"])
        assert c1["turn"]["status"] == "completed"

        # Inspect serialized Responses tools from Turn 1
        resp_tools = OpenAIAdapter._convert_tools_to_responses_format(llm.captured_tools[0])
        assert any(
            t.get("type") == "namespace"
            and t.get("name") == "clock"
            and any(fn.get("name") == "curr_time" for fn in t.get("tools", []))
            for t in resp_tools
        )
        assert not any(t.get("type") == "function" and t.get("name") == "curr_time" for t in resp_tools)

        # Verify the follow-up request receives UTC time and the actual native file read.
        t1_followup_results = llm.captured_tool_results[1]
        assert re.search(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC", t1_followup_results["call_clock_ns"])
        assert "does not exist" not in t1_followup_results["call_clock_ns"]
        assert "clock-parity-check" in t1_followup_results["call_exec_command"]

        # Turn 2: bare un-namespaced curr_time must be rejected
        t2 = await rpc.rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "bare call"}]})
        c2 = await rpc.wait_for_turn_completed(t2["turn"]["id"])
        assert c2["turn"]["status"] == "completed"

        t2_followup_results = llm.captured_tool_results[3]
        assert "Tool 'curr_time' does not exist" in t2_followup_results["call_bare_curr_time"]
    finally:
        await rpc.close()


@pytest.mark.asyncio
async def test_app_server_direct_mode_also_exposes_clock_namespace(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MINICODE_FEATURE_CURRENT_TIME_REMINDER", "true")
    llm = _ClockScriptedLLM(
        [
            [
                ToolCallEvent(
                    id="call_clock_direct",
                    name="clock__curr_time",
                    arguments={},
                    native_namespace="clock",
                    native_name="curr_time",
                ),
            ],
            [],
        ],
        tool_mode="direct",
    )
    repo = ConversationRepository(tmp_path / "conversations")
    service = AppServerService(
        repository=repo,
        default_workspace=tmp_path,
        llm_factory=lambda _cfg: llm,
    )
    rpc = _RpcHarness(service)
    try:
        await rpc.init()
        thread_id = (await rpc.rpc("thread/start", {"cwd": str(tmp_path)}))["thread"]["id"]
        turn = await rpc.rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "time?"}]})
        completed = await rpc.wait_for_turn_completed(turn["turn"]["id"])
        assert completed["turn"]["status"] == "completed"

        resp_tools = OpenAIAdapter._convert_tools_to_responses_format(llm.captured_tools[0])
        assert any(
            t.get("type") == "namespace"
            and t.get("name") == "clock"
            and any(fn.get("name") == "curr_time" for fn in t.get("tools", []))
            for t in resp_tools
        )
        assert not any(t.get("type") == "function" and t.get("name") == "curr_time" for t in resp_tools)
        assert re.search(r"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC", llm.captured_tool_results[1]["call_clock_direct"])
    finally:
        await rpc.close()
