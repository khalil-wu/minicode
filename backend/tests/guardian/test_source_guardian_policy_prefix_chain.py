"""Native reviewer base and once-only Node policy on actual cold HTTP input."""
from copy import deepcopy
from uuid import NAMESPACE_OID, uuid5

import pytest

from backend.agent.guardian.runtime import GuardianContextBuilder
from backend.agent.state import AgentState
from backend.config import LLMSettings
from backend.llm.base import LLMMessage, StreamEventType
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.openai_adapter import OpenAIAdapter
from backend.tests.providers.test_source_rate_limit_chain import RateEndpoint


@pytest.mark.asyncio
@pytest.mark.parametrize('lite', [False, True])
@pytest.mark.parametrize('node_policy', ['', '  SOURCE_NODE_POLICY αβ\r\n'])
async def test_source_reviewer_base_prefix_is_exact_and_node_policy_survives_cold_history(tmp_path, lite, node_policy):
    base = '  SOURCE_REVIEWER_POLICY 😀\r\n'
    thread_id = 'guardian-policy-source'
    with RateEndpoint(root=tmp_path / 'wire') as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key='fixture', provider='custom', provider_name='OpenAI',
            model='source-reviewer', base_url=endpoint.url, wire_api='responses', responses_websocket=False))
        adapter.configure_content_item_kinds(True)
        adapter.apply_model_request_policy(ModelRequestPolicy(model='source-reviewer', use_responses_lite=lite))
        builder = GuardianContextBuilder(llm=adapter, policy=base, node_repl_policy=node_policy, conversation_id=thread_id)
        state = AgentState(user_message='First inert review.')
        try:
            await builder.start_turn(state.user_message, state)
            async def request(current):
                messages = await current.build(state)
                original = deepcopy(messages)
                events = [event async for event in adapter.stream_chat(messages, metadata={'thread_id': thread_id})]
                assert events[-1].type == StreamEventType.DONE and messages == original
                return deepcopy(endpoint.requests[-1])
            first = await request(builder)
            assert 'instructions' not in first
            base_item = first['input'][0]
            assert base_item == {'type': 'message', 'id': 'msg_' + str(uuid5(uuid5(NAMESPACE_OID, thread_id), base)),
                'role': 'developer', 'content': [{'type': 'input_text', 'text': base}],
                'internal_chat_message_metadata_passthrough': {'content_item_kinds': ['model.base_instructions']}}
            snapshot = builder.export_snapshot()
            policies = [message for message in snapshot['history'] if message.get('content_kind') == 'guardian.node_repl_policy']
            assert len(policies) == bool(node_policy)
            if node_policy:
                assert policies[0]['role'] == 'developer' and policies[0]['content'] == node_policy
                assert policies[0]['content_metadata'] == {'provenance': {'type': 'harness', 'hook': False}}
                node = first['input'][1]
                assert node['content'] == [{'type': 'input_text', 'text': node_policy}]
                assert node['internal_chat_message_metadata_passthrough']['content_item_kinds'] == ['guardian.node_repl_policy']
                assert node['internal_chat_message_metadata_passthrough'].get('content_item_metadata') == (
                    [{'provenance': {'type': 'harness', 'hook': False}}] if lite else None)
            cold = GuardianContextBuilder(llm=adapter, policy=base, node_repl_policy=node_policy, conversation_id=thread_id)
            cold.load_snapshot(deepcopy(snapshot))
            await cold.start_turn('Second inert review.', state)
            second = await request(cold)
            assert second['input'][:len(first['input'])] == first['input']
            assert second['input'][-1]['content'] == [{'type': 'input_text', 'text': 'Second inert review.'}]
            assert sum(message.content_kind == 'guardian.node_repl_policy' for message in cold._history) == bool(node_policy)
            assert await request(cold) == second
            assert builder.export_snapshot()['history'] == snapshot['history']
        finally:
            await adapter.aclose()


def test_source_legacy_developer_policy_prevents_reinjection_without_inferred_attribution():
    builder = GuardianContextBuilder(policy='source base', node_repl_policy='source node')
    legacy = LLMMessage(role='developer', content='source node')
    builder._history_store.append(legacy, raw_content=legacy.content)
    builder.ensure_node_repl_policy()
    assert builder._history == [legacy]
    assert legacy.content_kind == '' and legacy.content_metadata == {}
