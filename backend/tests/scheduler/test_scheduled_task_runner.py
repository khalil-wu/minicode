from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.agent.message import AgentEvent
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.services import scheduled_task_runner as runner
from backend.tasks.scheduler import ScheduledTaskRun


class _Repository:
    def __init__(self, conversation=None) -> None:
        self.conversation = conversation
        if conversation is not None:
            conversation.thread_source = "user"
        self.created = []
        self.messages = []
        self.snapshots = []
        self.turn_commits = []

    def store_instance_id(self) -> str:
        return f"scheduled-test:{id(self)}"

    def get_conversation(self, conversation_id: str):
        return self.conversation if self.conversation and self.conversation.id == conversation_id else None

    def create_conversation(self, **kwargs):
        conversation = SimpleNamespace(
            id="conv_scheduled",
            archived=False,
            thread_source=kwargs["thread_source"],
            workspace_root=kwargs["workspace_root"],
            execution_cwd=kwargs["workspace_root"],
            worktree_path="",
            git_isolated=False,
            context_snapshot={},
            transcript=[],
        )
        self.conversation = conversation
        self.created.append(kwargs)
        return conversation

    def update_workspace_binding(self, conversation_id: str, **kwargs):
        if not self.conversation or self.conversation.id != conversation_id:
            return None
        for key, value in kwargs.items():
            setattr(self.conversation, key, value)
        return self.conversation

    def append_transcript_message(self, conversation_id: str, message: dict):
        self.messages.append((conversation_id, message))
        self.conversation.transcript.append(message)
        self.conversation.revision = getattr(self.conversation, "revision", 0) + 1
        return self.conversation

    def commit_turn_projection(self, conversation_id: str, *, assistant_message: dict, context_snapshot: dict, expected_revision: int):
        self.turn_commits.append((conversation_id, assistant_message, context_snapshot, expected_revision))
        self.messages.append((conversation_id, assistant_message))
        self.snapshots.append((conversation_id, context_snapshot))
        self.conversation.transcript.append(assistant_message)
        self.conversation.context_snapshot = context_snapshot
        return self.conversation


def _task(workspace: Path, **overrides):
    values = {
        "id": "task_1",
        "name": "Nightly",
        "prompt": "Run the checks",
        "workspace_root": str(workspace),
        "conversation_id": "",
        "permission_mode": "auto_approve",
        "isolation": "workspace",
        "notification_policy": None,
        "execution_workspace_root": None,
        "projectless_base": None,
        "provider": None,
        "model": None,
        "reasoning_effort": None,
    }
    values.update(overrides)
    values.setdefault("kind", "heartbeat" if values["conversation_id"] else "cron")
    return SimpleNamespace(**values)


def _bootstrap():
    return SimpleNamespace(config=SimpleNamespace(agent=SimpleNamespace(max_iterations=5)))


def test_scheduled_runner_rejects_missing_workspace(tmp_path) -> None:
    result = asyncio.run(runner.run_scheduled_task(_task(tmp_path / "missing"), ScheduledTaskRun(id="run_1"), bootstrap=_bootstrap()))

    assert result["status"] == "failed"
    assert "workspace is unavailable" in result["error"]


def test_scheduled_heartbeat_fails_closed_when_conversation_is_missing(monkeypatch, tmp_path) -> None:
    repository = _Repository()
    monkeypatch.setattr(runner, "ConversationRepository", lambda: repository)
    monkeypatch.setattr(runner, "main_worktree_root", lambda path: Path(path).resolve())

    result = asyncio.run(runner.run_scheduled_task(
        _task(tmp_path, conversation_id="conv_missing"),
        ScheduledTaskRun(id="run_2"),
        bootstrap=_bootstrap(),
    ))

    assert result["status"] == "failed"
    assert result["conversation_id"] == "conv_missing"
    assert repository.created == []


def test_scheduled_worktree_creation_is_fail_closed(monkeypatch, tmp_path) -> None:
    repository = _Repository()
    monkeypatch.setattr(runner, "ConversationRepository", lambda: repository)
    monkeypatch.setattr(runner, "main_worktree_root", lambda _path: tmp_path)
    monkeypatch.setattr(runner, "git_branch_for", lambda _path: "main")

    from backend.services import conversation_payload_service

    monkeypatch.setattr(
        conversation_payload_service,
        "create_isolated_worktree_binding",
        lambda *_args, **_kwargs: SimpleNamespace(
            created=False,
            error_event=AgentEvent.error("worktree unavailable"),
        ),
    )

    result = asyncio.run(runner.run_scheduled_task(
        _task(tmp_path, isolation="worktree"),
        ScheduledTaskRun(id="run_3"),
        bootstrap=_bootstrap(),
    ))

    assert result["status"] == "failed"
    assert result["error"] == "worktree unavailable"


def test_scheduled_runner_executes_in_managed_worktree(monkeypatch, tmp_path) -> None:
    repository = _Repository()
    worktree = tmp_path / ".minicode" / "worktrees" / "conv_scheduled"
    worktree.mkdir(parents=True)
    monkeypatch.setattr(runner, "ConversationRepository", lambda: repository)
    monkeypatch.setattr(runner, "main_worktree_root", lambda _path: tmp_path)
    monkeypatch.setattr(runner, "git_branch_for", lambda _path: "main")

    from backend.services import conversation_payload_service

    monkeypatch.setattr(
        conversation_payload_service,
        "create_isolated_worktree_binding",
        lambda *_args, **_kwargs: SimpleNamespace(
            created=True,
            workspace_root=str(worktree),
            git_branch="minicode/conv_scheduled",
            worktree_path=str(worktree),
            error_event=None,
        ),
    )
    observed = {}
    bindings = []

    async def fake_run_rest_chat(**kwargs):
        assert bindings == [("run_4", "conv_scheduled")]
        observed.update(kwargs)
        return {"stopped_reason": "completed", "reply": "All checks passed", "iterations": 2}

    monkeypatch.setattr(runner, "run_owned_rest_chat", fake_run_rest_chat)

    result = asyncio.run(runner.run_scheduled_task(
        _task(tmp_path, isolation="worktree"),
        ScheduledTaskRun(id="run_4"),
        bootstrap=_bootstrap(),
        bind_conversation=lambda run_id, conversation_id: bindings.append((run_id, conversation_id)),
    ))

    assert result["status"] == "completed"
    assert result["execution_workspace_root"] == str(worktree.resolve())
    assert observed["workspace_root"] == worktree.resolve()
    assert observed["conversation_id"] == "conv_scheduled"
    assert [message[1]["role"] for message in repository.messages] == ["user", "assistant"]


def test_scheduled_runner_persists_partial_status_reason_and_errors(monkeypatch, tmp_path) -> None:
    repository = _Repository()
    monkeypatch.setattr(runner, "ConversationRepository", lambda: repository)
    monkeypatch.setattr(runner, "main_worktree_root", lambda _path: tmp_path)

    async def fake_run_rest_chat(**_kwargs):
        return {
            "status": "partial",
            "stopped_reason": "max_iterations",
            "reply": "Completed the inspection but not the migration.",
            "errors": ["Provider retry exhausted after evidence was collected."],
            "iterations": 5,
        }

    monkeypatch.setattr(runner, "run_owned_rest_chat", fake_run_rest_chat)

    result = asyncio.run(runner.run_scheduled_task(
        _task(tmp_path, isolation="workspace"),
        ScheduledTaskRun(id="run_partial"),
        bootstrap=_bootstrap(),
    ))

    assert result["status"] == "partial"
    assert result["error"] == ""
    assistant = repository.messages[-1][1]
    assert assistant["role"] == "assistant"
    assert assistant["terminal_status"] == "partial"
    assert assistant["termination_reason"] == "max_iterations"
    assert assistant["metadata"]["errors"] == [
        "Provider retry exhausted after evidence was collected."
    ]
    assert "failure_message" not in assistant
    assert len(repository.turn_commits) == 1
    committed_conversation_id, committed_message, committed_snapshot, expected_revision = repository.turn_commits[0]
    assert committed_conversation_id == result["conversation_id"]
    assert committed_message is assistant
    assert committed_snapshot["scheduled_task"]["status"] == "partial"
    assert expected_revision == 1


def test_scheduled_retry_uses_the_prior_run_conversation(monkeypatch, tmp_path) -> None:
    conversation = SimpleNamespace(
        id="conv_retry",
        archived=False,
        workspace_root=str(tmp_path),
        execution_cwd=str(tmp_path),
        worktree_path="",
        git_isolated=False,
        context_snapshot={"history": [{"role": "user", "content": "Prior work"}]},
        transcript=[],
    )
    repository = _Repository(conversation)
    monkeypatch.setattr(runner, "ConversationRepository", lambda: repository)
    monkeypatch.setattr(runner, "main_worktree_root", lambda path: Path(path).resolve())
    observed = {}

    async def fake_run_rest_chat(**kwargs):
        observed.update(kwargs)
        return {
            "status": "completed",
            "stopped_reason": "completed",
            "reply": "Finished prior work",
            "context_snapshot": {"history": [{"role": "assistant", "content": "Finished prior work"}]},
        }

    monkeypatch.setattr(runner, "run_owned_rest_chat", fake_run_rest_chat)
    result = asyncio.run(runner.run_scheduled_task(
        _task(tmp_path),
        ScheduledTaskRun(id="run_retry", conversation_id="conv_retry"),
        bootstrap=_bootstrap(),
    ))

    assert result["status"] == "completed"
    assert repository.created == []
    assert observed["conversation_id"] == "conv_retry"
    assert observed["conversation_snapshot"]["history"][0]["content"] == "Prior work"
    assert repository.turn_commits[0][2]["history"][0]["content"] == "Finished prior work"


def test_scheduled_terminal_message_and_context_survive_reopen_together(monkeypatch, tmp_path) -> None:
    store = tmp_path / "conversations"
    repository = ConversationRepository(store)
    conversation = repository.create_conversation(workspace_root=str(tmp_path))
    monkeypatch.setattr(runner, "ConversationRepository", lambda: repository)
    monkeypatch.setattr(runner, "main_worktree_root", lambda path: Path(path).resolve())

    async def fake_run_rest_chat(**_kwargs):
        return {
            "status": "completed",
            "stopped_reason": "completed",
            "reply": "Checks passed",
            "context_snapshot": {"history": [
                {"role": "user", "content": "Run the checks"},
                {"role": "assistant", "content": "Checks passed"},
            ]},
        }

    monkeypatch.setattr(runner, "run_owned_rest_chat", fake_run_rest_chat)
    result = asyncio.run(runner.run_scheduled_task(
        _task(tmp_path, conversation_id=conversation.id),
        ScheduledTaskRun(id="run_persisted"),
        bootstrap=_bootstrap(),
    ))

    reopened = ConversationRepository(store).get_conversation(conversation.id)
    assert result["status"] == "completed"
    assert reopened is not None
    assert [message["role"] for message in reopened.transcript] == ["user", "assistant"]
    assert reopened.transcript[-1]["content"] == "Checks passed"
    assert reopened.context_snapshot["history"][-1]["content"] == "Checks passed"
    assert reopened.context_snapshot["scheduled_task"]["run_id"] == "run_persisted"


def test_scheduled_runner_rejects_busy_conversation_before_side_effects(monkeypatch, tmp_path) -> None:
    from backend.agent.conversation_query_guard import conversation_query_guards

    conversation = SimpleNamespace(
        id="conv_busy",
        archived=False,
        workspace_root=str(tmp_path),
        execution_cwd=str(tmp_path),
        worktree_path="",
        git_isolated=False,
    )
    repository = _Repository(conversation)
    monkeypatch.setattr(runner, "ConversationRepository", lambda: repository)
    monkeypatch.setattr(runner, "main_worktree_root", lambda path: Path(path).resolve())
    query_guards = conversation_query_guards()
    active = query_guards.try_start("conv_busy", owner_id="ws:active")
    assert active is not None
    try:
        result = asyncio.run(runner.run_scheduled_task(
            _task(tmp_path, conversation_id="conv_busy", isolation="worktree"),
            ScheduledTaskRun(id="run_busy"),
            bootstrap=_bootstrap(),
        ))
    finally:
        query_guards.end(active)

    assert result["status"] == "failed"
    assert "active turn" in result["error"]
    assert repository.messages == []
    assert repository.snapshots == []


@pytest.mark.asyncio
async def test_heartbeat_reads_and_persists_its_existing_model_context(tmp_path, monkeypatch):
    from backend.agent.runtime import AgentRuntime
    from backend.conversations.repository import ConversationRepository
    from backend.services import chat_api_service as chat, scheduled_task_runner as scheduled
    repository = ConversationRepository(base_dir=tmp_path / "conversations")
    conversation = repository.create_conversation(workspace_root=str(tmp_path))
    repository.append_transcript_message(conversation.id, {"id": "prior-user", "role": "user", "content": "prior task context"})
    runtime = AgentRuntime(metrics_file=tmp_path / "metrics.jsonl", enable_lease_heartbeat=False)
    artifact_store = SimpleNamespace(aclose=AsyncMock(return_value=None))
    class Engine:
        def submit(self, submission):
            assert submission.session.artifact_store is artifact_store
            assert submission.session.owns_artifact_store is True
            artifact_store.aclose.assert_not_awaited()
            context = submission.session.context_builder
            assert context is not None
            assert "prior task context" in json.dumps(context.export_snapshot())
            context.append_user_context("new heartbeat checkpoint")
            async def events():
                yield AgentEvent(type="done", data={"status": "completed"})
            return events()
    original_run = chat.run_owned_rest_chat
    async def run(**kwargs):
        kwargs["query_engine"] = Engine()
        return await original_run(**kwargs)
    monkeypatch.setattr(scheduled, "ConversationRepository", lambda: repository)
    monkeypatch.setattr(scheduled, "main_worktree_root", lambda root: Path(root).resolve())
    monkeypatch.setattr(scheduled, "run_owned_rest_chat", run)
    config = AppConfig(llm=LLMSettings(api_key="", model="heartbeat-test"))
    monkeypatch.setattr(chat, "load_config", lambda **kwargs: config)
    monkeypatch.setattr(chat, "ArtifactStore", lambda: artifact_store)
    monkeypatch.setattr(chat, "default_runtime", lambda: runtime)
    monkeypatch.setattr(scheduled, "default_runtime", lambda: runtime)
    bootstrap = SimpleNamespace(create_tool_registry=lambda *args, **kwargs: object(),
        create_permission_checker=lambda **kwargs: object(), create_llm=lambda **kwargs: object(), mcp_manager=None)
    from backend.tasks.scheduler import ScheduledTask, ScheduledTaskRun

    task = ScheduledTask(id="schedule", name="heartbeat", prompt="Continue", conversation_id=conversation.id,
        workspace_root=str(tmp_path), permission_mode="confirm", isolation="workspace")
    try:
        result = await scheduled.run_scheduled_task(task, ScheduledTaskRun(id="heartbeat-run"), bootstrap=bootstrap)
    finally:
        runtime.close()
    conversation = repository.get_conversation(conversation.id)
    assert result["status"] == "completed"
    assert "new heartbeat checkpoint" in json.dumps(conversation.context_snapshot)
    artifact_store.aclose.assert_awaited_once_with()
