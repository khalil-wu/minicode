"""Native contextual fragment bytes survive ContextBuilder, HTTP and cold recovery.

Source: 37103d7, context-fragments/src/fragment.rs::render and
core/src/context/world_state/collaboration_mode.rs::CollaborationModeInstructions.
"""
from dataclasses import replace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tests.responses.test_source_responses_lite_chain import adapter_for


@pytest.mark.asyncio
@pytest.mark.parametrize("lite", [False, True])
@pytest.mark.parametrize("mode,owner,body", [
    ("default", "catalog", ""),
    ("plan", "catalog", " \t\r\nCatalog body 😀\n"),
    ("default", "settings", "Custom instructions without surrounding whitespace."),
    ("plan", "settings", "\r\nCustom instructions 😀\t "),
])
async def test_collaboration_body_and_authored_marker_bytes_on_actual_http_and_restore(
    tmp_path, lite, mode, owner, body,
):
    authored = "<collaboration_mode>\n\n</collaboration_mode>\r\n  Literal user text 😀\t "
    expected = "<collaboration_mode>" + body + "</collaboration_mode>"
    prompt_context = {"collaboration_mode": mode, "include_environment_context": False}
    model_messages = {"instructions_template": "Session base"}
    if owner == "catalog":
        model_messages["collaboration_modes"] = {mode: body}
        prompt_context["collaboration_mode_developer_instructions"] = "Ignored legacy settings"
    else:
        prompt_context["collaboration_mode_developer_instructions"] = body
    state = AgentState(user_message=authored, workspace_root=tmp_path, prompt_context=prompt_context)
    with RateEndpoint(root=tmp_path / "http") as server:
        adapter = adapter_for(server)
        adapter._settings = replace(adapter._settings, model_messages=model_messages)
        adapter.apply_model_request_policy(ModelRequestPolicy(model="fixture-model", use_responses_lite=lite))
        builder = ContextBuilder(llm=adapter, workspace_root=tmp_path, base_instructions="Session base")
        try:
            await builder.start_turn(authored, state)
            first = await builder.build(state)
            snapshot = builder.export_snapshot()
            restored = ContextBuilder(llm=adapter, workspace_root=tmp_path, base_instructions="Session base")
            restored.load_snapshot(snapshot)
            recovered = await restored.build(state)
            for messages in (first, await builder.build(state), recovered):
                _ = [event async for event in adapter.stream_chat(messages,
                    metadata={"thread_id": "fragment-wire", "turn_id": "fragment-turn"})]
            for request in server.requests:
                fragments = [part["text"] for item in request["input"] if item.get("role") == "developer"
                    for part in item.get("content", []) if part.get("type") == "input_text"
                    and part["text"].startswith("<collaboration_mode>")]
                assert fragments == [expected]
                user_text = [part["text"] for item in request["input"] if item.get("role") == "user"
                    for part in item.get("content", []) if part.get("type") == "input_text"]
                assert user_text[-1].endswith(authored)
            assert server.requests[0]["input"] == server.requests[1]["input"] == server.requests[2]["input"]
            assert [(message.accepted_input, message.timestamp_ms) for message in builder._history if message.is_user_input] == [
                (message.accepted_input, message.timestamp_ms) for message in restored._history if message.is_user_input]
        finally:
            await adapter.aclose()
