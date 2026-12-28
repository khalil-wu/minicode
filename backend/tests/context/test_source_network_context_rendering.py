"""NetworkContext::render from the pinned original environment_context.rs."""
from dataclasses import replace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.environment_prompt import render_network_context
from backend.agent.run_context import RunContext
from backend.agent.state import AgentState
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.config_requirements import ConfigRequirements
from backend.conversations.repository import ConversationRepository
from backend.llm.base import StreamEventType
from backend.permissions.context import ToolExecutionContext
from backend.tests.compaction.test_source_manual_compaction_environment_chain import (
    CompactEndpoint,
    assert_closed_captures,
    assert_original_transcript_and_real_compactions,
    attach_manual_owner,
    environment_text,
)
from backend.tests.compaction.test_source_manual_compaction_environment_chain import (
    executor_host as original_executor_host,
)
from backend.ws.handlers.conversation import (
    _capture_manual_compaction_model,
    handle_context_compact,
)

executor_host = original_executor_host


@pytest.mark.parametrize("allowed,denied,expected", [
    ([], [], '<network enabled="true"></network>'),
    (["alpha.test", "*.example.test", "alpha.test"], ["b.test"],
        '<network enabled="true"><allowed>alpha.test,*.example.test,alpha.test</allowed><denied>b.test</denied></network>'),
    ([" ", "", " alpha.test "], ["", " block.test "],
        '<network enabled="true"><allowed> ,, alpha.test </allowed><denied>, block.test </denied></network>'),
    (["a&b<quote>\"'.test"], ["deny&<>\"'.test"],
        '<network enabled="true"><allowed>a&b<quote>"\'.test</allowed><denied>deny&<>"\'.test</denied></network>'),
    ([], ["deny.test", "deny.test"],
        '<network enabled="true"><denied>deny.test,deny.test</denied></network>'),
    (["中文.test", "é.test"], [],
        '<network enabled="true"><allowed>中文.test,é.test</allowed></network>'),
])
def test_network_context_keeps_original_domain_bytes_and_order(allowed, denied, expected):
    assert render_network_context(allowed, denied) == expected
    assert render_network_context(tuple(allowed), tuple(denied)) == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_selected_owner_network_requirements_reach_real_compact_http_and_durable_snapshot(
    executor_host, monkeypatch, tmp_path,
):
    # Typed requirements are supplied at the fixture boundary. Requirement
    # loading and native network enforcement are separate acceptance scopes.
    policy = {"domains": {"z&<>\"'.test": "allow", "a.test": "allow", "deny&<>\"'.test": "deny"}}
    expected = '<network enabled="true"><allowed>a.test,z&<>"\'.test</allowed><denied>deny&<>"\'.test</denied></network>'
    with CompactEndpoint() as endpoint:
        current = await attach_manual_owner(executor_host, monkeypatch, tmp_path, endpoint)
        stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user"), {"llm": {"provider": "openai",
            "openai": {"model": "alpha", "available_models": ["alpha", "beta"], "wire_api": "responses"}}}),),
            requirements=ConfigRequirements(raw={"network": policy}))
        current.session.config = replace(current.session.config, config_layer_stack=stack)
        await handle_context_compact(current.session, {"conversation_id": current.before.id})
        assert [path for path, _ in endpoint.requests] == ["/v1/responses/compact"]
        parts = environment_text(endpoint.requests[0][1])
        assert len(parts) == 1 and expected in parts[0]
        after = current.session.conversation_repo.get_conversation(current.before.id)
        assert_original_transcript_and_real_compactions(after, current.before)
        assert after.context_snapshot["needs_post_compaction_environment_context"]
        reopened = ConversationRepository(current.controller / "conversations").get_conversation(after.id)
        assert reopened.context_snapshot == after.context_snapshot
        execution, workspace, _ = _capture_manual_compaction_model(current.session, reopened, after.id)
        cold = ContextBuilder(llm=execution.llm, agent_settings=execution.config.agent,
            conversation_id=after.id, workspace_root=workspace)
        cold.load_snapshot(reopened.context_snapshot)
        execution = cold.bind_context_window_model(execution, startup=True)
        run_context = RunContext(context_builder=cold, thread_environments=executor_host.owner,
            model_execution=execution, active_model_execution=execution)
        context = ToolExecutionContext(permission=current.session.permission_context,
            session_id=current.session.session_id, conversation_id=after.id, workspace_root=workspace,
            llm=execution.llm, run_context=run_context)
        try:
            await run_context.capture_turn_environments()
            cold.bind_tool_context(context)
            state = AgentState(user_message="Continue after cold restore", conversation_id=after.id,
                workspace_root=workspace)
            await cold.start_turn(state.user_message, state)
            messages = await cold.build(state)
            events = [event async for event in execution.llm.stream_chat(messages, [])]
            assert any(event.type == StreamEventType.DONE for event in events)
            assert not any(event.type == StreamEventType.ERROR for event in events)
            assert endpoint.requests[-1][0] == "/v1/responses"
            assert any(expected in part for part in environment_text(endpoint.requests[-1][1]))
        finally:
            await run_context.close_environment_snapshots()
            await execution.llm.aclose()
        assert_closed_captures(current.captures)
        assert not executor_host.owner.closed
        assert current.foreign.thread_environments is None
