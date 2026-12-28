"""Real JSON-RPC -> AppServer -> SDK -> tool integration tests for Batch 134.

Covers:
- H-APP-PERMISSION-STRICT-RESPONSE (P1)
- H-APP-PERMISSION-SESSION-OWNER (P2)
- H-APP-PERMISSION-REQUEST-CONTEXT (P2)
- H-APP-APPROVAL-RESOLVED-ID (P2)
- H-APP-FILECHANGE-RENAME-SOURCE (P2)
"""
from __future__ import annotations

import asyncio
from dataclasses import replace
import json
from pathlib import Path
from typing import Any, Callable

import pytest

from backend.app_server.protocol import JsonRpcSession
from backend.app_server.service import AppServerService
from backend.config import AppConfig, LLMSettings, PermissionSettings
from backend.conversations.repository import ConversationRepository
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent, UsageInfo


class _ScriptedLLM(LLMAdapter):
    """Drives real AgentLoop tool calls and captures exact tool results returned to the model."""

    def __init__(self, steps: list[dict[str, Any]]) -> None:
        self._steps = list(steps)
        self.tool_results: list[dict[str, Any]] = []
        self.model = "gpt-5.4"
        self.provider = "openai"

    def push_steps(self, steps: list[dict[str, Any]]) -> None:
        self._steps.extend(steps)

    async def stream_chat(self, messages, tools=None, **kwargs):
        for msg in messages:
            role = msg.get("role") if isinstance(msg, dict) else getattr(msg, "role", None)
            if role == "tool":
                entry = {
                    "tool_call_id": msg.get("tool_call_id") if isinstance(msg, dict) else getattr(msg, "tool_call_id", None),
                    "content": msg.get("content") if isinstance(msg, dict) else getattr(msg, "content", None),
                }
                if entry not in self.tool_results:
                    self.tool_results.append(entry)
        step = self._steps.pop(0) if self._steps else {"text": "done"}
        tool_call = step.get("tool_call")
        if tool_call is not None:
            tc = ToolCallEvent(
                id=tool_call["id"],
                name=tool_call["name"],
                arguments=dict(tool_call.get("arguments") or {}),
            )
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[tc], tool_calls_final=True)
            yield StreamEvent(type=StreamEventType.DONE, usage=UsageInfo())
            return
        text = step.get("text", "done")
        if text:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=text)
        yield StreamEvent(type=StreamEventType.DONE, usage=UsageInfo())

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
        await self.incoming.put(None)


class _RpcHarness:
    def __init__(self, service: AppServerService) -> None:
        self.transport = _QueueTransport()
        self.session = JsonRpcSession(self.transport)
        service.bind(self.session)
        self._req_counter = 0
        self._task: asyncio.Task[None] | None = None
        self.notifications: list[dict[str, Any]] = []
        self.server_requests: list[dict[str, Any]] = []
        self._responses: dict[str, dict[str, Any]] = {}
        self._pump_task: asyncio.Task[None] | None = None
        self._response_waiters: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self._turn_done_events: dict[str, asyncio.Event] = {}
        self._server_request_handler: Callable[[dict[str, Any]], Any] | None = None

    async def start(self) -> None:
        self._task = asyncio.create_task(self.session.serve_forever())
        self._pump_task = asyncio.create_task(self._pump())
        await self.call(
            "initialize",
            {"clientInfo": {"name": "test-client", "version": "1.0.0"}, "capabilities": {"experimentalApi": True}},
        )
        await self.transport.incoming.put(json.dumps({"jsonrpc": "2.0", "method": "initialized", "params": {}}))

    async def close(self) -> None:
        await self.transport.close()
        if self._task is not None:
            await asyncio.gather(self._task, return_exceptions=True)
        if self._pump_task is not None:
            self._pump_task.cancel()
            await asyncio.gather(self._pump_task, return_exceptions=True)

    async def _pump(self) -> None:
        while True:
            msg = await self.transport.outgoing.get()
            if "id" in msg and "method" not in msg:
                key = str(msg["id"])
                self._responses[key] = msg
                fut = self._response_waiters.pop(key, None)
                if fut is not None and not fut.done():
                    fut.set_result(msg)
            elif "id" in msg and "method" in msg:
                self.server_requests.append(msg)
                if self._server_request_handler is not None:
                    res = self._server_request_handler(msg)
                    if asyncio.iscoroutine(res):
                        asyncio.create_task(res)
            else:
                self.notifications.append(msg)
                if msg.get("method") == "turn/completed":
                    turn_id = str((msg.get("params") or {}).get("turn", {}).get("id") or "")
                    if turn_id:
                        self._turn_done_events.setdefault(turn_id, asyncio.Event()).set()

    async def call(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self._req_counter += 1
        req_id = f"cli_{self._req_counter}"
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._response_waiters[req_id] = fut
        await self.transport.incoming.put(
            json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params or {}})
        )
        reply = await asyncio.wait_for(fut, timeout=15.0)
        assert "error" not in reply, f"RPC {method} failed: {reply['error']}"
        return reply["result"]

    async def send_client_reply(
        self,
        request_id: Any,
        *,
        result: dict[str, Any] | None = None,
        error: dict[str, Any] | None = None,
    ) -> None:
        payload: dict[str, Any] = {"jsonrpc": "2.0", "id": request_id}
        if error is not None:
            payload["error"] = error
        else:
            payload["result"] = result if result is not None else {}
        await self.transport.incoming.put(json.dumps(payload))

    async def run_turn(
        self,
        thread_id: str,
        text: str,
        *,
        extra_params: dict[str, Any] | None = None,
    ) -> str:
        params: dict[str, Any] = {
            "threadId": thread_id,
            "input": [{"type": "text", "text": text}],
        }
        if extra_params:
            params.update(extra_params)
        started = await self.call("turn/start", params)
        turn_id = str(started["turn"]["id"])
        ev = self._turn_done_events.setdefault(turn_id, asyncio.Event())
        await asyncio.wait_for(ev.wait(), timeout=15.0)
        return turn_id


def _make_config_with_request_permissions() -> AppConfig:
    base = AppConfig(
        llm=LLMSettings(api_key=""),
        permissions=PermissionSettings(
            builtin_approval_routing=frozenset({"require_confirm", "require_diff_review"}),
        ),
    )
    flags = FeatureFlags(flags={**dict(base.feature_flags.flags), "request_permissions_tool": True})
    return replace(base, feature_flags=flags)


def _extract_json_from_tool_result(content: str) -> dict[str, Any]:
    for line in str(content).splitlines():
        stripped = line.strip()
        if stripped.startswith("{") and stripped.endswith("}"):
            return json.loads(stripped)
    return json.loads(content)


def _add_file_patch(target_path: Path, content: str) -> str:
    return (
        "*** Begin Patch\n"
        f"*** Add File: {target_path}\n"
        f"+{content}\n"
        "*** End Patch"
    )


@pytest.mark.asyncio
async def test_permission_strict_auto_review_session_and_turn_via_json_rpc(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside_session = tmp_path / "outside-strict-session"
    outside_session.mkdir()
    outside_turn = tmp_path / "outside-strict-turn"
    outside_turn.mkdir()
    outside_invalid = tmp_path / "outside-invalid-strict"
    outside_invalid.mkdir()
    outside_plain = tmp_path / "outside-plain-turn"
    outside_plain.mkdir()

    llm = _ScriptedLLM([])
    repo = ConversationRepository(base_dir=tmp_path / "repo")
    service = AppServerService(
        repository=repo,
        default_workspace=workspace,
        llm_factory=lambda _cfg: llm,
    )
    cfg = _make_config_with_request_permissions()
    monkeypatch.setattr("backend.config.load_config", lambda **_: cfg)

    harness = _RpcHarness(service)
    await harness.start()
    try:
        tid = (await harness.call("thread/start", {"cwd": str(workspace)}))["thread"]["id"]

        # 1. strictAutoReview=True + scope="session" must become an empty turn grant and NOT authorize outside write.
        strict_session_file = outside_session / "same.txt"
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_strict_session_perm",
                    "name": "request_permissions",
                    "arguments": {
                        "reason": "Need outside write",
                        "permissions": {"file_system": {"write": [str(outside_session)]}},
                    },
                }
            },
            {
                "tool_call": {
                    "id": "call_strict_session_patch",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(strict_session_file, "blocked")},
                }
            },
            {"text": "strict-session-done"},
        ])

        async def _reply_strict_session(req: dict[str, Any]) -> None:
            if req["method"] == "item/permissions/requestApproval":
                await harness.send_client_reply(
                    req["id"],
                    result={
                        "permissions": req["params"]["permissions"],
                        "scope": "session",
                        "strictAutoReview": True,
                    },
                )
            else:
                await harness.send_client_reply(req["id"], result={"decision": "decline"})

        harness._server_request_handler = _reply_strict_session
        await harness.run_turn(tid, "strict session test")

        perm_res = next(r for r in llm.tool_results if r["tool_call_id"] == "call_strict_session_perm")
        parsed_perm = _extract_json_from_tool_result(perm_res["content"])
        assert parsed_perm["scope"] == "turn"
        assert parsed_perm["permissions"] == {"network": None, "file_system": None}
        assert "strict_auto_review" not in parsed_perm
        assert not strict_session_file.exists()

        # 2. strictAutoReview=True + scope="turn" must propagate strict_auto_review=True and require review on patch.
        strict_turn_file = outside_turn / "same.txt"
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_strict_turn_perm",
                    "name": "request_permissions",
                    "arguments": {
                        "reason": "Need strict turn write",
                        "permissions": {"file_system": {"write": [str(outside_turn)]}},
                    },
                }
            },
            {
                "tool_call": {
                    "id": "call_strict_turn_patch",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(strict_turn_file, "needs-review")},
                }
            },
            {"text": "strict-turn-done"},
        ])

        strict_turn_methods: list[str] = []

        async def _reply_strict_turn(req: dict[str, Any]) -> None:
            strict_turn_methods.append(req["method"])
            if req["method"] == "item/permissions/requestApproval":
                await harness.send_client_reply(
                    req["id"],
                    result={
                        "permissions": req["params"]["permissions"],
                        "scope": "turn",
                        "strictAutoReview": True,
                    },
                )
            elif req["method"] == "item/fileChange/requestApproval":
                # Declining proves the subsequent apply_patch entered strict review instead of auto-writing.
                await harness.send_client_reply(req["id"], result={"decision": "decline"})

        harness._server_request_handler = _reply_strict_turn
        await harness.run_turn(tid, "strict turn test")

        perm_turn_res = next(r for r in llm.tool_results if r["tool_call_id"] == "call_strict_turn_perm")
        parsed_turn = _extract_json_from_tool_result(perm_turn_res["content"])
        assert parsed_turn["scope"] == "turn"
        assert parsed_turn["strict_auto_review"] is True
        patch_turn_res = next(r for r in llm.tool_results if r["tool_call_id"] == "call_strict_turn_patch")
        assert (
            "item/fileChange/requestApproval" in strict_turn_methods
            or "Automatic approval review" in patch_turn_res["content"]
        )
        assert not strict_turn_file.exists()

        # 3. Non-boolean strictAutoReview fails normalization cleanly without granting access.
        invalid_file = outside_invalid / "same.txt"
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_invalid_strict_perm",
                    "name": "request_permissions",
                    "arguments": {
                        "permissions": {"file_system": {"write": [str(outside_invalid)]}},
                    },
                }
            },
            {
                "tool_call": {
                    "id": "call_invalid_strict_patch",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(invalid_file, "nope")},
                }
            },
            {"text": "invalid-strict-done"},
        ])

        async def _reply_invalid_strict(req: dict[str, Any]) -> None:
            if req["method"] == "item/permissions/requestApproval":
                await harness.send_client_reply(
                    req["id"],
                    result={
                        "permissions": req["params"]["permissions"],
                        "scope": "turn",
                        "strictAutoReview": "yes",
                    },
                )
            else:
                await harness.send_client_reply(req["id"], result={"decision": "decline"})

        harness._server_request_handler = _reply_invalid_strict
        await harness.run_turn(tid, "invalid strict type")
        inv_res = next(r for r in llm.tool_results if r["tool_call_id"] == "call_invalid_strict_perm")
        assert "strict_auto_review must be boolean" in inv_res["content"]
        assert not invalid_file.exists()

        # 4. Positive control: normal non-strict turn grant authorizes the subsequent patch without extra review.
        plain_file = outside_plain / "ok.txt"
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_plain_turn_perm",
                    "name": "request_permissions",
                    "arguments": {
                        "permissions": {"file_system": {"write": [str(outside_plain)]}},
                    },
                }
            },
            {
                "tool_call": {
                    "id": "call_plain_turn_patch",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(plain_file, "allowed")},
                }
            },
            {"text": "plain-turn-done"},
        ])

        plain_methods: list[str] = []

        async def _reply_plain_turn(req: dict[str, Any]) -> None:
            plain_methods.append(req["method"])
            await harness.send_client_reply(
                req["id"],
                result={
                    "permissions": req["params"]["permissions"],
                    "scope": "turn",
                },
            )

        harness._server_request_handler = _reply_plain_turn
        await harness.run_turn(tid, "plain turn control")
        assert plain_methods == ["item/permissions/requestApproval"]
        assert plain_file.read_text(encoding="utf-8") == "allowed\n"
    finally:
        await harness.close()


@pytest.mark.asyncio
async def test_permission_session_grant_persists_across_turns_and_isolates_threads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside_session = tmp_path / "outside-session"
    outside_session.mkdir()
    outside_turn_only = tmp_path / "outside-turn-only"
    outside_turn_only.mkdir()

    llm = _ScriptedLLM([])
    repo = ConversationRepository(base_dir=tmp_path / "repo")
    service = AppServerService(
        repository=repo,
        default_workspace=workspace,
        llm_factory=lambda _cfg: llm,
    )
    cfg = _make_config_with_request_permissions()
    monkeypatch.setattr("backend.config.load_config", lambda **_: cfg)

    harness = _RpcHarness(service)
    await harness.start()
    try:
        tid1 = (await harness.call("thread/start", {"cwd": str(workspace)}))["thread"]["id"]
        tid2 = (await harness.call("thread/start", {"cwd": str(workspace)}))["thread"]["id"]

        # Turn 1 on tid1: grant session permission and write first.txt.
        first_file = outside_session / "first.txt"
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_sess_perm_1",
                    "name": "request_permissions",
                    "arguments": {
                        "reason": "Session write access",
                        "permissions": {"file_system": {"write": [str(outside_session)]}},
                    },
                }
            },
            {
                "tool_call": {
                    "id": "call_sess_patch_1",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(first_file, "turn-1")},
                }
            },
            {"text": "turn-1-done"},
        ])

        async def _approve_session(req: dict[str, Any]) -> None:
            await harness.send_client_reply(
                req["id"],
                result={
                    "permissions": req["params"]["permissions"],
                    "scope": "session",
                },
            )

        harness._server_request_handler = _approve_session
        await harness.run_turn(tid1, "grant session")
        assert first_file.read_text(encoding="utf-8") == "turn-1\n"

        # Turn 2 on SAME tid1: must reuse session grant without prompting again.
        second_file = outside_session / "second.txt"
        req_count_before = len(harness.server_requests)
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_sess_patch_2",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(second_file, "turn-2")},
                }
            },
            {"text": "turn-2-done"},
        ])
        await harness.run_turn(tid1, "use session grant on next turn")
        assert len(harness.server_requests) == req_count_before
        assert second_file.read_text(encoding="utf-8") == "turn-2\n"

        # Environment isolation: grant recorded for "local" does not apply to another environment id.
        rt1 = service.thread_runtime(repo.store_instance_id(), tid1)
        assert rt1.permission_grants.granted("remote", "turn-next").is_empty

        # Thread isolation: tid2 must NOT inherit tid1's session grant.
        other_thread_file = outside_session / "other-thread.txt"
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_other_thread_patch",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(other_thread_file, "isolated")},
                }
            },
            {"text": "other-thread-done"},
        ])

        async def _decline_all(req: dict[str, Any]) -> None:
            await harness.send_client_reply(req["id"], result={"decision": "decline"})

        harness._server_request_handler = _decline_all
        await harness.run_turn(tid2, "cannot borrow tid1 grant")
        assert not other_thread_file.exists()

        # Turn-scope control: turn grant works in its own turn, cleared before next turn.
        turn_ok = outside_turn_only / "turn-ok.txt"
        turn_next_blocked = outside_turn_only / "turn-next.txt"
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_turn_perm",
                    "name": "request_permissions",
                    "arguments": {"permissions": {"file_system": {"write": [str(outside_turn_only)]}}},
                }
            },
            {
                "tool_call": {
                    "id": "call_turn_patch_1",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(turn_ok, "in-turn")},
                }
            },
            {"text": "turn-grant-done"},
        ])

        async def _approve_turn(req: dict[str, Any]) -> None:
            if req["method"] == "item/permissions/requestApproval":
                await harness.send_client_reply(
                    req["id"],
                    result={"permissions": req["params"]["permissions"], "scope": "turn"},
                )
            else:
                await harness.send_client_reply(req["id"], result={"decision": "decline"})

        harness._server_request_handler = _approve_turn
        await harness.run_turn(tid1, "turn-only grant")
        assert turn_ok.read_text(encoding="utf-8") == "in-turn\n"

        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_turn_patch_2",
                    "name": "apply_patch",
                    "arguments": {"patch": _add_file_patch(turn_next_blocked, "expired")},
                }
            },
            {"text": "turn-expired-done"},
        ])
        await harness.run_turn(tid1, "turn grant must be cleared")
        assert not turn_next_blocked.exists()

        # Lifecycle cleanup: deleting tid1 evicts its runtime grant store.
        await harness.call("thread/delete", {"threadId": tid1})
        assert (repo.store_instance_id(), tid1) not in service._thread_runtimes
    finally:
        await harness.close()


@pytest.mark.asyncio
async def test_permission_request_context_and_resolved_rpc_id_paths(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside_target = tmp_path / "outside-rel"
    outside_target.mkdir()
    outside_extra = tmp_path / "outside-extra"
    outside_extra.mkdir()

    llm = _ScriptedLLM([])
    repo = ConversationRepository(base_dir=tmp_path / "repo")
    service = AppServerService(
        repository=repo,
        default_workspace=workspace,
        llm_factory=lambda _cfg: llm,
    )
    cfg = _make_config_with_request_permissions()
    monkeypatch.setattr("backend.config.load_config", lambda **_: cfg)

    harness = _RpcHarness(service)
    await harness.start()
    try:
        tid = (await harness.call("thread/start", {"cwd": str(workspace)}))["thread"]["id"]

        # 1. Approve with relative path + omitted reason + superset response -> normalized request context & subset intersection.
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_rel_perm",
                    "name": "request_permissions",
                    "arguments": {
                        "permissions": {"file_system": {"write": ["../outside-rel"]}},
                    },
                }
            },
            {"text": "rel-done"},
        ])

        captured_reqs: list[dict[str, Any]] = []

        async def _reply_superset(req: dict[str, Any]) -> None:
            captured_reqs.append(req)
            await harness.send_client_reply(
                req["id"],
                result={
                    "permissions": {
                        "file_system": {
                            "write": [str(outside_target.resolve()), str(outside_extra.resolve())],
                        }
                    },
                    "scope": "turn",
                },
            )

        harness._server_request_handler = _reply_superset
        await harness.run_turn(tid, "relative path approval")

        assert len(captured_reqs) == 1
        req1 = captured_reqs[0]
        assert req1["method"] == "item/permissions/requestApproval"
        assert str(req1["id"]).startswith("srv_")
        params1 = req1["params"]
        write_paths = params1["permissions"]["file_system"]["write"]
        assert all(".." not in p for p in write_paths), f"Raw relative path leaked: {write_paths}"
        assert any(str(outside_target.resolve()) in p for p in write_paths)
        assert params1["cwd"] == workspace.resolve().as_uri()
        assert params1["environmentId"] == "local"
        assert isinstance(params1["startedAtMs"], int) and params1["startedAtMs"] > 0
        assert params1["reason"] == ""

        # Subset intersection: extra unrequested directory must be stripped from granted result.
        perm_res = next(r for r in llm.tool_results if r["tool_call_id"] == "call_rel_perm")
        granted_writes = _extract_json_from_tool_result(perm_res["content"])["permissions"]["file_system"]["write"]
        assert not any("outside-extra" in p for p in granted_writes)

        # Resolved notification must carry real RPC requestId (srv_N), not tool itemId.
        resolved_notifs = [n["params"] for n in harness.notifications if n.get("method") == "serverRequest/resolved"]
        assert resolved_notifs[-1] == {"threadId": tid, "requestId": req1["id"]}

        # 2. Reject (empty permissions) -> serverRequest/resolved matches real srv_N.
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_reject_perm",
                    "name": "request_permissions",
                    "arguments": {"permissions": {"file_system": {"read": ["../outside-rel"]}}},
                }
            },
            {"text": "reject-done"},
        ])

        async def _reply_reject(req: dict[str, Any]) -> None:
            captured_reqs.append(req)
            await harness.send_client_reply(req["id"], result={"permissions": {}, "scope": "turn"})

        harness._server_request_handler = _reply_reject
        await harness.run_turn(tid, "reject path")
        req2 = captured_reqs[-1]
        resolved_notifs = [n["params"] for n in harness.notifications if n.get("method") == "serverRequest/resolved"]
        assert resolved_notifs[-1] == {"threadId": tid, "requestId": req2["id"]}

        # 3. Client JSON-RPC error -> serverRequest/resolved still matches real srv_N.
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_error_perm",
                    "name": "request_permissions",
                    "arguments": {"permissions": {"file_system": {"read": ["../outside-rel"]}}},
                }
            },
            {"text": "error-done"},
        ])

        async def _reply_error(req: dict[str, Any]) -> None:
            captured_reqs.append(req)
            await harness.send_client_reply(req["id"], error={"code": -32000, "message": "client failed"})

        harness._server_request_handler = _reply_error
        await harness.run_turn(tid, "client error path")
        req3 = captured_reqs[-1]
        resolved_notifs = [n["params"] for n in harness.notifications if n.get("method") == "serverRequest/resolved"]
        assert resolved_notifs[-1] == {"threadId": tid, "requestId": req3["id"]}

        # 4. turn/interrupt while pending -> serverRequest/resolved matches real srv_N.
        llm.push_steps([
            {
                "tool_call": {
                    "id": "call_interrupt_perm",
                    "name": "request_permissions",
                    "arguments": {"permissions": {"file_system": {"read": ["../outside-rel"]}}},
                }
            },
            {"text": "unreachable"},
        ])
        pending_req_arrived = asyncio.Event()

        def _hold_request(req: dict[str, Any]) -> None:
            captured_reqs.append(req)
            pending_req_arrived.set()

        harness._server_request_handler = _hold_request
        started = await harness.call(
            "turn/start",
            {"threadId": tid, "input": [{"type": "text", "text": "interrupt while waiting"}]},
        )
        interrupt_turn_id = str(started["turn"]["id"])
        await asyncio.wait_for(pending_req_arrived.wait(), timeout=10.0)
        req4 = captured_reqs[-1]
        await harness.call("turn/interrupt", {"threadId": tid, "turnId": interrupt_turn_id})
        await asyncio.wait_for(
            harness._turn_done_events.setdefault(interrupt_turn_id, asyncio.Event()).wait(),
            timeout=10.0,
        )
        resolved_notifs = [n["params"] for n in harness.notifications if n.get("method") == "serverRequest/resolved"]
        assert resolved_notifs[-1] == {"threadId": tid, "requestId": req4["id"]}
    finally:
        await harness.close()


@pytest.mark.asyncio
async def test_file_change_rename_preserves_source_path_live_warm_and_reopened(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "origin.txt").write_text("alpha\nbeta\n", encoding="utf-8")
    (workspace / "keep.txt").write_text("before\n", encoding="utf-8")
    (workspace / "remove.txt").write_text("gone\n", encoding="utf-8")

    rename_edit_patch = (
        "*** Begin Patch\n"
        "*** Update File: origin.txt\n"
        "*** Move to: nested/renamed.txt\n"
        "@@\n"
        " alpha\n"
        "-beta\n"
        "+beta-edited\n"
        "*** End Patch"
    )
    pure_rename_patch = (
        "*** Begin Patch\n"
        "*** Update File: nested/renamed.txt\n"
        "*** Move to: final/moved.txt\n"
        "@@\n"
        " alpha\n"
        "*** End Patch"
    )
    controls_patch = (
        "*** Begin Patch\n"
        "*** Add File: added.txt\n"
        "+fresh\n"
        "*** Update File: keep.txt\n"
        "@@\n"
        "-before\n"
        "+after\n"
        "*** Delete File: remove.txt\n"
        "*** End Patch"
    )

    llm = _ScriptedLLM([
        {"tool_call": {"id": "call_rename_edit", "name": "apply_patch", "arguments": {"patch": rename_edit_patch}}},
        {"tool_call": {"id": "call_pure_rename", "name": "apply_patch", "arguments": {"patch": pure_rename_patch}}},
        {"tool_call": {"id": "call_controls", "name": "apply_patch", "arguments": {"patch": controls_patch}}},
        {"text": "all-patches-done"},
    ])
    repo_dir = tmp_path / "repo"
    repo = ConversationRepository(base_dir=repo_dir)
    service = AppServerService(
        repository=repo,
        default_workspace=workspace,
        llm_factory=lambda _cfg: llm,
    )
    cfg = _make_config_with_request_permissions()
    monkeypatch.setattr("backend.config.load_config", lambda **_: cfg)

    harness = _RpcHarness(service)
    await harness.start()
    try:
        tid = (
            await harness.call(
                "thread/start",
                {
                    "cwd": str(workspace),
                    "approvalPolicy": "never",
                    "sandbox": "danger-full-access",
                },
            )
        )["thread"]["id"]
        await harness.run_turn(tid, "rename and patch controls")

        # Verify real disk state.
        assert not (workspace / "origin.txt").exists()
        assert not (workspace / "nested" / "renamed.txt").exists()
        assert (workspace / "final" / "moved.txt").read_text(encoding="utf-8") == "alpha\nbeta-edited\n"
        assert (workspace / "added.txt").read_text(encoding="utf-8") == "fresh\n"
        assert (workspace / "keep.txt").read_text(encoding="utf-8") == "after\n"
        assert not (workspace / "remove.txt").exists()

        def _assert_file_change_items(items_by_id: dict[str, dict[str, Any]]) -> None:
            rename_item = items_by_id["call_rename_edit"]
            assert rename_item["type"] == "fileChange"
            assert rename_item["status"] == "completed"
            assert len(rename_item["changes"]) == 1
            ch1 = rename_item["changes"][0]
            assert ch1["path"] == "origin.txt"
            assert ch1["kind"] == {"type": "update", "move_path": "nested/renamed.txt"}
            assert "--- a/origin.txt" in ch1["diff"]
            assert "+++ b/nested/renamed.txt" in ch1["diff"]

            pure_item = items_by_id["call_pure_rename"]
            assert pure_item["status"] == "completed"
            ch2 = pure_item["changes"][0]
            assert ch2["path"] == "nested/renamed.txt"
            assert ch2["kind"] == {"type": "update", "move_path": "final/moved.txt"}

            ctrl_item = items_by_id["call_controls"]
            by_path = {c["path"]: c for c in ctrl_item["changes"]}
            assert by_path["added.txt"]["kind"] == {"type": "add"}
            assert by_path["keep.txt"]["kind"] == {"type": "update", "move_path": None}
            assert by_path["remove.txt"]["kind"] == {"type": "delete"}

        # 1. Live item/completed events.
        live_items = {
            n["params"]["item"]["id"]: n["params"]["item"]
            for n in harness.notifications
            if n.get("method") == "item/completed" and n["params"]["item"].get("type") == "fileChange"
        }
        _assert_file_change_items(live_items)

        # 2. Warm thread/read.
        warm = await harness.call("thread/read", {"threadId": tid, "includeTurns": True})
        warm_items = {
            item["id"]: item
            for turn in warm["thread"]["turns"]
            for item in turn["items"]
            if item.get("type") == "fileChange"
        }
        _assert_file_change_items(warm_items)

        # 3. Paginated thread/items/list.
        listed = await harness.call("thread/items/list", {"threadId": tid})
        listed_items = {
            entry["item"]["id"]: entry["item"]
            for entry in listed["data"]
            if isinstance(entry.get("item"), dict) and entry["item"].get("type") == "fileChange"
        }
        _assert_file_change_items(listed_items)
    finally:
        await harness.close()

    # 4. Reopened independent AppServerService reading persisted history from disk.
    reopened_service = AppServerService(
        repository=ConversationRepository(base_dir=repo_dir),
        default_workspace=workspace,
        llm_factory=lambda _cfg: llm,
    )
    reopened_harness = _RpcHarness(reopened_service)
    await reopened_harness.start()
    try:
        reopened = await reopened_harness.call("thread/read", {"threadId": tid, "includeTurns": True})
        reopened_items = {
            item["id"]: item
            for turn in reopened["thread"]["turns"]
            for item in turn["items"]
            if item.get("type") == "fileChange"
        }
        assert reopened_items["call_rename_edit"]["changes"][0]["path"] == "origin.txt"
        assert reopened_items["call_rename_edit"]["changes"][0]["kind"] == {
            "type": "update",
            "move_path": "nested/renamed.txt",
        }
        assert reopened_items["call_pure_rename"]["changes"][0]["path"] == "nested/renamed.txt"
        assert reopened_items["call_pure_rename"]["changes"][0]["kind"] == {
            "type": "update",
            "move_path": "final/moved.txt",
        }
    finally:
        await reopened_harness.close()
