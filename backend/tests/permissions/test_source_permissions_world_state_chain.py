"""Native permission snapshots, prefix deltas and real cold Responses requests."""
from copy import deepcopy
from dataclasses import replace
import json

import pytest

from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.permissions_world_state import (
    CompactPermissionsState, PermissionsSnapshot, PermissionsState, format_allow_prefixes,
    fragment_hash, matches_permissions_fragment, matches_saved_prefix_fragment, saved_prefix_heading,
)
from backend.agent.state import AgentState
from backend.config import LLMSettings
from backend.llm.base import StreamEventType
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.openai_adapter import OpenAIAdapter
from backend.permissions.exec_policy import ExecPolicyOwner
from backend.permissions.native_execpolicy import NativeExecPolicyRuntime
from backend.permissions.prompt import permission_instructions
from backend.tests.sandbox.test_native_exec_policy_chain import authorize, setup
from backend.tests.plugins.test_source_plugin_runtime_prompt_chain import RateEndpoint


@pytest.mark.parametrize('prefixes', [
    [['git', 'pull'], ['a'], ['quote"', '\\', 'α😀']],
    [['p', str(index)] for index in range(105)],
    [['😀' * 6000]],
])
def test_formatter_matches_actual_bundled_native_policy_inspection(prefixes):
    rules = '\n'.join('prefix_rule(pattern=' + json.dumps(prefix, ensure_ascii=False) + ')' for prefix in prefixes)
    policy = NativeExecPolicyRuntime().invoke({'operation': 'inspect',
        'sources': [{'path': 'source-format.rules', 'contents': rules}], 'ignore_allow_prefix_rules': False})['policy']
    assert format_allow_prefixes(policy['allowed_prefixes']) == policy['allowed_prefixes_text']


@pytest.mark.parametrize('heading,expected', [
    ('Saved catalog commands', 'Saved catalog commands'),
    ('Approved command prefix saved:', 'Approved command prefix saved:'),
    ('  preserved literal  ', '  preserved literal  '),
    ('😀' * 125, '😀' * 125), ('😀' * 126, None),
    ('\u2003', None), ('line\nbreak', None), ('bad\x7fheading', None),
    ('bad{template}', None), ('bad<marker>', None), ('bad\u2028line', None),
])
def test_catalog_heading_uses_native_utf8_control_and_marker_gate(heading, expected):
    assert saved_prefix_heading({'permissions': {'approved_command_prefix_saved': heading}}) == expected


def test_source_hash_snapshot_and_retained_fragment_contracts():
    assert fragment_hash('developer', 'α\r\nβ') == fragment_hash('developer', 'α\nβ')
    assert fragment_hash('developer', 'α\rβ') != fragment_hash('developer', 'α\nβ')
    assert fragment_hash('user', 'α\nβ') != fragment_hash('developer', 'α\nβ')
    assert PermissionsSnapshot.from_snapshot({'instructions': 'source', 'approved_command_prefixes': [['b'], ['a'], ['b']]}) == (
        PermissionsSnapshot('source', frozenset({('a',), ('b',)})))
    assert PermissionsSnapshot.from_snapshot('legacy-hash') == 'legacy-hash'
    assert PermissionsSnapshot.from_snapshot({'instructions': 'source', 'approved_command_prefixes': ['a']}) is None
    assert matches_permissions_fragment('developer', '\u2003<PERMISSIONS INSTRUCTIONS>\r\nold\n</permissions instructions>\u3000')
    assert not matches_permissions_fragment('user', '<permissions instructions>x</permissions instructions>')
    assert matches_saved_prefix_fragment('developer', '\u2003Approved command prefix saved:\n- ["git"]')
    assert not matches_saved_prefix_fragment('developer', 'approved command prefix saved:')


def test_source_known_unknown_added_removed_and_legacy_snapshot_transitions():
    baseline = '<permissions instructions>\nsource facts\n</permissions instructions>'
    initial = PermissionsState(baseline, PermissionsSnapshot(fragment_hash('developer', baseline), frozenset()))
    for previous in ['absent', 'unknown']:
        snapshot, fragment = initial.render_diff(previous)
        assert snapshot == initial.comparison.snapshot() and fragment.content == baseline
    assert initial.render_diff(initial.comparison) == (None, None)
    assert initial.render_diff(fragment_hash('developer', baseline)) == (initial.comparison.snapshot(), None)
    added = PermissionsState(baseline + ' full added prefix', replace(initial.comparison,
        approved_command_prefixes=frozenset({('git', 'pull'), ('a',)})), 'Catalog saved heading')
    snapshot, fragment = added.render_diff(initial.comparison)
    assert snapshot == {'instructions': fragment_hash('developer', baseline), 'approved_command_prefixes': [['a'], ['git', 'pull']]}
    assert fragment.content == 'Approved command prefix saved:\nCatalog saved heading\n- ["a"]\n- ["git", "pull"]'
    assert fragment.content_kind == 'permissions.approved_command_prefix_saved'
    assert fragment.content_metadata == {'provenance': {'type': 'harness', 'hook': False}}
    assert fragment.accepted_input is None and not fragment.is_user_input
    assert initial.render_diff(added.comparison)[1].content == baseline
    changed = replace(added, instructions='changed permissions', comparison=replace(added.comparison, instructions='changed hash'))
    assert changed.render_diff(added.comparison)[1].content == 'changed permissions'
    compact = CompactPermissionsState(added.comparison.approved_command_prefixes)
    assert compact.render_diff('absent') == (compact.snapshot(), None)
    assert compact.render_diff('unknown') == (compact.snapshot(), None)
    assert compact.render_diff(CompactPermissionsState(frozenset({('git', 'pull')})))[1].content == 'Approved command prefix saved:\n- ["a"]'
    assert CompactPermissionsState(frozenset()).render_diff(compact) == ([], None)


@pytest.mark.asyncio
@pytest.mark.parametrize('lite', [False, True])
@pytest.mark.parametrize('enabled', [False, True])
@pytest.mark.parametrize('cold', [False, True])
async def test_real_approved_policy_delta_keeps_prefix_and_authored_input_across_cold_wire(tmp_path, lite, enabled, cold):
    host = setup(tmp_path, approval_policy='on-request', rules='prefix_rule(pattern=["git", "status"])')
    with RateEndpoint() as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key='fixture', provider='custom', provider_name='OpenAI',
            model='source-exec-model', base_url=endpoint.url, wire_api='responses', responses_websocket=False))
        adapter.configure_content_item_kinds(True)
        adapter.apply_model_request_policy(ModelRequestPolicy(model='source-exec-model', use_responses_lite=lite))
        info = replace(host.snapshot.model_info, extra={**host.snapshot.model_info.extra,
            'model_messages': {'permissions': {'approved_command_prefix_saved': 'Saved by source catalog'}}})
        execution = replace(host.snapshot, llm=adapter, model_info=info)
        context = replace(host.context, model_execution=execution,
            run_context=replace(host.context.run_context, model_execution=execution))
        state = AgentState(user_message='Exact authored permission request 😀.', workspace_root=host.workspace,
            prompt_context={'include_permissions_instructions': enabled, 'include_collaboration_mode_instructions': False})
        def make_builder(snapshot=None):
            current = ContextBuilder(llm=adapter, workspace_root=host.workspace,
                conversation_id=context.conversation_id, base_instructions='Source permissions base.\n')
            if snapshot is not None:
                current.load_snapshot(deepcopy(snapshot))
            current.bind_tool_context(context)
            current.bind_context_window_model(execution)
            return current
        builder = make_builder()
        try:
            user = await builder.start_turn(state.user_message, state)
            builder.record_admitted_user_input(user, text=state.user_message, turn_id=context.turn_id,
                message_id='source-prefix-delta-user', acceptance_order=47)
            async def request(current):
                messages = await current.build(state)
                original = deepcopy(messages)
                events = [event async for event in adapter.stream_chat(messages,
                    metadata={'thread_id': context.conversation_id, 'turn_id': context.turn_id})]
                assert events[-1].type == StreamEventType.DONE and messages == original
                return deepcopy(endpoint.requests[-1]['input'])
            first = await request(builder)
            original = deepcopy(builder.export_snapshot())
            section = 'permissions' if enabled else 'approved_command_prefixes'
            expected = PermissionsState.from_context(context).comparison.snapshot() if enabled else [['git', 'status']]
            assert original['world_state'][section] == expected
            assert not any('Approved command prefix saved:' in part.get('text', '') for item in first for part in item.get('content', []))
            if cold:
                builder = make_builder(original)
            _, admission = await authorize(host, command='git pull', prefix=['git', 'pull'])
            await host.owner.persist_approved_amendment(admission.request.exec_policy)
            assert host.owner.inspect_for_model(execution)['allowed_prefixes'] == [['git', 'pull'], ['git', 'status']]
            second = await request(builder)
            assert second[:len(first)] == first
            updates = second[len(first):]
            tagged = [item for item in updates if item.get('internal_chat_message_metadata_passthrough', {})
                .get('content_item_kinds') == ['permissions.approved_command_prefix_saved']]
            assert len(tagged) == 1
            delta = tagged[0]
            assert delta['role'] == 'developer' and 'id' not in delta
            assert delta['content'] == [{'type': 'input_text', 'text': 'Approved command prefix saved:\nSaved by source catalog\n- ["git", "pull"]'}]
            assert delta['internal_chat_message_metadata_passthrough'].get('content_item_metadata') == (
                [{'provenance': {'type': 'harness', 'hook': False}}] if lite else None)
            assert not any('<permissions instructions>' in part.get('text', '') for item in updates for part in item.get('content', []))
            assert await request(builder) == second
            assert await request(make_builder(builder.export_snapshot())) == second
            assert [item for item in second if item.get('id') == user.accepted_input['model_item_id']] == [
                item for item in first if item.get('id') == user.accepted_input['model_item_id']]
            # Removing a real persisted rule changes the current native policy.
            host.owner.default_policy_path.write_text('prefix_rule(pattern=["git", "status"])')
            cold_owner = ExecPolicyOwner(home=host.home, stack=host.stack)
            context = replace(context, run_context=replace(context.run_context, exec_policy_owner=cold_owner))
            builder.bind_tool_context(context)
            third = await request(builder)
            assert third[:len(second)] == second
            appended = third[len(second):]
            assert [item['content'][0]['text'] for item in appended if item.get('internal_chat_message_metadata_passthrough', {})
                .get('content_item_kinds') == ['permissions.instructions']] == ([permission_instructions(context)] if enabled else [])
            assert not any('Approved command prefix saved:' in part.get('text', '') for item in appended for part in item.get('content', []))
            cloned = clone_context_builder(builder)
            cloned.start_new_context_window(state)
            assert section not in cloned.export_snapshot().get('world_state', {})
            assert builder.export_snapshot()['history'] != cloned.export_snapshot()['history']
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize('lite', [False, True])
@pytest.mark.parametrize('initial_enabled', [False, True])
async def test_permission_gate_retires_comparison_state_without_removing_emitted_wire(tmp_path, lite, initial_enabled):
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
            conversation_id=context.conversation_id, base_instructions='Source gate base.\n')
        builder.bind_tool_context(context)
        builder.bind_context_window_model(execution)
        previous = []
        expected_blocks = int(initial_enabled)
        try:
            for index, enabled in enumerate([initial_enabled, not initial_enabled, initial_enabled]):
                state = AgentState(user_message=f'Exact gate turn {index}.', workspace_root=host.workspace,
                    prompt_context={'include_permissions_instructions': enabled, 'include_collaboration_mode_instructions': False})
                user = await builder.start_turn(state.user_message, state)
                builder.record_admitted_user_input(user, text=state.user_message, turn_id=f'gate-turn-{index}',
                    message_id=f'gate-input-{index}', acceptance_order=60 + index)
                messages = await builder.build(state)
                _ = [event async for event in adapter.stream_chat(messages,
                    metadata={'thread_id': context.conversation_id, 'turn_id': f'gate-turn-{index}'})]
                wire = deepcopy(endpoint.requests[-1]['input'])
                assert wire[:len(previous)] == previous
                if index and enabled:
                    expected_blocks += 1
                blocks = [part['text'] for item in wire if item.get('type') == 'message' and item.get('role') == 'developer'
                    for part in item.get('content', []) if part.get('type') == 'input_text'
                    and matches_permissions_fragment('developer', part.get('text', ''))]
                assert blocks == [permission_instructions(context)] * expected_blocks
                world_state = builder.export_snapshot()['world_state']
                assert ('permissions' in world_state) == enabled
                assert ('approved_command_prefixes' in world_state) == (not enabled)
                previous = wire
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize('lite', [False, True])
async def test_prepared_prefix_captures_native_policy_until_first_render_commits(tmp_path, lite):
    host = setup(tmp_path, approval_policy='on-request', rules='prefix_rule(pattern=["git", "status"])')
    with RateEndpoint() as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key='fixture', provider='custom', provider_name='OpenAI',
            model='source-exec-model', base_url=endpoint.url, wire_api='responses', responses_websocket=False))
        adapter.configure_content_item_kinds(True)
        adapter.apply_model_request_policy(ModelRequestPolicy(model='source-exec-model', use_responses_lite=lite))
        execution = replace(host.snapshot, llm=adapter)
        context = replace(host.context, model_execution=execution,
            run_context=replace(host.context.run_context, model_execution=execution))
        builder = ContextBuilder(llm=adapter, workspace_root=host.workspace,
            conversation_id=context.conversation_id, base_instructions='Source prepared prefix base.\n')
        builder.bind_tool_context(context)
        builder.bind_context_window_model(execution)
        state = AgentState(user_message='Exact prepared input.', workspace_root=host.workspace,
            prompt_context={'include_collaboration_mode_instructions': False})
        before = PermissionsState.from_context(context)
        try:
            await builder.start_turn(state.user_message, state)
            _, admission = await authorize(host, command='git pull', prefix=['git', 'pull'])
            await host.owner.persist_approved_amendment(admission.request.exec_policy)
            async def request():
                messages = await builder.build(state)
                _ = [event async for event in adapter.stream_chat(messages,
                    metadata={'thread_id': context.conversation_id, 'turn_id': context.turn_id})]
                return deepcopy(endpoint.requests[-1]['input'])
            first = await request()
            assert builder.export_snapshot()['world_state']['permissions'] == before.comparison.snapshot()
            assert [part['text'] for item in first if item.get('role') == 'developer'
                for part in item.get('content', []) if matches_permissions_fragment('developer', part.get('text', ''))] == [before.instructions]
            second = await request()
            assert second[:len(first)] == first
            assert [item['content'][0]['text'] for item in second[len(first):]
                if item.get('internal_chat_message_metadata_passthrough', {}).get('content_item_kinds') == ['permissions.approved_command_prefix_saved']] == [
                'Approved command prefix saved:\n- ["git", "pull"]']
            assert builder.export_snapshot()['world_state']['permissions'] == PermissionsState.from_context(context).comparison.snapshot()
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize('lite', [False, True])
@pytest.mark.parametrize('carrier', ['provider_message', 'compaction_window'])
@pytest.mark.parametrize('snapshot_kind', ['current', 'legacy_matching', 'legacy_stale', 'missing', 'invalid'])
@pytest.mark.parametrize('retained', [False, True])
async def test_native_bundled_retained_permission_ownership_survives_actual_cold_wire(
    tmp_path, lite, carrier, snapshot_kind, retained,
):
    host = setup(tmp_path, approval_policy='on-request', rules='prefix_rule(pattern=["git", "status"])')
    with RateEndpoint() as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key='fixture', provider='custom', provider_name='OpenAI',
            model='source-exec-model', base_url=endpoint.url, wire_api='responses', responses_websocket=False))
        adapter.configure_content_item_kinds(True)
        adapter.apply_model_request_policy(ModelRequestPolicy(model='source-exec-model', use_responses_lite=lite))
        execution = replace(host.snapshot, llm=adapter)
        context = replace(host.context, model_execution=execution,
            run_context=replace(host.context.run_context, model_execution=execution))
        state = AgentState(user_message='Preserve the exact cold authored input 😀.', workspace_root=host.workspace,
            prompt_context={'include_collaboration_mode_instructions': False})
        def make_builder(snapshot=None):
            builder = ContextBuilder(llm=adapter, workspace_root=host.workspace,
                conversation_id=context.conversation_id, base_instructions='Source retained permission base.\n')
            if snapshot is not None:
                builder.load_snapshot(deepcopy(snapshot))
            builder.bind_tool_context(context)
            builder.bind_context_window_model(execution)
            return builder
        async def request(builder):
            messages = await builder.build(state)
            original = deepcopy(messages)
            events = [event async for event in adapter.stream_chat(messages,
                metadata={'thread_id': context.conversation_id, 'turn_id': context.turn_id})]
            assert events[-1].type == StreamEventType.DONE and messages == original
            return deepcopy(endpoint.requests[-1]['input'])
        builder = make_builder()
        try:
            user = await builder.start_turn(state.user_message, state)
            builder.record_admitted_user_input(user, text=state.user_message, turn_id=context.turn_id,
                message_id='source-retained-permission-user', acceptance_order=53)
            first = await request(builder)
            snapshot = builder.export_snapshot()
            permissions = PermissionsState.from_context(context)
            snapshot.pop('prefix_permissions_instructions', None)
            snapshot.pop('last_emitted_permissions_instructions', None)
            if snapshot_kind == 'legacy_matching':
                snapshot['world_state']['permissions'] = fragment_hash('developer', permissions.instructions)
            elif snapshot_kind == 'legacy_stale':
                snapshot['world_state']['permissions'] = fragment_hash('developer', 'stale permissions')
            elif snapshot_kind == 'missing':
                snapshot['world_state'].pop('permissions', None)
            elif snapshot_kind == 'invalid':
                snapshot['world_state']['permissions'] = {'instructions': 42, 'approved_command_prefixes': None}
            content = [{'type': 'input_text', 'text': 'Other retained developer instructions.'}]
            if retained:
                content.append({'type': 'input_text', 'text': permissions.instructions})
            bundled = {'type': 'message', 'id': 'source-retained-bundle', 'role': 'developer', 'content': content}
            native_items = [bundled]
            if carrier == 'compaction_window':
                native_items = [{'type': 'responses_compaction', 'origin': adapter.native_context_origin,
                    'output': [bundled, {'type': 'compaction', 'encrypted_content': 'source-retained-state'}]}]
            snapshot['history'].insert(0, {'role': 'assistant', 'content': '', 'provider_items': native_items})
            snapshot['history_frozen_count'] = len(snapshot['history'])
            cold = make_builder(snapshot)
            original_history = deepcopy(cold.export_snapshot()['history'])
            wire = await request(cold)
            changes = [message for message in cold._history[len(original_history):]
                if message.content_kind == 'permissions.instructions']
            refresh = not retained or snapshot_kind not in {'current', 'legacy_matching'}
            assert [message.content for message in changes] == ([permissions.instructions] if refresh else [])
            assert cold.export_snapshot()['world_state']['permissions'] == permissions.comparison.snapshot()
            assert [item for item in wire if item.get('id') == 'source-retained-bundle'] == [bundled]
            assert [item for item in wire if item.get('id') == user.accepted_input['model_item_id']] == [
                item for item in first if item.get('id') == user.accepted_input['model_item_id']]
            blocks = [part['text'] for item in wire if item.get('type') == 'message' and item.get('role') == 'developer'
                for part in item.get('content', []) if part.get('type') == 'input_text'
                and matches_permissions_fragment('developer', part.get('text', ''))]
            assert blocks == [permissions.instructions] * (int(retained) + int(refresh))
            assert await request(cold) == wire
            assert await request(make_builder(cold.export_snapshot())) == wire
            assert builder.export_snapshot()['history'] == snapshot['history'][1:]
        finally:
            await adapter.aclose()
