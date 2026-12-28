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
from backend.tests.sandbox.test_native_exec_policy_chain import setup
from backend.tests.plugins.test_source_plugin_runtime_prompt_chain import RateEndpoint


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
                if message.content_kind in {'permissions.instructions', 'collaboration_mode.instructions'}]
            assert [message.content_kind for message in updates] == [
                'permissions.instructions', 'collaboration_mode.instructions']
            assert updates[0].content == expected_permissions
            tagged = [item for item in second[len(first):] if set(item.get('internal_chat_message_metadata_passthrough', {})
                .get('content_item_kinds', [])).intersection({'permissions.instructions', 'collaboration_mode.instructions'})]
            assert [item['internal_chat_message_metadata_passthrough']['content_item_kinds'] for item in tagged] == [
                ['permissions.instructions'], ['collaboration_mode.instructions']]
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


@pytest.mark.asyncio
@pytest.mark.parametrize('lite', [False, True])
@pytest.mark.parametrize('permissions_enabled', [False, True])
async def test_initial_agents_permissions_and_collaboration_keep_native_roles_and_attribution(tmp_path, monkeypatch, lite, permissions_enabled):
    host = setup(tmp_path, approval_policy='on-request')
    from backend.agent import instruction_discovery
    (host.workspace / '.git').mkdir()
    monkeypatch.setattr(instruction_discovery, 'get_minicode_config_home_dir', lambda: host.home)
    instruction_discovery.clear_guideline_cache()
    (host.workspace / 'AGENTS.md').write_text('SOURCE_AGENT_MARKER\n')
    with RateEndpoint() as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key='fixture', provider='custom', provider_name='OpenAI',
            model='source-exec-model', base_url=endpoint.url, wire_api='responses', responses_websocket=False))
        adapter.configure_content_item_kinds(True)
        adapter.apply_model_request_policy(ModelRequestPolicy(model='source-exec-model', use_responses_lite=lite))
        execution = replace(host.snapshot, llm=adapter)
        context = replace(host.context, model_execution=execution,
            run_context=replace(host.context.run_context, model_execution=execution))
        builder = ContextBuilder(llm=adapter, workspace_root=host.workspace,
            conversation_id=context.conversation_id, base_instructions='Native initial source base.\n')
        builder.bind_tool_context(context)
        builder.bind_context_window_model(execution)
        state = AgentState(user_message='Only the authored request.', workspace_root=host.workspace,
            prompt_context={'collaboration_mode': 'default', 'include_permissions_instructions': permissions_enabled})
        try:
            user = await builder.start_turn(state.user_message, state)
            builder.record_admitted_user_input(user, text=state.user_message, turn_id=context.turn_id,
                message_id='source-initial-user', acceptance_order=23)
            messages = await builder.build(state)
            _ = [event async for event in adapter.stream_chat(messages,
                metadata={'thread_id': context.conversation_id, 'turn_id': context.turn_id})]
            wire = endpoint.requests[-1]['input']
            def kind(item):
                return item.get('internal_chat_message_metadata_passthrough', {}).get('content_item_kinds', [])
            base = wire[0]
            assert kind(base) == ['model.base_instructions'] and base['id'].startswith('msg_')
            assert '<permissions instructions>' not in base['content'][0]['text']
            assert 'SOURCE_AGENT_MARKER' not in base['content'][0]['text']
            agents = [(i, item) for i, item in enumerate(wire) if kind(item) == ['agents_md.instructions']]
            assert len(agents) == 1
            agents_index, agents_item = agents[0]
            assert agents_item['role'] == 'user'
            assert agents_item['content'][0]['text'].startswith(f'# AGENTS.md instructions for {host.workspace}\n\n<INSTRUCTIONS>\n')
            assert agents_item['content'][0]['text'].endswith('\n</INSTRUCTIONS>')
            assert 'already been loaded by MiniCode' not in agents_item['content'][0]['text']
            permissions = [(i, item) for i, item in enumerate(wire) if kind(item) == ['permissions.instructions']]
            assert len(permissions) == int(permissions_enabled)
            [(collab_index, collab_item)] = [(i, item) for i, item in enumerate(wire) if kind(item) == ['collaboration_mode.instructions']]
            [(user_index, user_item)] = [(i, item) for i, item in enumerate(wire) if item.get('id') == user.accepted_input['model_item_id']]
            # Codex 37103d7f session/mod.rs:5245-5319 emits the developer
            # bundle before contextual user fragments, including AGENTS.md.
            assert 0 < collab_index < agents_index < user_index
            assert collab_item['role'] == 'developer' and user_item['content'][0]['text'] == state.user_message
            if permissions_enabled:
                [(permission_index, permission_item)] = permissions
                assert 0 < permission_index < collab_index < agents_index
                assert permission_item['role'] == 'developer'
                assert permission_item['content'][0]['text'] == permission_instructions(context)
            for item, provenance in [(agents_item, {'type': 'agents_md'}),
                (collab_item, {'type': 'harness', 'hook': False}),
                *[(item, {'type': 'harness', 'hook': False}) for _, item in permissions]]:
                metadata = item['internal_chat_message_metadata_passthrough']
                if lite:
                    assert metadata['content_item_metadata'] == [{'provenance': provenance}]
                else:
                    assert 'content_item_metadata' not in metadata
            assert sum(item['content'][0].get('text', '').count(state.user_message) for item in wire if item.get('type') == 'message') == 1
        finally:
            await adapter.aclose()
