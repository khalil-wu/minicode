from __future__ import annotations

from backend.agent.tool_events import status_for_result
from backend.agent.tool_execution import _execution_exception_result
from backend.agent.tool_projection import display_summary_for_result
from backend.llm.base import ToolCallEvent
from backend.llm.json_repair import repair_tool_json
from backend.tools.base import ToolResult


def test_partial_apply_patch_result_is_not_labelled_completed():
    summary = display_summary_for_result(ToolCallEvent(id='patch', name='apply_patch', arguments={}),
        ToolResult(content='One file committed and another edit failed.', status='partial'), status='partial')
    assert summary == 'apply_patch'
    assert status_for_result(ToolResult(content='One file committed and another edit failed.', status='partial')) == 'partial'


def test_interrupted_child_state_maps_to_stopped_tool_outcome():
    assert status_for_result(ToolResult(content="The worker was interrupted.", status="interrupted")) == "cancelled"
    # A successfully queued or accepted control operation is finished even
    # though the delegated worker has not started yet.
    assert status_for_result(ToolResult(content="Queued for the worker.", status="pending")) == "success"


def test_json_repair_never_trims_provider_bytes() -> None:
    raw = '{"command":"rm -rf /tmp/x --dry-run" trailing'

    assert repair_tool_json(raw) is None


def test_exception_message_is_model_visible() -> None:
    """cc toolExecution surfaces the exception message to the model (it needs
    it to self-correct); the full chain stays in developer_detail."""
    exc = OSError("disk quota exceeded")
    result = _execution_exception_result(exc)

    assert "disk quota exceeded" in result.content
    assert result.is_error is True
