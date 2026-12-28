"""Native AGENTS section cases and actual ordinary/Lite cold HTTP lifecycle."""
from copy import deepcopy
from dataclasses import replace

import pytest

from backend.agent.agents_md_world_state import AgentsMdState, matches_legacy_agents_md_fragment
from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.state import AgentState
from backend.config import LLMSettings
from backend.llm.base import StreamEventType
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.sandbox.test_native_exec_policy_chain import setup
from backend.tests.plugins.test_source_plugin_runtime_prompt_chain import RateEndpoint


@pytest.mark.parametrize('previous,current,snapshot,body', [
    ('absent', AgentsMdState(), {}, None),
    ('absent', AgentsMdState(text='formatter'), {'text': 'formatter'}, 'formatter'),
    (AgentsMdState(text='formatter'), AgentsMdState(text='formatter'), None, None),
    (AgentsMdState(text='old'), AgentsMdState('/repo', 'new'), {'directory': '/repo', 'text': 'new'},
        'These AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\nnew'),
    (AgentsMdState(text='new'), AgentsMdState(), {}, 'The previously provided AGENTS.md instructions no longer apply.'),
    ('unknown', AgentsMdState(text='new'), {'text': 'new'},
        'These AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\nnew'),
    ('unknown', AgentsMdState(), {}, 'The previously provided AGENTS.md instructions no longer apply.'),
    (AgentsMdState('/old', 'same'), AgentsMdState('/new', 'same'), {'directory': '/new', 'text': 'same'},
        'These AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\nsame'),
])
def test_native_agents_md_section_snapshot_cases(previous, current, snapshot, body):
    actual_snapshot, fragment = current.render_diff(previous)
    assert actual_snapshot == snapshot
    if body is None:
        assert fragment is None
    else:
        directory = f' for {current.directory}' if current.text is not None and current.directory is not None else ''
        assert fragment.content == f'# AGENTS.md instructions{directory}\n\n<INSTRUCTIONS>\n{body}\n</INSTRUCTIONS>'
        assert fragment.role == 'user' and fragment.is_user_input is False and fragment.accepted_input is None
        assert fragment.content_kind == 'agents_md.instructions'
        assert fragment.content_metadata == {'provenance': {'type': 'agents_md'}}


def test_native_snapshot_deserialization_and_legacy_matcher_do_not_create_attribution():
    assert AgentsMdState.from_snapshot({}) == AgentsMdState()
    assert AgentsMdState.from_snapshot({'text': None, 'directory': None}) == AgentsMdState()
    assert AgentsMdState.from_snapshot({'text': False}) is None
    assert AgentsMdState.from_snapshot('old hash') is None
    legacy = '\u2003# AGENTS.md INSTRUCTIONS for /repo\n\n<INSTRUCTIONS>\nold\n</instructions>\u3000'
    assert matches_legacy_agents_md_fragment('user', legacy)
    assert not matches_legacy_agents_md_fragment('developer', legacy)
    assert not matches_legacy_agents_md_fragment('user', 'plain authored request')
    assert not matches_legacy_agents_md_fragment('user', '\x1c' + legacy)


@pytest.mark.asyncio
@pytest.mark.parametrize('cold', [False, True])
@pytest.mark.parametrize('lite', [False, True])
async def test_actual_host_refresh_replacement_removal_cold_restore_and_new_window(tmp_path, monkeypatch, cold, lite):
    host = setup(tmp_path, approval_policy='on-request')
    from backend.agent import instruction_discovery

    (host.workspace / '.git').mkdir()
    monkeypatch.setattr(instruction_discovery, 'get_minicode_config_home_dir', lambda: host.home)
    instruction_discovery.clear_guideline_cache()
    agents_file = host.home / 'AGENTS.md'
    agents_file.write_text('ORIGINAL_HOST_INSTRUCTION 😀\n')
    with RateEndpoint() as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key='fixture', provider='custom', provider_name='OpenAI',
            model='source-exec-model', base_url=endpoint.url, wire_api='responses', responses_websocket=False))
        adapter.configure_content_item_kinds(True)
        adapter.apply_model_request_policy(ModelRequestPolicy(model='source-exec-model', use_responses_lite=lite))
        execution = replace(host.snapshot, llm=adapter)
        context = replace(host.context, model_execution=execution,
            run_context=replace(host.context.run_context, model_execution=execution))
        def make_builder(snapshot=None):
            current = ContextBuilder(llm=adapter, workspace_root=host.workspace,
                conversation_id=context.conversation_id, base_instructions='Native AGENTS chain base.\n')
            if snapshot is not None:
                current.load_snapshot(deepcopy(snapshot))
            current.bind_tool_context(context)
            current.bind_context_window_model(execution)
            return current
        builder = make_builder()
        state = AgentState(user_message='Keep the exact authored request.', workspace_root=host.workspace,
            prompt_context={'include_permissions_instructions': False, 'include_collaboration_mode_instructions': False})
        try:
            admitted = await builder.start_turn(state.user_message, state)
            builder.record_admitted_user_input(admitted, text=state.user_message, turn_id=context.turn_id,
                message_id='agents-source-user', acceptance_order=31)
            async def request(current):
                messages = await current.build(state)
                before = deepcopy(messages)
                events = [event async for event in adapter.stream_chat(messages,
                    metadata={'thread_id': context.conversation_id, 'turn_id': context.turn_id})]
                assert events[-1].type == StreamEventType.DONE and messages == before
                return deepcopy(endpoint.requests[-1]['input'])
            def agents_items(wire):
                return [item for item in wire if item.get('internal_chat_message_metadata_passthrough', {})
                    .get('content_item_kinds') == ['agents_md.instructions']]
            first = await request(builder)
            first_snapshot = builder.export_snapshot()
            assert 'ORIGINAL_HOST_INSTRUCTION 😀' in first_snapshot['world_state']['agents_md']['text']
            assert first_snapshot['prefix_agents_md'] == first_snapshot['world_state']['agents_md']
            [original] = agents_items(first)
            authored = next(item for item in first if item.get('id') == admitted.accepted_input['model_item_id'])
            if cold:
                builder = make_builder(first_snapshot)
            agents_file.write_text('REPLACEMENT_HOST_INSTRUCTION αβ\n')
            second = await request(builder)
            assert second[:len(first)] == first
            [retained, replacement] = agents_items(second)
            assert retained == original
            current_snapshot = builder.export_snapshot()['world_state']['agents_md']
            assert 'REPLACEMENT_HOST_INSTRUCTION αβ' in current_snapshot['text']
            assert 'ORIGINAL_HOST_INSTRUCTION' not in current_snapshot['text']
            directory = f" for {current_snapshot['directory']}" if 'directory' in current_snapshot else ''
            assert replacement['content'] == [{'type': 'input_text', 'text': f'# AGENTS.md instructions{directory}\n\n<INSTRUCTIONS>\nThese AGENTS.md instructions replace all previously provided AGENTS.md instructions.\n\n{current_snapshot["text"]}\n</INSTRUCTIONS>'}]
            agents_file.unlink()
            third = await request(builder)
            assert third[:len(second)] == second
            assert builder.export_snapshot()['world_state']['agents_md'] == {}
            removal = agents_items(third)[-1]
            assert removal['content'] == [{'type': 'input_text', 'text': '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nThe previously provided AGENTS.md instructions no longer apply.\n</INSTRUCTIONS>'}]
            for fragment in (replacement, removal):
                assert fragment['role'] == 'user' and 'id' not in fragment
                metadata = fragment['internal_chat_message_metadata_passthrough']
                assert metadata.get('content_item_metadata') == ([{'provenance': {'type': 'agents_md'}}] if lite else None)
            assert [item for item in third if item.get('id') == authored['id']] == [authored]
            assert await request(builder) == third
            restored = make_builder(builder.export_snapshot())
            assert await request(restored) == third
            cloned = clone_context_builder(restored)
            assert cloned._prefix_agents_md == restored._prefix_agents_md
            assert cloned._prefix_agents_md is not restored._prefix_agents_md
            cloned.start_new_context_window(state)
            assert 'agents_md' not in cloned.export_snapshot().get('world_state', {})
            assert not agents_items(await request(cloned))
            assert restored.export_snapshot()['prefix_agents_md'] == first_snapshot['prefix_agents_md']
        finally:
            await adapter.aclose()
