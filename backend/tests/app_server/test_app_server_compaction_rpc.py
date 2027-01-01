"""Manual compaction admission, replacement and history through the real RPC session."""
from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend.agent.codex_prompts import CODEX_SUMMARIZATION_PROMPT
from backend.agent.conversation_query_guard import conversation_query_guards
from backend.agent.run_context import RunContext
from backend.app_server.protocol import INTERNAL_ERROR, INVALID_REQUEST
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.llm.base import StreamEvent, StreamEventType
from backend.llm.provider_contracts import ModelDefinition
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness, _isolate_settings_env
from backend.tests.app_server.test_app_server_remote_control_user_verification import QueueTransport, connected
from backend.tests.app_server.test_app_server_turn_plans_and_compaction_revert import _ScriptedLLM, _Step


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["complete", "interrupt", "rebind"])
async def test_compaction_rpc_never_uses_api_credentials_for_an_official_thread(tmp_path, monkeypatch, action):
    from backend.official_agents.session_store import OfficialSessionStore

    _isolate_settings_env(monkeypatch, tmp_path)
    repo = ConversationRepository(tmp_path / "repository")
    service = AppServerService(repository=repo, default_workspace=tmp_path,
                               llm_factory=lambda _: pytest.fail("must not allocate an API adapter"))
    transport = QueueTransport()
    started, cancelled = asyncio.Event(), asyncio.Event()
    unregister = Mock()
    agents = SimpleNamespace(turn_launch_spec=AsyncMock(return_value={"provider": "antigravity"}),
                             register_session=Mock(return_value=unregister))

    async def compact(spec, *, session_id, model, on_started):
        assert session_id == "native-id" and model == "gemini-4-neon"
        await on_started()
        started.set()
        if action == "interrupt":
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                cancelled.set()
                raise
        return {"status": "completed", "usage": {}}

    monkeypatch.setattr("backend.services.official_agents_service.get_official_agents_service", lambda: agents)
    monkeypatch.setattr("backend.official_agents.compaction.compact_official_session", compact)
    try:
        async with asyncio.timeout(12), connected(service, transport=transport) as client:
            thread = (await client.request("thread/start", {"cwd": str(tmp_path)}))["result"]["thread"]
            tid = thread["id"]
            store = OfficialSessionStore(repo)
            store.bind(tid, connection_id="owner", provider="antigravity", model="gemini-4-neon", label="Agent")
            store.update(tid, native_session_id="native-id")
            before = repo.get_conversation(tid)
            transport.block_id = "blocked"
            await client.send("thread/compact/start", {"threadId": tid}, request_id="blocked")
            await transport.write_entered.wait()
            assert not started.is_set()
            if action == "rebind":
                store.rebind(tid, connection_id="other", provider="codex", model="other", label="Other")
            transport.write_release.set()
            assert (await client.receive("blocked"))["result"] == {}
            if action == "interrupt":
                await started.wait()
                [active] = service._all_active_turns_for(tid)
                assert (await client.request("turn/interrupt", {"threadId": tid, "turnId": active.turn_id}))["result"] == {}
            while not any(e.get("method") == "turn/completed" for e in client.notifications):
                client.notifications.append(await transport.outgoing.get())
            terminal = next(e["params"]["turn"] for e in client.notifications if e.get("method") == "turn/completed")
            assert terminal["status"] == {"complete": "completed", "interrupt": "interrupted", "rebind": "failed"}[action]
            assert cancelled.is_set() == (action == "interrupt")
            assert started.is_set() == (action != "rebind")
            assert unregister.call_count == (0 if action == "rebind" else 1)
            assert conversation_query_guards().active_claim(tid) is None
            after = ConversationRepository(repo.storage_root).get_conversation(tid)
            assert after.context_snapshot == before.context_snapshot
            assert (after.compaction_state == "compacted") == (action == "complete")
            if action == "complete":
                assert after.transcript[-1]["blocks"][0]["itemKind"] == "context_compaction"
                assert after.transcript[-1]["turn_id"] == terminal["id"]
                assert [e["method"] for e in client.notifications if e.get("method") in {
                    "item/started", "item/completed", "thread/compacted"
                }] == ["item/started", "item/completed", "thread/compacted"]
    finally:
        transport.write_release.set()
        await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["replace", "interrupt", "failure", "shutdown"])
async def test_manual_compaction_owns_its_turn_and_commits_only_on_success(tmp_path, monkeypatch, action):
    _isolate_settings_env(monkeypatch, tmp_path)
    waiting = asyncio.Event()
    release = asyncio.Event()
    resources = []
    close_snapshots = RunContext.close_environment_snapshots

    async def observe_close(run):
        if run.turn_kind == "compact":
            resources.append((run, run.turn_environments._resources))
        await close_snapshots(run)

    monkeypatch.setattr(RunContext, "close_environment_snapshots", observe_close)

    class PausedModel(_ScriptedLLM):
        async def stream_chat(self, messages, **kwargs):
            assert messages[-1].content == CODEX_SUMMARIZATION_PROMPT
            if not waiting.is_set():
                waiting.set()
                try:
                    await release.wait()
                except asyncio.CancelledError:
                    # Even an adapter that ignores cancellation cannot overwrite the replacement.
                    pass
                if action == "failure":
                    yield StreamEvent(type=StreamEventType.ERROR, content="fixture provider rejected compaction",
                                      raw={"provider_error_type": "bad_request", "status_code": 400})
                    return
            async for event in super().stream_chat(messages, **kwargs):
                yield event

    model = PausedModel([_Step(content="Discarded"), _Step(content="Replacement")])
    repo_path = tmp_path / "repository"
    service = AppServerService(
        repository=ConversationRepository(repo_path), default_workspace=tmp_path, llm_factory=lambda _: model,
    )
    transport = QueueTransport()
    try:
        async with asyncio.timeout(15), connected(service, transport=transport) as client:
            thread = (await client.request("thread/start", {"cwd": str(tmp_path)}))["result"]["thread"]
            tid = thread["id"]
            for invalid, reason in [("bad-id", "invalid thread id"),
                                    ("67e55044-10b1-426f-9247-bb680e5fe0c8", "thread not found")]:
                rejected = await client.request("thread/compact/start", {"threadId": invalid})
                assert rejected["error"]["code"] == INVALID_REQUEST
                assert reason in rejected["error"]["message"]
            transport.block_id = "blocked"
            await client.send("thread/compact/start", {"threadId": tid}, request_id="blocked")
            await transport.write_entered.wait()
            assert not waiting.is_set()
            assert not service._active_turn_ids_for(tid)
            assert conversation_query_guards().active_claim(tid) is None
            transport.write_release.set()
            assert (await client.receive("blocked"))["result"] == {}
            await waiting.wait()
            [active] = service._all_active_turns_for(tid)
            assert active.task_kind == "compact" and not active.accepting_steer
            assert conversation_query_guards().active_claim(tid) is not None
            assert await service.suspend_turn_and_shutdown(tid) == {"status": "unsupportedTask"}
            rejected = await client.request("turn/start", {"threadId": tid, "input": "Not steerable"})
            assert rejected["error"]["code"] == INTERNAL_ERROR
            assert "ActiveTurnNotSteerable { turn_kind: Compact }" in rejected["error"]["message"]
            if action == "replace":
                assert (await client.request("thread/compact/start", {"threadId": tid}))["result"] == {}
            elif action == "interrupt":
                assert (await client.request("turn/interrupt", {"threadId": tid, "turnId": active.turn_id}))["result"] == {}
            elif action == "shutdown":
                await service.shutdown()
            else:
                release.set()
            await active.completed_event.wait()
            statuses = ["failed" if action == "failure" else "interrupted"]
            if action == "replace":
                statuses.append("completed")
            if action != "shutdown":
                def terminals():
                    return [e["params"]["turn"] for e in client.notifications if e.get("method") == "turn/completed"]

                while len(terminals()) < len(statuses):
                    client.notifications.append(await transport.outgoing.get())
                assert [t["status"] for t in terminals()] == statuses
                assert all(t["itemsView"] == "notLoaded" and t["items"] == [] for t in terminals())
                assert terminals()[0]["id"] == active.turn_id
                completed = [e for e in client.notifications if e.get("method") == "item/completed"]
                assert len(completed) == (1 if action == "replace" else 0)
                assert all(event["params"]["contentTokenCount"] is None for event in completed)
                if action == "failure":
                    errors = [e["params"] for e in client.notifications if e.get("method") == "error"]
                    assert len(errors) == 1 and not errors[0]["willRetry"]
                    assert errors[0]["error"] == terminals()[0]["error"]
                    assert "fixture provider rejected" in errors[0]["error"]["message"]
            assert not service._active_turn_ids_for(tid)
            assert conversation_query_guards().active_claim(tid) is None
            assert len(resources) == len(statuses)
            for run, captured in resources:
                assert run.turn_environments is run.initial_turn_environments is run.environment_capabilities is None
                assert not run.environment_retirement_tasks
                assert not run.environment_thread_runtime.pending_tasks()
                assert captured.close_task.done() and captured.close_task.exception() is None
        cold = ConversationRepository(repo_path)
        record = cold.get_conversation(tid)
        assert record.transcript[0]["terminal_status"] == statuses[0]
        assert record.transcript[0]["excludeFromContext"] is True
        assert "Discarded" not in str(record.context_snapshot)
        assert "Discarded" not in str(record.compaction_summary)
        if action == "replace":
            assert record.compaction_summary == "Replacement"
            assert record.transcript[-1]["turn_id"] != active.turn_id
        reopened = AppServerService(repository=cold, default_workspace=tmp_path)
        try:
            async with connected(reopened) as reader:
                restored = await reader.request("thread/resume", {"threadId": tid})
                turns = restored["result"]["thread"]["turns"]
                assert [t["status"] for t in turns] == statuses
                assert turns[0]["items"] == [] and turns[0]["id"] == active.turn_id
                if action == "replace":
                    assert [item["type"] for item in turns[1]["items"]] == ["contextCompaction"]
                if action == "failure":
                    assert "fixture provider rejected" in turns[0]["error"]["message"]
        finally:
            await reopened.shutdown()
    finally:
        release.set()
        if action != "shutdown" or not service._draining:
            await service.shutdown()


@pytest.mark.asyncio
@pytest.mark.parametrize('developer', [False, True])
@pytest.mark.parametrize('scope', ['trusted', 'untrusted', 'empty', 'cloud_empty', 'no_env_block', 'no_permission_block', 'minimal'])
async def test_cold_back_to_back_compactions_capture_the_replacement_step(tmp_path, monkeypatch, developer, scope):
    """compact.rs:277-307,431-442. Each call summarizes the preceding window."""
    from backend.tests.app_server.test_app_server_mcp_and_cloud_env_parity import _StubCloudProvider

    root = tmp_path / 'workspace'
    root.mkdir()
    (root / '.git').mkdir()
    agents = root / 'AGENTS.md'
    agents.write_text('ORIGINAL_GUIDELINE\n')
    has_project = scope in {'trusted', 'no_env_block', 'no_permission_block', 'minimal'}
    empty = scope in {'empty', 'cloud_empty'}
    settings_file = _isolate_settings_env(monkeypatch, tmp_path)
    settings_file.write_text(json.dumps({'projects': {str(root): {
        'trust_level': 'untrusted' if scope == 'untrusted' else 'trusted'}},
        'include_environment_context': scope not in {'no_env_block', 'minimal'},
        'include_permissions_instructions': scope not in {'minimal', 'no_permission_block'},
        'include_collaboration_mode_instructions': scope != 'minimal',
        'features': {'memories': False, 'hooks': False}}))
    model = _ScriptedLLM([_Step(content='Answer'), _Step(content='Another answer'),
        _Step(content='Summary one'), _Step(content='Summary two'), _Step(content='After')])
    definition = ModelDefinition(provider=model.provider, id=model.model, name=model.model,
        api='openai-responses', base_url='http://127.0.0.1/unused',
        extra={'include_skills_usage_instructions': developer})
    runtime = SimpleNamespace(get_model=lambda provider, model_id: definition, _stored_credential=lambda provider: None)
    path = tmp_path / 'repository'
    tid = None
    for cold in (False, True):
        repo = ConversationRepository(path)
        service = AppServerService(repository=repo, default_workspace=root, llm_factory=lambda _: model,
            model_runtime=runtime, cloud_skill_provider=_StubCloudProvider() if scope == 'cloud_empty' else None)
        rpc = _RpcHarness(service)
        try:
            await rpc.init()
            request = {'cwd': str(root)} if not cold else {'threadId': tid}
            if not cold:
                request.update(approvalPolicy='on-request', sandbox='read-only')
                if empty:
                    request['environments'] = []
            if developer:
                request['developerInstructions'] = 'DEV_NEW' if cold else 'DEV_ORIGINAL'
            thread = await rpc.rpc(2, 'thread/resume' if cold else 'thread/start', request)
            if empty:
                # thread_processor.rs:4385–4395 loads default environments on
                # cold desktop resume. A cloud-only owner keeps its empty set.
                local = cold and scope == 'empty'
                assert thread['thread']['environments'] == ([{'environmentId': 'local', 'cwd': str(root),
                    'runtimeWorkspaceRoots': [str(root)]}] if local else [])
            tid = thread['thread']['id']
            for number, text in enumerate([None, None, 'THIRD'] if cold else ['FIRST', 'SECOND'], 3):
                mark = len(rpc.transport.all_messages)
                if text is not None:
                    params = {'threadId': tid, 'input': [{'type': 'text', 'text': text}]}
                    if text == 'FIRST':
                        params['collaborationMode'] = {'mode': 'default', 'settings': {
                            'model': model.model, 'reasoning_effort': 'medium', 'developer_instructions': 'COOP'}}
                    await rpc.rpc(number, 'turn/start', params)
                else:
                    assert await rpc.rpc(number, 'thread/compact/start', {'threadId': tid}) == {}
                terminal = await rpc.wait_for_notification('turn/completed', after_index=mark)
                assert terminal['params']['turn']['status'] == 'completed', terminal
        finally:
            await rpc.close()
            await service.shutdown()
        agents.write_text('NEW_GUIDELINE\n')
    assert len(model.calls) == 5
    previous, compact, repeated, after = model.calls[1:]
    assert compact[-1].content == repeated[-1].content == CODEX_SUMMARIZATION_PROMPT
    original = [item.content for item in previous if item.content.startswith(('<skills_instructions>',
        '<permissions instructions>', '# AGENTS.md instructions', 'DEV_'))]
    assert original == [item.content for item in compact if item.content.startswith(('<skills_instructions>',
        '<permissions instructions>', '# AGENTS.md instructions', 'DEV_'))]
    assert sum('ORIGINAL_GUIDELINE' in part for part in original) == int(has_project)
    if empty:
        for messages in (previous, compact):
            assert not any(f'<cwd>{root}</cwd>' in item.content or 'NEW_GUIDELINE' in item.content for item in messages)
    has_project = has_project or scope == 'empty'
    for messages in [repeated, after]:
        first, second = [i for i, item in enumerate(messages) if item.is_user_input][:2]
        assert messages[first].content == 'FIRST' and messages[second].content == 'SECOND'
        parts = [item.content for item in messages]
        assert not any('ORIGINAL_GUIDELINE' in part or 'DEV_ORIGINAL' in part for part in parts)
        assert parts.count('DEV_NEW') == int(developer)
        if developer:
            assert parts[first + 1] == 'DEV_NEW'
        markers = []
        if scope == 'minimal':
            assert not any(part.startswith(('<permissions instructions>', '<collaboration_mode>')) for part in parts)
        elif scope != 'no_permission_block':
            markers.append('<permissions instructions>')
        if scope in {'no_env_block', 'minimal'}:
            assert not any('<environment_context>' in part for part in parts)
        else:
            markers.append('<environment_context>')
        if has_project:
            markers.append('NEW_GUIDELINE')
        for marker in markers:
            [index] = [i for i, part in enumerate(parts) if marker in part]
            assert first < index < second
        if not has_project:
            assert not any('NEW_GUIDELINE' in part for part in parts)
        [skills] = [i for i, part in enumerate(parts) if part.startswith('<skills_instructions>')]
        assert first < skills < second
        if scope != 'minimal':
            [mode] = [i for i, part in enumerate(parts) if part == '<collaboration_mode>COOP</collaboration_mode>']
            permissions = [i for i, part in enumerate(parts) if part.startswith('<permissions instructions>')]
            if scope == 'no_permission_block':
                assert not permissions and first < mode < skills
            else:
                [permission] = permissions
                assert skills < permission < mode < second
            if has_project:
                [project] = [i for i, part in enumerate(parts) if 'NEW_GUIDELINE' in part]
                assert max(skills, mode) < project
        assert ('### How to use skills' in parts[skills]) == developer
        assert parts[skills] in original
        if scope == 'cloud_empty':
            assert not any(f'<cwd>{root}</cwd>' in part for part in parts)
        if scope == 'empty':
            assert sum(f'<cwd>{root}</cwd>' in part for part in parts) == 1
