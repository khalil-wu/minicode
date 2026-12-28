from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace

from backend.conversations.repository import ConversationRepository
from backend.memory.pollution import (
    pollution_sources_from_tool_calls,
    pollution_sources_from_transcript,
)
from backend.ws.handlers.conversation import handle_conversation_memory_mode_set


def test_external_context_detection_uses_completed_tool_records() -> None:
    records = [
        {"name": "web_search", "status": "success"},
        {"name": "web_fetch", "status": "failed"},
        {"name": "mcp__github__search_issues", "status": "partial"},
        {"name": "read_file", "status": "success"},
        {"name": "browser_control", "status": "cancelled"},
        {"name": "tool_search", "status": "completed"},
    ]

    assert pollution_sources_from_tool_calls(records) == [
        "web_search",
        "mcp__github__search_issues",
        "tool_search",
    ]
    assert pollution_sources_from_transcript([
        {"role": "assistant", "tool_calls": records},
    ]) == [
        "web_search",
        "mcp__github__search_issues",
        "tool_search",
    ]


def test_repository_pollution_is_durable_and_cleared_by_explicit_mode(tmp_path: Path) -> None:
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation(
        memory_mode="enabled",
        summary="Keep the visible task summary",
        transcript=[{"id": "user-1", "role": "user", "content": "keep"}],
    )

    polluted = repository.mark_memory_polluted(
        conversation.id,
        ["web_search", "mcp__github__search_issues", "web_search"],
    )

    assert polluted is not None
    assert polluted.memory_polluted is True
    assert polluted.memory_pollution_sources == [
        "web_search",
        "mcp__github__search_issues",
    ]
    assert polluted.summary == "Keep the visible task summary"
    assert polluted.memory_mode == "polluted"
    assert polluted.transcript[0]["id"] == "user-1"

    reloaded = ConversationRepository(tmp_path / "conversations").get_conversation(
        conversation.id
    )
    assert reloaded is not None
    assert reloaded.memory_polluted is True
    assert reloaded.memory_mode == "polluted"

    cleared = repository.update_memory_mode(
        conversation.id,
        "enabled",
    )
    assert cleared is not None
    assert cleared.memory_polluted is False
    assert cleared.memory_pollution_sources == []


def test_memory_reenable_checks_active_run_before_mutation(tmp_path: Path) -> None:
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation(
        memory_mode="enabled",
        memory_polluted=True,
        memory_pollution_sources=["web_search"],
    )
    results: list[tuple[str, str, str, dict]] = []

    async def emit_result(command, message, *, level="info", data=None):
        results.append((command, message, level, dict(data or {})))

    session = SimpleNamespace(
        active_conversation_id=conversation.id,
        conversation_repo=repository,
        ws_manager=None,
        running_agent_task_for=lambda conversation_id: SimpleNamespace(done=lambda: False),
        emit_command_result=emit_result,
    )

    asyncio.run(handle_conversation_memory_mode_set(session, {
        "conversation_id": conversation.id,
        "memory_mode": "enabled",
    }))

    restored = repository.get_conversation(conversation.id)
    assert restored is not None
    assert restored.memory_mode == "polluted"
    assert restored.memory_polluted is True
    assert results[-1][0] == "conversation.memory_mode.set"
    assert results[-1][3]["reason"] == "run_active"


def test_clean_fork_resets_parent_pollution_across_ws_and_clone_and_allows_stage1(
    tmp_path: Path,
    monkeypatch,
) -> None:
    import json
    import time
    from datetime import UTC, datetime
    from backend.agent.context import ContextBuilder
    from backend.agent.message import AgentEvent
    from backend.agent.diagnostic_store import DiagnosticPayloadStore
    from backend.artifact.store import ArtifactStore
    from backend.attachments.store import AttachmentStore
    from backend.config import AgentSettings, TokenBudget
    from backend.memory.generation import MemoryGenerationCoordinator
    from backend.memory.settings import MemorySettings
    from backend.ws.fork_registry import ForkRegistry
    from backend.ws.handlers.conversation import handle_context_fork
    from backend.ws.session_lifecycle import SessionLifecycle

    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", tmp_path / "memory")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setattr("backend.memory.generation.run_memory_consolidation_agent", lambda **kwargs: asyncio.sleep(0))

    policy_generate_true = MemorySettings(
        generate_memories=True,
        use_memories=True,
        disable_on_external_context=True,
    )
    monkeypatch.setattr(
        "backend.memory.settings.memory_settings_for_workspace",
        lambda _root=None: policy_generate_true,
    )

    repository = ConversationRepository(tmp_path / "conversations")
    parent_transcript = [
        {"id": "u1", "role": "user", "content": "Inspect local file"},
        {
            "id": "a1",
            "role": "assistant",
            "content": "Inspected local file cleanly.",
            "tool_calls": [{"id": "c1", "name": "read_file", "status": "success"}],
        },
        {"id": "u2", "role": "user", "content": "Now call external MCP tool"},
        {
            "id": "a2",
            "role": "assistant",
            "content": "Fetched from external MCP.",
            "tool_calls": [{"id": "c2", "name": "mcp__ext__fetch", "status": "success"}],
        },
    ]
    parent = repository.create_conversation(
        conversation_id="conv_parent_polluted",
        workspace_root=str(workspace),
        memory_mode="polluted",
        memory_polluted=True,
        memory_pollution_sources=["mcp__ext__fetch"],
        transcript=parent_transcript,
    )

    async def fork_at(message_id: str, conversation=parent) -> str:
        ctx = ContextBuilder(token_budget=TokenBudget(), agent_settings=AgentSettings())
        for msg in conversation.transcript:
            if msg["role"] == "user":
                ctx.append_user(msg["content"])
            else:
                ctx.append_assistant(msg["content"])
        events: list[AgentEvent] = []

        async def send_event(event: AgentEvent) -> None:
            events.append(event)

        async def noop_async(*_args, **_kwargs) -> None:
            return None

        session = SimpleNamespace(
            conversation_runtime=SimpleNamespace(wait_for_hydration=noop_async),
            send_conversation_list=noop_async,
            context_builder=ctx,
            conversation_repo=repository,
            active_conversation_id=conversation.id,
            active_conversation=conversation,
            fork_registry=ForkRegistry(session_id="session-fork", root_dir=tmp_path / "forks"),
            ws_manager=None,
            send_event=send_event,
            attachment_store=AttachmentStore(tmp_path / "attachments"),
            artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
            diagnostic_store=DiagnosticPayloadStore(),
        )
        session.session_lifecycle = SessionLifecycle(session)
        session.runtime_snapshot = lambda: {"active_conversation_id": session.active_conversation_id}

        async def send_payload(payload, **_kwargs):
            await send_event(AgentEvent(type=payload["type"], data={k: v for k, v in payload.items() if k != "type"}))
            return True

        session.send_payload = send_payload
        await handle_context_fork(session, {"message_id": message_id, "create_branch": True})
        forked_event = next(e for e in events if e.type == "context_forked")
        return str(forked_event.data["branch_conversation_id"])

    # 1. Clean WS fork before the MCP tool must become enabled & non-polluted, eligible for Stage 1.
    clean_branch_id = asyncio.run(fork_at("a1"))
    clean_branch = repository.get_conversation(clean_branch_id)
    assert clean_branch is not None
    assert clean_branch.memory_mode == "enabled"
    assert clean_branch.memory_polluted is False
    assert clean_branch.memory_pollution_sources == []

    # 2. Fork after the MCP tool must stay polluted with the retained source.
    polluted_branch_id = asyncio.run(fork_at("a2"))
    polluted_branch = repository.get_conversation(polluted_branch_id)
    assert polluted_branch is not None
    assert polluted_branch.memory_mode == "polluted"
    assert polluted_branch.memory_polluted is True
    assert polluted_branch.memory_pollution_sources == ["mcp__ext__fetch"]

    # 3. Repository clone_conversation(transcript_override=...) (RPC thread/fork path) obeys same contract.
    rpc_clean_clone = repository.clone_conversation(
        parent.id,
        branch_kind="fork",
        transcript_override=parent_transcript[:2],
    )
    assert rpc_clean_clone is not None
    assert rpc_clean_clone.memory_mode == "enabled"
    assert rpc_clean_clone.memory_polluted is False
    assert rpc_clean_clone.memory_pollution_sources == []

    # 4. Verify Stage 1 extraction runs on clean_branch while skipping polluted_branch.
    stale_time = datetime.fromtimestamp(int(time.time()) - 7 * 60 * 60, UTC).isoformat()
    for cid in (clean_branch.id, polluted_branch.id, parent.id):
        manifest_path = repository._manifest_path_for(cid)
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["metadata"]["updated_at"] = stale_time
        manifest["metadata"]["content_updated_at"] = stale_time
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    class _FakeLLM:
        def __init__(self) -> None:
            self.calls: list[Any] = []

        async def simple_chat(self, messages, *, max_tokens=None) -> str:
            self.calls.append(messages)
            return json.dumps({
                "raw_memory": "Clean branch fact.",
                "rollout_summary": "Clean branch summary.",
                "rollout_slug": "clean-branch",
            })

    async def fake_consolidate(**kwargs) -> None:
        root = Path(kwargs["memory_root"])
        (root / "MEMORY.md").write_text("# Clean\n", encoding="utf-8")
        (root / "memory_summary.md").write_text("v1\nClean\n", encoding="utf-8")

    monkeypatch.setattr("backend.memory.generation.run_memory_consolidation_agent", fake_consolidate)
    coordinator = MemoryGenerationCoordinator(
        repository=repository,
        llm=_FakeLLM(),
        workspace_root=workspace,
        settings=policy_generate_true,
    )
    asyncio.run(coordinator.run_startup(current_conversation_id="conv_other"))
    outputs = coordinator.store.list_stage1_outputs(limit=10, max_unused_days=36500)
    extracted_ids = {item.thread_id for item in outputs}
    assert clean_branch.id in extracted_ids
    assert polluted_branch.id not in extracted_ids
    assert parent.id not in extracted_ids

    # 5. Workspace policy generate_memories=False turns a clean fork of polluted parent into disabled.
    monkeypatch.setattr(
        "backend.memory.settings.memory_settings_for_workspace",
        lambda _root=None: MemorySettings(generate_memories=False, disable_on_external_context=True),
    )
    policy_off_branch_id = asyncio.run(fork_at("a1"))
    policy_off_branch = repository.get_conversation(policy_off_branch_id)
    assert policy_off_branch is not None
    assert policy_off_branch.memory_mode == "disabled"
    assert policy_off_branch.memory_polluted is False
    assert policy_off_branch.memory_pollution_sources == []

    # 6. Explicit disabled parent remains disabled across a clean fork.
    monkeypatch.setattr(
        "backend.memory.settings.memory_settings_for_workspace",
        lambda _root=None: policy_generate_true,
    )
    disabled_parent = repository.create_conversation(
        conversation_id="conv_parent_disabled",
        workspace_root=str(workspace),
        memory_mode="disabled",
        transcript=parent_transcript[:2],
    )
    disabled_branch_id = asyncio.run(fork_at("a1", conversation=disabled_parent))
    disabled_branch = repository.get_conversation(disabled_branch_id)
    assert disabled_branch is not None
    assert disabled_branch.memory_mode == "disabled"
    assert disabled_branch.memory_polluted is False
    assert disabled_branch.memory_pollution_sources == []
