from __future__ import annotations

import asyncio
import http.server
import json
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from backend import config as backend_config
from backend.app_server.protocol import JsonRpcSession
from backend.app_server.service import AppServerService
from backend.config import SettingsError, load_config
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent, UsageInfo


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
        await self.rpc(1, "initialize", {"clientInfo": {"name": "test", "version": "1.0"}})
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}})
        )
        await asyncio.sleep(0.01)

    async def rpc_raw(self, req_id: int, method: str, params: dict[str, Any]) -> dict[str, Any]:
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        )
        deadline = asyncio.get_running_loop().time() + 10.0
        while True:
            remaining = max(0.05, deadline - asyncio.get_running_loop().time())
            msg = await asyncio.wait_for(self.transport.outgoing.get(), timeout=remaining)
            if msg.get("id") == req_id:
                return msg

    async def rpc(self, req_id: int, method: str, params: dict[str, Any]) -> dict[str, Any]:
        msg = await self.rpc_raw(req_id, method, params)
        if "error" in msg:
            raise AssertionError(f"RPC {method} failed: {msg['error']}")
        return msg["result"]

    async def wait_for_notification(
        self,
        method: str,
        *,
        after_index: int = 0,
        predicate=None,
        timeout: float = 10.0,
    ) -> dict[str, Any]:
        deadline = asyncio.get_running_loop().time() + timeout
        while asyncio.get_running_loop().time() < deadline:
            for msg in self.transport.all_messages[after_index:]:
                if msg.get("method") == method and (predicate is None or predicate(msg)):
                    return msg
            await asyncio.sleep(0.01)
        raise AssertionError(f"Timed out waiting for notification {method}")

    async def close(self) -> None:
        await self.transport.incoming.put(None)
        await asyncio.wait_for(self._task, timeout=5.0)


class _PromptCapturingLLM(LLMAdapter):
    def __init__(self, captured_calls: list[list[dict[str, Any]]]) -> None:
        self._captured_calls = captured_calls
        self.model = "gpt-5.4"
        self.provider = "openai"

    async def stream_chat(self, messages, tools=None, **kwargs):
        self._captured_calls.append(
            [
                {
                    "role": str(m.get("role") if isinstance(m, dict) else getattr(m, "role", "")),
                    "content": m.get("content") if isinstance(m, dict) else getattr(m, "content", None),
                }
                for m in messages
            ]
        )
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="ok")
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=UsageInfo(input_tokens=10, output_tokens=2),
        )

    async def simple_chat(self, messages, **kwargs) -> str:
        return "ok"

    def count_tokens(self, text: str) -> int:
        return max(1, len(text) // 4)


class _ScriptedShellLLM(LLMAdapter):
    """Drives deterministic tool calls across turns and records tool results."""

    def __init__(self, handler) -> None:
        self._handler = handler
        self.model = "gpt-5.4"
        self.provider = "openai"

    async def stream_chat(self, messages, tools=None, **kwargs):
        normalized = [
            {
                "role": str(m.get("role") if isinstance(m, dict) else getattr(m, "role", "")),
                "content": m.get("content") if isinstance(m, dict) else getattr(m, "content", None),
            }
            for m in messages
        ]
        step = self._handler(normalized)
        if step["kind"] == "tool_call":
            yield StreamEvent(
                type=StreamEventType.TOOL_CALL,
                tool_calls=[
                    ToolCallEvent(
                        id=step["id"],
                        name=step["name"],
                        arguments=step["arguments"],
                    )
                ],
                tool_calls_final=True,
                tool_calls_committed=True,
            )
            yield StreamEvent(
                type=StreamEventType.DONE,
                finish_reason="tool_calls",
                usage=UsageInfo(input_tokens=10, output_tokens=5),
            )
            return
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=step.get("text", "done"))
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=UsageInfo(input_tokens=10, output_tokens=5),
        )

    async def simple_chat(self, messages, **kwargs) -> str:
        return "ok"

    def count_tokens(self, text: str) -> int:
        return max(1, len(text) // 4)


def _isolate_settings_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    from backend import config_helpers as backend_config_helpers

    user_home = tmp_path / "home"
    user_home.mkdir(parents=True, exist_ok=True)
    settings_file = user_home / "settings.json"
    monkeypatch.setenv("MINICODE_HOME", str(user_home))
    monkeypatch.setattr(backend_config_helpers, "STATE_ROOT", user_home)
    monkeypatch.setattr(backend_config_helpers, "SETTINGS_FILE", settings_file)
    monkeypatch.setattr(backend_config, "STATE_ROOT", user_home)
    monkeypatch.setattr(backend_config, "SETTINGS_FILE", settings_file)
    return settings_file


def _pid_alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _extract_command_id(text: str) -> str:
    match = re.search(r"(?:command_id='|Background command |ID: )([A-Za-z0-9_-]+)", text)
    assert match, f"Could not extract command_id from tool output: {text!r}"
    return match.group(1)


def _start_responses_capture_server():
    captured_payloads: list[dict[str, Any]] = []

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length).decode("utf-8")
            captured_payloads.append(json.loads(raw))
            sse_chunks = [
                'data: {"type":"response.output_text.delta","delta":"captured"}\n\n',
                (
                    'data: {"type":"response.completed","response":{"id":"resp_test","status":"completed",'
                    '"usage":{"input_tokens":12,"output_tokens":3}}}\n\n'
                ),
            ]
            body = "".join(sse_chunks).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: Any) -> None:
            return

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, captured_payloads


# ---------------------------------------------------------------------------
# Issue 1: H-APP-MODEL-INSTRUCTIONS-FILE-IGNORED
# ---------------------------------------------------------------------------


def test_model_instructions_file_resolution_precedence_and_strict_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    rel_prompt = workspace / "prompts" / "base.md"
    rel_prompt.parent.mkdir(parents=True)
    rel_prompt.write_text("\n  BASE_FROM_RELATIVE_FILE_SENTINEL  \n", encoding="utf-8")

    # 1. Relative model_instructions_file resolves against effective cwd and trims whitespace.
    settings_file.write_text(
        json.dumps(
            {
                "model_instructions_file": "prompts/base.md",
                "instructions": "LEGACY_INSTRUCTIONS_SHOULD_NOT_WIN",
                "developer_instructions": "DEV_INDEPENDENT_SENTINEL",
            }
        ),
        encoding="utf-8",
    )
    cfg = load_config(cwd=workspace)
    assert cfg.base_instructions == "BASE_FROM_RELATIVE_FILE_SENTINEL"

    # 2. Legacy `instructions` fallback when model_instructions_file is omitted.
    settings_file.write_text(
        json.dumps({"instructions": "LEGACY_BASE_SENTINEL"}),
        encoding="utf-8",
    )
    cfg_legacy = load_config(cwd=workspace)
    assert cfg_legacy.base_instructions == "LEGACY_BASE_SENTINEL"

    # 3. Missing file fails loudly instead of silently falling back.
    settings_file.write_text(
        json.dumps({"model_instructions_file": "prompts/missing.md"}),
        encoding="utf-8",
    )
    with pytest.raises(SettingsError, match="model_instructions_file"):
        load_config(cwd=workspace)

    # 4. Empty / whitespace-only file fails loudly.
    empty_prompt = workspace / "prompts" / "empty.md"
    empty_prompt.write_text("   \n\t  ", encoding="utf-8")
    settings_file.write_text(
        json.dumps({"model_instructions_file": str(empty_prompt)}),
        encoding="utf-8",
    )
    with pytest.raises(SettingsError, match="empty"):
        load_config(cwd=workspace)

    # 5. Directory path fails loudly.
    settings_file.write_text(
        json.dumps({"model_instructions_file": str(rel_prompt.parent)}),
        encoding="utf-8",
    )
    with pytest.raises(SettingsError, match="directory"):
        load_config(cwd=workspace)


def test_model_instructions_file_reaches_real_responses_http_payload_and_respects_precedence(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    prompt_file = workspace / "custom_base.md"
    prompt_file.write_text("  CUSTOM_MODEL_INSTRUCTIONS_FILE_BODY  \n", encoding="utf-8")

    server, captured_payloads = _start_responses_capture_server()
    base_url = f"http://127.0.0.1:{server.server_port}/v1"

    settings_file.write_text(
        json.dumps(
            {
                "model_instructions_file": "custom_base.md",
                "developer_instructions": "CONFIG_DEV_LAYER_SENTINEL",
                "agent": {
                    "code_mode_only": False,
                    "max_iterations": 3,
                    "max_turn_seconds": 20,
                    "stream_max_attempts": 0,
                },
                "features": {"memories": False, "hooks": False},
                "llm": {
                    "provider": "custom",
                    "tool_mode": "code_mode",
                    "custom": {
                        "base_url": base_url,
                        "api_key": "sk-test-capture",
                        "model": "gpt-5",
                        "available_models": ["gpt-5"],
                        "wire_api": "responses",
                        "tool_mode": "code_mode",
                        "proxy_mode": "direct",
                        "responses_websocket": False,
                    },
                },
            }
        ),
        encoding="utf-8",
    )

    async def _run() -> None:
        repo = ConversationRepository(tmp_path / "conversations_app")
        service = AppServerService(repository=repo, default_workspace=workspace)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            # Start thread without explicit baseInstructions -> file wins, developer_instructions kept separate.
            started = await rpc.rpc(
                2,
                "thread/start",
                {
                    "cwd": str(workspace),
                    "approvalPolicy": "never",
                    "sandbox": "danger-full-access",
                },
            )
            tid = started["thread"]["id"]
            before = len(rpc.transport.all_messages)
            await rpc.rpc(
                3,
                "turn/start",
                {"threadId": tid, "input": [{"type": "text", "text": "hello"}]},
            )
            completed = await rpc.wait_for_notification("turn/completed", after_index=before)
            assert completed["params"]["turn"]["status"] == "completed"
            assert len(captured_payloads) == 1
            first_payload = captured_payloads[0]
            first_base = first_payload["instructions"].split("__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__")[0].strip()
            assert first_base == "CUSTOM_MODEL_INSTRUCTIONS_FILE_BODY"
            assert "CONFIG_DEV_LAYER_SENTINEL" in json.dumps(first_payload)

            # Explicit thread baseInstructions overrides model_instructions_file.
            started_override = await rpc.rpc(
                4,
                "thread/start",
                {
                    "cwd": str(workspace),
                    "approvalPolicy": "never",
                    "sandbox": "danger-full-access",
                    "baseInstructions": "EXPLICIT_THREAD_BASE_OVERRIDE",
                },
            )
            tid2 = started_override["thread"]["id"]
            before2 = len(rpc.transport.all_messages)
            await rpc.rpc(
                5,
                "turn/start",
                {"threadId": tid2, "input": [{"type": "text", "text": "hello override"}]},
            )
            completed2 = await rpc.wait_for_notification("turn/completed", after_index=before2)
            assert completed2["params"]["turn"]["status"] == "completed"
            assert len(captured_payloads) == 2
            second_base = captured_payloads[1]["instructions"].split("__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__")[0].strip()
            assert second_base == "EXPLICIT_THREAD_BASE_OVERRIDE"

            # Pointing model_instructions_file to a nonexistent path fails thread/start loudly.
            bad_settings = json.loads(settings_file.read_text(encoding="utf-8"))
            bad_settings["model_instructions_file"] = "does_not_exist.md"
            settings_file.write_text(json.dumps(bad_settings), encoding="utf-8")
            bad_resp = await rpc.rpc_raw(
                6,
                "thread/start",
                {"cwd": str(workspace), "approvalPolicy": "never"},
            )
            assert "error" in bad_resp
            assert "model_instructions_file" in bad_resp["error"]["message"]
        finally:
            await rpc.close()
            await service.shutdown()

    try:
        asyncio.run(_run())
    finally:
        server.shutdown()
        server.server_close()


# ---------------------------------------------------------------------------
# Issue 2: H-APP-RESUME-EMPTY-INSTRUCTIONS
# ---------------------------------------------------------------------------


def test_thread_resume_empty_instructions_clears_policy_without_cwd_across_restart(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    base_file = workspace / "configured_base.md"
    base_file.write_text("CONFIGURED_DEFAULT_BASE_PROMPT", encoding="utf-8")
    settings_file.write_text(
        json.dumps({"model_instructions_file": "configured_base.md"}),
        encoding="utf-8",
    )

    captured_calls: list[list[dict[str, Any]]] = []
    repo_dir = tmp_path / "resume_empty_repo"

    async def _run() -> None:
        repo1 = ConversationRepository(repo_dir)
        service1 = AppServerService(
            repository=repo1,
            default_workspace=workspace,
            llm_factory=lambda _cfg: _PromptCapturingLLM(captured_calls),
        )
        rpc1 = _RpcHarness(service1)
        try:
            await rpc1.init()
            started = await rpc1.rpc(
                2,
                "thread/start",
                {
                    "cwd": str(workspace),
                    "approvalPolicy": "never",
                    "sandbox": "danger-full-access",
                    "baseInstructions": "THREAD_BASE_SENTINEL_V1",
                    "developerInstructions": "THREAD_DEV_SENTINEL_V1",
                },
            )
            tid = started["thread"]["id"]

            # Turn 1 carries both thread overrides.
            before1 = len(rpc1.transport.all_messages)
            await rpc1.rpc(
                3,
                "turn/start",
                {"threadId": tid, "input": [{"type": "text", "text": "turn 1"}]},
            )
            await rpc1.wait_for_notification("turn/completed", after_index=before1)
            assert len(captured_calls) == 1
            turn1_dump = json.dumps(captured_calls[0])
            assert "THREAD_BASE_SENTINEL_V1" in turn1_dump
            assert "THREAD_DEV_SENTINEL_V1" in turn1_dump

            # Resume WITHOUT cwd, clearing both baseInstructions and developerInstructions to "".
            await rpc1.rpc(
                4,
                "thread/resume",
                {
                    "threadId": tid,
                    "baseInstructions": "",
                    "developerInstructions": "",
                },
            )
            rec_after_clear = repo1.get_conversation(tid)
            assert rec_after_clear is not None
            stored_policy = (rec_after_clear.context_snapshot or {}).get("app_server_policy") or {}
            assert stored_policy.get("base_instructions") == ""
            assert stored_policy.get("developer_instructions") == ""

            # Turn 2 must NOT send stale THREAD_BASE_SENTINEL_V1 or THREAD_DEV_SENTINEL_V1.
            before2 = len(rpc1.transport.all_messages)
            await rpc1.rpc(
                5,
                "turn/start",
                {"threadId": tid, "input": [{"type": "text", "text": "turn 2"}]},
            )
            await rpc1.wait_for_notification("turn/completed", after_index=before2)
            assert len(captured_calls) == 2
            turn2_dump = json.dumps(captured_calls[1])
            assert "THREAD_BASE_SENTINEL_V1" not in turn2_dump
            assert "THREAD_DEV_SENTINEL_V1" not in turn2_dump
        finally:
            await rpc1.close()
            await service1.shutdown()

        # Cold restart: new repository + new AppServerService, resume without overrides, run Turn 3.
        repo2 = ConversationRepository(repo_dir)
        service2 = AppServerService(
            repository=repo2,
            default_workspace=workspace,
            llm_factory=lambda _cfg: _PromptCapturingLLM(captured_calls),
        )
        rpc2 = _RpcHarness(service2)
        try:
            await rpc2.init()
            await rpc2.rpc(2, "thread/resume", {"threadId": tid})
            before3 = len(rpc2.transport.all_messages)
            await rpc2.rpc(
                3,
                "turn/start",
                {"threadId": tid, "input": [{"type": "text", "text": "turn 3"}]},
            )
            await rpc2.wait_for_notification("turn/completed", after_index=before3)
            assert len(captured_calls) == 3
            turn3_dump = json.dumps(captured_calls[2])
            assert "THREAD_BASE_SENTINEL_V1" not in turn3_dump
            assert "THREAD_DEV_SENTINEL_V1" not in turn3_dump
        finally:
            await rpc2.close()
            await service2.shutdown()

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# Issues 3 & 4: H-APP-SHELL-TURN-OWNER + H-APP-SHELL-YIELD-PROJECTION
# ---------------------------------------------------------------------------


def test_background_shell_survives_turn_projects_single_item_isolates_threads_and_persists_cold(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repo_dir = tmp_path / "shell_lifecycle_repo"

    state: dict[str, Any] = {
        "phase": "turn1_launch",
        "command_id": None,
        "foreign_result": None,
        "turn2_result": None,
    }

    py = sys.executable
    interactive_cmd = (
        f'{py} -u -c "import sys; print(\'READY_PID=\' + str(__import__(\'os\').getpid()), flush=True); '
        f'line = sys.stdin.readline().strip(); print(\'ECHO:\' + line, flush=True); sys.exit(0)"'
    )

    def _script_handler(messages: list[dict[str, Any]]) -> dict[str, Any]:
        last_non_dev = next((m for m in reversed(messages) if m.get("role") != "developer"), None)
        last_role = last_non_dev.get("role") if last_non_dev else ""
        phase = state["phase"]
        if phase == "turn1_launch":
            if last_role == "tool":
                state["command_id"] = _extract_command_id(str(last_non_dev.get("content") or ""))
                state["phase"] = "turn1_done"
                return {"kind": "text", "text": "background started"}
            return {
                "kind": "tool_call",
                "id": "call_shell_1",
                "name": "run_command",
                "arguments": {
                    "command": interactive_cmd,
                    "cwd": str(workspace),
                    "yield_time_ms": 200,
                    "tty": False,
                },
            }
        if phase == "foreign_probe":
            if last_role == "tool":
                state["foreign_result"] = str(last_non_dev.get("content") or "")
                state["phase"] = "foreign_done"
                return {"kind": "text", "text": "foreign checked"}
            return {
                "kind": "tool_call",
                "id": "call_foreign_status",
                "name": "monitor",
                "arguments": {
                    "action": "status",
                    "command_id": state["command_id"],
                },
            }
        if phase == "turn2_stdin":
            if last_role == "tool":
                state["turn2_result"] = str(last_non_dev.get("content") or "")
                state["phase"] = "turn2_done"
                return {"kind": "text", "text": "stdin sent"}
            return {
                "kind": "tool_call",
                "id": "call_stdin_1",
                "name": "monitor",
                "arguments": {
                    "action": "write_stdin",
                    "command_id": state["command_id"],
                    "chars": "HELLO_TURN_2\n",
                    "yield_time_ms": 2000,
                },
            }
        return {"kind": "text", "text": "idle"}

    async def _run() -> None:
        repo = ConversationRepository(repo_dir)
        service = AppServerService(
            repository=repo,
            default_workspace=workspace,
            llm_factory=lambda _cfg: _ScriptedShellLLM(_script_handler),
        )
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            started_a = await rpc.rpc(
                2,
                "thread/start",
                {
                    "cwd": str(workspace),
                    "approvalPolicy": "never",
                    "sandbox": "danger-full-access",
                },
            )
            thread_a = started_a["thread"]["id"]
            started_b = await rpc.rpc(
                3,
                "thread/start",
                {
                    "cwd": str(workspace),
                    "approvalPolicy": "never",
                    "sandbox": "danger-full-access",
                },
            )
            thread_b = started_b["thread"]["id"]

            # Turn 1 on thread A: run_command yields while still running.
            before_t1 = len(rpc.transport.all_messages)
            await rpc.rpc(
                4,
                "turn/start",
                {"threadId": thread_a, "input": [{"type": "text", "text": "start worker"}]},
            )
            t1_done = await rpc.wait_for_notification("turn/completed", after_index=before_t1)
            assert t1_done["params"]["turn"]["status"] == "completed"
            command_id = state["command_id"]
            assert command_id

            # Verify live process survived Turn 1 completion and is listed in backgroundTerminals/list.
            bg_list = await rpc.rpc(5, "thread/backgroundTerminals/list", {"threadId": thread_a})
            terminals = bg_list["data"]
            assert len(terminals) == 1
            assert terminals[0]["processId"] == command_id
            assert terminals[0]["itemId"] == "call_shell_1"
            os_pid = terminals[0]["osPid"]
            assert isinstance(os_pid, int) and _pid_alive(os_pid)

            # Verify yield projection: NO item/completed yet for call_shell_1, and warm thread/read
            # exposes commandExecution with status="inProgress" and processId=command_id.
            t1_events = rpc.transport.all_messages[before_t1:]
            completed_shell_events = [
                m
                for m in t1_events
                if m.get("method") == "item/completed"
                and m.get("params", {}).get("item", {}).get("id") == "call_shell_1"
            ]
            assert completed_shell_events == []

            started_with_pid = [
                m["params"]["item"]
                for m in t1_events
                if m.get("method") == "item/started"
                and m.get("params", {}).get("item", {}).get("id") == "call_shell_1"
                and m.get("params", {}).get("item", {}).get("processId") == command_id
            ]
            assert len(started_with_pid) == 1
            assert started_with_pid[0]["type"] == "commandExecution"
            assert started_with_pid[0]["status"] == "inProgress"
            assert "exitCode" not in started_with_pid[0]

            read_running = await rpc.rpc(6, "thread/read", {"threadId": thread_a, "includeTurns": True})
            t1_items = read_running["thread"]["turns"][0]["items"]
            cmd_items_running = [i for i in t1_items if i.get("type") == "commandExecution"]
            assert len(cmd_items_running) == 1
            assert cmd_items_running[0]["id"] == "call_shell_1"
            assert cmd_items_running[0]["status"] == "inProgress"
            assert cmd_items_running[0]["processId"] == command_id
            assert "exitCode" not in cmd_items_running[0]

            # Cross-thread isolation: thread B cannot inspect thread A's command_id.
            state["phase"] = "foreign_probe"
            before_foreign = len(rpc.transport.all_messages)
            await rpc.rpc(
                7,
                "turn/start",
                {"threadId": thread_b, "input": [{"type": "text", "text": "inspect foreign"}]},
            )
            await rpc.wait_for_notification("turn/completed", after_index=before_foreign)
            assert "not found" in (state["foreign_result"] or "").lower()
            assert _pid_alive(os_pid), "Foreign thread probe must never kill thread A's process"

            # Turn 2 on thread A: write_stdin to the SAME command_id -> merges into call_shell_1
            # with terminalInteraction + outputDelta + item/completed (NO dynamicToolCall).
            state["phase"] = "turn2_stdin"
            before_t2 = len(rpc.transport.all_messages)
            await rpc.rpc(
                8,
                "turn/start",
                {"threadId": thread_a, "input": [{"type": "text", "text": "send input"}]},
            )
            await rpc.wait_for_notification("turn/completed", after_index=before_t2)
            # Wait briefly for async completion callback if not already settled.
            completed_item_msg = await rpc.wait_for_notification(
                "item/completed",
                after_index=before_t2,
                predicate=lambda m: m.get("params", {}).get("item", {}).get("id") == "call_shell_1",
            )
            completed_item = completed_item_msg["params"]["item"]
            assert completed_item["type"] == "commandExecution"
            assert completed_item["status"] == "completed"
            assert completed_item["exitCode"] == 0
            assert completed_item["processId"] == command_id
            assert "ECHO:HELLO_TURN_2" in completed_item["aggregatedOutput"]

            t2_events = rpc.transport.all_messages[before_t2:]
            interactions = [
                m["params"]
                for m in t2_events
                if m.get("method") == "item/commandExecution/terminalInteraction"
            ]
            assert len(interactions) == 1
            assert interactions[0]["itemId"] == "call_shell_1"
            assert interactions[0]["processId"] == command_id
            assert interactions[0]["stdin"] == "HELLO_TURN_2\n"

            stray_dynamic = [
                m
                for m in t2_events
                if m.get("method") in {"item/started", "item/completed"}
                and m.get("params", {}).get("item", {}).get("type") == "dynamicToolCall"
            ]
            assert stray_dynamic == []

            # Warm thread/read matches terminal state.
            warm_read = await rpc.rpc(9, "thread/read", {"threadId": thread_a, "includeTurns": True})
            warm_cmd_items = [
                i
                for turn in warm_read["thread"]["turns"]
                for i in turn["items"]
                if i.get("type") == "commandExecution"
            ]
            assert len(warm_cmd_items) == 1
            assert warm_cmd_items[0]["id"] == "call_shell_1"
            assert warm_cmd_items[0]["status"] == "completed"
            assert warm_cmd_items[0]["exitCode"] == 0
            assert warm_cmd_items[0]["processId"] == command_id
            assert "ECHO:HELLO_TURN_2" in warm_cmd_items[0]["aggregatedOutput"]
            warm_dynamic = [
                i
                for turn in warm_read["thread"]["turns"]
                for i in turn["items"]
                if i.get("type") == "dynamicToolCall"
            ]
            assert warm_dynamic == []
        finally:
            await rpc.close()
            await service.shutdown()

        # Cold restart: fresh AppServerService returns the identical terminal commandExecution.
        repo_cold = ConversationRepository(repo_dir)
        service_cold = AppServerService(repository=repo_cold, default_workspace=workspace)
        rpc_cold = _RpcHarness(service_cold)
        try:
            await rpc_cold.init()
            cold_read = await rpc_cold.rpc(2, "thread/read", {"threadId": thread_a, "includeTurns": True})
            cold_cmd_items = [
                i
                for turn in cold_read["thread"]["turns"]
                for i in turn["items"]
                if i.get("type") == "commandExecution"
            ]
            assert len(cold_cmd_items) == 1
            assert cold_cmd_items[0] == warm_cmd_items[0]
        finally:
            await rpc_cold.close()
            await service_cold.shutdown()

    asyncio.run(_run())


def test_background_shell_nonzero_exit_cancel_archive_cleanup_and_cold_orphan_reconciliation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repo_dir = tmp_path / "shell_failures_repo"
    py = sys.executable

    mode: dict[str, Any] = {"step": "launch_fail", "cmd_id": None}

    def _script_handler(messages: list[dict[str, Any]]) -> dict[str, Any]:
        last_non_dev = next((m for m in reversed(messages) if m.get("role") != "developer"), None)
        last_role = last_non_dev.get("role") if last_non_dev else ""
        step = mode["step"]
        if step == "launch_fail":
            if last_role == "tool":
                mode["cmd_id"] = _extract_command_id(str(last_non_dev.get("content") or ""))
                mode["step"] = "done"
                return {"kind": "text", "text": "launched failing worker"}
            return {
                "kind": "tool_call",
                "id": "call_fail_1",
                "name": "run_command",
                "arguments": {
                    "command": f'{py} -u -c "import time, sys; print(\'START_FAIL\', flush=True); time.sleep(0.45); print(\'EXIT_7\', flush=True); sys.exit(7)"',
                    "cwd": str(workspace),
                    "yield_time_ms": 120,
                    "tty": False,
                },
            }
        if step == "launch_archive":
            if last_role == "tool":
                mode["cmd_id"] = _extract_command_id(str(last_non_dev.get("content") or ""))
                mode["step"] = "done"
                return {"kind": "text", "text": "launched long sleeper"}
            return {
                "kind": "tool_call",
                "id": "call_sleep_1",
                "name": "run_command",
                "arguments": {
                    "command": f'{py} -u -c "import time; print(\'SLEEPING\', flush=True); time.sleep(60)"',
                    "cwd": str(workspace),
                    "yield_time_ms": 120,
                    "tty": False,
                },
            }
        return {"kind": "text", "text": "ok"}

    async def _run() -> None:
        repo = ConversationRepository(repo_dir)
        service = AppServerService(
            repository=repo,
            default_workspace=workspace,
            llm_factory=lambda _cfg: _ScriptedShellLLM(_script_handler),
        )
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            # 1. Yielded process that exits with non-zero exit code 7 -> status == "failed", exitCode == 7.
            t_fail = (
                await rpc.rpc(
                    2,
                    "thread/start",
                    {
                        "cwd": str(workspace),
                        "approvalPolicy": "never",
                        "sandbox": "danger-full-access",
                    },
                )
            )["thread"]["id"]
            before = len(rpc.transport.all_messages)
            await rpc.rpc(
                3,
                "turn/start",
                {"threadId": t_fail, "input": [{"type": "text", "text": "run failing"}]},
            )
            await rpc.wait_for_notification("turn/completed", after_index=before)
            completed_fail = await rpc.wait_for_notification(
                "item/completed",
                after_index=before,
                predicate=lambda m: m.get("params", {}).get("item", {}).get("id") == "call_fail_1",
            )
            fail_item = completed_fail["params"]["item"]
            assert fail_item["type"] == "commandExecution"
            assert fail_item["status"] == "failed"
            assert fail_item["exitCode"] == 7
            assert "EXIT_7" in fail_item["aggregatedOutput"]

            # 2. Thread archive kills live background process owned by that thread.
            mode["step"] = "launch_archive"
            t_arch = (
                await rpc.rpc(
                    4,
                    "thread/start",
                    {
                        "cwd": str(workspace),
                        "approvalPolicy": "never",
                        "sandbox": "danger-full-access",
                    },
                )
            )["thread"]["id"]
            before_arch = len(rpc.transport.all_messages)
            await rpc.rpc(
                5,
                "turn/start",
                {"threadId": t_arch, "input": [{"type": "text", "text": "run sleeper"}]},
            )
            await rpc.wait_for_notification("turn/completed", after_index=before_arch)
            bg_list = await rpc.rpc(6, "thread/backgroundTerminals/list", {"threadId": t_arch})
            assert len(bg_list["data"]) == 1
            sleeper_pid = bg_list["data"][0]["osPid"]
            assert isinstance(sleeper_pid, int) and _pid_alive(sleeper_pid)

            await rpc.rpc(7, "thread/archive", {"threadId": t_arch})
            deadline = time.monotonic() + 3.0
            while _pid_alive(sleeper_pid) and time.monotonic() < deadline:
                await asyncio.sleep(0.05)
            assert not _pid_alive(sleeper_pid), "thread/archive must terminate owned background shell process"
        finally:
            await rpc.close()
            await service.shutdown()

        # 3. Cold restart reconciliation: a stale persisted inProgress tool_call with a dead/unowned
        # processId is reconciled to terminal "failed" on thread/read(includeTurns=True).
        repo2 = ConversationRepository(repo_dir)
        stale_rec = repo2.create_conversation(
            title="Stale BG",
            workspace_root=str(workspace),
            execution_cwd=str(workspace),
        )
        repo2.upsert_transcript_message(
            stale_rec.id,
            {
                "id": "usr_stale",
                "role": "user",
                "content": "start",
                "turn_id": "turn_stale",
                "timestamp": int(time.time() * 1000),
            },
        )
        repo2.upsert_transcript_message(
            stale_rec.id,
            {
                "id": "asst_stale",
                "role": "assistant",
                "content": "started",
                "turn_id": "turn_stale",
                "timestamp": int(time.time() * 1000),
                "tool_calls": [
                    {
                        "id": "call_orphan_1",
                        "name": "run_command",
                        "args": {"command": "sleep 60", "cwd": str(workspace)},
                        "status": "inProgress",
                        "processId": "cmd_dead_orphan",
                        "summary": "partial",
                        "isError": False,
                    }
                ],
            },
        )
        service2 = AppServerService(repository=repo2, default_workspace=workspace)
        rpc2 = _RpcHarness(service2)
        try:
            await rpc2.init()
            read_stale = await rpc2.rpc(
                2,
                "thread/read",
                {"threadId": stale_rec.id, "includeTurns": True},
            )
            stale_items = [
                i
                for turn in read_stale["thread"]["turns"]
                for i in turn["items"]
                if i.get("type") == "commandExecution"
            ]
            assert len(stale_items) == 1
            assert stale_items[0]["id"] == "call_orphan_1"
            assert stale_items[0]["status"] == "failed"
            assert stale_items[0]["processId"] == "cmd_dead_orphan"
        finally:
            await rpc2.close()
            await service2.shutdown()

    asyncio.run(_run())
