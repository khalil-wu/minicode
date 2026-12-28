"""Codex 37103d7f compact.rs:277-307 compacts the admitted model history.

A fresh context builder can have different settings, files, and skill roots.
The summary model must still receive the previous request's initial fragments.
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import replace

import pytest

from backend.agent import instruction_discovery
from backend.agent.codex_prompts import CODEX_SUMMARIZATION_PROMPT
from backend.agent.context import ContextBuilder, clone_context_builder
from backend.agent.state import AgentState
from backend.config import LLMSettings
from backend.llm.base import StreamEventType
from backend.llm.model_request_policy import ModelRequestPolicy
from backend.llm.openai_adapter import OpenAIAdapter
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.tests.compaction.test_manual_compaction_model_lifetime import CompactEndpoint
from backend.tests.sandbox.test_native_exec_policy_chain import setup


def _selected(wire):
    return [(item['role'], part['text'], item.get('internal_chat_message_metadata_passthrough', {}))
        for item in wire for part in item.get('content', []) if part.get('text', '').startswith((
            'DEV_', '<skills_instructions>', '<permissions instructions>', '<collaboration_mode>',
            '# AGENTS.md instructions', 'QUESTION_',
        ))]


@pytest.mark.asyncio
@pytest.mark.parametrize('lite', [False, True])
@pytest.mark.parametrize('cold', [False, True])
@pytest.mark.parametrize('developer', [None, 'DEV_ORIGINAL'])
async def test_local_summary_preserves_admitted_context_and_later_diffs(tmp_path, monkeypatch, lite, cold, developer):
    host = setup(tmp_path, approval_policy='on-request')
    (host.workspace / '.git').mkdir()
    agents = host.workspace / 'AGENTS.md'
    agents.write_text('ADMITTED_PROJECT_TEXT\n')
    monkeypatch.setattr(instruction_discovery, 'get_minicode_config_home_dir', lambda: host.home)
    instruction_discovery.clear_guideline_cache()
    fixture = host.home / 'fixture'
    fixture.mkdir()
    (fixture / 'SKILL.md').write_text('---\nname: fixture\ndescription: Captured metadata.\n---\nFixture body.\n')
    monkeypatch.setattr(SkillLoader, '_search_dirs', lambda self: [('user', fixture)])
    manager = SkillManager(SkillLoader(host.workspace))
    manager.discover()
    with CompactEndpoint() as endpoint:
        adapter = OpenAIAdapter(LLMSettings(api_key='fixture', provider='custom', provider_name='OpenAI',
            model='source-exec-model', base_url=endpoint.url, wire_api='responses', responses_websocket=False,
            native_compaction=False))
        adapter.configure_content_item_kinds(True)
        adapter.apply_model_request_policy(ModelRequestPolicy(model='source-exec-model', use_responses_lite=lite))
        execution = replace(host.snapshot, llm=adapter)
        context = replace(host.context, model_execution=execution,
            run_context=replace(host.context.run_context, model_execution=execution))
        builder = ContextBuilder(llm=adapter, workspace_root=host.workspace, skill_manager=manager,
            conversation_id=context.conversation_id, base_instructions='Base.', developer_instructions=developer)
        builder.bind_tool_context(context)
        builder.bind_context_window_model(execution)
        state = AgentState(user_message='QUESTION_ONE', workspace_root=host.workspace)
        try:
            for index in (1, 2):
                if index == 2:
                    state = AgentState(user_message='QUESTION_TWO', workspace_root=host.workspace,
                        prompt_context={'collaboration_mode': 'plan'})
                    context = replace(context, permission=replace(context.permission, approval_policy='never'))
                    builder.bind_tool_context(context)
                    agents.write_text('ADMITTED_UPDATE\n')
                    instruction_discovery.clear_guideline_cache()
                await builder.start_turn(state.user_message, state)
                messages = await builder.build(state)
                events = [event async for event in adapter.stream_chat(messages,
                    metadata={'thread_id': context.conversation_id, 'turn_id': context.turn_id})]
                assert events[-1].type == StreamEventType.DONE
                builder.append_assistant(f'Answer {index}')
            expected = _selected(endpoint.requests[-1][1]['input'])
            assert len([part for _, part, _ in expected if part.startswith('<permissions instructions>')]) == 2
            assert len([part for _, part, _ in expected if part.startswith('<collaboration_mode>')]) == 2
            for needle in ('ADMITTED_PROJECT_TEXT', 'ADMITTED_UPDATE', 'Captured metadata.', 'QUESTION_ONE', 'QUESTION_TWO'):
                assert sum(needle in text for _, text, _ in expected) == 1
            original = builder.export_snapshot()
            before = deepcopy(original)
            if cold:
                compactor = ContextBuilder(llm=adapter, workspace_root=host.workspace,
                    base_instructions='Base.', developer_instructions='DEV_REPLACEMENT')
                compactor.load_snapshot(original)
            else:
                compactor = clone_context_builder(builder)
                compactor._developer_instructions = 'DEV_REPLACEMENT'
            agents.write_text('AFTER_ADMISSION_MUST_WAIT\n')
            instruction_discovery.clear_guideline_cache()
            # context_ledger estimates the workspace as it exists now.
            # Sample the untouched builder after the file change as well.
            after_edit = builder.export_snapshot()
            assert 'Retained actual user constraints' in await compactor.compact(manual=True)
            assert len(endpoint.requests) == 3
            wire = endpoint.requests[-1][1]['input']
            assert wire[-1]['content'] == [{'type': 'input_text', 'text': CODEX_SUMMARIZATION_PROMPT}]
            assert _selected(wire) == expected
            assert not any('AFTER_ADMISSION_MUST_WAIT' in str(item) for item in wire)
            assert original == before
            assert builder.export_snapshot() == after_edit
            assert [m.content for m in compactor._history if m.is_user_input] == ['QUESTION_ONE', 'QUESTION_TWO']
            assert not any('Captured metadata.' in m.content for m in compactor._history)
        finally:
            await adapter.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize('fail', [False, True])
async def test_manual_local_transaction_keeps_failed_prefix_and_retires_successful_one(tmp_path, monkeypatch, fail):
    from backend.tests.compaction.test_manual_compaction_model_lifetime import prepare
    from backend.ws.handlers.conversation import handle_context_compact

    with CompactEndpoint() as endpoint:
        session, adapters, before = await prepare(monkeypatch, tmp_path, endpoint, native=False)
        snapshot = deepcopy(before.context_snapshot)
        skill = '<skills_instructions>\nADMITTED_SKILL_CATALOG\n</skills_instructions>'
        snapshot.update(prefix_agents_md={'text': 'ADMITTED_AGENT_MARKER'}, prefix_skill_instructions=skill)
        session.conversation_repo.save_context_snapshot(before.id, snapshot)
        endpoint.status = 400 if fail else 200
        await handle_context_compact(session, {'conversation_id': before.id})
        after = session.conversation_repo.get_conversation(before.id)
        assert len(endpoint.requests) == 1
        wire = endpoint.requests[0][1]['input']
        assert sum(part.get('text') == skill for m in wire for part in m.get('content', [])) == 1
        assert sum('ADMITTED_AGENT_MARKER' in str(m) for m in wire) == 1
        if fail:
            assert after.context_snapshot == snapshot
        else:
            assert after.compaction_state == 'compacted'
            assert 'ADMITTED_SKILL_CATALOG' not in str(after.context_snapshot.get('prefix_skill_instructions'))
            assert 'ADMITTED_AGENT_MARKER' not in str(after.context_snapshot.get('prefix_agents_md'))
            assert after.context_snapshot['ui_agent_state'] == snapshot['ui_agent_state']
        assert all(adapter._closed for adapter in adapters)
