from __future__ import annotations

import asyncio
import copy
import json
from dataclasses import replace
from pathlib import Path

import pytest

from backend.agent.message import UserCommand
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.tests.context.test_context_fork_activation_chain import _connected_fork_session
from backend.tests.harness.test_side_chat_source_context_chain import _create_side, _result
from backend.tests.ws.test_ws_cold_connection import _connection, _release_session
from backend.tools.registry import ToolRegistry
from backend.ws.manager import WebSocketManager


async def _dispatch(session, connection, kind, data):
    handled = await session.command_dispatcher._dispatch_client_command(UserCommand(kind, data), session.connection_generation)
    await session.event_outbox.drain_delivery()
    receipt = _result(connection["websocket"].sent, data["client_command_id"])
    assert handled is True, receipt
    return receipt


async def _projectless_source(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", tmp_path / "trusted-workspaces.json")
    monkeypatch.setattr("backend.workspace.recent_projects.DEFAULT_STORE_PATH", tmp_path / "recent-projects.json")
    session, connection, _ = await _connected_fork_session(tmp_path, monkeypatch)
    try:
        receipt = await _dispatch(session, connection, "conversation.create", {
            "conversation_id": "conv_projectless_source_01", "title": "Projectless source", "client_command_id": "create-projectless-source",
            "projectless_base": str(tmp_path / "tasks"), "initial_prompt": "create final report",
            "agent_mode": "plan", "permission_mode": "confirm",
        })
        assert receipt["level"] == "success", receipt
        source = session.conversation_repo.get_conversation(receipt["data"]["conversation_id"])
        assert source.workspace_root == "" and source.execution_cwd
        assert source.projectless_output_dir == str(Path(source.execution_cwd) / "outputs")
        assert source.projectless_browser_root == str(tmp_path / "tasks")
        assert session.active_conversation_id == source.id
        (Path(source.execution_cwd) / "work" / "source-draft.txt").write_text("Keep source file", encoding="utf-8")
        return session, connection, source
    except BaseException:
        await _release_session(session)
        raise


async def _side(session, connection, source, command_id="create-projectless-side", **overrides):
    command = _create_side(source, command_id=command_id, conversation_id="side-projectless-01", **overrides)
    return await _dispatch(session, connection, command.type, command.data)


class _ProjectlessCaptureLLM(LLMAdapter):
    model = "fixture-model"

    def __init__(self, source, directory):
        self.source = source
        self.directory = directory
        self.directory.mkdir()
        self.requests = []
        self.entered, self.release = asyncio.Event(), asyncio.Event()

    async def stream_chat(self, messages, tools=None):
        body = [{"role": message.role, "content": copy.deepcopy(message.content)} for message in messages]
        self.requests.append(body)
        with (self.directory / f"turn-{len(self.requests):02d}.json").open("x") as stream:
            json.dump(body, stream, ensure_ascii=False, indent=2)
        self.entered.set()
        await self.release.wait()
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=f"Owned deliverable [report]({self.source.projectless_output_dir}/report.txt).")
        yield StreamEvent(type=StreamEventType.DONE)

    async def simple_chat(self, messages):
        return "ok"


def _configure_model(session, adapter, monkeypatch):
    session.config = replace(session.config, llm=replace(session.config.llm,
        api_key="test-key", provider="openai", model="fixture-model"))
    monkeypatch.setenv("OPENAI_AVAILABLE_MODELS", "fixture-model")
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda **_kwargs: session.config)
    monkeypatch.setattr("backend.ws.agent_runner._get_or_create_session_llm", lambda *_args, **_kwargs: adapter)
    monkeypatch.setattr(session, "_build_conversation_tool_registry", lambda *_args, **_kwargs: ToolRegistry())


async def _run_side(session, connection, source, adapter, index):
    adapter.entered.clear(); adapter.release.clear()
    command_id = f"projectless-side-turn-{index}"
    sending = asyncio.create_task(session.command_dispatcher._dispatch_client_command(UserCommand("user_message", {
        "conversation_id": "side-projectless-01", "workspace_root": source.execution_cwd,
        "client_command_id": command_id, "user_message_id": f"projectless-side-user-{index}",
        "assistant_message_id": f"projectless-side-answer-{index}", "content": f"Create owned report {index}.",
    }), session.connection_generation))
    try:
        await asyncio.wait_for(adapter.entered.wait(), 10)
        context = session.run_manager.context_for("side-projectless-01")
        assert str(context.start_request.workspace_root) == source.execution_cwd
        assert context.start_request.agent_mode == "plan"
        assert session.active_conversation_id == source.id
    finally:
        adapter.release.set()
    assert await sending is True
    running = session.run_manager.running_task_for("side-projectless-01")
    if running is not None:
        await asyncio.wait_for(running, 10)
    await session.event_outbox.drain_delivery()
    receipt = _result(connection["websocket"].sent, command_id)
    assert receipt["level"] == "success" and receipt["data"]["admitted"] is True


@pytest.mark.asyncio
async def test_public_projectless_side_create_preserves_membership_provenance_and_same_id_retry(tmp_path, monkeypatch):
    session, connection, source = await _projectless_source(tmp_path, monkeypatch)
    before = source.to_dict()
    directories = sorted(path.relative_to(tmp_path / "tasks").as_posix() for path in (tmp_path / "tasks").rglob("*"))
    try:
        receipt = await _side(session, connection, source)
        assert receipt["level"] == "success" and receipt["data"]["activated"] is False
        child = session.conversation_repo.get_conversation("side-projectless-01")
        assert child.workspace_root == ""
        assert (child.execution_cwd, child.projectless_output_dir, child.projectless_browser_root) == (
            source.execution_cwd, source.projectless_output_dir, source.projectless_browser_root)
        assert child.conversation_type == child.branch_kind == "side_chat"
        assert child.agent_mode == "plan" and child.permission_mode == "confirm"
        original_child = child.to_dict()
        retry = await _side(session, connection, source, command_id="retry-projectless-side")
        assert retry["level"] == "success" and retry["data"]["conversation_id"] == child.id
        assert session.conversation_repo.get_conversation(child.id).to_dict() == original_child
        reopened = ConversationRepository(session.conversation_repo.storage_root)
        assert reopened.get_conversation(child.id).to_dict() == original_child
        assert reopened.get_conversation(source.id).to_dict() == before
        assert session.active_conversation_id == source.id
        assert sorted(path.relative_to(tmp_path / "tasks").as_posix() for path in (tmp_path / "tasks").rglob("*")) == directories
        assert (Path(source.execution_cwd) / "work" / "source-draft.txt").read_text() == "Keep source file"
    finally:
        await _release_session(session)


@pytest.mark.asyncio
async def test_actual_side_model_requests_keep_projectless_instructions_on_first_followup_and_reloaded_turns(tmp_path, monkeypatch):
    session, connection, source = await _projectless_source(tmp_path, monkeypatch)
    parent_transcript = copy.deepcopy(source.transcript)
    adapter = _ProjectlessCaptureLLM(source, tmp_path / "model-requests")
    _configure_model(session, adapter, monkeypatch)
    try:
        assert (await _side(session, connection, source))["level"] == "success"
        await _run_side(session, connection, source, adapter, 1)
        await _run_side(session, connection, source, adapter, 2)
        await _release_session(session)
        connection = _connection(tmp_path, session_id="projectless-reloaded")
        session, _ = await WebSocketManager().connect(**connection)
        monkeypatch.setattr(session, "refresh_llm_selection", lambda **_kwargs: None)
        monkeypatch.setattr(session.session_lifecycle, "schedule_runtime_capabilities", lambda **_kwargs: None)
        _configure_model(session, adapter, monkeypatch)
        assert await session.command_dispatcher._dispatch_client_command(UserCommand("conversation.switch", {
            "conversation_id": source.id, "client_command_id": "restore-projectless-source",
        }), session.connection_generation) is True
        await session.conversation_runtime.wait_for_hydration(source.id)
        await session.event_outbox.drain_delivery()
        restored = next(event for event in connection["websocket"].sent if event.get("type") == "conversation.switched"
            and event.get("client_command_id") == "restore-projectless-source")
        assert restored["conversation"]["execution_cwd"] == source.execution_cwd
        retry = await _side(session, connection, source, command_id="restore-projectless-side")
        assert retry["level"] == "success"
        await _run_side(session, connection, source, adapter, 3)
        assert len(adapter.requests) == 3
        for body in adapter.requests:
            projectless = [message for message in body if "### Projectless Chat" in str(message["content"])]
            assert len(projectless) == 1
            assert projectless[0]["role"] == "developer"
            instructions = projectless[0]["content"]
            assert source.projectless_browser_root in instructions
            assert f"Use work/ for intermediate files, scratch analysis, scripts, drafts, and temporary assets. Use {source.projectless_output_dir}" in instructions
            assert f"link only files from {source.projectless_output_dir}" in instructions
            boundary = [message for message in body if "You are in a side conversation, not the main thread." in str(message["content"])]
            assert len(boundary) == 1 and boundary[0]["role"] == "developer"
        child = session.conversation_repo.get_conversation("side-projectless-01")
        assert child.workspace_root == "" and child.projectless_output_dir == source.projectless_output_dir
        assert any(f"[report]({source.projectless_output_dir}/report.txt)" in message["content"] for message in child.transcript if message["role"] == "assistant")
        assert session.conversation_repo.get_conversation(source.id).transcript == parent_transcript
        assert session.active_conversation_id == source.id
    finally:
        adapter.release.set()
        await _release_session(session)


@pytest.mark.asyncio
@pytest.mark.parametrize("layout", ["project", "nested", "worktree"])
async def test_project_side_keeps_existing_checkout_classification_and_execution_directory(tmp_path, monkeypatch, layout):
    session, connection, foreground = await _connected_fork_session(tmp_path, monkeypatch)
    project = tmp_path / "project"; project.mkdir()
    execution = project
    if layout == "nested":
        execution = project / "nested"; execution.mkdir()
    elif layout == "worktree":
        execution = tmp_path / "owned-worktree"; execution.mkdir()
    source = session.conversation_repo.create_conversation(workspace_root=str(project), execution_cwd=str(execution),
        git_isolated=layout == "worktree", worktree_path=str(execution) if layout == "worktree" else "")
    try:
        assert (await _side(session, connection, source))["level"] == "success"
        child = session.conversation_repo.get_conversation("side-projectless-01")
        assert child.workspace_root == child.execution_cwd == str(execution)
        assert child.projectless_output_dir == child.projectless_browser_root == ""
        assert child.git_isolated is False and child.worktree_path == ""
        assert session.conversation_repo.get_conversation(source.id).workspace_root == str(project)
        assert execution.is_dir() and session.active_conversation_id == foreground.id
    finally:
        await _release_session(session)


@pytest.mark.asyncio
async def test_side_create_ignores_client_forged_projectless_paths_and_does_not_mint_another_directory(tmp_path, monkeypatch):
    session, connection, source = await _projectless_source(tmp_path, monkeypatch)
    forged = tmp_path / "forged-base"
    try:
        receipt = await _side(session, connection, source, projectless_base=str(forged), execution_cwd=str(forged),
            projectless_output_dir=str(forged / "outputs"), projectless_browser_root=str(forged))
        assert receipt["level"] == "success"
        child = session.conversation_repo.get_conversation("side-projectless-01")
        assert child.workspace_root == ""
        assert (child.execution_cwd, child.projectless_output_dir, child.projectless_browser_root) == (
            source.execution_cwd, source.projectless_output_dir, source.projectless_browser_root)
        assert not forged.exists()
    finally:
        await _release_session(session)


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [False, True])
async def test_side_create_rejects_forged_workspace_for_new_or_existing_projectless_side(tmp_path, monkeypatch, existing):
    session, connection, source = await _projectless_source(tmp_path, monkeypatch)
    try:
        if existing:
            assert (await _side(session, connection, source))["level"] == "success"
        child_before = session.conversation_repo.get_conversation("side-projectless-01")
        original = child_before.to_dict() if child_before else None
        receipt = await _side(session, connection, source, command_id="forged-workspace", workspace_root=str(tmp_path))
        assert receipt["level"] == "error" and receipt["data"].get("created", False) is False
        child = session.conversation_repo.get_conversation("side-projectless-01")
        assert (child.to_dict() if child else None) == original
        assert session.active_conversation_id == source.id
    finally:
        await _release_session(session)
