from __future__ import annotations

import asyncio
import json

import pytest

from backend.artifact.store import ArtifactStore
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.tests.code_execution.test_code_execution import FixtureTool, ScriptModel, run_model
from backend.tools.agent_tools import TaskTool
from backend.tools.base import ToolResult
from backend.tools.code_execution import ToolExecTool, ToolWaitTool, _present_result
from backend.tools.registry import ToolRegistry
from backend.tools.schema import code_mode_parameters
from backend.tools.search_tools import GrepFilesTool
from backend.tools.toolsets import ToolsetPolicy


@pytest.mark.parametrize("body", ["source line\n" * 3000, '\\"\t\n' * 4000], ids=["multiline", "json-escaping"])
def test_large_code_output_preserves_content_and_exact_receipt(tmp_path, body):
    async def scenario():
        output = json.dumps("SOURCE_BEGIN\n" + body + "\nSOURCE_END")
        model = ScriptModel(f"text({output});", max_output_tokens=128)
        state, _, _, events, _ = await run_model(tmp_path, model)
        assert state.terminal_status == "completed"
        receipt = model.reports[-1]
        assert "SOURCE_BEGIN" in receipt["output_preview"]
        assert "SOURCE_END" in receipt["output_preview"]
        assert "First line exceeds" not in receipt["output_preview"]
        result = next(event for event in events if event.type == "tool_result" and event.data["id"] == "script-parent")
        assert len(result.data["summary"]) <= 512
        assert receipt["artifact_id"].startswith("art_")
        assert receipt["cell_id"].startswith("cell_")
    asyncio.run(scenario())


def test_code_mode_directory_refreshes_when_nested_tools_change():
    registry = ToolRegistry()
    registry.register(ToolExecTool())
    registry.register(ToolWaitTool())
    policy = ToolsetPolicy(code_mode_only=True)

    def description():
        schemas = registry.get_schemas(toolset_policy=policy)
        return next(item["function"]["description"] for item in schemas if item["function"]["name"] == "tool_exec")

    assert "rows(" not in description()
    registry.register(FixtureTool())
    assert "rows(" in description()
    registry.unregister("rows")
    assert "rows(" not in description()
    assert "tool_exec" not in {item["function"]["name"] for item in registry.get_schemas(toolset_policy=ToolsetPolicy(code_mode_enabled=False))}
    assert "tool_wait" not in {item["function"]["name"] for item in registry.get_schemas(toolset_policy=ToolsetPolicy(code_mode_enabled=False))}


def test_unavailable_cell_keeps_recovery_receipt_when_outcomes_are_large(tmp_path):
    async def scenario():
        store = ArtifactStore(storage_dir=tmp_path / "artifacts")
        report = {"cell_id": "lost-cell", "status": "unavailable", "error": "Inspect recorded outcomes before retrying writes.", "completed_tools": [{"output": "x" * 10000}]}
        result = await _present_result(ToolResult(json.dumps(report), is_error=True, status="failed", runtime_metadata={"code_cell": report}),
                                       ToolExecutionContext(permission=PermissionContext(), artifact_store=store), 128, "tool_wait")
        preview = json.loads(result.content)
        assert preview["cell_id"] == "lost-cell"
        assert preview["status"] == "unavailable"
        assert "Inspect recorded outcomes" in preview["output_preview"]
        assert result.is_error and result.artifact_id
        store.shutdown()
    asyncio.run(scenario())


def test_nested_directory_preserves_task_object_and_alternative_required_fields(tmp_path):
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        signature = code_mode_parameters(TaskTool(artifact_store=artifacts, workspace_root=tmp_path).get_schema().parameters)
    finally:
        artifacts.shutdown()
    assert "description: string" in signature
    assert "prompt: string" in signature
    assert "parallel_tasks: Array<{" in signature
    assert '"general-purpose" | "explore" | "plan"' in signature
    assert "write_scope?: Array<string>" in signature
    assert "run_in_background?: boolean" in signature


def test_code_mode_directory_never_emits_invalid_javascript_property_names():
    signature = code_mode_parameters(GrepFilesTool().model_schema().parameters)
    assert '"-n"' not in signature
    assert "line_numbers?: boolean" in signature
    assert "before_context?: number" in signature
    legacy = code_mode_parameters(GrepFilesTool().get_schema().parameters)
    assert '"-n"?: boolean' in legacy
