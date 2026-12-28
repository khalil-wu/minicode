from __future__ import annotations

import asyncio
from dataclasses import replace

import pytest

from backend.agent import loop_bootstrap, loop_components, loop_session
from backend.agent.message import UserCommand
from backend.conversations.repository import ConversationRepository
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.tests.context.test_context_fork_activation_chain import _connected_fork_session
from backend.tests.harness.test_side_chat_source_context_chain import _create_side, _result
from backend.tests.ws.test_ws_cold_connection import _release_session
from backend.tools.registry import ToolRegistry


class _ModeCaptureLLM(LLMAdapter):
    model = "fixture-model"

    def __init__(self):
        self.entered = asyncio.Event()
        self.release = asyncio.Event()
        self.calls = 0

    async def stream_chat(self, messages, tools=None):
        self.calls += 1
        self.entered.set()
        await self.release.wait()
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Completed owned side response.")
        yield StreamEvent(type=StreamEventType.DONE)

    async def simple_chat(self, messages):
        return "ok"


@pytest.mark.asyncio
@pytest.mark.parametrize("parent_mode", ["plan", "build"])
async def test_public_side_create_and_unprojected_sends_keep_inherited_and_independent_modes(
    tmp_path, monkeypatch, parent_mode,
):
    session, connection, parent = await _connected_fork_session(tmp_path, monkeypatch)
    side_id = f"side-mode-{parent_mode}"
    adapter = _ModeCaptureLLM()
    observations = []
    populate = loop_session.populate_prompt_context

    def observe_prompt_context(**kwargs):
        populate(**kwargs)
        if kwargs["metadata"].get("conversation_id") == side_id:
            observations.append({
                "run_metadata_mode": kwargs["metadata"].get("agent_mode"),
                "prompt_mode": kwargs["state"].prompt_context["agent_mode"],
                "collaboration_mode": kwargs["state"].prompt_context["collaboration_mode"],
            })

    # Observe bootstrap and iteration state after the original function runs;
    # dispatcher, runner, admission and prompt logic all execute unchanged.
    monkeypatch.setattr(loop_bootstrap, "populate_prompt_context", observe_prompt_context)
    monkeypatch.setattr(loop_components, "populate_prompt_context", observe_prompt_context)
    session.config = replace(session.config, llm=replace(session.config.llm,
        api_key="test-key", provider="openai", model="fixture-model"))
    monkeypatch.setenv("OPENAI_AVAILABLE_MODELS", "fixture-model")
    monkeypatch.setattr("backend.ws.agent_runner.load_config", lambda **_kwargs: session.config)
    monkeypatch.setattr("backend.ws.agent_runner._get_or_create_session_llm", lambda *_args, **_kwargs: adapter)
    monkeypatch.setattr(session, "_build_conversation_tool_registry", lambda *_args, **_kwargs: ToolRegistry())

    async def select_mode(conversation_id, mode, command_id):
        assert await session.command_dispatcher._dispatch_client_command(UserCommand("conversation.agent_mode.set", {
            "conversation_id": conversation_id, "agent_mode": mode, "client_command_id": command_id,
        }), session.connection_generation) is True
        receipt = _result(connection["websocket"].sent, command_id)
        assert receipt["level"] == "success" and receipt["data"]["agent_mode"] == mode

    async def submit_unprojected(index, expected_mode):
        adapter.entered.clear()
        adapter.release.clear()
        observed_start = len(observations)
        command_id = f"side-mode-turn-{index}"
        command = UserCommand("user_message", {
            "conversation_id": side_id, "workspace_root": parent.workspace_root,
            "client_command_id": command_id, "user_message_id": f"side-mode-user-{index}",
            "assistant_message_id": f"side-mode-answer-{index}", "content": f"Owned side input {index}.",
        })
        assert "agent_mode" not in command.data
        sending = asyncio.create_task(session.command_dispatcher._dispatch_client_command(command, session.connection_generation))
        try:
            await asyncio.wait_for(adapter.entered.wait(), 10)
            current = observations[observed_start:]
            assert current and all(item == {
                "run_metadata_mode": expected_mode, "prompt_mode": expected_mode,
                "collaboration_mode": "plan" if expected_mode == "plan" else "default",
            } for item in current)
            context = session.run_manager.context_for(side_id)
            assert context.start_request.agent_mode == expected_mode
            assert session.active_conversation_id == parent.id
        finally:
            adapter.release.set()
        assert await sending is True
        running = session.run_manager.running_task_for(side_id)
        if running is not None:
            await asyncio.wait_for(running, 10)
        await session.event_outbox.drain_delivery()
        receipt = _result(connection["websocket"].sent, command_id)
        assert receipt["level"] == "success" and receipt["data"]["admitted"] is True
        assert session.conversation_repo.get_conversation(side_id).agent_mode == expected_mode

    try:
        await select_mode(parent.id, parent_mode, "select-source-mode")
        source_before = session.conversation_repo.get_conversation(parent.id)
        assert source_before.permission_mode == "confirm"
        await session.command_dispatcher._dispatch_client_command(_create_side(
            source_before, command_id="create-mode-side", conversation_id=side_id, permission_mode="confirm",
        ), session.connection_generation)
        creation = _result(connection["websocket"].sent, "create-mode-side")
        assert creation["level"] == "success" and creation["data"]["activated"] is False
        assert creation["data"]["side_chat_transcript"] == []
        child = session.conversation_repo.get_conversation(side_id)
        assert child.agent_mode == parent_mode and child.permission_mode == "confirm"
        inventories = [event for event in connection["websocket"].sent if event.get("type") == "conversation.list"]
        assert inventories and all(side_id not in {item["id"] for item in event["conversations"]} for event in inventories)
        await submit_unprojected(1, parent_mode)
        assert session.conversation_repo.get_conversation(parent.id).agent_mode == parent_mode

        changed_parent_mode = "build" if parent_mode == "plan" else "plan"
        await select_mode(parent.id, changed_parent_mode, "change-source-mode")
        await submit_unprojected(2, parent_mode)
        assert session.conversation_repo.get_conversation(parent.id).agent_mode == changed_parent_mode

        await select_mode(side_id, "review", "independent-side-mode")
        await submit_unprojected(3, "review")
        reopened = ConversationRepository(session.conversation_repo.storage_root)
        assert reopened.get_conversation(side_id).agent_mode == "review"
        restored_parent = reopened.get_conversation(parent.id)
        assert restored_parent.agent_mode == changed_parent_mode and restored_parent.permission_mode == "confirm"
        assert restored_parent.transcript == source_before.transcript
        assert session.active_conversation_id == parent.id and adapter.calls == 3
    finally:
        adapter.release.set()
        await _release_session(session)
