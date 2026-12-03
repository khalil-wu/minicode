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
    """Turn A (read_file with marker + final reply) -> Turn B -> manual compact -> revert before B -> Turn D."""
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
                    name="read_file",
                    arguments={"file_path": str(evidence)},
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
        started = await service.handle_thread_start({"cwd": str(tmp_path)}, session)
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
