from __future__ import annotations

import asyncio
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.api.routes_llm import router as llm_router
from backend.app_server.protocol import JsonRpcSession
from backend.app_server.service import (
    AppServerService,
    _synthesize_clean_snapshot_from_transcript,
)
from backend.app_server.turn_bridge import _normalize_turn_plan_updated_payload
from backend.conversations.repository import ConversationRepository
from backend.llm.base import (
    LLMAdapter,
    LLMMessage,
    StreamEvent,
    StreamEventType,
    ToolCallEvent,
    UsageInfo,
)


class _RecordingTransport:
    def __init__(self) -> None:
        self.notifications: list[tuple[str, dict[str, Any]]] = []

    async def read_message(self) -> str | None:
        return None

    async def write_message(self, message: str) -> None:
        import json

        payload = json.loads(message)
        method = payload.get("method")
        if isinstance(method, str) and "id" not in payload:
            self.notifications.append((method, dict(payload.get("params") or {})))

    async def close(self) -> None:
        pass


class _RecordingSession(JsonRpcSession):
    def __init__(self) -> None:
        self._transport = _RecordingTransport()
        super().__init__(self._transport)

    @property
    def notifications(self) -> list[tuple[str, dict[str, Any]]]:
        return self._transport.notifications


async def _wait_for_turn_completed(session: _RecordingSession, turn_id: str, timeout: float = 15.0) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        for method, params in list(session.notifications):
            if method == "turn/completed" and (params.get("turn") or {}).get("id") == turn_id:
                return params
        await asyncio.sleep(0.02)
    raise AssertionError(f"Timed out waiting for turn/completed for {turn_id}")


@dataclass
class _Step:
    content: str = ""
    tool_calls: list[ToolCallEvent] = field(default_factory=list)


class _ScriptedLLM(LLMAdapter):
    def __init__(self, steps: list[_Step]) -> None:
        self._steps = list(steps)
        self.calls: list[list[LLMMessage]] = []
        self.model = "gpt-5.4"
        self.provider = "openai"

    async def stream_chat(
        self,
        messages: list[LLMMessage],
        tools: list[dict[str, Any]] | None = None,
        **kwargs: Any,
    ):
        self.calls.append(list(messages))
        step = self._steps.pop(0) if self._steps else _Step(content="done")
        if step.content:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=step.content)
        if step.tool_calls:
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=step.tool_calls)
        yield StreamEvent(
            type=StreamEventType.DONE,
            usage=UsageInfo(input_tokens=10, output_tokens=5),
        )

    async def simple_chat(self, messages: list[LLMMessage], **kwargs: Any) -> str:
        self.calls.append(list(messages))
        step = self._steps.pop(0) if self._steps else _Step(content="Compacted summary.")
        return step.content or "Compacted summary."

    def count_tokens(self, text: str) -> int:
        return max(1, len(text) // 4)


def _make_service(
    tmp_path: Path, llm: Any, *, repo: ConversationRepository | None = None
) -> tuple[AppServerService, _RecordingSession]:
    repo = repo or ConversationRepository(tmp_path / "conversations")
    service = AppServerService(
        repository=repo,
        default_workspace=tmp_path,
        llm_factory=lambda _cfg: llm,
    )
    session = _RecordingSession()
    return service, session


# ---------------------------------------------------------------------------
# H-APP-PLAN-CALLBACK-DROPPED
# ---------------------------------------------------------------------------


def test_normalize_turn_plan_updated_payload_wire_contract() -> None:
    normalized = _normalize_turn_plan_updated_payload(
        {
            "thread_id": "thr-1",
            "turn_id": "turn-1",
            "explanation": "Executing migration",
            "plan": [
                {"step": "Inspect schema", "status": "completed"},
                {"step": "Apply patch", "status": "in_progress"},
                {"step": "Run tests", "status": "pending"},
            ],
        },
        thread_id="thr-1",
        turn_id="turn-1",
    )
    assert normalized == {
        "threadId": "thr-1",
        "turnId": "turn-1",
        "explanation": "Executing migration",
        "plan": [
            {"step": "Inspect schema", "status": "completed"},
            {"step": "Apply patch", "status": "inProgress"},
            {"step": "Run tests", "status": "pending"},
        ],
    }

    # Empty plan is preserved verbatim
    empty = _normalize_turn_plan_updated_payload(
        {"thread_id": "thr-1", "turn_id": "turn-1", "explanation": None, "plan": []},
        thread_id="thr-1",
        turn_id="turn-1",
    )
    assert empty == {
        "threadId": "thr-1",
        "turnId": "turn-1",
        "explanation": None,
        "plan": [],
    }

    # Non-owner conversation events are dropped
    foreign = _normalize_turn_plan_updated_payload(
        {"thread_id": "subagent-other", "turn_id": "turn-9", "plan": [{"step": "x", "status": "pending"}]},
        thread_id="thr-1",
        turn_id="turn-1",
    )
    assert foreign is None


def test_app_server_emits_turn_plan_updated_once_per_valid_update_plan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Real AppServer -> SDK -> QueryEngine -> UpdatePlanTool emits turn/plan/updated with wire schema."""
    import backend.config as cfg_mod
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack

    orig_load_config = cfg_mod.load_config

    def _cfg_with_plan(*args: Any, **kwargs: Any) -> Any:
        cfg = orig_load_config(*args, **kwargs)
        stack = ConfigLayerStack(
            (
                ConfigLayer(
                    ConfigLayerSource("user", file=str(tmp_path / "config.toml")),
                    {"tools": {"update_plan": {"enabled": True}}},
                ),
            )
        )
        return replace(cfg, config_layer_stack=stack, agent=replace(cfg.agent, code_mode_only=False))

    monkeypatch.setattr(cfg_mod, "load_config", _cfg_with_plan)

    llm = _ScriptedLLM([
        # 1. Valid create with in_progress
        _Step(
            tool_calls=[
                ToolCallEvent(
                    id="call_plan_1",
                    name="update_plan",
                    arguments={
                        "explanation": "Initial roadmap",
                        "plan": [
                            {"step": "Read files", "status": "completed"},
                            {"step": "Implement fix", "status": "in_progress"},
                            {"step": "Verify tests", "status": "pending"},
                        ],
                    },
                )
            ]
        ),
        # 2. Invalid schema (bad status) -> must NOT emit notification
        _Step(
            tool_calls=[
                ToolCallEvent(
                    id="call_plan_bad",
                    name="update_plan",
                    arguments={
                        "plan": [{"step": "Broken", "status": "bogus_status"}],
                    },
                )
            ]
        ),
        # 3. Valid clear (empty plan []) -> must emit with plan: []
        _Step(
            tool_calls=[
                ToolCallEvent(
                    id="call_plan_clear",
                    name="update_plan",
                    arguments={"explanation": "All done", "plan": []},
                )
            ]
        ),
        # 4. Final reply
        _Step(content="Plan executed cleanly."),
    ])

    service, session = _make_service(tmp_path, llm)

    async def _run() -> None:
        started = await service.handle_thread_start({"cwd": str(tmp_path)}, session)
        tid = started["thread"]["id"]
        turn = await service.handle_turn_start(
            {"threadId": tid, "input": [{"type": "text", "text": "Track progress with update_plan"}]},
            session,
        )
        turn_id = turn["turn"]["id"]
        completed = await _wait_for_turn_completed(session, turn_id)
        assert completed["turn"]["status"] == "completed"

        plan_notifs = [
            params for method, params in session.notifications if method == "turn/plan/updated"
        ]
        # Exactly 2 notifications: initial create + clear; invalid call emitted 0, no duplicates
        assert len(plan_notifs) == 2
        assert plan_notifs[0] == {
            "threadId": tid,
            "turnId": turn_id,
            "explanation": "Initial roadmap",
            "plan": [
                {"step": "Read files", "status": "completed"},
                {"step": "Implement fix", "status": "inProgress"},
                {"step": "Verify tests", "status": "pending"},
            ],
        }
        assert plan_notifs[1] == {
            "threadId": tid,
            "turnId": turn_id,
            "explanation": "All done",
            "plan": [],
        }

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# H-APP-REVERT-COMPACT-RETAINED-TOOLS
# ---------------------------------------------------------------------------


def test_revert_across_compaction_retains_turn_a_tool_observations_and_excludes_b(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A canonical shell observation survives compact, revert before B, and cold continuation."""
    import shlex
    import backend.config as cfg_mod
    from backend.app_server import service as svc_mod

    orig_load_config = cfg_mod.load_config

    def _cfg_direct(*args: Any, **kwargs: Any) -> Any:
        cfg = orig_load_config(*args, **kwargs)
        return replace(cfg, agent=replace(cfg.agent, code_mode_only=False))

    monkeypatch.setattr(cfg_mod, "load_config", _cfg_direct)
    monkeypatch.setattr(svc_mod, "load_config", _cfg_direct)

    evidence = tmp_path / "evidence.txt"
    evidence.write_text("OWNED_RETAINED_TOOL_OBSERVATION_ALPHA\n", encoding="utf-8")

    llm = _ScriptedLLM([
        # Turn A step 1: read evidence.txt
        _Step(
            tool_calls=[
                ToolCallEvent(
                    id="call_read_a",
                    name="exec_command",
                    arguments={"cmd": shlex.join(["cat", str(evidence)]), "workdir": str(tmp_path), "login": False},
                )
            ]
        ),
        # Turn A step 2: normal final reply (does NOT repeat the raw marker)
        _Step(content="The fixture operation is complete."),
        # Turn B: plain text turn
        _Step(content="Turn B acknowledged."),
        # Manual compaction summary
        _Step(content="Summary after Turn A and Turn B."),
        # Turn D (after reverting before B): inspects model messages
        _Step(content="Continued after editing B."),
    ])

    repo = ConversationRepository(tmp_path / "conversations")
    service, session = _make_service(tmp_path, llm, repo=repo)

    async def _run() -> None:
        started = await service.handle_thread_start({"cwd": str(tmp_path), "approvalPolicy": "never", "sandbox": "danger-full-access"}, session)
        tid = started["thread"]["id"]

        # Turn A
        turn_a = await service.handle_turn_start(
            {"threadId": tid, "input": [{"type": "text", "text": "USER_KEEP_TURN_A"}]},
            session,
        )
        turn_a_id = turn_a["turn"]["id"]
        await _wait_for_turn_completed(session, turn_a_id)

        # Turn B
        turn_b = await service.handle_turn_start(
            {"threadId": tid, "input": [{"type": "text", "text": "USER_DROP_TURN_B"}]},
            session,
        )
        turn_b_id = turn_b["turn"]["id"]
        await _wait_for_turn_completed(session, turn_b_id)

        # Compact
        compacted = await service.handle_thread_compact_start({"threadId": tid}, session)
        assert compacted["turnId"].startswith("compact_")

        # Verify checkpoint was persisted
        post_compact_rec = repo.get_conversation(tid)
        assert post_compact_rec is not None
        assert post_compact_rec.context_snapshot.get("app_server_compaction_checkpoints")

        # Mutate file on disk BEFORE revert to prove observation comes from Turn A history, not re-reading disk
        evidence.write_text("MUTATED_AFTER_TURN_A\n", encoding="utf-8")

        # Revert before Turn B (dropping Turn B and compaction)
        await service.handle_thread_revert(
            {"threadId": tid, "beforeTurnId": turn_b_id},
            session,
        )
        after_read = await service.handle_thread_read(
            {"threadId": tid, "includeTurns": True},
            session,
        )
        assert [t["id"] for t in after_read["thread"]["turns"]] == [turn_a_id]

        # Cold-reload from a fresh repository & service instance to verify disk persistence
        cold_repo = ConversationRepository(tmp_path / "conversations")
        cold_rec = cold_repo.get_conversation(tid)
        assert cold_rec is not None
        assert cold_rec.compaction_state == "clean"
        assert "app_server_compaction_checkpoints" not in (cold_rec.context_snapshot or {})

        hist = (cold_rec.context_snapshot or {}).get("history") or []
        tool_msgs = [m for m in hist if m.get("role") == "tool"]
        assert len(tool_msgs) == 1
        assert tool_msgs[0]["tool_call_id"] == "call_read_a"
        assert "OWNED_RETAINED_TOOL_OBSERVATION_ALPHA" in str(tool_msgs[0]["content"])
        assistant_call_msgs = [m for m in hist if m.get("role") == "assistant" and m.get("tool_calls")]
        assert len(assistant_call_msgs) == 1
        assert assistant_call_msgs[0]["tool_calls"][0]["id"] == "call_read_a"
        assert all("USER_DROP_TURN_B" not in str(m.get("content") or "") for m in hist)

        # Turn D on fresh cold service -> verify serialized model request has A's tool call & observation, no B
        cold_service, cold_session = _make_service(tmp_path, llm, repo=cold_repo)
        calls_before_d = len(llm.calls)
        turn_d = await cold_service.handle_turn_start(
            {"threadId": tid, "input": [{"type": "text", "text": "USER_EDITED_TURN_D"}]},
            cold_session,
        )
        await _wait_for_turn_completed(cold_session, turn_d["turn"]["id"])

        d_messages = llm.calls[calls_before_d]
        d_tool_calls = [
            tc.id for msg in d_messages if msg.role == "assistant" for tc in (msg.tool_calls or [])
        ]
        d_tool_outputs = [
            (msg.tool_call_id, str(msg.content or "")) for msg in d_messages if msg.role == "tool"
        ]
        assert "call_read_a" in d_tool_calls
        assert any(
            tcid == "call_read_a" and "OWNED_RETAINED_TOOL_OBSERVATION_ALPHA" in content
            for tcid, content in d_tool_outputs
        )
        assert all("USER_DROP_TURN_B" not in str(msg.content or "") for msg in d_messages)
        assert all("Summary after Turn A and Turn B." not in str(msg.content or "") for msg in d_messages)

    asyncio.run(_run())


def test_revert_across_chained_compactions_and_multiple_edits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Turn A (failed tool) -> B -> compact1 -> C -> compact2 -> revert before C -> then revert before B."""
    import backend.config as cfg_mod
    from backend.app_server import service as svc_mod

    orig_load_config = cfg_mod.load_config

    def _cfg_direct(*args: Any, **kwargs: Any) -> Any:
        cfg = orig_load_config(*args, **kwargs)
        return replace(cfg, agent=replace(cfg.agent, code_mode_only=False))

    monkeypatch.setattr(cfg_mod, "load_config", _cfg_direct)
    monkeypatch.setattr(svc_mod, "load_config", _cfg_direct)

    llm = _ScriptedLLM([
        # Turn A: failed tool read on missing file
        _Step(
            tool_calls=[
                ToolCallEvent(
                    id="call_missing_a",
                    name="read_file",
                    arguments={"file_path": str(tmp_path / "does-not-exist.txt")},
                )
            ]
        ),
        _Step(content="File was missing."),
        # Turn B
        _Step(content="Turn B reply."),
        # Compact 1
        _Step(content="Summary 1 (A+B)."),
        # Turn C
        _Step(content="Turn C reply."),
        # Compact 2
        _Step(content="Summary 2 (Summary1+C)."),
    ])

    repo = ConversationRepository(tmp_path / "conversations")
    service, session = _make_service(tmp_path, llm, repo=repo)

    async def _run() -> None:
        started = await service.handle_thread_start({"cwd": str(tmp_path)}, session)
        tid = started["thread"]["id"]

        turn_a = await service.handle_turn_start(
            {"threadId": tid, "input": [{"type": "text", "text": "Turn A check missing"}]},
            session,
        )
        await _wait_for_turn_completed(session, turn_a["turn"]["id"])

        turn_b = await service.handle_turn_start(
            {"threadId": tid, "input": [{"type": "text", "text": "Turn B"}]},
            session,
        )
        turn_b_id = turn_b["turn"]["id"]
        await _wait_for_turn_completed(session, turn_b_id)

        compact1 = await service.handle_thread_compact_start({"threadId": tid}, session)

        turn_c = await service.handle_turn_start(
            {"threadId": tid, "input": [{"type": "text", "text": "Turn C"}]},
            session,
        )
        turn_c_id = turn_c["turn"]["id"]
        await _wait_for_turn_completed(session, turn_c_id)

        await service.handle_thread_compact_start({"threadId": tid}, session)

        # First revert: before Turn C -> drops Turn C & compact2, KEEPS compact1 and its checkpoint
        await service.handle_thread_revert({"threadId": tid, "beforeTurnId": turn_c_id}, session)
        mid_rec = repo.get_conversation(tid)
        assert mid_rec is not None
        assert mid_rec.compaction_state == "compacted"
        mid_cps = (mid_rec.context_snapshot or {}).get("app_server_compaction_checkpoints") or []
        assert [cp["compaction_id"] for cp in mid_cps] == [compact1["turnId"]]

        # Second revert: before Turn B -> drops Turn B & compact1, restores Turn A's failed tool call!
        await service.handle_thread_revert({"threadId": tid, "beforeTurnId": turn_b_id}, session)
        final_rec = repo.get_conversation(tid)
        assert final_rec is not None
        assert final_rec.compaction_state == "clean"
        hist = (final_rec.context_snapshot or {}).get("history") or []
        failed_tools = [m for m in hist if m.get("role") == "tool" and m.get("tool_call_id") == "call_missing_a"]
        assert len(failed_tools) == 1
        assert failed_tools[0].get("is_error") is True

    asyncio.run(_run())


def test_synthesize_clean_snapshot_legacy_fallback_preserves_paired_tools(tmp_path: Path) -> None:
    """Legacy compacted threads without checkpoints still reconstruct paired tool calls + outputs."""
    kept_transcript = [
        {"id": "u1", "role": "user", "content": "Read evidence"},
        {
            "id": "a1",
            "role": "assistant",
            "content": "The fixture operation is complete.",
            "tool_calls": [
                {
                    "id": "exec-0",
                    "name": "tool_exec",
                    "arguments": {"code": "read_file('evidence.txt')"},
                    "output": '{"text": "OWNED_RETAINED_TOOL_OBSERVATION_ALPHA"}',
                    "status": "completed",
                },
                {
                    "id": "code_leaf_1",
                    "name": "read_file",
                    "parent_tool_call_id": "exec-0",
                    "arguments": {"path": "evidence.txt"},
                    "output": "OWNED_RETAINED_TOOL_OBSERVATION_ALPHA",
                    "status": "completed",
                },
            ],
        },
    ]
    snap = _synthesize_clean_snapshot_from_transcript(kept_transcript, cwd=tmp_path)
    hist = snap.get("history") or []
    assert [m["role"] for m in hist] == ["user", "assistant", "tool", "assistant"]
    assert hist[1]["tool_calls"][0]["id"] == "exec-0"
    assert hist[1]["tool_calls"][0]["name"] == "tool_exec"
    assert len(hist[1]["tool_calls"]) == 1  # nested code_leaf_1 is not duplicated as top-level
    assert hist[2]["tool_call_id"] == "exec-0"
    assert "OWNED_RETAINED_TOOL_OBSERVATION_ALPHA" in hist[2]["content"]
    assert hist[3]["content"] == "The fixture operation is complete."


# ---------------------------------------------------------------------------
# FE-PERSONALIZATION-MEMORY-RESET-FAILURE-DIALOG (backend timeout mapping)
# ---------------------------------------------------------------------------


def test_reset_memory_route_maps_lock_timeout_to_503(monkeypatch: pytest.MonkeyPatch) -> None:
    from backend.services import memory_reset_service

    async def _raise_timeout(*, confirmed: bool) -> dict[str, Any]:
        raise TimeoutError("Timed out waiting for memory reset lock")

    monkeypatch.setattr(memory_reset_service, "reset_host_memory", _raise_timeout)

    app = FastAPI()
    app.include_router(llm_router)
    client = TestClient(app)

    resp = client.post("/api/settings/memory/reset", json={"confirmed": True})
    assert resp.status_code == 503
    assert "lock" in resp.json()["detail"].lower()


# ---------------------------------------------------------------------------
# H-APP-LEGACY-REVERT-TOOL-INPUT-LOST
# ---------------------------------------------------------------------------


def test_legacy_compacted_revert_preserves_custom_and_function_tool_args_and_degrades_unknown(
    tmp_path: Path,
) -> None:
    """Legacy compacted history (no compaction checkpoints) preserves call.args for both
    freeform custom tools (tool_exec) and function tools (update_plan), replays custom_tool_call
    wire format when supported, excludes post-boundary turns, and degrades corrupt/missing args
    instead of fabricating empty {} tool arguments."""
    from backend.app_server.service import _defer_item_output  # noqa: F401
    from backend.config import LLMSettings
    from backend.conversations.models import ConversationRecord
    from backend.llm.openai_adapter import OpenAIAdapter

    js_code = 'const r = await tools.read_file({file_path: "evidence.txt"}); text(r.content);'
    plan_args = {
        "explanation": "Execute audit steps",
        "plan": [
            {"step": "Read evidence", "status": "completed"},
            {"step": "Verify output", "status": "in_progress"},
        ],
    }

    legacy_transcript: list[dict[str, Any]] = [
        {
            "id": "u_a",
            "role": "user",
            "turn_id": "turn_a",
            "content": "USER_LEGACY_KEEP_A",
        },
        {
            "id": "a_a",
            "role": "assistant",
            "turn_id": "turn_a",
            "content": "Completed Turn A.",
            "blocks": [
                {
                    "type": "tool_call",
                    "record": {
                        "id": "call_v8_exec",
                        "name": "tool_exec",
                        "args": {"code": js_code},
                        "status": "completed",
                        "isError": False,
                        "summary": "EVIDENCE_PAYLOAD_ALPHA",
                    },
                },
                {
                    "type": "tool_call",
                    "record": {
                        "id": "code_inner_read",
                        "name": "read_file",
                        "parent_tool_call_id": "call_v8_exec",
                        "args": {"file_path": "evidence.txt"},
                        "status": "completed",
                        "summary": "EVIDENCE_PAYLOAD_ALPHA",
                    },
                },
                {
                    "type": "tool_call",
                    "record": {
                        "id": "call_plan_a",
                        "name": "update_plan",
                        "args": plan_args,
                        "status": "completed",
                        "isError": False,
                        "summary": "Plan updated",
                    },
                },
                {
                    "type": "tool_call",
                    "record": {
                        "id": "call_zero_arg",
                        "name": "get_status",
                        "args": {},
                        "status": "completed",
                        "isError": False,
                        "summary": "OK",
                    },
                },
                {
                    "type": "tool_call",
                    "record": {
                        "id": "call_empty_tool_exec",
                        "name": "tool_exec",
                        # Freeform custom tool with missing/empty code must degrade, not replay {}
                        "args": {},
                        "status": "completed",
                        "summary": "CORRUPT_EMPTY_EXEC",
                    },
                },
            ],
        },
        {
            "id": "u_b",
            "role": "user",
            "turn_id": "turn_b",
            "content": "USER_LEGACY_DROP_B",
        },
        {
            "id": "a_b",
            "role": "assistant",
            "turn_id": "turn_b",
            "content": "DROP_B_REPLY",
        },
        {
            "id": "sys_compact",
            "role": "system",
            "turn_id": "turn_b",
            "content": "Compacted",
            "blocks": [{"type": "process", "itemKind": "context_compaction", "content": "Compacted"}],
        },
    ]

    async def _run() -> None:
        repo = ConversationRepository(tmp_path / "conversations")
        record = ConversationRecord(
            id="conv_a1b2c3d4e5f6",
            title="Legacy Compacted",
            workspace_root=str(tmp_path),
            transcript=legacy_transcript,
            context_snapshot={
                # Legacy compacted snapshot WITHOUT app_server_compaction_checkpoints
                "history": [
                    {"role": "user", "content": "Compacted summary mentioning USER_LEGACY_DROP_B"},
                ],
            },
            compaction_state="compacted",
        )
        repo.save_conversation(record)

        llm = _ScriptedLLM([_Step(content="After revert reply.")])
        service, session = _make_service(tmp_path, llm, repo=repo)

        # 1. Test thread/fork before reverting so we validate fork synthesis too
        fork_res = await service.handle_thread_fork(
            {"threadId": "conv_a1b2c3d4e5f6", "beforeTurnId": "turn_b"},
            session,
        )
        fork_rec = repo.get_conversation(fork_res["thread"]["id"])
        assert fork_rec is not None
        fork_hist = (fork_rec.context_snapshot or {}).get("history") or []
        fork_assistant_tc = [m for m in fork_hist if m.get("role") == "assistant" and m.get("tool_calls")]
        assert len(fork_assistant_tc) == 1
        assert [tc["id"] for tc in fork_assistant_tc[0]["tool_calls"]] == [
            "call_v8_exec",
            "call_plan_a",
            "call_zero_arg",
        ]
        assert fork_assistant_tc[0]["tool_calls"][0]["arguments"] == {"code": js_code}
        assert fork_assistant_tc[0]["tool_calls"][1]["arguments"] == plan_args
        assert fork_assistant_tc[0]["tool_calls"][2]["arguments"] == {}

        # 2. Revert the original thread before turn_b and run Turn D
        await service.handle_thread_revert(
            {"threadId": "conv_a1b2c3d4e5f6", "beforeTurnId": "turn_b"},
            session,
        )
        reverted = repo.get_conversation("conv_a1b2c3d4e5f6")
        assert reverted is not None
        assert reverted.compaction_state == "clean"
        hist = (reverted.context_snapshot or {}).get("history") or []
        assert all("USER_LEGACY_DROP_B" not in str(m.get("content") or "") for m in hist)
        assert all("DROP_B_REPLY" not in str(m.get("content") or "") for m in hist)

        # Unknown/corrupt legacy calls MUST NOT be synthesized as empty-argument tool_calls
        all_synthesized_tc_ids = [
            tc["id"] for m in hist if m.get("role") == "assistant" for tc in (m.get("tool_calls") or [])
        ]
        assert "call_empty_tool_exec" not in all_synthesized_tc_ids
        assert any(
            m.get("role") == "assistant" and "call_empty_tool_exec" in str(m.get("content") or "")
            and "degraded" in str(m.get("content") or "").lower()
            for m in hist
        )

        # Direct synthesis check for unprojected older on-disk records missing args or non-dict args
        raw_legacy_snapshot = _synthesize_clean_snapshot_from_transcript(
            [
                {"role": "user", "content": "check"},
                {
                    "role": "assistant",
                    "content": "Done.",
                    "tool_calls": [
                        {"id": "call_missing_args", "name": "legacy_mystery_tool", "summary": "OLD_RESULT"},
                        {"id": "call_list_args", "name": "update_plan", "args": ["bad"], "summary": "BAD"},
                        {"id": "call_bad_json", "name": "update_plan", "arguments": "{broken", "summary": "BAD2"},
                        {"id": "call_json_str", "name": "update_plan", "arguments": '{"explanation":"ok","plan":[]}', "summary": "OK"},
                        {"id": "call_raw_input", "name": "apply_patch", "input": "*** Begin Patch\n*** End Patch", "summary": "Patched"},
                    ],
                },
            ],
            cwd=tmp_path,
        )
        raw_hist = raw_legacy_snapshot.get("history") or []
        raw_tc_ids = [
            tc["id"] for m in raw_hist if m.get("role") == "assistant" for tc in (m.get("tool_calls") or [])
        ]
        assert raw_tc_ids == ["call_json_str", "call_raw_input"]
        raw_tcs = next(m["tool_calls"] for m in raw_hist if m.get("role") == "assistant" and m.get("tool_calls"))
        assert raw_tcs[0]["arguments"] == {"explanation": "ok", "plan": []}
        assert raw_tcs[1]["arguments"] == {"patch": "*** Begin Patch\n*** End Patch"}
        raw_provider_items = next(
            m.get("provider_items") for m in raw_hist if m.get("role") == "assistant" and m.get("tool_calls")
        )
        assert raw_provider_items == [{
            "type": "custom_tool_call",
            "call_id": "call_raw_input",
            "name": "apply_patch",
            "input": "*** Begin Patch\n*** End Patch",
        }]
        assert any(
            m.get("role") == "assistant"
            and "call_missing_args" in str(m.get("content") or "")
            and "call_list_args" in str(m.get("content") or "")
            and "call_bad_json" in str(m.get("content") or "")
            for m in raw_hist
        )

        # Start Turn D and inspect the serialized Responses API payload through OpenAIAdapter
        turn_d = await service.handle_turn_start(
            {"threadId": "conv_a1b2c3d4e5f6", "input": [{"type": "text", "text": "USER_NEW_D"}]},
            session,
        )
        await _wait_for_turn_completed(session, turn_d["turn"]["id"])
        sent_messages = llm.calls[0]

        custom_adapter = OpenAIAdapter(
            LLMSettings(
                provider="openai",
                api_key="test-key",
                model="gpt-5",
                wire_api="responses",
                supports_custom_tools=True,
            ),
        )
        wire_custom = custom_adapter._build_responses_input(sent_messages)
        v8_items = [item for item in wire_custom if item.get("call_id") == "call_v8_exec"]
        assert any(
            item.get("type") == "custom_tool_call"
            and item.get("name") == "tool_exec"
            and item.get("input") == js_code
            for item in v8_items
        )
        assert any(
            item.get("type") == "custom_tool_call_output"
            and "EVIDENCE_PAYLOAD_ALPHA" in str(item.get("output") or "")
            for item in v8_items
        )
        plan_items = [item for item in wire_custom if item.get("call_id") == "call_plan_a"]
        assert any(
            item.get("type") == "function_call"
            and item.get("name") == "update_plan"
            and '"Execute audit steps"' in str(item.get("arguments") or "")
            and '"Read evidence"' in str(item.get("arguments") or "")
            for item in plan_items
        )
        assert any(
            item.get("type") == "function_call_output"
            and "Plan updated" in str(item.get("output") or "")
            for item in plan_items
        )
        # Fallback when custom tools are disabled still carries full {"code": js_code}, never "{}"
        fn_adapter = OpenAIAdapter(
            LLMSettings(
                provider="openai",
                api_key="test-key",
                model="gpt-5",
                wire_api="responses",
                supports_custom_tools=False,
            ),
        )
        wire_fn = fn_adapter._build_responses_input(sent_messages)
        v8_fn_call = next(
            item for item in wire_fn if item.get("type") == "function_call" and item.get("call_id") == "call_v8_exec"
        )
        assert "evidence.txt" in str(v8_fn_call.get("arguments") or "")
        assert str(v8_fn_call.get("arguments") or "").strip() != "{}"

    asyncio.run(_run())


# ---------------------------------------------------------------------------
# B-RPC-ITEM-OUTPUT-DEFERRAL
# ---------------------------------------------------------------------------


def test_thread_items_list_defer_output_contract_and_items_read_fidelity(tmp_path: Path) -> None:
    """thread/items/list honors deferOutput per Codex thread_processor.rs while
    thread/items/read returns the exact full saved body."""
    from backend.app_server.protocol import JsonRpcError
    from backend.app_server.service import _defer_item_output
    from backend.conversations.models import ConversationRecord

    long_output = "A" * 50_000
    transcript: list[dict[str, Any]] = [
        {
            "id": "u_1",
            "role": "user",
            "turn_id": "turn_1",
            "content": "run checks",
            "timestamp": "2026-12-03T10:00:00Z",
        },
        {
            "id": "a_1",
            "role": "assistant",
            "turn_id": "turn_1",
            "content": "done",
            "timestamp": "2026-12-03T10:00:05Z",
            "blocks": [
                {
                    "type": "tool_call",
                    "record": {
                        "id": "cmd_ok_long",
                        "name": "run_command",
                        "args": {"command": "/bin/cat long.txt", "cwd": str(tmp_path)},
                        "status": "completed",
                        "exitCode": 0,
                        "summary": long_output,
                        "startedAtMs": 1700000001000,
                        "completedAtMs": 1700000002000,
                    },
                },
                {
                    "type": "tool_call",
                    "record": {
                        "id": "cmd_failed_7",
                        "name": "run_command",
                        "args": {"command": "exit 7", "cwd": str(tmp_path)},
                        "status": "failed",
                        "isError": True,
                        "exitCode": 7,
                        "summary": "command failed with 7",
                        "startedAtMs": 1700000002100,
                        "completedAtMs": 1700000002200,
                    },
                },
                {
                    "type": "tool_call",
                    "record": {
                        "id": "cmd_ok_empty",
                        "name": "run_command",
                        "args": {"command": "true", "cwd": str(tmp_path)},
                        "status": "completed",
                        "exitCode": 0,
                        "summary": "",
                        "startedAtMs": 1700000002300,
                        "completedAtMs": 1700000002400,
                    },
                },
                {
                    "type": "tool_call",
                    "record": {
                        "id": "dyn_outer",
                        "name": "tool_exec",
                        "args": {"code": "text('hi')"},
                        "status": "completed",
                        "summary": "DYNAMIC_BODY",
                        "startedAtMs": 1700000002500,
                        "completedAtMs": 1700000002600,
                    },
                },
            ],
        },
    ]

    async def _run() -> None:
        repo = ConversationRepository(tmp_path / "conversations")
        repo.save_conversation(
            ConversationRecord(
                id="conv_f6e5d4c3b2a1",
                title="Defer Test",
                workspace_root=str(tmp_path),
                transcript=transcript,
            )
        )
        llm = _ScriptedLLM([])
        service, session = _make_service(tmp_path, llm, repo=repo)

        # 1. Single-turn list WITH deferOutput -> only successful nonempty completed command is deferred
        deferred_res = await service.handle_thread_items_list(
            {
                "threadId": "conv_f6e5d4c3b2a1",
                "turnId": "turn_1",
                "deferOutput": {"commandExecution": True, "mcpToolCall": True},
            },
            session,
        )
        by_id = {entry["item"]["id"]: entry for entry in deferred_res["data"]}
        assert by_id["cmd_ok_long"]["outputDeferred"] is True
        assert by_id["cmd_ok_long"]["item"]["aggregatedOutput"] is None
        assert by_id["cmd_ok_long"]["item"]["exitCode"] == 0
        assert by_id["cmd_ok_long"]["completedAtMs"] == 1700000002000

        # Boundary controls MUST NOT be deferred
        assert "outputDeferred" not in by_id["cmd_failed_7"]
        assert by_id["cmd_failed_7"]["item"]["aggregatedOutput"] == "command failed with 7"
        assert "outputDeferred" not in by_id["cmd_ok_empty"]
        assert by_id["cmd_ok_empty"]["item"]["aggregatedOutput"] == ""
        assert "outputDeferred" not in by_id["dyn_outer"]
        assert by_id["dyn_outer"]["item"]["aggregatedOutput"] == "DYNAMIC_BODY"

        # 2. Same-ID thread/items/read returns the exact full 50,000-char saved body
        read_res = await service.handle_thread_items_read(
            {"threadId": "conv_f6e5d4c3b2a1", "turnId": "turn_1", "itemIds": ["cmd_ok_long"]},
            session,
        )
        assert len(read_res["data"]) == 1
        assert read_res["data"][0]["item"]["aggregatedOutput"] == long_output

        # 3. Inline control (deferOutput omitted or commandExecution=False) returns full body
        inline_res = await service.handle_thread_items_list(
            {"threadId": "conv_f6e5d4c3b2a1", "turnId": "turn_1"},
            session,
        )
        inline_by_id = {entry["item"]["id"]: entry for entry in inline_res["data"]}
        assert "outputDeferred" not in inline_by_id["cmd_ok_long"]
        assert inline_by_id["cmd_ok_long"]["item"]["aggregatedOutput"] == long_output

        disabled_res = await service.handle_thread_items_list(
            {
                "threadId": "conv_f6e5d4c3b2a1",
                "turnId": "turn_1",
                "deferOutput": {"commandExecution": False, "mcpToolCall": True},
            },
            session,
        )
        disabled_by_id = {entry["item"]["id"]: entry for entry in disabled_res["data"]}
        assert "outputDeferred" not in disabled_by_id["cmd_ok_long"]
        assert disabled_by_id["cmd_ok_long"]["item"]["aggregatedOutput"] == long_output

        # 4. No turnId filter -> deferOutput ignored per Codex thread_processor.rs
        unscoped_res = await service.handle_thread_items_list(
            {
                "threadId": "conv_f6e5d4c3b2a1",
                "deferOutput": {"commandExecution": True, "mcpToolCall": True},
            },
            session,
        )
        unscoped_by_id = {entry["item"]["id"]: entry for entry in unscoped_res["data"]}
        assert "outputDeferred" not in unscoped_by_id["cmd_ok_long"]
        assert unscoped_by_id["cmd_ok_long"]["item"]["aggregatedOutput"] == long_output

        # 5. Cold reload from fresh repository & service behaves identically
        cold_repo = ConversationRepository(tmp_path / "conversations")
        cold_service, cold_session = _make_service(tmp_path, llm, repo=cold_repo)
        cold_res = await cold_service.handle_thread_items_list(
            {
                "threadId": "conv_f6e5d4c3b2a1",
                "turnId": "turn_1",
                "deferOutput": {"commandExecution": True, "mcpToolCall": True},
            },
            cold_session,
        )
        cold_by_id = {entry["item"]["id"]: entry for entry in cold_res["data"]}
        assert cold_by_id["cmd_ok_long"]["outputDeferred"] is True
        assert cold_by_id["cmd_ok_long"]["item"]["aggregatedOutput"] is None

        # 6. Invalid deferOutput raises INVALID_PARAMS
        with pytest.raises(JsonRpcError):
            await service.handle_thread_items_list(
                {"threadId": "conv_f6e5d4c3b2a1", "turnId": "turn_1", "deferOutput": "yes"},
                session,
            )

    asyncio.run(_run())

    # 7. Unit checks for MCP tool call deferral parity with thread_processor.rs
    mcp_plain = {
        "id": "mcp_1",
        "type": "mcpToolCall",
        "server": "docs",
        "tool": "search",
        "status": "completed",
        "error": None,
        "result": {"content": [{"type": "text", "text": "big docs output"}]},
    }
    assert _defer_item_output(mcp_plain, {"commandExecution": False, "mcpToolCall": True}) is True
    assert mcp_plain["result"]["content"] == []

    mcp_codex_app = {
        "id": "mcp_2",
        "type": "mcpToolCall",
        "server": "codex_app",
        "tool": "viewer",
        "status": "completed",
        "error": None,
        "result": {"content": [{"type": "text", "text": "body"}]},
    }
    assert _defer_item_output(mcp_codex_app, {"commandExecution": False, "mcpToolCall": True}) is False

    mcp_structured = {
        "id": "mcp_3",
        "type": "mcpToolCall",
        "server": "docs",
        "tool": "search",
        "status": "completed",
        "error": None,
        "result": {
            "content": [{"type": "text", "text": "body"}],
            "structuredContent": {"k": 1},
        },
    }
    assert _defer_item_output(mcp_structured, {"commandExecution": False, "mcpToolCall": True}) is False


def test_debug_tool_failure_promotes_to_live_item_completed_while_hidden_and_private_stay_suppressed(tmp_path: Path):
    """H-RPC-DEBUG-TOOL-FAILURE-LIVE-HIDDEN: debug->timeline failure emits live item/completed once."""
    from backend.app_server.turn_bridge import _resolve_tool_result_visibility

    # 1. Pure visibility transition matrix
    assert _resolve_tool_result_visibility(
        {"visibility": "debug", "hidden": True, "private_model_only": False},
        {"visibility": "debug", "is_error": False},
    ) == ("debug", False, True)
    assert _resolve_tool_result_visibility(
        {"visibility": "debug", "hidden": True, "private_model_only": False},
        {"visibility": "timeline", "is_error": True},
    ) == ("timeline", False, False)
    for strict_vis in ("hidden", "internal", "redacted"):
        assert _resolve_tool_result_visibility(
            {"visibility": strict_vis, "hidden": True, "private_model_only": False},
            {"visibility": "timeline", "is_error": True},
        ) == (strict_vis, False, True)
    assert _resolve_tool_result_visibility(
        {"visibility": "debug", "hidden": True, "private_model_only": True},
        {"visibility": "timeline", "is_error": True},
    ) == ("timeline", True, True)
    assert _resolve_tool_result_visibility(
        {"visibility": "debug", "hidden": True, "private_model_only": False},
        {"visibility": "timeline", "is_error": True, "private_model_only": True},
    ) == ("timeline", True, True)
    assert _resolve_tool_result_visibility(
        {"visibility": "", "hidden": True, "private_model_only": False},
        {"is_error": True},
    ) == ("", False, True)

    # 2. Real-wire turn: native tool_search_call has visibility="debug" & failure_visibility="timeline"
    from types import SimpleNamespace
    from backend.llm.provider_contracts import ModelDefinition

    llm = _ScriptedLLM([
        _Step(
            tool_calls=[
                ToolCallEvent(
                    id="call_debug_ok",
                    name="tool_search",
                    arguments={"query": "read", "limit": 1},
                    native_type="tool_search_call",
                )
            ]
        ),
        _Step(
            tool_calls=[
                ToolCallEvent(
                    id="call_debug_fail",
                    name="tool_search",
                    arguments={"query": "emit", "limit": 0},
                    native_type="tool_search_call",
                )
            ]
        ),
        _Step(content="Done."),
    ])
    llm.provider_adapter_spec = SimpleNamespace(  # type: ignore[attr-defined]
        model=ModelDefinition(
            id="gpt-5.4",
            name="gpt-5.4",
            provider="openai",
            api="openai-responses",
            base_url="https://api.openai.com/v1",
            supports_search_tool=True,
        )
    )

    async def _run() -> None:
        repo = ConversationRepository(tmp_path / "conversations")
        service, session = _make_service(tmp_path, llm, repo=repo)
        started = await service.handle_thread_start({"cwd": str(tmp_path)}, session)
        tid = started["thread"]["id"]
        turn = await service.handle_turn_start(
            {"threadId": tid, "input": [{"type": "text", "text": "Run debug tools"}]},
            session,
        )
        turn_id = turn["turn"]["id"]
        completed = await _wait_for_turn_completed(session, turn_id)
        assert completed["turn"]["status"] == "completed"

        started_ids = [
            params["item"]["id"]
            for method, params in session.notifications
            if method == "item/started" and isinstance(params.get("item"), dict)
        ]
        completed_items = [
            params["item"]
            for method, params in session.notifications
            if method == "item/completed" and isinstance(params.get("item"), dict)
        ]
        completed_ids = [item["id"] for item in completed_items]

        # Debug-started calls never emit item/started
        assert "call_debug_ok" not in started_ids
        assert "call_debug_fail" not in started_ids

        # Successful debug call stays hidden; failed debug->timeline call emits live item/completed ONCE
        assert "call_debug_ok" not in completed_ids
        assert completed_ids.count("call_debug_fail") == 1
        failed_item = next(item for item in completed_items if item["id"] == "call_debug_fail")
        assert failed_item["status"] == "failed"

        # Warm and cold history reads match live visibility identically
        for label, target_service, target_session in (
            ("warm", service, session),
            ("cold", *_make_service(tmp_path, llm, repo=ConversationRepository(tmp_path / "conversations"))),
        ):
            items_res = await target_service.handle_thread_items_list(
                {"threadId": tid, "turnId": turn_id},
                target_session,
            )
            history_ids = [entry["item"]["id"] for entry in items_res["data"]]
            assert "call_debug_fail" in history_ids, f"{label} missing call_debug_fail"
            assert "call_debug_ok" not in history_ids, f"{label} leaked call_debug_ok"

    asyncio.run(_run())


