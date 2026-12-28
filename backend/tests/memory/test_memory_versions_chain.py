from __future__ import annotations

import asyncio
import json
import time
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.feature_flags import FeatureFlags
from backend.llm.base import LLMAdapter, LLMMessage, StreamEvent, StreamEventType, ToolCallEvent
from backend.memory import generation
from backend.memory.file_memory import FileMemory
from backend.memory.generation import MemoryGenerationCoordinator, MemoryGenerationError
from backend.memory.job_store import MEMORY_DB_NAME, MemoryJobStore
from backend.memory.manager import MemoryManager
from backend.memory.prompts import valid_v2_summary
from backend.memory.rollout_input import serialize_tiered_input
from backend.memory.settings import MemorySettings, MemoryVersion, memory_settings_from_config
from backend.memory.text_utils import split_evidence_chunks
from backend.services.memory_read_service import memory_status, thread_memory_read
from backend.tools.memory_tools import MemoryReadTool
from backend.ws.execution_context import ConversationExecutionRegistry


SUMMARY = "v1\n## User Profile\nVerified task context.\n## User preferences\nNo unsupported preference.\n## General Tips\n\n## What's in Memory\nA retained task.\n"


@pytest.fixture
def memory_root(monkeypatch):
    with TemporaryDirectory(prefix="mc-memory-v2-") as directory:
        root = Path(directory).resolve() / "data"
        root.mkdir()
        monkeypatch.setattr("backend.memory.file_memory.DATA_ROOT", root)
        monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", root / "memory")
        yield root


@pytest.mark.parametrize("enabled,existing,values,version", [
    (False, False, {}, "v1"), (True, False, {}, "v2"), (True, True, {}, "v1"),
    (True, False, {"version": "v1"}, "v1"), (True, False, {"dual_write": False}, "v1"),
    (True, True, {"version": "v2", "dual_write": False}, "v2"),
])
def test_version_selection_preserves_existing_profiles_and_explicit_choices(memory_root, enabled, existing, values, version):
    if existing:
        FileMemory()
    settings = memory_settings_from_config({"memories": values}, enabled=enabled)
    assert settings.version == version
    assert FileMemory.version_root(MemoryVersion.V1).exists() is existing
    assert not FileMemory.version_root(MemoryVersion.V2).exists()
    with pytest.raises(ValueError):
        memory_settings_from_config({"memories": {"version": ""}}, enabled=enabled)


def test_v2_evidence_prioritizes_human_answers_without_promoting_agent_context():
    question = {"questions": [{"id": "style", "question": "Which output is needed?"}]}
    transcript = [
        {"role": "user", "content": "Keep the older task and its approval boundary."},
        {"role": "assistant", "blocks": [
            {"type": "tool_call", "record": {"id": "question", "name": "request_user_input", "args": question,
                "status": "success", "summary": json.dumps({"answers": {"style": {"answers": ["Editable PowerPoint, not an image"]}}})}},
            {"type": "process", "source": "model_commentary", "content": "Assistant tentative idea " * 2000},
            {"type": "text", "source": "model_final", "content": "Completed original task."},
            {"type": "tool_call", "record": {"id": "log", "name": "run_command", "status": "success", "summary": "REPEATED_LOG " * 5000}},
        ]},
        {"role": "user", "content": "Message Type: MESSAGE\nTask name: worker\nSender: worker\nPayload:\nAssistant suggestion, not a user preference."},
        {"role": "user", "content": "# AGENTS.md instructions\n<INSTRUCTIONS>EXCLUDED_GUIDE</INSTRUCTIONS>"},
        {"role": "user", "content": "New objective. Keep both task scopes."},
    ]
    rendered = serialize_tiered_input(transcript, max_bytes=2200)
    assert len(rendered.encode("utf-8")) <= 2200
    for retained in ["older task", "Which output is needed?", "Editable PowerPoint", "Completed original task", "New objective"]:
        assert retained in rendered
    assert "EXCLUDED_GUIDE" not in rendered
    assert "[other agent]" in rendered
    assert rendered.index("older task") < rendered.index("Human reply:") < rendered.index("New objective")
    assert "[... response items omitted ...]" in rendered


def test_memory_chunks_preserve_unicode_and_summary_contract():
    text = "中文🙂" * 4000
    chunks = split_evidence_chunks(text)
    assert "".join(chunks) == text
    assert all(len(chunk.encode("utf-8")) <= 8900 for chunk in chunks)
    assert valid_v2_summary(SUMMARY)
    assert not valid_v2_summary(SUMMARY.replace("## User preferences", "## Preferences"))
    assert not valid_v2_summary(SUMMARY + "中" * 4000)


def test_tiered_evidence_retains_actual_process_and_delegate_projection_shapes():
    transcript = [{"role": "assistant", "blocks": [
        {"type": "process", "source": "model_preamble", "content": "I'll inspect the real source."},
        {"type": "progress", "subagentId": "worker", "subagentName": "Reviewer", "subagentStatus": "completed",
            "detail": "The delegate found an ownership mismatch."},
        {"type": "text", "source": "model_final", "content": "The result was verified."},
    ]}]
    text = serialize_tiered_input(transcript, max_bytes=5000)
    assert '[assistant commentary]' in text and "inspect the real source" in text
    assert '[other agent]' in text and "delegate found" in text
    assert '[assistant final]' in text and "result was verified" in text


class MemoryModel(LLMAdapter):
    model = "memory-fixture"
    provider_name = "custom"

    def __init__(self):
        self.extractions = []
        self.consolidations = []

    async def side_query(self, messages, *, options):
        self.extractions.append((messages, options))
        result = {"rollout_summary": "Extracted source-supported task 中文", "rollout_slug": "verified-task"}
        if "raw_memory" in options.output_schema["properties"]:
            result["raw_memory"] = "V1 durable fact"
        return json.dumps(result)

    async def stream_chat(self, messages, tools=None, metadata=None):
        self.consolidations.append(messages)
        if not any(message.role == "tool" and message.tool_call_id == "memory-write" for message in messages):
            assert any(tool["function"]["name"] == "write_file" for tool in tools)
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(
                id="memory-write", name="write_file", arguments={"file_path": "memory_summary.md", "content": SUMMARY})])
        else:
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Published the supplied memory summary.", phase="final_answer")
        yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

    async def simple_chat(self, messages, **kwargs):
        raise AssertionError("Extraction must send its actual output schema")


@pytest.mark.asyncio
async def test_v2_runs_real_consolidation_tool_then_reads_same_namespace(memory_root, tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(tmp_path / "conversations")
    source = repository.create_conversation(workspace_root=str(workspace), transcript=[
        {"id": "user", "role": "user", "content": "The explicitly requested task."},
        {"id": "assistant", "role": "assistant", "content": "The verified result."},
    ])
    model = MemoryModel()
    owner = MemoryGenerationCoordinator(repository=repository, llm=model, workspace_root=workspace,
        settings=MemorySettings(version=MemoryVersion.V2), now=lambda: time.time() + 7 * 3600)
    await owner.run_startup(current_conversation_id="current")
    assert len(model.extractions) == 1
    assert len(model.consolidations) >= 2
    messages, options = model.extractions[0]
    assert set(options.output_schema["properties"]) == {"rollout_summary", "rollout_slug"}
    assert all(message.content_kind == "memories.extraction_evidence" for message in messages[1:])
    assert owner.file_memory.read_summary() == SUMMARY
    assert not (owner.memory_root / "MEMORY.md").exists()
    assert not (owner.memory_root / "raw_memories.md").exists()
    outputs = owner.store.list_stage1_outputs(limit=None, max_unused_days=30)
    assert [(item.thread_id, item.raw_memory, item.selected_for_phase2) for item in outputs] == [(source.id, "", True)]
    assert owner.store.max_consolidated_thread_count() == 1
    assert not FileMemory.version_root(MemoryVersion.V1).exists()
    builder = ContextBuilder(memory_manager=MemoryManager(owner.file_memory), workspace_root=workspace)
    prompt = builder._render_prompt_messages(AgentState(user_message="continue"), workspace)
    parts = [message for message in prompt if message.content_kind == "memories.instructions"]
    assert parts and all(message.role == "developer" for message in parts)
    assert "A retained task" in "".join(message.content for message in parts)
    result = await MemoryReadTool(owner.file_memory).execute({"path": "memory_summary.md"}, SimpleNamespace(workspace_root=workspace))
    assert not result.is_error and "A retained task" in result.content


@pytest.mark.asyncio
async def test_dual_write_isolates_claims_and_cutover_never_reads_v1(memory_root, tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(tmp_path / "conversations")
    source = repository.create_conversation(workspace_root=str(workspace), transcript=[{"id": "user", "role": "user", "content": "Retain this verified task"}])
    monkeypatch.setattr(MemoryGenerationCoordinator, "_now", lambda self: int(time.time()) + 7 * 3600)
    async def consolidate(*, memory_root, **kwargs):
        if (memory_root / "raw_memories.md").exists():
            (memory_root / "MEMORY.md").write_text("V1 handbook", encoding="utf-8")
            summary = "v1\nV1 ONLY"
        else:
            summary = SUMMARY
        (memory_root / "memory_summary.md").write_text(summary, encoding="utf-8")
    monkeypatch.setattr(generation, "run_memory_consolidation_agent", consolidate)
    model = MemoryModel()
    task = generation.schedule_memory_startup(repository=repository, llm=model, workspace_root=workspace,
        current_conversation_id="current", settings=MemorySettings(dual_write=True))
    await task
    assert len(model.extractions) == 2
    memories = {version: FileMemory.for_workspace(workspace, version=version) for version in MemoryVersion}
    assert memories[MemoryVersion.V1].read_summary() == "v1\nV1 ONLY"
    assert memories[MemoryVersion.V2].read_summary() == SUMMARY
    for version, memory in memories.items():
        store = MemoryJobStore(memory.memory_dir / MEMORY_DB_NAME, reset_lock=memory.reset_lock, version=version)
        assert [item.thread_id for item in store.list_stage1_outputs(limit=None, max_unused_days=30)] == [source.id]
    (memories[MemoryVersion.V2].memory_dir / "memory_summary.md").unlink()
    assert memories[MemoryVersion.V2].get_context() == ""
    assert "V1 ONLY" in memories[MemoryVersion.V1].get_context()
    await generation.schedule_memory_forgetting(repository=repository, llm=None, workspace_root=workspace, conversation_id=source.id)
    for version, memory in memories.items():
        assert MemoryJobStore(memory.memory_dir / MEMORY_DB_NAME, reset_lock=memory.reset_lock, version=version).list_stage1_outputs(limit=None, max_unused_days=30) == []
    manager = MemoryManager(FileMemory(version=MemoryVersion.V2))
    manager.reset()
    assert not any(memory.memory_dir.exists() for memory in memories.values())


@pytest.mark.asyncio
async def test_thread_read_and_readiness_use_captured_version(memory_root, tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(tmp_path / "conversations")
    conversation = repository.create_conversation(workspace_root=str(workspace))
    registry = ConversationExecutionRegistry()
    session = SimpleNamespace(conversation_repo=repository, active_conversation_id=conversation.id,
        ws_manager=SimpleNamespace(execution_contexts=registry),
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda record: workspace))
    config = AppConfig(llm=LLMSettings(api_key="fixture"), feature_flags=FeatureFlags({"memories": True}), memories=MemorySettings(version=MemoryVersion.V2))
    monkeypatch.setattr("backend.services.memory_read_service.load_config", lambda **kwargs: config)
    v2 = FileMemory.for_workspace(workspace, version=MemoryVersion.V2)
    (v2.memory_dir / "memory_summary.md").write_text(SUMMARY, encoding="utf-8")
    assert (await thread_memory_read(session, conversation.id))["summary"] == SUMMARY
    config = replace(config, memories=MemorySettings(version=MemoryVersion.V1))
    assert (await thread_memory_read(session, conversation.id))["summary"] == SUMMARY
    config = replace(config, memories=replace(config.memories, use_memories=False))
    assert await thread_memory_read(session, conversation.id) == {"summary": None}
    assert await memory_status(session) == {"v2ConsolidatedThreads": 0, "v2Ready": True}
    FileMemory.for_workspace(workspace)
    assert await memory_status(session) == {"v2ConsolidatedThreads": 0, "v2Ready": False}
    with pytest.raises(ValueError, match="between"):
        await memory_status(session, minimum=0)


@pytest.mark.asyncio
async def test_v2_output_is_strict_and_bounded_after_redaction(memory_root, tmp_path):
    model = MemoryModel()
    repository = ConversationRepository(tmp_path / "conversations")
    record = repository.create_conversation(workspace_root=str(tmp_path))
    owner = MemoryGenerationCoordinator(repository=repository, llm=model, workspace_root=tmp_path,
        settings=MemorySettings(version=MemoryVersion.V2))
    model.side_query = AsyncMock(return_value=json.dumps({"raw_memory": "not a V2 field", "rollout_summary": "summary", "rollout_slug": "task"}))
    with pytest.raises(MemoryGenerationError, match="exactly"):
        await owner._extract_phase1(record, "source", startup_source=None)
    model.side_query = AsyncMock(return_value=json.dumps({"rollout_summary": "中文🙂" * 4000, "rollout_slug": "task"}))
    result = await owner._extract_phase1(record, "source", startup_source=None)
    assert result.raw_memory == ""
    assert len(result.rollout_summary.encode("utf-8")) <= 9000
    assert result.rollout_summary.startswith("中文") and result.rollout_summary.endswith("🙂")


@pytest.mark.asyncio
async def test_ws_memory_queries_return_exact_thread_and_version_readiness(memory_root, tmp_path, monkeypatch):
    from backend.agent.message import UserCommand
    from backend.tests.protocol.test_user_input_presentation_chain import session_for
    from backend.ws.handlers import HANDLERS

    session, conversation, _ = session_for(tmp_path, monkeypatch)
    config = replace(session.config, feature_flags=FeatureFlags({"memories": True}),
        memories=MemorySettings(version=MemoryVersion.V2))
    monkeypatch.setattr("backend.services.memory_read_service.load_config", lambda **kwargs: config)
    workspace = session.session_lifecycle.workspace_root_for_conversation(conversation)
    memory = FileMemory.for_workspace(workspace, version=MemoryVersion.V2)
    (memory.memory_dir / "memory_summary.md").write_text(SUMMARY, encoding="utf-8")
    store = MemoryJobStore(memory.memory_dir / MEMORY_DB_NAME, version=MemoryVersion.V2, reset_lock=memory.reset_lock)
    claim = store.claim_stage1(thread_id=conversation.id, source_revision=conversation.content_revision,
        worker_id="version-test", lease_seconds=60, retry_limit=3, max_running_jobs=8)
    assert store.complete_stage1(claim, raw_memory="", rollout_summary="retained", rollout_slug="retained", source_updated_at=int(time.time()))
    outputs = store.list_stage1_outputs(limit=None, max_unused_days=30)
    consolidation = store.claim_phase2(worker_id="version-test", lease_seconds=60, retry_limit=3, success_cooldown_seconds=0)
    assert store.complete_phase2(consolidation, outputs)
    FileMemory.for_workspace(workspace)
    try:
        for command in [UserCommand("thread/memory/read", {"threadId": conversation.id}),
                        UserCommand("memory/status", {"minConsolidatedThreads": 1})]:
            await session.command_dispatcher._dispatch_client_command(command, session.connection_generation)
        replies = [payload for payload in session.ws.messages if payload.get("type") == "command.result"]
        read = next(payload for payload in replies if payload["command"] == "thread/memory/read")
        assert read["data"]["summary"] == SUMMARY and read["conversation_id"] == conversation.id
        status = next(payload for payload in replies if payload["command"] == "memory/status")
        assert status["data"]["v2Ready"] and status["data"]["v2ConsolidatedThreads"] == 1
        assert "memory/status" in HANDLERS
    finally:
        await session.session_lifecycle.shutdown(reason="versioned memory queries")


@pytest.mark.asyncio
async def test_dual_write_retains_provider_owner_until_both_workers_settle(memory_root, tmp_path, monkeypatch):
    first_failed, second_started, release_second = asyncio.Event(), asyncio.Event(), asyncio.Event()
    async def work(owner, **kwargs):
        if owner.version is MemoryVersion.V1:
            first_failed.set()
            raise OSError("first version storage failure")
        second_started.set()
        await release_second.wait()
    monkeypatch.setattr(MemoryGenerationCoordinator, "run_startup", work)
    task = generation.schedule_memory_startup(repository=object(), llm=object(), workspace_root=tmp_path,
        current_conversation_id="current", settings=MemorySettings(dual_write=True))
    try:
        await first_failed.wait()
        await second_started.wait()
        await asyncio.sleep(0)
        assert not task.done(), "The provider lease belongs to both version workers"
        release_second.set()
        with pytest.raises(ExceptionGroup, match="Memory version workers failed") as failed:
            await task
        assert isinstance(failed.value.exceptions[0], OSError)
    finally:
        release_second.set()
        await asyncio.gather(task, return_exceptions=True)


def test_v2_tiered_input_retains_partial_max_output_cancelled_and_reply_while_excluding_thinking(
    tmp_path: Path,
) -> None:
    from backend.agent.turn_state import AgentTurnState
    from backend.memory.rollout_input import _message_items

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(tmp_path / "conversations")

    # 1. Max-output truncated partial turn.
    max_turn = AgentTurnState(now_ms=lambda: 1_000)
    max_turn.append_thinking("INTERNAL_THINKING_MUST_NOT_LEAK_1")
    max_turn.complete_agent_message(
        {
            "id": "partial-max-1",
            "text": "MAX_OUTPUT_PARTIAL_ANSWER_KEEP",
            "source": "partial",
            "status": "partial",
        },
        finish_reason="length",
    )
    max_snapshot = max_turn.finalize(terminal_status="partial")

    # 2. User-cancelled streaming turn with non-empty accumulated answer delta.
    cancel_turn = AgentTurnState(now_ms=lambda: 2_000)
    cancel_turn.append_thinking("INTERNAL_THINKING_MUST_NOT_LEAK_2")
    cancel_turn.start_agent_message("cancel-msg-1", {"phase": "final_answer"})
    cancel_turn.append_agent_message_delta("cancel-msg-1", "CANCELLED_STREAM_PARTIAL_KEEP")
    cancel_snapshot = cancel_turn.finalize(terminal_status="cancelled")

    # 3. Normal reply source + noisy tier-3 commentary to verify tier-1 partial priority.
    reply_turn = AgentTurnState(now_ms=lambda: 3_000)
    reply_turn.complete_agent_message(
        {
            "id": "commentary-1",
            "text": "VERBOSE_COMMENTARY_DROP " * 200,
            "source": "model_commentary",
            "status": "completed",
        }
    )
    reply_turn.complete_agent_message(
        {
            "id": "reply-1",
            "text": "DIRECT_REPLY_ANSWER_KEEP",
            "source": "reply",
            "status": "completed",
        }
    )
    reply_snapshot = reply_turn.finalize(terminal_status="completed")

    record = repository.create_conversation(
        workspace_root=str(workspace),
        transcript=[
            {"id": "u1", "role": "user", "content": "Answer step one."},
            {
                "id": "a1",
                "role": "assistant",
                "content": max_snapshot.content,
                "blocks": max_snapshot.blocks,
                "terminal_status": "partial",
            },
            {"id": "u2", "role": "user", "content": "Answer step two."},
            {
                "id": "a2",
                "role": "assistant",
                "content": cancel_snapshot.content,
                "blocks": cancel_snapshot.blocks,
                "terminal_status": "cancelled",
            },
            {"id": "u3", "role": "user", "content": "Answer step three."},
            {
                "id": "a3",
                "role": "assistant",
                "content": reply_snapshot.content,
                "blocks": reply_snapshot.blocks,
                "terminal_status": "completed",
            },
            {
                "id": "a4",
                "role": "assistant",
                "content": "FALLBACK_PARTIAL_CONTENT_KEEP",
                "blocks": [{"type": "thinking", "content": "THINKING_ONLY_BLOCK"}],
                "terminal_status": "partial",
            },
        ],
    )
    cold = ConversationRepository(tmp_path / "conversations").get_conversation(record.id)
    assert cold is not None

    max_items = list(_message_items(cold.transcript[1]))
    assert [item["phase"] for item in max_items] == ["partial"]
    cancel_items = list(_message_items(cold.transcript[3]))
    assert [item["phase"] for item in cancel_items] == ["partial"]
    reply_items = list(_message_items(cold.transcript[5]))
    assert [item["phase"] for item in reply_items] == ["commentary", "final_answer"]
    fallback_items = list(_message_items(cold.transcript[6]))
    assert [item["phase"] for item in fallback_items] == ["partial"]

    rendered = serialize_tiered_input(cold.transcript, max_bytes=1_500)
    assert len(rendered.encode("utf-8")) <= 1_500
    assert "MAX_OUTPUT_PARTIAL_ANSWER_KEEP" in rendered
    assert "CANCELLED_STREAM_PARTIAL_KEEP" in rendered
    assert "DIRECT_REPLY_ANSWER_KEEP" in rendered
    assert "FALLBACK_PARTIAL_CONTENT_KEEP" in rendered
    assert "VERBOSE_COMMENTARY_DROP" not in rendered
    assert "INTERNAL_THINKING_MUST_NOT_LEAK_1" not in rendered
    assert "INTERNAL_THINKING_MUST_NOT_LEAK_2" not in rendered
    assert "THINKING_ONLY_BLOCK" not in rendered
    assert "[assistant partial]" in rendered
    assert "[assistant final]" in rendered
    partial_sections = [
        section.split("\n", 1)[0]
        for section in rendered.split("[assistant partial]\n")[1:]
    ]
    partial_text = "\n".join(partial_sections)
    final_sections = [
        section.split("\n", 1)[0]
        for section in rendered.split("[assistant final]\n")[1:]
    ]
    final_text = "\n".join(final_sections)
    for token in (
        "MAX_OUTPUT_PARTIAL_ANSWER_KEEP",
        "CANCELLED_STREAM_PARTIAL_KEEP",
        "FALLBACK_PARTIAL_CONTENT_KEEP",
    ):
        assert token in partial_text
        assert token not in final_text
    assert "DIRECT_REPLY_ANSWER_KEEP" in final_text
    assert "DIRECT_REPLY_ANSWER_KEEP" not in partial_text


@pytest.mark.parametrize("generate_memories", [True, False])
def test_be_memory_deleted_worktree_preserves_shared_repo_store_identity_and_forgetting(
    memory_root, tmp_path, monkeypatch, generate_memories,
):
    import subprocess
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from backend.config import AppConfig, LLMSettings
    from backend.feature_flags import FeatureFlags
    from backend.memory.job_store import PHASE2_JOB_KIND, STAGE1_JOB_KIND
    from backend.services import worktree_settings_service as wt_service
    from backend.services.conversation_payload_service import create_isolated_worktree_binding
    from backend.services.workspace_service import main_worktree_root, worktree_has_local_changes
    from backend.workspace.trust import trust_created_task_directory
    from backend.ws.handlers import conversation as conversation_handlers
    from backend.ws.manager import WebSocketManager

    def git(cwd: Path, *args: str) -> str:
        res = subprocess.run(["git", *args], cwd=cwd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
        return res.stdout

    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", tmp_path / "trusted-workspaces.json")
    monkeypatch.setattr(wt_service, "WORKTREE_PREFERENCES_FILE", tmp_path / "worktree-preferences.json")
    monkeypatch.setattr(wt_service, "MANAGED_WORKTREES_FILE", tmp_path / "managed-worktrees.json")

    repo = tmp_path / "repo"
    repo.mkdir()
    git(repo, "init")
    git(repo, "config", "user.email", "offline@example.invalid")
    git(repo, "config", "user.name", "Offline")
    (repo / "README.md").write_text("root\n", encoding="utf-8")
    git(repo, "add", ".")
    git(repo, "commit", "-m", "Initial commit")
    trust_created_task_directory(repo)

    external_pool = tmp_path / "external-worktree-pool"
    wt_service.update_worktree_preferences(wt_service.WorktreePreferences(worktree_root=str(external_pool)))

    repository = ConversationRepository(tmp_path / "conversations")
    target = repository.create_conversation(workspace_root=str(repo), git_isolated=True)
    sibling = repository.create_conversation(workspace_root=str(repo))

    creation = create_isolated_worktree_binding(target, current_workspace_root=repo, main_worktree_root=main_worktree_root)
    assert creation.created, creation.error_event
    worktree_path = Path(creation.worktree_path).resolve()
    assert not worktree_path.is_relative_to(repo)
    target = repository.update_workspace_binding(
        target.id,
        workspace_root=creation.workspace_root,
        worktree_path=creation.worktree_path,
        git_branch=creation.git_branch,
        git_isolated=True,
    )

    # Both V1 and V2 stores resolve identically for main repo and external worktree before deletion.
    recent = int(time.time())
    expected_stores = {version: FileMemory.for_workspace(repo, version=version) for version in MemoryVersion}
    for version, mem in expected_stores.items():
        assert FileMemory.workspace_memory_dir(worktree_path, version=version) == mem.memory_dir
        store = MemoryJobStore(mem.memory_dir / MEMORY_DB_NAME, reset_lock=mem.reset_lock, version=version)
        for tid, text in ((target.id, "target fact"), (sibling.id, "sibling kept fact")):
            claim = store.claim_stage1(thread_id=tid, source_revision=10, worker_id="w1", lease_seconds=60, retry_limit=1, max_running_jobs=8, now=recent)
            assert claim is not None
            assert store.complete_stage1(claim, raw_memory=text, rollout_summary=text, rollout_slug=f"slug-{tid[:6]}", source_updated_at=recent - 10, now=recent + 1)
        outputs = store.list_stage1_outputs(limit=None, max_unused_days=30)
        p2_claim = store.claim_phase2(worker_id="p2", lease_seconds=60, retry_limit=3, success_cooldown_seconds=0, now=recent + 4)
        assert p2_claim is not None
        assert store.complete_phase2(p2_claim, outputs, now=recent + 5)
        claim_again = store.claim_stage1(thread_id=target.id, source_revision=11, worker_id="w2", lease_seconds=60, retry_limit=1, max_running_jobs=8, now=recent + 6)
        assert claim_again is not None

    # Positive control: existing non-git directory keeps its own hashed dir even when registry exists.
    plain_dir = tmp_path / "plain-non-git-dir"
    plain_dir.mkdir()
    assert FileMemory.workspace_memory_dir(plain_dir, version=MemoryVersion.V2) != expected_stores[MemoryVersion.V2].memory_dir

    async def run_delete() -> None:
        config = AppConfig(
            llm=LLMSettings(api_key="fixture"),
            feature_flags=FeatureFlags({"memories": True}),
            memories=MemorySettings(generate_memories=generate_memories, version=MemoryVersion.V2),
        )
        monkeypatch.setattr("backend.config.load_config", lambda **kwargs: config)
        monkeypatch.setattr("backend.memory.generation.memory_settings_for_workspace", lambda *a, **kw: config.memories)
        monkeypatch.setattr(conversation_handlers, "_stop_conversation_run", AsyncMock(return_value=True))
        monkeypatch.setattr(conversation_handlers, "_purge_conversation_replay_state", AsyncMock(return_value=({}, [])))
        monkeypatch.setattr(conversation_handlers, "_purge_conversation_runtime_state", AsyncMock(return_value=({}, [])))
        monkeypatch.setattr(conversation_handlers, "_activate_conversation_or_blank", AsyncMock())
        monkeypatch.setattr(conversation_handlers, "_broadcast_conversation_lists", AsyncMock(return_value=[]))
        monkeypatch.setattr("backend.tasks.scheduler.get_global_scheduler", lambda: SimpleNamespace(destroy_for_conversation=AsyncMock()))
        monkeypatch.setattr("backend.preview.launcher.stop_preview_launches_for_conversation", AsyncMock())

        manager = WebSocketManager()
        session = SimpleNamespace(
            session_id="delete-wt-memory",
            active_conversation_id=None,
            is_connected=True,
            conversation_repo=repository,
            ws_manager=manager,
            config=config,
            llm=None,
            cleanup_tasks=set(),
            main_worktree_root=main_worktree_root,
            is_path_within=lambda p, r: p.is_relative_to(r),
            worktree_has_local_changes=worktree_has_local_changes,
            session_lifecycle=SimpleNamespace(
                clear_workspace_runtime=lambda: None,
                current_workspace_root=lambda: None,
                workspace_root_for_conversation=lambda rec: Path(rec.worktree_path or rec.execution_cwd or rec.workspace_root),
            ),
            background_manager=SimpleNamespace(destroy_for_conversation=AsyncMock()),
            terminal_manager=SimpleNamespace(destroy_sessions_for_conversation=AsyncMock()),
            emit_command_result=AsyncMock(),
            send_conversation_list=AsyncMock(),
        )
        await conversation_handlers.handle_conversation_delete(
            session, {"conversation_id": target.id, "cleanup_worktree": True}
        )
        if manager._conversation_delete_tasks:
            await asyncio.gather(*tuple(manager._conversation_delete_tasks))
        while generation._BACKGROUND_TASKS:
            await asyncio.gather(*tuple(generation._BACKGROUND_TASKS))

    asyncio.run(run_delete())

    # Worktree directory is gone, yet both V1 and V2 shared repo stores evicted target while keeping sibling intact.
    assert not worktree_path.exists()
    for version, mem in expected_stores.items():
        store = MemoryJobStore(mem.memory_dir / MEMORY_DB_NAME, reset_lock=mem.reset_lock, version=version)
        remaining_ids = [item.thread_id for item in store.list_stage1_outputs(limit=None, max_unused_days=30)]
        assert remaining_ids == [sibling.id]
        import sqlite3
        with sqlite3.connect(store.path) as conn:
            stage1_rows = conn.execute("SELECT job_key FROM jobs WHERE kind = ?", (STAGE1_JOB_KIND,)).fetchall()
            phase2_row = conn.execute("SELECT status, input_revision FROM jobs WHERE kind = ? AND job_key = 'global'", (PHASE2_JOB_KIND,)).fetchone()
        assert all(row[0] != target.id for row in stage1_rows)
        assert phase2_row is not None and phase2_row[0] == "pending"
        # Managed worktree registry also resolves already-removed worktree paths back to repo's shared store.
        wt_service.unregister_managed_worktree(worktree_path)
        assert FileMemory.workspace_memory_dir(worktree_path, version=version) == mem.memory_dir

    # Sibling conversation still resolves to the exact same shared memory store.
    assert FileMemory.for_workspace(sibling.workspace_root, version=MemoryVersion.V2).memory_dir == expected_stores[MemoryVersion.V2].memory_dir


@pytest.mark.parametrize("trigger", ["memory_mode_disabled", "archive"])
def test_missing_managed_worktree_under_outer_git_repo_forgets_inner_repo_store(
    tmp_path: Path, monkeypatch, trigger: str
):
    import sqlite3
    import subprocess
    from types import SimpleNamespace
    from unittest.mock import AsyncMock
    from backend.config import AppConfig, LLMSettings
    from backend.feature_flags import FeatureFlags
    from backend.memory.job_store import PHASE2_JOB_KIND, STAGE1_JOB_KIND
    from backend.services import worktree_settings_service as wt_service
    from backend.services.conversation_payload_service import create_isolated_worktree_binding
    from backend.services.workspace_service import main_worktree_root, worktree_has_local_changes
    from backend.workspace.trust import trust_created_task_directory
    from backend.ws.handlers import conversation as conversation_handlers
    from backend.ws.manager import WebSocketManager
    from backend.ws.session_lifecycle import SessionLifecycle

    def git(cwd: Path, *args: str) -> str:
        res = subprocess.run(["git", *args], cwd=cwd, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8")
        return res.stdout

    def init_repo(path: Path) -> None:
        path.mkdir(parents=True, exist_ok=True)
        git(path, "init")
        git(path, "config", "user.email", "offline@example.invalid")
        git(path, "config", "user.name", "Offline")
        (path / "README.md").write_text(f"{path.name}\n", encoding="utf-8")
        git(path, "add", ".")
        git(path, "commit", "-m", "Initial commit")

    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", tmp_path / "trusted-workspaces.json")
    monkeypatch.setattr(wt_service, "WORKTREE_PREFERENCES_FILE", tmp_path / "worktree-preferences.json")
    monkeypatch.setattr(wt_service, "MANAGED_WORKTREES_FILE", tmp_path / "managed-worktrees.json")

    outer = tmp_path / "outer"
    init_repo(outer)
    main_repo = outer / "main"
    init_repo(main_repo)
    trust_created_task_directory(main_repo)

    managed_pool = outer / "managed-worktrees"
    wt_service.update_worktree_preferences(wt_service.WorktreePreferences(worktree_root=str(managed_pool)))

    repository = ConversationRepository(tmp_path / "conversations")
    target = repository.create_conversation(workspace_root=str(main_repo), git_isolated=True)
    sibling = repository.create_conversation(workspace_root=str(main_repo))

    creation = create_isolated_worktree_binding(target, current_workspace_root=main_repo, main_worktree_root=main_worktree_root)
    assert creation.created, creation.error_event
    worktree_path = Path(creation.worktree_path).resolve()
    assert worktree_path.is_relative_to(managed_pool)
    assert (outer / ".git").exists()
    target = repository.update_workspace_binding(
        target.id,
        workspace_root=creation.workspace_root,
        worktree_path=creation.worktree_path,
        execution_cwd=creation.worktree_path,
        git_branch=creation.git_branch,
        git_isolated=True,
    )

    recent = int(time.time())
    outer_memory_dirs = {version: FileMemory.workspace_memory_dir(outer, version=version) for version in MemoryVersion}
    main_stores = {version: FileMemory.for_workspace(main_repo, version=version) for version in MemoryVersion}
    for version, mem in main_stores.items():
        assert FileMemory.resolve_workspace_identity(worktree_path) == main_repo.resolve()
        assert FileMemory.workspace_memory_dir(worktree_path, version=version) == mem.memory_dir
        assert mem.memory_dir != outer_memory_dirs[version]
        assert not outer_memory_dirs[version].exists()
        store = MemoryJobStore(mem.memory_dir / MEMORY_DB_NAME, reset_lock=mem.reset_lock, version=version)
        for tid, text in ((target.id, "target nested fact"), (sibling.id, "sibling kept fact")):
            claim = store.claim_stage1(thread_id=tid, source_revision=10, worker_id="w1", lease_seconds=60, retry_limit=1, max_running_jobs=8, now=recent)
            assert claim is not None
            assert store.complete_stage1(claim, raw_memory=text, rollout_summary=text, rollout_slug=f"slug-{tid[:6]}", source_updated_at=recent - 10, now=recent + 1)
        outputs = store.list_stage1_outputs(limit=None, max_unused_days=30)
        p2_claim = store.claim_phase2(worker_id="p2", lease_seconds=60, retry_limit=3, success_cooldown_seconds=0, now=recent + 4)
        assert p2_claim is not None
        assert store.complete_phase2(p2_claim, outputs, now=recent + 5)
        assert store.claim_stage1(thread_id=target.id, source_revision=11, worker_id="w2", lease_seconds=60, retry_limit=1, max_running_jobs=8, now=recent + 6) is not None

    # Remove the managed worktree directory while its registry record still points to main_repo
    # and the conversation still carries the deleted worktree path as its execution_cwd/worktree_path.
    from backend.workspace.worktree import WorktreeManager

    removal = WorktreeManager(main_repo).safe_remove_worktree(worktree_path, snapshot=False)
    assert removal.removed, removal
    assert not worktree_path.exists()
    assert wt_service.managed_worktree_record(worktree_path)["repo_root"] == str(main_repo.resolve())
    assert Path(repository.get_conversation_summary(target.id).execution_cwd).resolve() == worktree_path

    # Even though outer/.git exists above worktree_path, deleted worktree & nested missing subdirs resolve to main_repo.
    assert FileMemory.resolve_workspace_identity(worktree_path) == main_repo.resolve()
    assert FileMemory.resolve_workspace_identity(worktree_path / "pkg" / "sub") == main_repo.resolve()
    for version, mem in main_stores.items():
        assert FileMemory.workspace_memory_dir(worktree_path, version=version) == mem.memory_dir
        assert FileMemory.workspace_memory_dir(worktree_path / "pkg" / "sub", version=version) == mem.memory_dir
        assert not outer_memory_dirs[version].exists()

    # Negative controls: unregistered missing path under outer resolves to outer; live existing dirs keep real git identity.
    assert FileMemory.resolve_workspace_identity(outer / "missing-unregistered") == outer.resolve()
    live_non_git = tmp_path / "plain-non-git"
    live_non_git.mkdir()
    assert FileMemory.resolve_workspace_identity(live_non_git) == live_non_git.resolve()

    async def run_public_trigger() -> None:
        config = AppConfig(
            llm=LLMSettings(api_key="fixture"),
            feature_flags=FeatureFlags({"memories": True}),
            memories=MemorySettings(generate_memories=False, version=MemoryVersion.V2),
        )
        monkeypatch.setattr("backend.config.load_config", lambda **kwargs: config)
        monkeypatch.setattr("backend.memory.generation.memory_settings_for_workspace", lambda *a, **kw: config.memories)
        monkeypatch.setattr(conversation_handlers, "_stop_conversation_run", AsyncMock(return_value=True))
        monkeypatch.setattr(conversation_handlers, "_broadcast_conversation_lists", AsyncMock(return_value=[]))
        monkeypatch.setattr("backend.tasks.scheduler.scheduler_for_archive", lambda _: None)
        monkeypatch.setattr("backend.preview.launcher.stop_preview_launches_for_conversation", AsyncMock(return_value=[]))

        manager = WebSocketManager()
        session = SimpleNamespace(
            session_id="nested-wt-memory",
            active_conversation_id=sibling.id,
            is_connected=True,
            conversation_repo=repository,
            ws_manager=manager,
            config=config,
            llm=None,
            cleanup_tasks=set(),
            main_worktree_root=main_worktree_root,
            is_path_within=lambda p, r: p.is_relative_to(r),
            worktree_has_local_changes=worktree_has_local_changes,
            session_lifecycle=None,
            background_manager=SimpleNamespace(list_commands=lambda **_: [], cancel=AsyncMock(return_value=True), destroy_for_conversation=AsyncMock()),
            terminal_manager=SimpleNamespace(list_sessions_for_conversation=lambda _cid: [], destroy_sessions_for_conversation=AsyncMock(return_value=0)),
            app_server_supervisor=None,
            emit_command_result=AsyncMock(),
            send_conversation_list=AsyncMock(),
        )
        session.session_lifecycle = SessionLifecycle(session)
        session.session_lifecycle._workspace_root = main_repo.resolve()
        if trigger == "memory_mode_disabled":
            await conversation_handlers.handle_conversation_memory_mode_set(
                session, {"conversation_id": target.id, "memory_mode": "disabled"}
            )
        else:
            await conversation_handlers.handle_conversation_archive(
                session, {"conversation_id": target.id}
            )
        while generation._BACKGROUND_TASKS:
            await asyncio.gather(*tuple(generation._BACKGROUND_TASKS))

    asyncio.run(run_public_trigger())

    # Both V1 and V2 stores of main_repo forgot target and queued Phase 2, keeping sibling intact and outer untouched.
    for version, mem in main_stores.items():
        store = MemoryJobStore(mem.memory_dir / MEMORY_DB_NAME, reset_lock=mem.reset_lock, version=version)
        remaining_ids = [item.thread_id for item in store.list_stage1_outputs(limit=None, max_unused_days=30)]
        assert remaining_ids == [sibling.id]
        with sqlite3.connect(store.path) as conn:
            stage1_rows = conn.execute("SELECT job_key FROM jobs WHERE kind = ?", (STAGE1_JOB_KIND,)).fetchall()
            phase2_row = conn.execute("SELECT status, input_revision FROM jobs WHERE kind = ? AND job_key = 'global'", (PHASE2_JOB_KIND,)).fetchone()
        assert all(row[0] != target.id for row in stage1_rows)
        assert phase2_row is not None and phase2_row[0] == "pending"
        assert not outer_memory_dirs[version].exists()

    # Recreating the missing worktree path as a plain dir must not fall back to the deleted-worktree registry.
    worktree_path.mkdir(parents=True, exist_ok=True)
    assert FileMemory.resolve_workspace_identity(worktree_path) == outer.resolve()
