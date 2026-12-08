from copy import deepcopy
from dataclasses import replace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.config import LLMSettings
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.base import StreamEventType
from backend.permissions.prompt import permission_instructions
from backend.tests.test_native_exec_policy_chain import setup
from backend.tests.test_source_plugin_runtime_prompt_chain import RateEndpoint


@pytest.mark.asyncio
@pytest.mark.parametrize('cold', [False, True])
@pytest.mark.parametrize('lite', [False, True])
async def test_frozen_and_cold_permission_collaboration_changes_keep_native_order_on_actual_wire(tmp_path, cold, lite):
    host = setup(tmp_path, approval_policy='on-request')
    with RateEndpoint() as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key='fixture', provider='custom', provider_name='OpenAI',
            model='source-exec-model', base_url=endpoint.url, wire_api='responses', responses_websocket=False))
        adapter.configure_content_item_kinds(True)
        adapter.apply_model_request_policy(ModelRequestPolicy(model='source-exec-model', use_responses_lite=lite))
        execution = replace(host.snapshot, llm=adapter)
        context = replace(host.context, model_execution=execution,
            run_context=replace(host.context.run_context, model_execution=execution))
        builder = ContextBuilder(llm=adapter, workspace_root=host.workspace,
            conversation_id=context.conversation_id, base_instructions='Native ordered source base.\n')
        builder.bind_tool_context(context)
        builder.bind_context_window_model(execution)
        state = AgentState(user_message='Keep this exact source request 😀.', workspace_root=host.workspace,
            prompt_context={'collaboration_mode': 'default'})
        try:
            user = await builder.start_turn(state.user_message, state)
            builder.record_admitted_user_input(user, text=state.user_message, turn_id=context.turn_id,
                message_id='source-ordered-user', acceptance_order=19)
            async def request(current):
                messages = await current.build(state)
                before = deepcopy(messages)
                events = [event async for event in adapter.stream_chat(messages,
                    metadata={'thread_id': context.conversation_id, 'turn_id': context.turn_id})]
                assert events[-1].type == StreamEventType.DONE and messages == before
                return deepcopy(endpoint.requests[-1]['input'])
            first = await request(builder)
            original_snapshot = deepcopy(builder.export_snapshot())
            original_history = deepcopy(builder._history)
            accepted = deepcopy(user.accepted_input)
            if cold:
                restored = ContextBuilder(llm=adapter, workspace_root=host.workspace,
                    conversation_id=context.conversation_id, base_instructions='Native ordered source base.\n')
                restored.load_snapshot(deepcopy(original_snapshot))
                restored.bind_tool_context(context)
                restored.bind_context_window_model(execution)
                builder = restored
            context = replace(context, permission=replace(context.permission, approval_policy='never'))
            builder.bind_tool_context(context)
            state.prompt_context['collaboration_mode'] = 'plan'
            expected_permissions = permission_instructions(context)
            second = await request(builder)
            updates = [message for message in builder._history[len(original_history):]
                if message.content_kind in {'world_state.permissions', 'world_state.collaboration_mode'}]
            assert [message.content_kind for message in updates] == [
                'world_state.permissions', 'world_state.collaboration_mode']
            assert updates[0].content == expected_permissions
            tagged = [item for item in second if set(item.get('internal_chat_message_metadata_passthrough', {})
                .get('content_item_kinds', [])).intersection({'world_state.permissions', 'world_state.collaboration_mode'})]
            assert [item['internal_chat_message_metadata_passthrough']['content_item_kinds'] for item in tagged] == [
                ['world_state.permissions'], ['world_state.collaboration_mode']]
            assert [item['content'][0]['text'] for item in tagged] == [message.content for message in updates]
            assert second[:len(first)] == first
            assert [item for item in second if item.get('id') == accepted['model_item_id']] == [
                item for item in first if item.get('id') == accepted['model_item_id']]
            assert [(message.content, message.timestamp_ms, message.accepted_input) for message in builder._history if message.is_user_input] == [
                (message.content, message.timestamp_ms, message.accepted_input) for message in original_history if message.is_user_input]
            third = await request(builder)
            assert third == second
        finally:
            await adapter.aclose()
