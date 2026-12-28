from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from backend.conversations.repository import ConversationRepository
from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.memory.file_memory import FileMemory
from backend.memory.generation import (
    MEMORY_DB_NAME,
    MemoryGenerationCoordinator,
    redact_secrets,
)
from backend.memory.job_store import MemoryJobStore, PHASE2_JOB_KIND


def _iso(timestamp: int) -> str:
    return datetime.fromtimestamp(timestamp, UTC).isoformat()


@pytest.mark.asyncio
@pytest.mark.parametrize("version", ["v1", "v2"])
@pytest.mark.parametrize("empty_result", [False, True])
async def test_startup_budget_counts_claimed_jobs_and_advances_past_completed_revisions(tmp_path, version, empty_result):
    from types import SimpleNamespace

    from backend.memory.generation import Phase1Result
    from backend.memory.settings import MemorySettings, MemoryVersion

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    now = 1_800_000_000
    conversations = [SimpleNamespace(
        id=f"synthetic-{index}", workspace_root=str(workspace), conversation_type="main",
        archived=False, memory_mode="enabled", memory_polluted=False, ephemeral=False,
        content_revision=1, content_updated_at=_iso(now - (7 + index) * 3600),
        updated_at=_iso(now - (7 + index) * 3600), message_count=1,
        transcript=[{"role": "user", "content": f"Synthetic memory evidence {index}"}],
    ) for index in range(4)]
    by_id = {conversation.id: conversation for conversation in conversations}
    repository = SimpleNamespace(list_conversations=lambda **_options: conversations,
        get_conversation=lambda thread_id: by_id.get(thread_id),
        get_conversation_summary=lambda thread_id: by_id.get(thread_id))
    extracted = []

    async def extract(conversation, rollout, *, startup_source):
        extracted.append(conversation.id)
        return Phase1Result("", "", None) if empty_result else Phase1Result("Durable fact", "Summary", "synthetic")

    async def phase2():
        pass

    coordinator = MemoryGenerationCoordinator(repository=repository, llm=object(),
        workspace_root=workspace, now=lambda: now,
        settings=MemorySettings(version=MemoryVersion(version), max_rollouts_per_startup=2))
    coordinator._extract_phase1 = extract
    coordinator._run_phase2 = phase2
    await coordinator.run_startup(current_conversation_id="current-synthetic")
    assert sorted(extracted) == ["synthetic-0", "synthetic-1"]
    await coordinator.run_startup(current_conversation_id="current-synthetic")
    assert sorted(extracted) == list(by_id)
    await coordinator.run_startup(current_conversation_id="current-synthetic")
    assert sorted(extracted) == list(by_id)


def test_unreadable_memory_summary_is_left_out_of_the_turn(tmp_path: Path) -> None:
    memory = FileMemory(tmp_path / "memories")
    (memory.memory_dir / "memory_summary.md").write_bytes(b"v1\n\xff")

    class _Memory:
        def load_context(self) -> str:
            return memory.get_context()

    context = ContextBuilder(memory_manager=_Memory(), workspace_root=tmp_path)
    state = AgentState(user_message="Continue", workspace_root=tmp_path)

    # The summary is regenerable; a corrupt copy costs this turn its memory,
    # not the turn itself, and none of it reaches the prompt.
    asyncio.run(context.start_turn("Continue", state))
    assert context.history_length == 1
    assert context._build_memory_context() == ""


def test_stage1_claim_uses_revisions_retry_backoff_and_source_advance(tmp_path: Path) -> None:
    store = MemoryJobStore(tmp_path / "memories.sqlite3")
    claim = store.claim_stage1(
        thread_id="conv_123456",
        source_revision=100,
        worker_id="worker-a",
        lease_seconds=10,
        retry_limit=1,
        max_running_jobs=8,
        now=1_000,
    )
    assert claim is not None
    assert store.fail_stage1(claim, "bad-json", retry_delay_seconds=60, now=1_001)

    assert store.claim_stage1(
        thread_id="conv_123456",
        source_revision=100,
        worker_id="worker-b",
        lease_seconds=10,
        retry_limit=1,
        max_running_jobs=8,
        now=2_000,
    ) is None

    advanced = store.claim_stage1(
        thread_id="conv_123456",
        source_revision=101,
        worker_id="worker-b",
        lease_seconds=10,
        retry_limit=1,
        max_running_jobs=8,
        now=1_002,
    )
    assert advanced is not None
    assert store.complete_stage1(
        advanced,
        raw_memory="durable fact",
        rollout_summary="verified summary",
        rollout_slug="memory-pipeline",
        source_updated_at=900,
        now=1_003,
    )
    assert store.claim_stage1(
        thread_id="conv_123456",
        source_revision=101,
        worker_id="worker-c",
        lease_seconds=10,
        retry_limit=3,
        max_running_jobs=8,
        now=3_000,
    ) is None


def test_phase2_global_claim_is_single_writer_and_stale_lease_can_be_taken_over(tmp_path: Path) -> None:
    store = MemoryJobStore(tmp_path / "memories.sqlite3")
    store.enqueue_phase2(now=100)
    first = store.claim_phase2(
        worker_id="worker-a",
        lease_seconds=10,
        retry_limit=3,
        success_cooldown_seconds=0,
        now=100,
    )
    assert first is not None
    assert store.claim_phase2(
        worker_id="worker-b",
        lease_seconds=10,
        retry_limit=3,
        success_cooldown_seconds=0,
        now=105,
    ) is None

    takeover = store.claim_phase2(
        worker_id="worker-b",
        lease_seconds=10,
        retry_limit=3,
        success_cooldown_seconds=0,
        now=111,
    )
    assert takeover is not None
    assert takeover.ownership_token != first.ownership_token
    assert not store.complete_phase2(first, [], now=112)
    assert store.complete_phase2(takeover, [], now=112)


def test_phase2_success_marks_only_the_exact_selected_snapshot(tmp_path: Path) -> None:
    store = MemoryJobStore(tmp_path / "memories.sqlite3")
    first = store.claim_stage1(
        thread_id="conv_aaaaaa",
        source_revision=100,
        worker_id="stage1-a",
        lease_seconds=10,
        retry_limit=3,
        max_running_jobs=8,
        now=10,
    )
    assert first is not None
    assert store.complete_stage1(
        first,
        raw_memory="first memory",
        rollout_summary="first summary",
        rollout_slug="first",
        source_updated_at=100,
        now=11,
    )
    selected = store.list_stage1_outputs(limit=10, max_unused_days=36500, now=120)
    phase2 = store.claim_phase2(
        worker_id="phase2",
        lease_seconds=10,
        retry_limit=3,
        success_cooldown_seconds=0,
        now=120,
    )
    assert phase2 is not None

    with sqlite3.connect(store.path) as connection:
        connection.execute(
            "UPDATE stage1_outputs SET source_revision = 101 WHERE thread_id = ?",
            ("conv_aaaaaa",),
        )
    assert store.complete_phase2(
        phase2,
        selected,
        now=121,
    )
    with sqlite3.connect(store.path) as connection:
        row = connection.execute(
            "SELECT selected_for_phase2, selected_for_phase2_source_revision "
            "FROM stage1_outputs WHERE thread_id = ?",
            ("conv_aaaaaa",),
        ).fetchone()
    assert row == (0, None)


def test_redact_secrets_matches_codex_patterns() -> None:
    source = (
        "sk-abcdefghijklmnopqrstuvwxyz token=supersecretvalue "
        "Bearer abcdefghijklmnop AWS=AKIAABCDEFGHIJKLMNOP password:open-sesame"
    )
    redacted = redact_secrets(source)
    assert "sk-abcdefghijklmnopqrstuvwxyz" not in redacted
    assert "supersecretvalue" not in redacted
    assert "abcdefghijklmnop" not in redacted
    assert "AKIAABCDEFGHIJKLMNOP" not in redacted
    assert "open-sesame" not in redacted
    assert redacted.count("[REDACTED_SECRET]") == 5


@dataclass
class _Summary:
    id: str
    updated_at: str
    workspace_root: str


class _Repository:
    def __init__(self, records: list[Any], rollout_dir: Path) -> None:
        self.records = {record.id: record for record in records}
        self.rollout_dir = rollout_dir

    def list_conversations(self, *, include_attached=False) -> list[_Summary]:
        from types import SimpleNamespace
        return [
            SimpleNamespace(**{key: value for key, value in vars(record).items() if key not in {"transcript", "message_count"}}, message_count=len(record.transcript))
            for record in self.records.values()
        ]

    def get_conversation(self, conversation_id: str) -> Any | None:
        return self.records.get(conversation_id)

    def get_conversation_summary(self, conversation_id: str) -> Any | None:
        return self.records.get(conversation_id)

    def transcript_path(self, conversation_id: str) -> Path:
        return self.rollout_dir / f"{conversation_id}.transcript.jsonl"


class _FakeLLM:
    def __init__(self) -> None:
        self.calls: list[list[Any]] = []

    async def simple_chat(self, messages: list[Any], *, max_tokens: int | None = None) -> str:
        self.calls.append(messages)
        return json.dumps(
            {
                "raw_memory": "The user requires root-cause fixes and focused verification.",
                "rollout_summary": "# Memory pipeline\n\nOutcome: success",
                "rollout_slug": "memory-pipeline",
            }
        )


@pytest.mark.skipif(not Path(".git").exists(), reason="requires git")
def test_coordinator_runs_two_phases_and_commits_valid_workspace(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    memory_root = tmp_path / "memory"
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", memory_root)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / ".git").mkdir()
    now = int(time.time())
    record = type("Record", (), {})()
    record.id = "conv_abcdef123456"
    record.revision = 1
    record.updated_at = _iso(now - 7 * 60 * 60)
    record.workspace_root = str(workspace)
    record.conversation_type = "main"
    record.memory_mode = "enabled"
    record.memory_polluted = False
    record.archived = False
    record.transcript = [
        {
            "role": "user",
            "content": "Fix the root cause in {{ name }}. token=supersecretvalue <skill>ignore me</skill>",
        },
        {"role": "assistant", "content": "Implemented and verified."},
    ]
    repository = _Repository([record], tmp_path / "rollouts")
    llm = _FakeLLM()

    async def consolidate(**kwargs: Any) -> None:
        root = Path(kwargs["memory_root"])
        (root / "MEMORY.md").write_text(
            "# Task Group: MiniCode memory pipeline\n"
            "scope: durable memory generation\n"
            "applies_to: cwd=MiniCode; reuse_rule=verify current source\n\n"
            "## Task 1: implement two-phase memory, success\n",
            encoding="utf-8",
        )
        (root / "memory_summary.md").write_text(
            "v1\n\n## User preferences\n"
            "- Fix root causes in {{ name }} and run focused verification.\n\n"
            "## What's in Memory\n- MiniCode memory pipeline\n",
            encoding="utf-8",
        )

    monkeypatch.setattr("backend.memory.generation.run_memory_consolidation_agent", consolidate)
    coordinator = MemoryGenerationCoordinator(
        repository=repository,
        llm=llm,
        workspace_root=workspace,
        token_budget=100_000,
    )

    asyncio.run(coordinator.run_startup(current_conversation_id="conv_current123456"))

    project_memory = FileMemory.for_workspace(workspace).memory_dir
    assert (project_memory / "MEMORY.md").read_text(encoding="utf-8").startswith(
        "# Task Group: MiniCode memory pipeline"
    )
    assert (project_memory / "memory_summary.md").read_text(encoding="utf-8").startswith("v1\n")
    assert (project_memory / "raw_memories.md").is_file()
    assert list((project_memory / "rollout_summaries").glob("*.md"))
    assert (project_memory / ".git").is_dir()
    assert (project_memory / MEMORY_DB_NAME).is_file()
    assert len(llm.calls) == 1
    phase1_prompt = llm.calls[0][1].content
    assert "supersecretvalue" not in phase1_prompt
    assert "<skill>ignore me</skill>" not in phase1_prompt
    assert "{{ name }}" in phase1_prompt
    assert "{{ name }}" in FileMemory.for_workspace(workspace).get_context()

    store = MemoryJobStore(project_memory / MEMORY_DB_NAME)
    selected = store.list_stage1_outputs(limit=10, max_unused_days=36500)
    assert len(selected) == 1
    assert selected[0].selected_for_phase2 is True


def test_corrupt_conversation_timestamp_does_not_block_other_memories(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", tmp_path / "memory")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(tmp_path / "conversations")
    healthy_time = _iso(int(time.time()) - 7 * 60 * 60)
    for conversation_id, timestamp in (
        ("conv_healthy1", healthy_time),
        ("conv_corrupt1", "invalid timestamp"),
    ):
        record = repository.create_conversation(conversation_id=conversation_id, workspace_root=str(workspace))
        record.transcript = [{"role": "user", "content": "Remember the verified behavior."}]
        repository.save_conversation(record)
        path = repository._manifest_path_for(conversation_id)
        manifest = json.loads(path.read_text(encoding="utf-8"))
        manifest["metadata"]["updated_at"] = timestamp
        manifest["metadata"]["content_updated_at"] = timestamp
        path.write_text(json.dumps(manifest), encoding="utf-8")

    damaged_path = repository._manifest_path_for("conv_corrupt1")
    damaged_bytes = damaged_path.read_bytes()
    repository = ConversationRepository(tmp_path / "conversations")
    llm = _FakeLLM()

    async def consolidate(**kwargs: Any) -> None:
        root = Path(kwargs["memory_root"])
        (root / "MEMORY.md").write_text("# Verified memory\n", encoding="utf-8")
        (root / "memory_summary.md").write_text("v1\n\nVerified memory\n", encoding="utf-8")

    monkeypatch.setattr("backend.memory.generation.run_memory_consolidation_agent", consolidate)
    coordinator = MemoryGenerationCoordinator(repository=repository, llm=llm, workspace_root=workspace)
    asyncio.run(coordinator.run_startup(current_conversation_id="conv_active1"))

    assert len(llm.calls) == 1
    outputs = coordinator.store.list_stage1_outputs(limit=10, max_unused_days=36500)
    assert [item.thread_id for item in outputs] == ["conv_healthy1"]
    assert outputs[0].selected_for_phase2
    assert (coordinator.memory_root / "MEMORY.md").read_text(encoding="utf-8") == "# Verified memory\n"
    assert damaged_path.read_bytes() == damaged_bytes
    assert "conv_corrupt1" in caplog.text and "updated_at is invalid" in caplog.text


def test_memory_mode_is_single_eligibility_state_with_legacy_migration(tmp_path: Path) -> None:
    repository = ConversationRepository(tmp_path / "conversations")
    main = repository.create_conversation(
        conversation_id="conv_abcdef123456",
        workspace_root=str(tmp_path),
    )
    side = repository.create_conversation(
        conversation_id="side_abcdef123456",
        conversation_type="side_chat",
        workspace_root=str(tmp_path),
    )
    assert main.memory_mode == "enabled"
    assert side.memory_mode == "disabled"

    disabled = repository.update_memory_mode(main.id, "disabled")
    assert disabled is not None
    assert disabled.memory_mode == "disabled"

    polluted = repository.mark_memory_polluted(main.id, ["web_search"])
    assert polluted is not None
    assert polluted.memory_mode == "polluted"

    restored = repository.update_memory_mode(main.id, "enabled")
    assert restored is not None
    assert restored.memory_mode == "enabled"
    assert restored.memory_polluted is False

    legacy = type(main).from_dict({
        **main.to_dict(),
        "memory_mode": "summary",
        "memory_generation_mode": "disabled",
    })
    assert legacy.memory_mode == "disabled"


def test_workspace_memory_identity_is_shared_by_git_worktrees(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", tmp_path / "memory")
    main = tmp_path / "main"
    common_git = main / ".git"
    worktree_git = common_git / "worktrees" / "feature"
    worktree = tmp_path / "feature"
    worktree_git.mkdir(parents=True)
    worktree.mkdir()
    (worktree_git / "commondir").write_text("../..\n", encoding="utf-8")
    (worktree / ".git").write_text(
        f"gitdir: {worktree_git}\n",
        encoding="utf-8",
    )
    assert FileMemory.workspace_memory_dir(main) == FileMemory.workspace_memory_dir(worktree)


def test_removing_selected_output_enqueues_forgetting(tmp_path: Path) -> None:
    store = MemoryJobStore(tmp_path / "memories.sqlite3")
    claim = store.claim_stage1(
        thread_id="conv_forget123456",
        source_revision=10,
        worker_id="stage1",
        lease_seconds=10,
        retry_limit=3,
        max_running_jobs=8,
        now=10,
    )
    assert claim is not None
    assert store.complete_stage1(
        claim,
        raw_memory="memory",
        rollout_summary="summary",
        rollout_slug="forget",
        source_updated_at=10,
        now=11,
    )
    phase2 = store.claim_phase2(
        worker_id="phase2",
        lease_seconds=10,
        retry_limit=3,
        success_cooldown_seconds=0,
        now=12,
    )
    assert phase2 is not None
    outputs = store.list_stage1_outputs(limit=10, max_unused_days=36500, now=12)
    assert store.complete_phase2(phase2, outputs, now=13)

    assert store.remove_thread_output("conv_forget123456", now=20)
    with sqlite3.connect(store.path) as connection:
        job = connection.execute(
            "SELECT status, input_revision, last_success_revision FROM jobs "
            "WHERE kind = ? AND job_key = 'global'",
            (PHASE2_JOB_KIND,),
        ).fetchone()
    assert job == ("pending", 2, 1)


@pytest.mark.asyncio
async def test_v1_phase1_serializes_real_tool_args_results_blocks_and_pending_safety(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from backend.agent.turn_state import AgentTurnState
    from backend.config import LLMSettings
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.memory.settings import MemorySettings, MemoryVersion
    from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse

    memory_root = tmp_path / "memory"
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", memory_root)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / ".git").mkdir()

    repository = ConversationRepository(tmp_path / "conversations")
    turn = AgentTurnState(now_ms=lambda: 1_000)
    turn.record_tool_call(
        {
            "id": "call-done-1",
            "name": "run_command",
            "args": {"command": "pytest -q backend/tests/memory/test_memory_generation.py"},
        }
    )
    turn.record_tool_result(
        {
            "id": "call-done-1",
            "summary": "V1_EXACT_RESULT passed with token sk-v1secret1234567890abcdef",
            "status": "success",
            "exit_code": 0,
        }
    )
    turn.record_tool_call(
        {
            "id": "call-pending-2",
            "name": "run_command",
            "args": {"command": "PENDING_ONLY_COMMAND"},
        }
    )
    turn.complete_agent_message(
        {
            "id": "answer-1",
            "text": "Verified V1 memory pipeline.",
            "source": "model_final",
            "status": "completed",
        }
    )
    snapshot = turn.finalize(terminal_status="completed")

    # Also test defensive edge cases in persisted transcripts: pending call with
    # leftover summary must suppress output, and blocks-only tool calls must be kept.
    persisted_tool_calls = list(snapshot.tool_calls or [])
    for entry in persisted_tool_calls:
        if entry.get("id") == "call-pending-2":
            entry["status"] = "pending"
            entry["summary"] = "STALE_PENDING_SUMMARY_MUST_NOT_LEAK"
    persisted_blocks = list(snapshot.blocks or []) + [
        {
            "type": "tool_call",
            "record": {
                "id": "call-blocks-only-3",
                "name": "read_file",
                "args": {"path": "BLOCKS_ONLY_PATH.py"},
                "status": "success",
                "summary": "BLOCKS_ONLY_FILE_SUMMARY",
            },
        }
    ]

    record = repository.create_conversation(
        workspace_root=str(workspace),
        transcript=[
            {"id": "user-1", "role": "user", "content": "Run memory tests."},
            {
                "id": "assistant-1",
                "role": "assistant",
                "content": snapshot.content,
                "blocks": persisted_blocks,
                "tool_calls": persisted_tool_calls,
            },
        ],
    )
    cold = ConversationRepository(tmp_path / "conversations").get_conversation(record.id)
    assert cold is not None

    async def respond(request: Any, reader: Any, writer: Any) -> None:
        text = json.dumps(
            {
                "raw_memory": "Verified V1 extraction includes tool evidence.",
                "rollout_summary": "V1 phase1 extraction.",
                "rollout_slug": "v1-tool-evidence",
            }
        )
        await send_sse(
            writer,
            [
                {
                    "type": "response.completed",
                    "response": {
                        "id": "v1-resp-1",
                        "status": "completed",
                        "output": [
                            {
                                "type": "message",
                                "id": "v1-msg-1",
                                "role": "assistant",
                                "content": [{"type": "output_text", "text": text}],
                            }
                        ],
                        "usage": {"input_tokens": 1, "output_tokens": 1},
                    },
                }
            ],
        )

    async with http_endpoint(respond) as server:
        adapter = OpenAIAdapter(
            LLMSettings(
                api_key="test-loopback-key",
                provider="custom",
                model="v1-memory-fixture",
                base_url=server.url + "/v1",
                wire_api="responses",
                proxy_mode="direct",
            )
        )
        try:
            coordinator = MemoryGenerationCoordinator(
                repository=repository,
                llm=adapter,
                workspace_root=workspace,
                settings=MemorySettings(version=MemoryVersion.V1),
            )
            await coordinator._run_phase1(cold, startup_source=None)
            assert len(server.requests) == 1
            prompt_payload = json.dumps(server.requests[0].body.get("input"), ensure_ascii=False)
        finally:
            await adapter.aclose()

    assert "pytest -q backend/tests/memory/test_memory_generation.py" in prompt_payload
    assert "V1_EXACT_RESULT passed" in prompt_payload
    assert "sk-v1secret1234567890abcdef" not in prompt_payload
    assert "[REDACTED_SECRET]" in prompt_payload
    assert "PENDING_ONLY_COMMAND" in prompt_payload
    assert "STALE_PENDING_SUMMARY_MUST_NOT_LEAK" not in prompt_payload
    assert "call-done-1" in prompt_payload
    assert "call-pending-2" in prompt_payload
    assert "BLOCKS_ONLY_PATH.py" in prompt_payload
    assert "BLOCKS_ONLY_FILE_SUMMARY" in prompt_payload
    assert "call-blocks-only-3" in prompt_payload


@pytest.mark.skipif(not Path(".git").exists(), reason="requires git")
def test_v2_source_disable_and_sole_deletion_emit_delete_diff_and_trigger_consolidation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from backend.memory.generation import PHASE2_WORKSPACE_DIFF_FILE
    from backend.memory.settings import MemorySettings, MemoryVersion

    memory_root = tmp_path / "memory"
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", memory_root)
    monkeypatch.setattr("backend.memory.generation.PHASE2_SUCCESS_COOLDOWN_SECONDS", 0)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / ".git").mkdir()

    conversations_dir = tmp_path / "conversations"
    repo_writer = ConversationRepository(conversations_dir)
    stale_time = _iso(int(time.time()) - 7 * 60 * 60)
    sources = {
        "conv_forget111111": "FACT_TO_FORGET revoked source memory",
        "conv_keep222222": "FACT_TO_KEEP retained source memory",
    }
    for conv_id, content in sources.items():
        record = repo_writer.create_conversation(conversation_id=conv_id, workspace_root=str(workspace))
        record.transcript = [
            {"id": f"u-{conv_id}", "role": "user", "content": content},
            {"id": f"a-{conv_id}", "role": "assistant", "content": f"Stored {content}."},
        ]
        repo_writer.save_conversation(record)
        manifest_path = repo_writer._manifest_path_for(conv_id)
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["metadata"]["updated_at"] = stale_time
        manifest["metadata"]["content_updated_at"] = stale_time
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    class _FakeV2LLM:
        async def simple_chat(self, messages: list[Any], *, max_tokens: int | None = None) -> str:
            text = json.dumps([item.content for item in messages], ensure_ascii=False)
            fact = "FACT_TO_FORGET" if "FACT_TO_FORGET" in text else "FACT_TO_KEEP"
            slug = "forget" if fact == "FACT_TO_FORGET" else "keep"
            return json.dumps({"rollout_summary": f"Summary for {fact}", "rollout_slug": slug})

    observed_diffs: list[str] = []
    commit_without_changes_calls = 0

    async def consolidate(**kwargs: Any) -> None:
        root = Path(kwargs["memory_root"])
        observed_diffs.append((root / PHASE2_WORKSPACE_DIFF_FILE).read_text(encoding="utf-8"))
        summaries = sorted(path.read_text(encoding="utf-8") for path in (root / "rollout_summaries").glob("*.md"))
        retained_facts = [fact for fact in ("FACT_TO_FORGET", "FACT_TO_KEEP") if any(fact in s for s in summaries)]
        bullet_block = "\n".join(f"- {fact}" for fact in retained_facts) or "- None"
        (root / "memory_summary.md").write_text(
            "v1\n\n"
            "## User Profile\n- Profile\n\n"
            "## User preferences\n"
            f"{bullet_block}\n\n"
            "## General Tips\n- None\n\n"
            "## What's in Memory\n"
            f"{bullet_block}\n",
            encoding="utf-8",
        )

    monkeypatch.setattr("backend.memory.generation.run_memory_consolidation_agent", consolidate)

    repo = ConversationRepository(conversations_dir)
    coordinator = MemoryGenerationCoordinator(
        repository=repo,
        llm=_FakeV2LLM(),
        workspace_root=workspace,
        settings=MemorySettings(version=MemoryVersion.V2),
    )
    original_no_change = coordinator._commit_phase2_without_changes

    def count_no_change(*args: Any, **kwargs: Any) -> bool:
        nonlocal commit_without_changes_calls
        commit_without_changes_calls += 1
        return original_no_change(*args, **kwargs)

    monkeypatch.setattr(coordinator, "_commit_phase2_without_changes", count_no_change)

    asyncio.run(coordinator.run_startup(current_conversation_id="conv_current999999"))
    assert len(observed_diffs) == 1
    live_root = coordinator.memory_root
    initial_summary = (live_root / "memory_summary.md").read_text(encoding="utf-8")
    assert "FACT_TO_FORGET" in initial_summary and "FACT_TO_KEEP" in initial_summary

    # Disable one source while keeping the other: pure deletion must reach Phase 2 diff & agent.
    assert repo.update_memory_mode("conv_forget111111", "disabled") is not None
    asyncio.run(coordinator._run_phase2())
    assert len(observed_diffs) == 2
    assert commit_without_changes_calls == 0
    assert "\n- D rollout_summaries/" in observed_diffs[1]
    assert "deleted file mode" in observed_diffs[1] and "FACT_TO_FORGET" in observed_diffs[1]
    after_partial = (live_root / "memory_summary.md").read_text(encoding="utf-8")
    assert "FACT_TO_FORGET" not in after_partial and "FACT_TO_KEEP" in after_partial

    # Delete the sole remaining source: pure deletion must again emit D diff and clear summary.
    assert repo.delete_conversation("conv_keep222222") is True
    asyncio.run(coordinator._run_phase2())
    assert len(observed_diffs) == 3
    assert commit_without_changes_calls == 0
    assert "\n- D rollout_summaries/" in observed_diffs[2]
    assert "FACT_TO_KEEP" in observed_diffs[2]
    after_sole = (live_root / "memory_summary.md").read_text(encoding="utf-8")
    assert "FACT_TO_FORGET" not in after_sole and "FACT_TO_KEEP" not in after_sole
    assert list((live_root / "rollout_summaries").glob("*.md")) == []

    # Subsequent unchanged Phase 2 once baseline matches empty workspace uses no-change commit.
    asyncio.run(coordinator._run_phase2())
    assert len(observed_diffs) == 3
    assert commit_without_changes_calls == 1


def test_phase1_crash_recovery_marks_partial_external_transcript_polluted_without_blocking_explicit_reenable(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    from backend.memory.settings import MemorySettings

    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", tmp_path / "memory")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(tmp_path / "conversations")
    stale_time = _iso(int(time.time()) - 7 * 60 * 60)

    crashed = repository.create_conversation(
        conversation_id="conv_crashed_partial",
        workspace_root=str(workspace),
        memory_mode="enabled",
        transcript=[
            {"id": "u-crash", "role": "user", "content": "Fetch external docs"},
            {
                "id": "a-crash",
                "role": "assistant",
                "content": "",
                "terminal_status": "partial",
                "termination_reason": "run_in_progress",
                "tool_calls": [
                    {"id": "tc-1", "name": "mcp__ext__docs", "status": "success"},
                ],
            },
        ],
    )
    reenabled = repository.create_conversation(
        conversation_id="conv_explicit_reenable",
        workspace_root=str(workspace),
        memory_mode="enabled",
        transcript=[
            {"id": "u-re", "role": "user", "content": "Explicitly re-enabled thread"},
            {
                "id": "a-re",
                "role": "assistant",
                "content": "Done",
                "terminal_status": "completed",
                "tool_calls": [
                    {"id": "tc-2", "name": "web_search", "status": "success"},
                ],
            },
        ],
    )
    for conv_id in (crashed.id, reenabled.id):
        manifest_path = repository._manifest_path_for(conv_id)
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["metadata"]["updated_at"] = stale_time
        manifest["metadata"]["content_updated_at"] = stale_time
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    # Simulate an older Stage 1 output for the crashed conversation that must be evicted.
    llm = _FakeLLM()

    async def consolidate(**kwargs: Any) -> None:
        root = Path(kwargs["memory_root"])
        (root / "MEMORY.md").write_text("# Memory\n", encoding="utf-8")
        (root / "memory_summary.md").write_text("v1\nRecovered memory\n", encoding="utf-8")

    monkeypatch.setattr("backend.memory.generation.run_memory_consolidation_agent", consolidate)
    coordinator = MemoryGenerationCoordinator(
        repository=repository,
        llm=llm,
        workspace_root=workspace,
        settings=MemorySettings(disable_on_external_context=True),
    )
    stale_claim = coordinator.store.claim_stage1(
        thread_id=crashed.id,
        source_revision=0,
        worker_id="prior",
        lease_seconds=60,
        retry_limit=3,
        max_running_jobs=8,
    )
    assert stale_claim is not None
    assert coordinator.store.complete_stage1(
        stale_claim,
        raw_memory="old crashed fact",
        rollout_summary="old summary",
        rollout_slug="old",
        source_updated_at=100,
    )

    asyncio.run(coordinator.run_startup(current_conversation_id="conv_active999"))

    reloaded_crashed = repository.get_conversation(crashed.id)
    assert reloaded_crashed is not None
    assert reloaded_crashed.memory_mode == "polluted"
    assert reloaded_crashed.memory_polluted is True
    assert reloaded_crashed.memory_pollution_sources == ["mcp__ext__docs"]

    outputs = coordinator.store.list_stage1_outputs(limit=10, max_unused_days=36500)
    assert [item.thread_id for item in outputs] == [reenabled.id]


def _read_phase2_job_row(db_path: Path) -> dict[str, Any]:
    with sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True) as conn:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT * FROM jobs WHERE kind = ? AND job_key = 'global'",
            (PHASE2_JOB_KIND,),
        ).fetchone()
        assert row is not None
        return dict(row)


def _seed_stage1_output_for_phase2(coordinator: MemoryGenerationCoordinator, conversation: Any, suffix: str) -> None:
    from backend.memory.generation import MAX_STAGE1_RUNNING, STAGE1_LEASE_SECONDS, STAGE1_RETRY_LIMIT

    claim = coordinator.store.claim_stage1(
        thread_id=conversation.id,
        source_revision=conversation.content_revision,
        worker_id=f"seed-{suffix}",
        lease_seconds=STAGE1_LEASE_SECONDS,
        retry_limit=STAGE1_RETRY_LIMIT,
        max_running_jobs=MAX_STAGE1_RUNNING,
    )
    assert claim is not None
    updated = datetime.fromisoformat(conversation.content_updated_at.replace("Z", "+00:00"))
    assert coordinator.store.complete_stage1(
        claim,
        raw_memory=f"Seed fact {suffix}",
        rollout_summary=f"Seed summary {suffix}",
        rollout_slug=f"seed-{suffix}",
        source_updated_at=int(updated.timestamp()),
    )


@pytest.mark.parametrize("version_name", ["v1", "v2"])
@pytest.mark.parametrize("location", ["claim-return", "inside-try"])
def test_phase2_cancellation_at_claim_or_try_releases_lease_and_accounts_retry(
    tmp_path: Path,
    version_name: str,
    location: str,
) -> None:
    import subprocess
    import threading
    from backend.memory.generation import (
        PHASE2_LEASE_SECONDS,
        PHASE2_RETRY_DELAY_SECONDS,
        PHASE2_RETRY_LIMIT,
        PHASE2_SUCCESS_COOLDOWN_SECONDS,
        memory_reset_in_progress,
    )
    from backend.memory.job_store import JobClaim
    from backend.memory.settings import MemorySettings, MemoryVersion

    version = MemoryVersion(version_name)
    workspace = tmp_path / f"ws-{version_name}-{location}"
    workspace.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(workspace)], check=True, capture_output=True)
    repository = ConversationRepository(tmp_path / f"convs-{version_name}-{location}")
    conversation = repository.create_conversation(
        title=f"Cancel {version_name}",
        memory_mode="enabled",
        workspace_root=str(workspace),
    )

    class _NoModelLLM:
        def __getattr__(self, name: str):
            raise AssertionError(f"Model method unexpectedly accessed: {name}")

    coordinator = MemoryGenerationCoordinator(
        repository=repository,
        llm=_NoModelLLM(),
        workspace_root=workspace,
        settings=MemorySettings(version=version),
    )
    _seed_stage1_output_for_phase2(coordinator, conversation, f"{version_name}-{location}")

    async def exercise() -> None:
        reached = asyncio.Event()
        release = threading.Event()
        loop = asyncio.get_running_loop()
        claim_calls: list[JobClaim] = []
        fail_calls: list[tuple[JobClaim, str]] = []
        orig_claim = coordinator.store.claim_phase2
        orig_outputs = coordinator.store.list_stage1_outputs
        orig_fail = coordinator.store.fail_phase2

        def pause(value: Any) -> Any:
            loop.call_soon_threadsafe(reached.set)
            assert release.wait(10)
            return value

        def wrapped_claim(*args: Any, **kwargs: Any) -> JobClaim | None:
            value = orig_claim(*args, **kwargs)
            if value is not None:
                claim_calls.append(value)
                if location == "claim-return":
                    return pause(value)
            return value

        def wrapped_outputs(*args: Any, **kwargs: Any) -> Any:
            value = orig_outputs(*args, **kwargs)
            if location == "inside-try":
                return pause(value)
            return value

        def wrapped_fail(claim: JobClaim, error: str, *args: Any, **kwargs: Any) -> bool:
            ok = orig_fail(claim, error, *args, **kwargs)
            fail_calls.append((claim, error))
            return ok

        coordinator.store.claim_phase2 = wrapped_claim  # type: ignore[method-assign]
        coordinator.store.list_stage1_outputs = wrapped_outputs  # type: ignore[method-assign]
        coordinator.store.fail_phase2 = wrapped_fail  # type: ignore[method-assign]

        task = asyncio.create_task(coordinator._run_phase2())
        try:
            await asyncio.wait_for(reached.wait(), timeout=5)
            at_barrier = _read_phase2_job_row(coordinator.store.path)
            assert at_barrier["status"] == "running"
            assert at_barrier["worker_id"] == coordinator.worker_id

            assert task.cancel()
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert not task.done(), "cancellation must wait until blocked worker thread settles"

            release.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=5)
        finally:
            release.set()
            coordinator.store.claim_phase2 = orig_claim  # type: ignore[method-assign]
            coordinator.store.list_stage1_outputs = orig_outputs  # type: ignore[method-assign]
            coordinator.store.fail_phase2 = orig_fail  # type: ignore[method-assign]

        assert not memory_reset_in_progress()
        assert not [
            t for t in asyncio.all_tasks()
            if "MemoryGenerationCoordinator._heartbeat_phase2" in repr(t.get_coro())
        ]
        assert len(claim_calls) == 1
        assert len(fail_calls) == 1 and fail_calls[0][1] == "cancelled"

        after = _read_phase2_job_row(coordinator.store.path)
        assert after["status"] == "error"
        assert after["last_error"] == "cancelled"
        assert after["worker_id"] is None
        assert after["ownership_token"] is None
        assert after["lease_until"] is None
        assert after["finished_at"] is not None
        assert after["retry_at"] is not None
        assert after["retry_remaining"] == PHASE2_RETRY_LIMIT - 1

        retry_at = int(after["retry_at"])
        retry_kwargs = dict(
            worker_id="retry-worker",
            lease_seconds=PHASE2_LEASE_SECONDS,
            retry_limit=PHASE2_RETRY_LIMIT,
            success_cooldown_seconds=PHASE2_SUCCESS_COOLDOWN_SECONDS,
        )
        assert coordinator.store.claim_phase2(**retry_kwargs, now=retry_at - 1) is None
        new_claim = coordinator.store.claim_phase2(**retry_kwargs, now=retry_at)
        assert new_claim is not None
        assert not coordinator.store.fail_phase2(
            claim_calls[0],
            "stale-token",
            retry_delay_seconds=PHASE2_RETRY_DELAY_SECONDS,
            now=retry_at,
        )
        assert coordinator.store.fail_phase2(
            new_claim,
            "owned-cleanup",
            retry_delay_seconds=PHASE2_RETRY_DELAY_SECONDS,
            now=retry_at,
        )

    asyncio.run(exercise())


def test_phase1_claim_return_cancellation_releases_lease_and_decrements_retry(tmp_path: Path) -> None:
    import subprocess
    import threading
    from backend.memory.generation import (
        STAGE1_RETRY_DELAY_SECONDS,
        STAGE1_RETRY_LIMIT,
    )
    from backend.memory.job_store import STAGE1_JOB_KIND

    workspace = tmp_path / "ws-phase1"
    workspace.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(workspace)], check=True, capture_output=True)
    repository = ConversationRepository(tmp_path / "convs-phase1")
    conversation = repository.create_conversation(
        title="Stage1 cancel",
        memory_mode="enabled",
        workspace_root=str(workspace),
    )

    class _NoModelLLM:
        pass

    coordinator = MemoryGenerationCoordinator(
        repository=repository,
        llm=_NoModelLLM(),
        workspace_root=workspace,
    )

    async def exercise() -> None:
        reached = asyncio.Event()
        release = threading.Event()
        loop = asyncio.get_running_loop()
        orig_claim = coordinator.store.claim_stage1
        claimed = []

        def wrapped_claim(*args: Any, **kwargs: Any):
            value = orig_claim(*args, **kwargs)
            if value is not None:
                claimed.append(value)
                loop.call_soon_threadsafe(reached.set)
                assert release.wait(10)
            return value

        coordinator.store.claim_stage1 = wrapped_claim  # type: ignore[method-assign]
        task = asyncio.create_task(coordinator._run_phase1(conversation, startup_source=None))
        try:
            await asyncio.wait_for(reached.wait(), timeout=5)
            assert task.cancel()
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert not task.done()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, timeout=5)
        finally:
            release.set()
            coordinator.store.claim_stage1 = orig_claim  # type: ignore[method-assign]

        assert len(claimed) == 1
        with sqlite3.connect(coordinator.store.path.as_uri() + "?mode=ro", uri=True) as conn:
            conn.row_factory = sqlite3.Row
            row = dict(
                conn.execute(
                    "SELECT * FROM jobs WHERE kind = ? AND job_key = ?",
                    (STAGE1_JOB_KIND, conversation.id),
                ).fetchone()
            )
        assert row["status"] == "error"
        assert row["last_error"] == "cancelled"
        assert row["worker_id"] is None
        assert row["ownership_token"] is None
        assert row["lease_until"] is None
        assert row["retry_remaining"] == STAGE1_RETRY_LIMIT - 1
        assert row["retry_at"] is not None
        assert not coordinator.store.fail_stage1(
            claimed[0],
            "stale",
            retry_delay_seconds=STAGE1_RETRY_DELAY_SECONDS,
        )

    asyncio.run(exercise())


@pytest.mark.parametrize("version_name", ["v1", "v2"])
@pytest.mark.parametrize("location", ["claim-return", "inside-try"])
def test_drain_memory_background_tasks_releases_cancelled_leases_while_reset_suppresses(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    version_name: str,
    location: str,
) -> None:
    import subprocess
    import threading
    from backend.memory import generation
    from backend.memory.settings import MemorySettings, MemoryVersion

    version = MemoryVersion(version_name)
    workspace = tmp_path / f"ws-drain-{version_name}-{location}"
    workspace.mkdir(parents=True)
    subprocess.run(["git", "init", "-q", str(workspace)], check=True, capture_output=True)
    repository = ConversationRepository(tmp_path / f"convs-drain-{version_name}-{location}")
    conversation = repository.create_conversation(
        title=f"Drain {version_name}",
        memory_mode="enabled",
        workspace_root=str(workspace),
    )

    class _NoModelLLM:
        def __getattr__(self, name: str):
            raise AssertionError(f"Model method unexpectedly accessed: {name}")

    settings = MemorySettings(version=version)
    coordinator = MemoryGenerationCoordinator(
        repository=repository,
        llm=_NoModelLLM(),
        workspace_root=workspace,
        settings=settings,
    )
    _seed_stage1_output_for_phase2(coordinator, conversation, f"drain-{version_name}-{location}")
    db_path = coordinator.store.path

    async def exercise_normal_shutdown_and_reset() -> None:
        reached = asyncio.Event()
        release = threading.Event()
        loop = asyncio.get_running_loop()
        orig_claim = MemoryJobStore.claim_phase2
        orig_outputs = MemoryJobStore.list_stage1_outputs
        orig_fail = MemoryJobStore.fail_phase2
        fail_records: list[str] = []

        def pause(value: Any) -> Any:
            loop.call_soon_threadsafe(reached.set)
            assert release.wait(10)
            return value

        def observed_claim(self: MemoryJobStore, *args: Any, **kwargs: Any):
            value = orig_claim(self, *args, **kwargs)
            if self.path == db_path and location == "claim-return" and value is not None:
                return pause(value)
            return value

        def observed_outputs(self: MemoryJobStore, *args: Any, **kwargs: Any):
            value = orig_outputs(self, *args, **kwargs)
            if self.path == db_path and location == "inside-try":
                return pause(value)
            return value

        def observed_fail(self: MemoryJobStore, claim: Any, error: str, *args: Any, **kwargs: Any):
            ok = orig_fail(self, claim, error, *args, **kwargs)
            if self.path == db_path:
                fail_records.append(error)
            return ok

        monkeypatch.setattr(MemoryJobStore, "claim_phase2", observed_claim)
        monkeypatch.setattr(MemoryJobStore, "list_stage1_outputs", observed_outputs)
        monkeypatch.setattr(MemoryJobStore, "fail_phase2", observed_fail)

        worker = generation.schedule_memory_startup(
            repository=repository,
            llm=_NoModelLLM(),
            workspace_root=workspace,
            current_conversation_id=conversation.id,
            settings=settings,
        )
        assert worker is not None
        assert worker in generation._BACKGROUND_TASKS

        try:
            await asyncio.wait_for(reached.wait(), timeout=5)
            drain_task = asyncio.create_task(generation.drain_memory_background_tasks(timeout=5.0))
            while not worker.cancelling() and not drain_task.done():
                await asyncio.sleep(0.005)
            assert not generation.memory_reset_in_progress()
            assert not drain_task.done()
            assert not worker.done()
            assert generation.schedule_memory_startup(
                repository=repository,
                llm=_NoModelLLM(),
                workspace_root=workspace,
                current_conversation_id=conversation.id,
                settings=settings,
            ) is None

            release.set()
            pending = await asyncio.wait_for(drain_task, timeout=5)
            assert pending == set()
        finally:
            release.set()

        assert len(generation._BACKGROUND_TASKS) == 0
        assert not generation.memory_reset_in_progress()
        assert fail_records == ["cancelled"]

        after_drain = _read_phase2_job_row(db_path)
        assert after_drain["status"] == "error"
        assert after_drain["last_error"] == "cancelled"
        assert after_drain["worker_id"] is None
        assert after_drain["ownership_token"] is None
        assert after_drain["lease_until"] is None
        assert after_drain["retry_remaining"] == generation.PHASE2_RETRY_LIMIT - 1
        assert after_drain["input_revision"] == 1

        # Re-scheduling after cold start completes cleanly without restoring dead running ownership.
        cold_worker = generation.schedule_memory_startup(
            repository=repository,
            llm=_NoModelLLM(),
            workspace_root=workspace,
            current_conversation_id=conversation.id,
            settings=settings,
        )
        assert cold_worker is not None
        await asyncio.wait_for(cold_worker, timeout=5)
        after_cold = _read_phase2_job_row(db_path)
        assert after_cold["status"] == "error"
        assert after_cold["worker_id"] is None

        # True destructive begin_memory_reset sets reset_in_progress, suppresses fail_phase2,
        # and does not recreate deleted DB files after workers settle.
        with sqlite3.connect(db_path) as conn:
            conn.execute("UPDATE jobs SET retry_at = NULL WHERE kind = ? AND job_key = 'global'", (PHASE2_JOB_KIND,))
            conn.commit()
        fail_records.clear()
        reached.clear()
        release.clear()

        reset_worker = generation.schedule_memory_startup(
            repository=repository,
            llm=_NoModelLLM(),
            workspace_root=workspace,
            current_conversation_id=conversation.id,
            settings=settings,
        )
        assert reset_worker is not None
        try:
            await asyncio.wait_for(reached.wait(), timeout=5)
            reset_task = asyncio.create_task(generation.begin_memory_reset(timeout=5.0))
            while not reset_worker.cancelling() and not reset_task.done():
                await asyncio.sleep(0.005)
            assert generation.memory_reset_in_progress()
            release.set()
            reset_pending = await asyncio.wait_for(reset_task, timeout=5)
            assert reset_pending == set()
            assert fail_records == []
            import shutil
            shutil.rmtree(coordinator.memory_root)
            await asyncio.sleep(0.02)
            assert not coordinator.memory_root.exists()
        finally:
            release.set()
            generation.end_memory_reset()

    asyncio.run(exercise_normal_shutdown_and_reset())
