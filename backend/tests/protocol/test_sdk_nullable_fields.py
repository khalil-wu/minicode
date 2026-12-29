from __future__ import annotations

from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[3]


@pytest.mark.asyncio
async def test_sdk_nullable_annotation_accepts_explicit_null():
    from jsonschema import Draft202012Validator

    from backend.agent.tool_execution import _authorize_final_tool_request
    from backend.config import PermissionSettings
    from backend.llm.base import ToolCallEvent
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import ToolExecutionContext
    from backend.sdk import create_tool_registry, tool
    from backend.tools.base import validate_tool_input
    from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy

    calls = []

    @tool(name="audit_nullable")
    def nullable(value: str | None = None):
        calls.append(value)
        return value

    registry = create_tool_registry(nullable)
    checker = PermissionChecker(PermissionSettings(auto_allow=["audit_nullable"]), workspace_root=ROOT)
    permission = checker.build_context(mode="confirm")
    context = ToolExecutionContext(permission=permission, workspace_root=ROOT, tool_registry=registry,
        metadata={ACTIVE_TOOLSET_POLICY_METADATA_KEY: ToolsetPolicy.default()})
    assert nullable.get_schema().parameters["properties"]["value"]["type"] == ["string", "null"]
    assert nullable.get_execution_schema().parameters["properties"]["value"]["type"] == ["string", "null"]
    assert not validate_tool_input(nullable, {"value": None})
    result = await _authorize_final_tool_request(
        ToolCallEvent(id="audit-nullable", name="audit_nullable", arguments={"value": None}),
        tool_registry=registry, permission_checker=checker, permission_context=permission, tool_ctx=context)
    assert not result.error, result.error
    schema = registry.get_tool_schema("audit_nullable", toolset_policy=ToolsetPolicy.default(),
        permission_checker=checker, permission_context=permission)
    responses = OpenAIAdapter._convert_tools_to_responses_format([schema])
    chat = OpenAIAdapter._normalize_chat_tools([schema])
    assert Draft202012Validator(responses[0]["parameters"]).is_valid({"value": None})
    assert Draft202012Validator(chat[0]["function"]["parameters"]).is_valid({"value": None})
    assert calls == []
