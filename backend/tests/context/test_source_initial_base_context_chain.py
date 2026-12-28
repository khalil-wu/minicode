"""Session base bytes reach client.rs independently of host context on real HTTP."""
from types import SimpleNamespace
from uuid import NAMESPACE_OID, uuid5

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.prompting import SYSTEM_PROMPT_DYNAMIC_BOUNDARY
from backend.agent.state import AgentState
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint
from backend.tests.responses.test_source_responses_lite_chain import adapter_for


@pytest.mark.asyncio
@pytest.mark.parametrize("lite", [False, True])
@pytest.mark.parametrize("base", ["  literal session base 😀\r\n", " ", "", "base"])
async def test_context_builder_keeps_exact_base_identity_outside_host_context(tmp_path, monkeypatch, lite, base):
    monkeypatch.setattr("backend.agent.prompting.build_static_environment_info", lambda *_: "HOST_ENVIRONMENT_FIRST")
    with RateEndpoint(root=tmp_path / "http") as server:
        adapter = adapter_for(server)
        adapter.apply_model_request_policy(ModelRequestPolicy(model="fixture-model", use_responses_lite=lite))
        builder = ContextBuilder(llm=adapter, workspace_root=tmp_path, base_instructions=base)
        state = AgentState(user_message="Authored request only.", workspace_root=tmp_path,
            prompt_context={"include_collaboration_mode_instructions": False, "include_environment_context": False})
        state.workspace_context = SimpleNamespace(get_project_summary=lambda: "HOST_PROJECT_FIRST")
        try:
            await builder.start_turn(state.user_message, state)
            first_messages = await builder.build(state)
            for messages in (first_messages, await builder.build(state)):
                _ = [event async for event in adapter.stream_chat(messages,
                    metadata={"thread_id": "source-session", "turn_id": "source-turn"})]
            for request in server.requests:
                assert "instructions" not in request
                base_items = [item for item in request["input"] if item.get("internal_chat_message_metadata_passthrough", {})
                    .get("content_item_kinds") == ["model.base_instructions"]]
                assert len(base_items) == int(bool(base))
                if base:
                    [item] = base_items
                    assert item["content"] == [{"type": "input_text", "text": base}]
                    assert item["id"] == "msg_" + str(uuid5(uuid5(NAMESPACE_OID, "source-session"), base))
                assert not any(SYSTEM_PROMPT_DYNAMIC_BOUNDARY in part.get("text", "")
                    for item in request["input"] for part in item.get("content", []))
            assert first_messages[0].role == "system" and first_messages[0].content == base
            for marker in ("HOST_ENVIRONMENT_FIRST", "HOST_PROJECT_FIRST"):
                assert any(message.role == "developer" and marker in message.content for message in first_messages)
            assert server.requests[0]["input"] == server.requests[1]["input"]
        finally:
            await adapter.aclose()
