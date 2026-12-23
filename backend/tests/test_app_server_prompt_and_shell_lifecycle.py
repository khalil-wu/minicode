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
        await self.rpc(1, "initialize", {"clientInfo": {"name": "test", "version": "1.0"}, "capabilities": {"experimentalApi": True}})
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
    from backend import config_layers as config_layers_mod

    original_toml_loader = config_layers_mod._load_toml_object
    fixture_root = tmp_path.resolve()
    packaged_root = Path(config_layers_mod.__file__).resolve().parent

    def _fixture_toml(path: Path, *, required: bool) -> dict[str, Any]:
        resolved = Path(path).expanduser().resolve()
        if not resolved.is_relative_to(fixture_root) and not resolved.is_relative_to(packaged_root):
            return {}
        return original_toml_loader(path, required=required)

    monkeypatch.setattr(config_layers_mod, "_load_toml_object", _fixture_toml)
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


def _extract_session_id(text: str) -> int:
    match = re.search(r"Process running with session ID (\d+)", text)
    assert match, f"Could not extract session_id from tool output: {text!r}"
    return int(match.group(1))


def _owned_background_command(service: AppServerService, thread_id: str, session_id: int | str) -> Any:
    command_id = service.resolve_command_execution_id(thread_id, session_id)
    assert command_id is not None
    command = service._background_manager.get_status(command_id, conversation_id=thread_id)
    assert command is not None
    return command


def _select_direct_canonical_tools(monkeypatch: pytest.MonkeyPatch) -> None:
    from dataclasses import replace
    from backend.app_server import service as svc_mod

    original = backend_config.load_config

    def _direct(*args: Any, **kwargs: Any) -> Any:
        cfg = original(*args, **kwargs)
        return replace(cfg, agent=replace(cfg.agent, code_mode_only=False))

    monkeypatch.setattr(backend_config, "load_config", _direct)
    monkeypatch.setattr(svc_mod, "load_config", _direct)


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
            assert "instructions" not in first_payload
            base_item = first_payload["input"][0]
            assert base_item["type"] == "message" and base_item["role"] == "developer"
            assert base_item["id"].startswith("msg_")
            first_base = base_item["content"][0]["text"].split("__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__")[0].strip()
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
            assert "instructions" not in captured_payloads[1]
            second_item = captured_payloads[1]["input"][0]
            assert second_item["role"] == "developer" and second_item["id"] != base_item["id"]
            second_base = second_item["content"][0]["text"].split("__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__")[0].strip()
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


@pytest.mark.parametrize("warm_value,cold_value,configured", [
    ("", None, True),
    ("", None, False),
    ("", "", True),
    ("IGNORED_WARM_OVERRIDE", "COLD_REPLACEMENT", True),
])
def test_thread_resume_preserves_live_instructions_and_applies_cold_policy_without_cwd(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    warm_value: str,
    cold_value: str | None,
    configured: bool,
) -> None:
    """Codex 37103d7f thread_processor.rs:242-250,4757-4812 and session/mod.rs:912-916.

    An active subscriber keeps the running session. On cold resume the base
    comes from explicit override, config or saved history, in that order.
    Developer instructions already admitted into history survive both paths.
    """
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    base_file = workspace / "configured_base.md"
    base_file.write_text("CONFIGURED_DEFAULT_BASE_PROMPT", encoding="utf-8")
    settings_file.write_text(
        json.dumps({"model_instructions_file": "configured_base.md"} if configured else {}),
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

            # A subscriber rejoining a loaded thread cannot replace its prompt.
            await rpc1.rpc(
                4,
                "thread/resume",
                {
                    "threadId": tid,
                    "baseInstructions": warm_value,
                    "developerInstructions": warm_value,
                },
            )
            warm_policy = repo1.get_conversation(tid).context_snapshot["app_server_policy"]
            assert warm_policy["base_instructions"] == "THREAD_BASE_SENTINEL_V1"
            assert warm_policy["developer_instructions"] == "THREAD_DEV_SENTINEL_V1"

            before2 = len(rpc1.transport.all_messages)
            await rpc1.rpc(
                5,
                "turn/start",
                {"threadId": tid, "input": [{"type": "text", "text": "turn 2"}]},
            )
            await rpc1.wait_for_notification("turn/completed", after_index=before2)
            assert len(captured_calls) == 2
            turn2_dump = json.dumps(captured_calls[1])
            assert turn2_dump.count("THREAD_BASE_SENTINEL_V1") == 1
            assert turn2_dump.count("THREAD_DEV_SENTINEL_V1") == 1
            assert "IGNORED_WARM_OVERRIDE" not in turn2_dump
        finally:
            await rpc1.close()
            await service1.shutdown()

        # Cold resume accepts an explicit empty string, including without cwd.
        repo2 = ConversationRepository(repo_dir)
        service2 = AppServerService(
            repository=repo2,
            default_workspace=workspace,
            llm_factory=lambda _cfg: _PromptCapturingLLM(captured_calls),
        )
        rpc2 = _RpcHarness(service2)
        try:
            await rpc2.init()
            overrides = {} if cold_value is None else {
                "baseInstructions": cold_value, "developerInstructions": cold_value,
            }
            await rpc2.rpc(2, "thread/resume", {"threadId": tid, **overrides})
            if cold_value is not None:
                stored_policy = repo2.get_conversation(tid).context_snapshot["app_server_policy"]
                assert stored_policy.get("base_instructions") == cold_value
                assert stored_policy.get("developer_instructions") == cold_value
            before3 = len(rpc2.transport.all_messages)
            await rpc2.rpc(
                3,
                "turn/start",
                {"threadId": tid, "input": [{"type": "text", "text": "turn 3"}]},
            )
            await rpc2.wait_for_notification("turn/completed", after_index=before3)
            assert len(captured_calls) == 3
            turn3_dump = json.dumps(captured_calls[2])
            assert turn3_dump.count("THREAD_BASE_SENTINEL_V1") == int(cold_value is None and not configured)
            assert turn3_dump.count("CONFIGURED_DEFAULT_BASE_PROMPT") == int(cold_value is None and configured)
            assert turn3_dump.count("COLD_REPLACEMENT") == int(bool(cold_value))
            assert turn3_dump.count("THREAD_DEV_SENTINEL_V1") == 1
            assert "IGNORED_WARM_OVERRIDE" not in turn3_dump
        finally:
            await rpc2.close()
            await service2.shutdown()

    asyncio.run(_run())


def test_canonical_background_poll_terminate_and_clean_keep_scoped_command_items(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import shlex

    _isolate_settings_env(monkeypatch, tmp_path)
    _select_direct_canonical_tools(monkeypatch)
    workspace = tmp_path / "canonical_shell_workspace"
    workspace.mkdir()
    state: dict[str, Any] = {"phase": "idle", "session_id": None, "command": "", "call_id": ""}

    def _script_handler(messages: list[dict[str, Any]]) -> dict[str, Any]:
        last = next((m for m in reversed(messages) if m.get("role") != "developer"), {})
        if last.get("role") == "tool":
            state["output"] = str(last.get("content") or "")
            if state["phase"] == "launch":
                state["session_id"] = _extract_session_id(state["output"])
            state["phase"] = "idle"
            return {"kind": "text", "text": "finished"}
        if state["phase"] == "launch":
            return {
                "kind": "tool_call",
                "id": state["call_id"],
                "name": "exec_command",
                "arguments": {"cmd": state["command"], "workdir": str(workspace), "yield_time_ms": 250, "login": False},
            }
        if state["phase"] == "poll":
            return {
                "kind": "tool_call",
                "id": state["call_id"],
                "name": "write_stdin",
                "arguments": {"session_id": state["session_id"], "chars": "", "yield_time_ms": 5000},
            }
        return {"kind": "text", "text": "finished"}

    async def _run() -> None:
        service = AppServerService(
            repository=ConversationRepository(tmp_path / "canonical_shell_repo"),
            default_workspace=workspace,
            llm_factory=lambda _cfg: _ScriptedShellLLM(_script_handler),
        )
        rpc = _RpcHarness(service)
        request_id = 1

        async def _request(method: str, params: dict[str, Any]) -> dict[str, Any]:
            nonlocal request_id
            request_id += 1
            return await rpc.rpc(request_id, method, params)

        async def _start_thread() -> str:
            return (await _request("thread/start", {"cwd": str(workspace), "approvalPolicy": "never", "sandbox": "danger-full-access"}))["thread"]["id"]

        async def _turn(tid: str, phase: str, call_id: str) -> tuple[dict[str, Any], int]:
            state["phase"] = phase
            state["call_id"] = call_id
            before = len(rpc.transport.all_messages)
            started = await _request("turn/start", {"threadId": tid, "input": [{"type": "text", "text": phase}]})
            completed = await rpc.wait_for_notification("turn/completed", after_index=before)
            assert completed["params"]["turn"]["status"] == "completed"
            return started["turn"], before

        async def _launch(tid: str, call_id: str, seconds: float) -> tuple[int, int, str]:
            state["command"] = shlex.join([sys.executable, "-u", "-c", f"import time; print('START', flush=True); time.sleep({seconds}); print('END', flush=True)"])
            turn, _ = await _turn(tid, "launch", call_id)
            sid = state["session_id"]
            listed = (await _request("thread/backgroundTerminals/list", {"threadId": tid}))["data"]
            owned = next(entry for entry in listed if entry["itemId"] == call_id)
            assert owned["processId"] == str(sid)
            assert owned["command"] == state["command"]
            assert {key: owned[key] for key in ("osPid", "cpuPercent", "rssKb")} == {"osPid": None, "cpuPercent": None, "rssKb": None}
            command = _owned_background_command(service, tid, sid)
            assert _pid_alive(command.pid)
            return sid, command.pid, turn["id"]

        async def _wait_dead(pid: int) -> None:
            deadline = time.monotonic() + 3
            while _pid_alive(pid) and time.monotonic() < deadline:
                await asyncio.sleep(0.02)
            assert not _pid_alive(pid)

        try:
            await rpc.init()
            thread_a, thread_b = await _start_thread(), await _start_thread()
            sid_a, pid_a, turn_a = await _launch(thread_a, "call_poll_live", 60)
            sid_b, pid_b, _ = await _launch(thread_b, "call_foreign_live", 60)
            assert sid_a != sid_b
            state["session_id"] = sid_a
            poll_turn, poll_before = await _turn(thread_a, "poll", "call_poll_empty")
            interactions = [m["params"] for m in rpc.transport.all_messages[poll_before:] if m.get("method") == "item/commandExecution/terminalInteraction"]
            assert interactions == [{"threadId": thread_a, "turnId": poll_turn["id"], "itemId": "call_poll_live", "processId": str(sid_a), "stdin": ""}]
            read_live = await _request("thread/read", {"threadId": thread_a, "includeTurns": True})
            live_items = [i for t in read_live["thread"]["turns"] for i in t["items"] if i.get("type") == "commandExecution"]
            assert len(live_items) == 1
            assert live_items[0]["id"] == "call_poll_live"
            assert live_items[0]["status"] == "inProgress"
            assert live_items[0]["exitCode"] is None

            denied = await _request("thread/backgroundTerminals/terminate", {"threadId": thread_b, "processId": str(sid_a)})
            assert denied == {"terminated": False}
            assert _pid_alive(pid_a) and _pid_alive(pid_b)
            terminated = await _request("thread/backgroundTerminals/terminate", {"threadId": thread_a, "processId": str(sid_a)})
            assert terminated == {"terminated": True}
            await _wait_dead(pid_a)
            completed = await rpc.wait_for_notification("item/completed", predicate=lambda m: m.get("params", {}).get("item", {}).get("id") == "call_poll_live")
            assert completed["params"]["turnId"] == turn_a
            assert completed["params"]["contentTokenCount"] is None
            assert completed["params"]["item"]["processId"] == str(sid_a)
            assert completed["params"]["item"]["status"] == "failed"
            assert completed["params"]["item"]["source"] == "unifiedExecStartup"
            assert service.resolve_command_execution_id(thread_a, sid_a) is None
            assert await _request("thread/backgroundTerminals/terminate", {"threadId": thread_a, "processId": str(sid_a)}) == {"terminated": False}
            state["session_id"] = sid_a
            _, rejected_poll_before = await _turn(thread_a, "poll", "call_poll_terminated")
            assert state["output"] == "write_stdin failed: Unknown process id 1000"
            assert not any(m.get("method") == "item/commandExecution/terminalInteraction" for m in rpc.transport.all_messages[rejected_poll_before:])
            assert (await _request("thread/backgroundTerminals/list", {"threadId": thread_a}))["data"] == []
            assert len((await _request("thread/backgroundTerminals/list", {"threadId": thread_b}))["data"]) == 1
            settled_sid, _, settled_turn = await _launch(thread_b, "call_clean_settled", 0.8)
            await rpc.wait_for_notification("item/completed", predicate=lambda m: m.get("params", {}).get("item", {}).get("id") == "call_clean_settled")
            assert _owned_background_command(service, thread_b, settled_sid).status == "completed"
            assert await _request("thread/backgroundTerminals/clean", {"threadId": thread_b}) == {}
            assert service.resolve_command_execution_id(thread_b, sid_b) is None
            assert service.resolve_command_execution_id(thread_b, settled_sid) is None
            await _wait_dead(pid_b)
            assert (await _request("thread/backgroundTerminals/list", {"threadId": thread_b}))["data"] == []

            state["command"] = shlex.join([sys.executable, "-u", "-c", "import time; print('NATURAL_START', flush=True); time.sleep(0.65); print('NATURAL_END', flush=True)"])
            natural_turn, natural_before = await _turn(thread_a, "launch", "call_poll_finished")
            sid_finished = state["session_id"]
            finished = await rpc.wait_for_notification("item/completed", after_index=natural_before, predicate=lambda m: m.get("params", {}).get("item", {}).get("id") == "call_poll_finished")
            assert finished["params"]["turnId"] == natural_turn["id"]
            assert finished["params"]["item"]["exitCode"] == 0
            state["session_id"] = sid_finished
            _, finished_poll_before = await _turn(thread_a, "poll", "call_poll_finished_empty")
            assert not any(m.get("method") == "item/commandExecution/terminalInteraction" for m in rpc.transport.all_messages[finished_poll_before:])
            state["command"] = shlex.join([sys.executable, "-u", "-c", "import time; print('POLL_START', flush=True); time.sleep(0.8); print('POLL_END', flush=True)"])
            during_turn, during_before = await _turn(thread_a, "launch", "call_poll_finishes_during_wait")
            _, during_poll_before = await _turn(thread_a, "poll", "call_empty_poll_finishes")
            assert not any(m.get("method") == "item/commandExecution/terminalInteraction" for m in rpc.transport.all_messages[during_poll_before:])
            during_completion = await rpc.wait_for_notification("item/completed", after_index=during_before, predicate=lambda m: m.get("params", {}).get("item", {}).get("id") == "call_poll_finishes_during_wait")
            assert during_completion["params"]["turnId"] == during_turn["id"]
            assert during_completion["params"]["item"]["exitCode"] == 0
            assert "POLL_END" in during_completion["params"]["item"]["aggregatedOutput"]
            after_poll = await _request("thread/read", {"threadId": thread_a, "includeTurns": True})
            final_items = [i for t in after_poll["thread"]["turns"] for i in t["items"] if i.get("type") == "commandExecution"]
            assert [i["id"] for i in final_items] == ["call_poll_live", "call_poll_finished", "call_poll_finishes_during_wait"]
        finally:
            await rpc.close()
            await service.shutdown()

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# Issues 3 & 4: H-APP-SHELL-TURN-OWNER + H-APP-SHELL-YIELD-PROJECTION
# ---------------------------------------------------------------------------


def test_background_shell_survives_turn_projects_single_item_isolates_threads_and_persists_cold(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _isolate_settings_env(monkeypatch, tmp_path)
    _select_direct_canonical_tools(monkeypatch)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repo_dir = tmp_path / "shell_lifecycle_repo"

    state: dict[str, Any] = {
        "phase": "turn1_launch",
        "session_id": None,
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
                state["session_id"] = _extract_session_id(str(last_non_dev.get("content") or ""))
                state["phase"] = "turn1_done"
                return {"kind": "text", "text": "background started"}
            return {
                "kind": "tool_call",
                "id": "call_shell_1",
                "name": "exec_command",
                "arguments": {
                    "cmd": interactive_cmd,
                    "workdir": str(workspace),
                    "yield_time_ms": 250,
                    "tty": True,
                    "login": False,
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
                "name": "write_stdin",
                "arguments": {
                    "session_id": state["session_id"],
                    "chars": "",
                    "yield_time_ms": 5000,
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
                "name": "write_stdin",
                "arguments": {
                    "session_id": state["session_id"],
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

            # Turn 1 on thread A: exec_command yields while still running.
            before_t1 = len(rpc.transport.all_messages)
            await rpc.rpc(
                4,
                "turn/start",
                {"threadId": thread_a, "input": [{"type": "text", "text": "start worker"}]},
            )
            t1_done = await rpc.wait_for_notification("turn/completed", after_index=before_t1)
            assert t1_done["params"]["turn"]["status"] == "completed"
            session_id = state["session_id"]
            assert session_id

            # Verify live process survived Turn 1 completion and is listed in backgroundTerminals/list.
            bg_list = await rpc.rpc(5, "thread/backgroundTerminals/list", {"threadId": thread_a})
            terminals = bg_list["data"]
            assert len(terminals) == 1
            assert terminals[0]["processId"] == str(session_id)
            assert terminals[0]["itemId"] == "call_shell_1"
            assert {key: terminals[0][key] for key in ("osPid", "cpuPercent", "rssKb")} == {"osPid": None, "cpuPercent": None, "rssKb": None}
            os_pid = _owned_background_command(service, thread_a, session_id).pid
            assert isinstance(os_pid, int) and _pid_alive(os_pid)

            # Verify yield projection: NO item/completed yet for call_shell_1, and warm thread/read
            # exposes commandExecution with status="inProgress" and processId=session_id.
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
                and m.get("params", {}).get("item", {}).get("processId") == str(session_id)
            ]
            assert len(started_with_pid) == 1
            assert started_with_pid[0]["type"] == "commandExecution"
            assert started_with_pid[0]["status"] == "inProgress"
            assert started_with_pid[0]["exitCode"] is None
            assert started_with_pid[0]["command"] == interactive_cmd
            assert started_with_pid[0]["source"] == "unifiedExecStartup"

            read_running = await rpc.rpc(6, "thread/read", {"threadId": thread_a, "includeTurns": True})
            t1_items = read_running["thread"]["turns"][0]["items"]
            cmd_items_running = [i for i in t1_items if i.get("type") == "commandExecution"]
            assert len(cmd_items_running) == 1
            assert cmd_items_running[0]["id"] == "call_shell_1"
            assert cmd_items_running[0]["status"] == "inProgress"
            assert cmd_items_running[0]["processId"] == str(session_id)
            assert cmd_items_running[0]["exitCode"] is None
            assert cmd_items_running[0]["command"] == interactive_cmd

            # Cross-thread isolation: thread B cannot inspect thread A's session_id.
            state["phase"] = "foreign_probe"
            before_foreign = len(rpc.transport.all_messages)
            await rpc.rpc(
                7,
                "turn/start",
                {"threadId": thread_b, "input": [{"type": "text", "text": "inspect foreign"}]},
            )
            await rpc.wait_for_notification("turn/completed", after_index=before_foreign)
            assert state["foreign_result"] == "write_stdin failed: Unknown process id 1000"
            assert _pid_alive(os_pid), "Foreign thread probe must never kill thread A's process"
            foreign_read = await rpc.rpc(70, "thread/read", {"threadId": thread_b, "includeTurns": True})
            assert not any(i.get("type") == "commandExecution" for t in foreign_read["thread"]["turns"] for i in t["items"])

            # Turn 2 on thread A: write_stdin to the SAME session_id -> merges into call_shell_1
            # with terminalInteraction + outputDelta + item/completed (NO dynamicToolCall).
            state["phase"] = "turn2_stdin"
            before_t2 = len(rpc.transport.all_messages)
            t2_started = await rpc.rpc(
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
            assert completed_item["processId"] == str(session_id)
            assert completed_item["command"] == interactive_cmd
            assert completed_item["source"] == "unifiedExecStartup"
            assert completed_item["commandActions"] == cmd_items_running[0]["commandActions"]
            assert completed_item_msg["params"]["turnId"] == t1_done["params"]["turn"]["id"]
            assert "ECHO:HELLO_TURN_2" in completed_item["aggregatedOutput"]

            t2_events = rpc.transport.all_messages[before_t2:]
            interactions = [
                m["params"]
                for m in t2_events
                if m.get("method") == "item/commandExecution/terminalInteraction"
            ]
            assert len(interactions) == 1
            assert interactions[0]["itemId"] == "call_shell_1"
            assert interactions[0]["processId"] == str(session_id)
            assert interactions[0]["turnId"] == t2_started["turn"]["id"]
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
            assert warm_cmd_items[0]["processId"] == str(session_id)
            assert warm_cmd_items[0]["source"] == "unifiedExecStartup"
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
    _select_direct_canonical_tools(monkeypatch)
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
                mode["cmd_id"] = _extract_session_id(str(last_non_dev.get("content") or ""))
                mode["step"] = "done"
                return {"kind": "text", "text": "launched failing worker"}
            return {
                "kind": "tool_call",
                "id": "call_fail_1",
                "name": "exec_command",
                "arguments": {
                    "cmd": f'{py} -u -c "import time, sys; print(\'START_FAIL\', flush=True); time.sleep(0.65); print(\'EXIT_7\', flush=True); sys.exit(7)"',
                    "workdir": str(workspace),
                    "yield_time_ms": 250,
                    "tty": False,
                    "login": False,
                },
            }
        if step == "launch_archive":
            if last_role == "tool":
                mode["cmd_id"] = _extract_session_id(str(last_non_dev.get("content") or ""))
                mode["step"] = "done"
                return {"kind": "text", "text": "launched long sleeper"}
            return {
                "kind": "tool_call",
                "id": "call_sleep_1",
                "name": "exec_command",
                "arguments": {
                    "cmd": f'{py} -u -c "import time; print(\'SLEEPING\', flush=True); time.sleep(60)"',
                    "workdir": str(workspace),
                    "yield_time_ms": 250,
                    "tty": False,
                    "login": False,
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
            assert bg_list["data"][0]["osPid"] is None
            sleeper_pid = _owned_background_command(service, t_arch, bg_list["data"][0]["processId"]).pid
            assert isinstance(sleeper_pid, int) and _pid_alive(sleeper_pid)

            await rpc.rpc(7, "thread/archive", {"threadId": t_arch})
            deadline = time.monotonic() + 3.0
            while _pid_alive(sleeper_pid) and time.monotonic() < deadline:
                await asyncio.sleep(0.05)
            assert not _pid_alive(sleeper_pid), "thread/archive must terminate owned background shell process"
        finally:
            await rpc.close()
            await service.shutdown()

        # 3. A fresh manager has no live owner; history without an exit event remains inProgress.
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
                        "name": "exec_command",
                        "args": {"cmd": "sleep 60", "workdir": str(workspace)},
                        "status": "inProgress",
                        "processId": "12345",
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
            assert stale_items[0]["status"] == "inProgress"
            assert stale_items[0]["exitCode"] is None
            assert stale_items[0]["command"] == "sleep 60"
            stale_background = await rpc2.rpc(3, "thread/backgroundTerminals/list", {"threadId": stale_rec.id})
            assert stale_background["data"] == []
            assert stale_items[0]["processId"] == "12345"
        finally:
            await rpc2.close()
            await service2.shutdown()

    asyncio.run(_run())


@pytest.mark.parametrize("unified_enabled", [True, False])
def test_native_exec_source_follows_issuing_policy_and_survives_cold_history(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, unified_enabled: bool) -> None:
    import shlex
    from backend.app_server.turn_bridge import build_v2_tool_item

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    settings.write_text("{}")
    requirements = tmp_path / "source_requirements.toml"
    requirements.write_text("[features]\nunified_exec = " + str(unified_enabled).lower() + "\n")
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(requirements))
    _select_direct_canonical_tools(monkeypatch)
    workspace = tmp_path / "source_workspace"
    workspace.mkdir()
    repo_dir = tmp_path / "source_repo"
    output: list[str] = []

    def handler(messages):
        last = next((message for message in reversed(messages) if message.get("role") != "developer"), {})
        if last.get("role") == "tool":
            output.append(str(last.get("content") or ""))
            return {"kind": "text", "text": "finished"}
        return {"kind": "tool_call", "id": "call_source", "name": "exec_command", "arguments": {"cmd": shlex.join([sys.executable, "-c", "print('SOURCE_OK')"]), "workdir": str(workspace), "login": False}}

    async def run():
        service = AppServerService(repository=ConversationRepository(repo_dir), default_workspace=workspace, llm_factory=lambda _cfg: _ScriptedShellLLM(handler))
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            tid = (await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never", "sandbox": "danger-full-access"}))["thread"]["id"]
            started = await rpc.rpc(3, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": "run"}]})
            await rpc.wait_for_notification("turn/completed")
            expected = "unifiedExecStartup" if unified_enabled else "agent"
            events = [message["params"]["item"] for message in rpc.transport.all_messages if message.get("method") in {"item/started", "item/completed"} and message.get("params", {}).get("item", {}).get("id") == "call_source"]
            assert events and all(item["source"] == expected for item in events)
            completed = await rpc.wait_for_notification("item/completed", predicate=lambda message: message.get("params", {}).get("item", {}).get("id") == "call_source")
            assert completed["params"]["item"]["exitCode"] == 0
            assert "SOURCE_OK" in completed["params"]["item"]["aggregatedOutput"]
            assert output and "not found" not in output[0].lower()
            warm = await rpc.rpc(4, "thread/read", {"threadId": tid, "includeTurns": True})
            item = next(item for turn in warm["thread"]["turns"] for item in turn["items"] if item["id"] == "call_source")
            assert item["source"] == expected
            assert completed["params"]["turnId"] == started["turn"]["id"]
        finally:
            await rpc.close()
            await service.shutdown()
        cold = AppServerService(repository=ConversationRepository(repo_dir), default_workspace=workspace)
        cold_rpc = _RpcHarness(cold)
        try:
            await cold_rpc.init()
            read = await cold_rpc.rpc(2, "thread/read", {"threadId": tid, "includeTurns": True})
            item = next(item for turn in read["thread"]["turns"] for item in turn["items"] if item["id"] == "call_source")
            assert item["source"] == expected
        finally:
            await cold_rpc.close()
            await cold.shutdown()

    asyncio.run(run())
    assert build_v2_tool_item("explicit", "exec_command", {"cmd": "true"}, process_id="1000", command_source="userShell")["source"] == "userShell"


def test_native_terminate_during_initial_exec_preserves_result_then_forgets_session(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import shlex

    _isolate_settings_env(monkeypatch, tmp_path)
    _select_direct_canonical_tools(monkeypatch)
    workspace = tmp_path / "initial_terminate_workspace"
    workspace.mkdir()
    output: list[str] = []
    command = shlex.join([sys.executable, "-u", "-c", "import time; print('INITIAL_READY', flush=True); time.sleep(60)"])

    def handler(messages):
        last = next((message for message in reversed(messages) if message.get("role") != "developer"), {})
        if last.get("role") == "tool":
            output.append(str(last.get("content") or ""))
            return {"kind": "text", "text": "finished"}
        return {"kind": "tool_call", "id": "call_initial_terminate", "name": "exec_command", "arguments": {"cmd": command, "workdir": str(workspace), "yield_time_ms": 10000, "login": False}}

    async def run():
        service = AppServerService(repository=ConversationRepository(tmp_path / "initial_terminate_repo"), default_workspace=workspace, llm_factory=lambda _cfg: _ScriptedShellLLM(handler))
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            tid = (await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never", "sandbox": "danger-full-access"}))["thread"]["id"]
            started = await rpc.rpc(3, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": "run"}]})
            deadline = time.monotonic() + 3
            request_id = 3
            while time.monotonic() < deadline:
                request_id += 1
                listed = await rpc.rpc(request_id, "thread/backgroundTerminals/list", {"threadId": tid})
                if listed["data"]:
                    session_id = listed["data"][0]["processId"]
                    owned = _owned_background_command(service, tid, session_id)
                    if owned.pid is not None and "INITIAL_READY" in owned.output:
                        break
                await asyncio.sleep(0.01)
            else:
                raise AssertionError("Initial exec did not start its owned process")
            assert not owned.backgrounded and not owned._initial_result_released
            pid = owned.pid
            assert _pid_alive(pid)
            request_id += 1
            terminated = await rpc.rpc(request_id, "thread/backgroundTerminals/terminate", {"threadId": tid, "processId": session_id})
            assert terminated == {"terminated": True}
            await rpc.wait_for_notification("turn/completed")
            completed = await rpc.wait_for_notification("item/completed", predicate=lambda message: message.get("params", {}).get("item", {}).get("id") == "call_initial_terminate")
            item = completed["params"]["item"]
            assert completed["params"]["turnId"] == started["turn"]["id"]
            assert item["processId"] == session_id and item["source"] == "unifiedExecStartup"
            assert item["status"] == "failed"
            assert "INITIAL_READY" in item["aggregatedOutput"]
            assert output and "not found" not in output[0].lower()
            assert not _pid_alive(pid)
            assert service.resolve_command_execution_id(tid, session_id) is None
            request_id += 1
            assert await rpc.rpc(request_id, "thread/backgroundTerminals/terminate", {"threadId": tid, "processId": session_id}) == {"terminated": False}
        finally:
            await rpc.close()
            await service.shutdown()

    asyncio.run(run())



def test_native_interrupted_exec_preserves_captured_source_in_final_item_and_history(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import shlex

    _isolate_settings_env(monkeypatch, tmp_path)
    _select_direct_canonical_tools(monkeypatch)
    workspace = tmp_path / "interrupted_source_workspace"
    workspace.mkdir()
    command = shlex.join([sys.executable, "-u", "-c", "import time; print('INTERRUPT_READY', flush=True); time.sleep(60)"])

    def handler(messages):
        return {"kind": "tool_call", "id": "call_interrupted_source", "name": "exec_command", "arguments": {"cmd": command, "workdir": str(workspace), "yield_time_ms": 10000, "login": False}}

    async def run():
        repo_dir = tmp_path / "interrupted_source_repo"
        service = AppServerService(repository=ConversationRepository(repo_dir), default_workspace=workspace, llm_factory=lambda _cfg: _ScriptedShellLLM(handler))
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            tid = (await rpc.rpc(2, "thread/start", {"cwd": str(workspace), "approvalPolicy": "never", "sandbox": "danger-full-access"}))["thread"]["id"]
            started = await rpc.rpc(3, "turn/start", {"threadId": tid, "input": [{"type": "text", "text": "run"}]})
            deadline = time.monotonic() + 3
            request_id = 3
            while time.monotonic() < deadline:
                request_id += 1
                listed = await rpc.rpc(request_id, "thread/backgroundTerminals/list", {"threadId": tid})
                if listed["data"]:
                    session_id = listed["data"][0]["processId"]
                    owned = _owned_background_command(service, tid, session_id)
                    if owned.pid is not None and "INTERRUPT_READY" in owned.output:
                        break
                await asyncio.sleep(0.01)
            else:
                raise AssertionError("Interrupted source fixture did not start its owned process")
            request_id += 1
            await rpc.rpc(request_id, "turn/interrupt", {"threadId": tid, "turnId": started["turn"]["id"]})
            await rpc.wait_for_notification("turn/completed")
            completed = await rpc.wait_for_notification("item/completed", predicate=lambda message: message.get("params", {}).get("item", {}).get("id") == "call_interrupted_source")
            assert completed["params"]["item"]["source"] == "unifiedExecStartup"
            request_id += 1
            warm = await rpc.rpc(request_id, "thread/read", {"threadId": tid, "includeTurns": True})
            item = next(item for turn in warm["thread"]["turns"] for item in turn["items"] if item["id"] == "call_interrupted_source")
            assert item["source"] == "unifiedExecStartup"
        finally:
            await rpc.close()
            await service.shutdown()
        cold = AppServerService(repository=ConversationRepository(repo_dir), default_workspace=workspace)
        cold_rpc = _RpcHarness(cold)
        try:
            await cold_rpc.init()
            read = await cold_rpc.rpc(2, "thread/read", {"threadId": tid, "includeTurns": True})
            item = next(item for turn in read["thread"]["turns"] for item in turn["items"] if item["id"] == "call_interrupted_source")
            assert item["source"] == "unifiedExecStartup"
        finally:
            await cold_rpc.close()
            await cold.shutdown()

    asyncio.run(run())
