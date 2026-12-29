from __future__ import annotations

from pathlib import Path

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState, ToolCallRecord
from backend.tools.base import ToolResult


def _make_plan_record(
    tool_call_id: str,
    plan: object,
    *,
    status: str = "success",
    explanation: str | None = None,
) -> ToolCallRecord:
    tool_input: dict[str, object] = {"plan": plan}
    if explanation is not None:
        tool_input["explanation"] = explanation
    return ToolCallRecord(
        tool_call_id=tool_call_id,
        tool_name="update_plan",
        tool_input=tool_input,
        status=status,
    )


def test_latest_plan_snapshot_stops_at_cleared_empty_plan() -> None:
    state = AgentState(user_message="clear plan", conversation_id="conv-plan-clear")
    state.tool_calls.append(
        _make_plan_record(
            "call-1",
            [{"step": "OWNED_OLD_PENDING_ALPHA", "status": "in_progress"}],
            explanation="Initial checklist",
        )
    )
    state.tool_calls.append(_make_plan_record("call-2", [], explanation="Cleared checklist"))

    assert ContextBuilder._latest_plan_snapshot(state) is None


def test_latest_plan_snapshot_handles_replace_consecutive_clear_invalid_and_cancelled() -> None:
    # Replacement keeps the newest non-empty plan.
    replaced = AgentState(user_message="replace", conversation_id="conv-replace")
    replaced.tool_calls.extend([
        _make_plan_record("c1", [{"step": "Old step", "status": "in_progress"}], explanation="Old"),
        _make_plan_record("c2", [{"step": "New step", "status": "pending"}], explanation="New"),
    ])
    assert ContextBuilder._latest_plan_snapshot(replaced) == {
        "plan": [{"step": "New step", "status": "pending"}],
        "explanation": "New",
    }

    # Consecutive clears remain empty.
    consecutive = AgentState(user_message="clear twice", conversation_id="conv-double-clear")
    consecutive.tool_calls.extend([
        _make_plan_record("c1", [{"step": "Old step", "status": "pending"}]),
        _make_plan_record("c2", []),
        _make_plan_record("c3", []),
    ])
    assert ContextBuilder._latest_plan_snapshot(consecutive) is None

    # Rejected invalid clear (status="error") retains previous valid plan.
    invalid_clear = AgentState(user_message="invalid", conversation_id="conv-invalid-clear")
    invalid_clear.tool_calls.extend([
        _make_plan_record("c1", [{"step": "Keep me", "status": "in_progress"}], explanation="Valid"),
        _make_plan_record("c2", "not-a-list", status="error"),
    ])
    assert ContextBuilder._latest_plan_snapshot(invalid_clear) == {
        "plan": [{"step": "Keep me", "status": "in_progress"}],
        "explanation": "Valid",
    }

    # Cancelled clear (status="cancelled") retains previous valid plan.
    cancelled_clear = AgentState(user_message="cancel", conversation_id="conv-cancel-clear")
    cancelled_clear.tool_calls.extend([
        _make_plan_record("c1", [{"step": "Still active", "status": "in_progress"}]),
        _make_plan_record("c2", [], status="cancelled"),
    ])
    assert ContextBuilder._latest_plan_snapshot(cancelled_clear) == {
        "plan": [{"step": "Still active", "status": "in_progress"}],
    }


def test_post_compaction_clear_retires_stale_plan_note_and_survives_repeated_compaction_and_reopen(
    tmp_path: Path,
) -> None:
    cb = ContextBuilder(conversation_id="conv-recompact", workspace_root=tmp_path)
    state = AgentState(
        user_message="compact twice",
        conversation_id="conv-recompact",
        workspace_root=tmp_path,
        prompt_context={"workspace_root": str(tmp_path)},
    )
    state.tool_calls.append(
        _make_plan_record(
            "call-1",
            [{"step": "OWNED_OLD_PENDING_ALPHA", "status": "in_progress"}],
            explanation="Old rationale",
        )
    )

    # First compaction captures Active plan snapshot + simulated command state.
    cb._restore_recent_files_after_compaction(state)
    structured_notes = [n for n in cb._persistent_notes if n.get("kind") == "post_compaction_structured_state"]
    assert len(structured_notes) == 1
    assert "OWNED_OLD_PENDING_ALPHA" in structured_notes[0]["content"]

    # Append a companion Owned command state block to verify surgical retirement.
    structured_notes[0]["content"] += (
        "\n\n### Owned command state\n"
        "This is structured session state restored after compaction.\n"
        "```json\n[{\"command_id\": \"cmd-keep\"}]\n```"
    )

    # Model clears plan via successful update_plan({plan: []}).
    state.tool_calls.append(_make_plan_record("call-2", []))
    cb.append_tool_result("call-2", "update_plan", ToolResult(content="Plan updated"))

    # Even BEFORE a second compaction, stale Active plan snapshot is retired while Owned command state remains.
    remaining_notes = [n for n in cb._persistent_notes if n.get("kind") == "post_compaction_structured_state"]
    assert len(remaining_notes) == 1
    assert "Active plan snapshot" not in remaining_notes[0]["content"]
    assert "OWNED_OLD_PENDING_ALPHA" not in remaining_notes[0]["content"]
    assert "Owned command state" in remaining_notes[0]["content"]
    assert "cmd-keep" in remaining_notes[0]["content"]

    # Second compaction must not resurrect the cleared plan.
    cb._restore_recent_files_after_compaction(state)
    all_notes_text = "\n".join(str(n.get("content") or "") for n in cb._persistent_notes)
    assert "Active plan snapshot" not in all_notes_text
    assert "OWNED_OLD_PENDING_ALPHA" not in all_notes_text
    assert "Old rationale" not in all_notes_text

    # Reopen / cold reload into a fresh ContextBuilder must also not contain the cleared plan.
    exported = cb.export_snapshot()
    reopened = ContextBuilder(conversation_id="conv-recompact", workspace_root=tmp_path)
    reopened.load_snapshot(exported)
    reopened_notes_text = "\n".join(str(n.get("content") or "") for n in reopened._persistent_notes)
    assert "Active plan snapshot" not in reopened_notes_text
    assert "OWNED_OLD_PENDING_ALPHA" not in reopened_notes_text
