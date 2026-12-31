"""Desktop 49173 async user tools, from native model catalog to the transcript."""
import asyncio
import hashlib
import json

import pytest

from backend.agent.turn_state import complete_agent_message_block
from backend.conversations.public_projection import project_public_transcript_message
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.llm_provider_helpers import parse_native_model_catalog
from backend.tools.agent_user_tools import RequestUserInputAsyncTool, SendMessageToUserAsyncTool
from backend.tools.registry import ToolRegistry
from backend.tools.toolsets import ToolsetPolicy


def _policy(tools):
    model = {
        "slug": "test-async", "display_name": "Test", "supported_reasoning_levels": [],
        "shell_type": "unified_exec", "visibility": "list", "supported_in_api": True,
        "priority": 1, "support_verbosity": False, "truncation_policy": {"mode": "bytes", "limit": 10000},
        "experimental_supported_tools": ["request_user_input_async", "send_message_to_user_async"],
        "model_messages": {"instructions_template": "Test", "tools": tools},
    }
    decoded, = parse_native_model_catalog({"models": [model]}, explicit=True)
    return ToolsetPolicy(model_messages=decoded["model_messages"])


def test_native_catalog_keeps_question_and_message_overrides_independent_across_models():
    registry = ToolRegistry()
    question = RequestUserInputAsyncTool()
    message = SendMessageToUserAsyncTool()
    for tool in (question, message):
        registry.register(tool)

    def schemas(tools):
        items = registry.get_schemas(toolset_policy=_policy(tools))
        return {item["function"]["name"]: item["function"] for item in items}

    bundled = schemas({})
    # Verbatim descriptions in 0.180.0-alpha.5.1 at offsets 247356174 and 245350189.
    assert hashlib.sha256(bundled[question.name]["description"].encode()).hexdigest() == (
        "f7f47603a91513a78276c4091cd758ee99ca47e625bd7b0f4a8b305cebfa575c")
    assert hashlib.sha256(bundled[message.name]["description"].encode()).hexdigest() == (
        "be3cbbe88b008d789cc4a67677a5fd380bcd71987efff48f3048b0351830c868")
    questions = {"type": "object", "properties": {"questions": {"type": "array", "minItems": 2}}}
    content = {"type": "object", "properties": {"message": {"type": "string", "description": "Update"}}}
    legacy = {"description": "Ask", "parameters": json.dumps(questions)}
    modern = {"description": "Send", "parameters": json.dumps(content)}
    custom = schemas({"send_user_message_async": legacy, "send_message_to_user_async": modern})
    assert custom[question.name] == {"name": question.name, "description": "Ask", "parameters": questions}
    assert custom[message.name] == {"name": message.name, "description": "Send", "parameters": content}
    assert schemas({"send_user_message_async": legacy})[message.name] == bundled[message.name]
    assert schemas({"send_message_to_user_async": modern})[question.name] == bundled[question.name]
    assert schemas({}) == bundled


@pytest.mark.parametrize("entry", [{"description": []}, {"parameters": {}}, "bad"])
@pytest.mark.parametrize("key", ["send_user_message_async", "send_message_to_user_async"])
def test_native_async_overrides_require_strings(key, entry):
    with pytest.raises(ValueError, match="failed to decode models response"):
        _policy({key: entry})


@pytest.mark.parametrize("raw", ["{", '{"type":"array"}', '{"type":"object","properties":{"message":42}}'])
def test_invalid_async_message_parameters_retain_description_and_restore_bundled_schema(raw):
    policy = _policy({"send_message_to_user_async": {"description": "Update", "parameters": raw}})
    tool = SendMessageToUserAsyncTool()
    schema = tool.model_schema_for_policy(policy)
    assert schema.description == "Update"
    assert schema.parameters == tool.get_schema().parameters
    assert schema.parameters["properties"]["message"]["description"] == (
        "The concise question or update to send to the user.")


def test_message_rejects_blank_input_then_projects_one_async_update_without_questions():
    async def run():
        events = []

        async def emit(kind, data):
            events.append((kind, data))

        context = ToolExecutionContext(permission=PermissionContext(), tool_call_id="update-1", emit_event=emit)
        tool = SendMessageToUserAsyncTool()
        rejected = await tool.execute({"message": " \t\n"}, context)
        assert rejected.is_error and "message must not be empty" in rejected.content
        assert events == []
        result = await tool.execute({"message": "已完成核对"}, context)
        assert json.loads(result.content) == {"accepted": True}
        assert [kind for kind, _ in events] == ["item.started", "item.completed"]
        blocks = []
        complete_agent_message_block(blocks, events[-1][1]["item"])
        restored = project_public_transcript_message(
            {"id": "assistant", "role": "assistant", "content": "", "blocks": blocks})
        block, = restored["blocks"]
        assert block["delivery"] == "async" and block["content"] == "已完成核对"
        assert not block.get("questions")

    asyncio.run(run())
