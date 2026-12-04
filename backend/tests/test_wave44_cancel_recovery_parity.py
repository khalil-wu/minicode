"""Wave 44 Batch 164 parity regressions:
- H-CANCEL-REENTRANT-01: repeated turn/interrupt during finally must not abort persistence or turn/completed
- H-CANCEL-TOOL-TRANSCRIPT-02: cancelling during active tools or item/completed notify preserves full tool trail
"""

from __future__ import annotations

import asyncio
from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest

from backend.agent.message import AgentEvent
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn, run_thread_turn
from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.tools.registry import ToolRegistry


@pytest.mark.asyncio
async def test_h_cancel_reentrant_01_repeated_interrupt_preserves_transcript_snapshot_and_completion(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """Repeated turn/interrupt (and direct task.cancel during finally) must never drop transcript, snapshot, or turn/completed."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(base_dir=tmp_path / "repository")

    persist_entered = asyncio.Event()
    release_persist = asyncio.Event()
    original_upsert = repository.upsert_transcript_message
    upsert_calls: list[dict[str, Any]] = []

    def slow_upsert(tid: str, message: dict[str, Any]):
        upsert_calls.append(deepcopy(message))
        if message.get("terminal_status") == "interrupted":
            persist_entered.set()
            # Block briefly inside the worker thread so repeated interrupts hit during finally!
            import time
            deadline = time.monotonic() + 2.0
            while not release_persist.is_set() and time.monotonic() < deadline:
                time.sleep(0.01)
        return original_upsert(tid, message)

    monkeypatch.setattr(repository, "upsert_transcript_message", slow_upsert)

    class FakeContextBuilder:
        def export_snapshot(self) -> dict[str, Any]:
            return {"version": 1, "marker": "preserved-after-reentrant-interrupt"}

    tool_started = asyncio.Event()

    class HangingSDK:
        closed = False
        context_builder = FakeContextBuilder()

        async def query(self, prompt, **kwargs):
            yield AgentEvent.tool_call("call-1", "run_command", {"command": "echo ok"})
            yield AgentEvent.tool_result("call-1", "ok", is_error=False, content_preview="ok", tool_name="run_command")
            yield AgentEvent.tool_call("call-2", "run_command", {"command": "sleep 60"})
            yield AgentEvent.tool_output_delta("call-2", "partial stdout\n")
            tool_started.set()
            await asyncio.sleep(60)

        async def aclose(self):
            await asyncio.sleep(0.02)
            self.closed = True

    class RPC:
        def __init__(self):
            self.events: list[tuple[str, dict[str, Any]]] = []

        async def notify(self, method: str, params: dict[str, Any]):
            self.events.append((method, deepcopy(params)))

    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda _: object())
    rpc, sdk = RPC(), HangingSDK()
    config = AppConfig(llm=LLMSettings(api_key=""))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    monkeypatch.setattr("backend.sdk.create_session", lambda **_: sdk)
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_, **__: ToolRegistry())

    tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
    turn_id = "turn-reentrant"
    active = ActiveTurn(tid, turn_id, asyncio.Event())

    async def _run():
        await run_thread_turn(
            session=rpc,
            service=service,
            thread_id=tid,
            turn_id=turn_id,
            params={"input": [{"type": "text", "text": "Run tools"}]},
            active_turn=active,
        )

    task = asyncio.create_task(_run())
    active.task = task
    service._active_turns[(tid, turn_id)] = active

    await asyncio.wait_for(tool_started.wait(), timeout=2.0)

    # First interrupt cancels the running turn
    await service.handle_turn_interrupt({"threadId": tid, "turnId": turn_id}, rpc)
    await asyncio.wait_for(persist_entered.wait(), timeout=2.0)

    # Second & third interrupts arrive WHILE finally is awaiting upsert_transcript_message!
    await service.handle_turn_interrupt({"threadId": tid, "turnId": turn_id}, rpc)
    await service.handle_turn_interrupt({"threadId": tid, "turnId": turn_id}, rpc)
    # Even a raw task.cancel() injected directly into finally must not abort persistence!
    task.cancel()
    await asyncio.sleep(0.02)
    release_persist.set()

    await asyncio.wait_for(task, timeout=3.0)
    service._active_turns.pop((tid, turn_id), None)

    assert sdk.closed is True
    completed_events = [params["turn"] for method, params in rpc.events if method == "turn/completed"]
    assert len(completed_events) == 1
    assert completed_events[0]["status"] == "interrupted"

    # Active tool call-2 must have received a live terminal item/completed (failed)
    tool_completed = [
        params["item"]
        for method, params in rpc.events
        if method == "item/completed" and params.get("item", {}).get("id") == "call-2"
    ]
    assert len(tool_completed) == 1
    assert tool_completed[0]["status"] == "failed"
    assert "partial stdout" in tool_completed[0].get("aggregatedOutput", "")

    # Cold thread/read must report interrupted status and preserve BOTH call-1 and call-2 + snapshot
    loaded = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
    turns = loaded["thread"]["turns"]
    assert len(turns) == 1
    assert turns[0]["status"] == "interrupted"
    items_by_id = {item["id"]: item for item in turns[0]["items"]}
    assert "call-1" in items_by_id and items_by_id["call-1"]["status"] == "completed"
    assert "call-2" in items_by_id and items_by_id["call-2"]["status"] == "failed"
    assert "partial stdout" in items_by_id["call-2"].get("aggregatedOutput", "")

    persisted_record = repository.get_conversation(tid)
    assert persisted_record is not None
    assert (persisted_record.context_snapshot or {}).get("marker") == "preserved-after-reentrant-interrupt"


@pytest.mark.asyncio
async def test_h_cancel_tool_transcript_02_cancel_during_item_completed_notify_retains_tool_record(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    """Cancellation raised while awaiting session.notify('item/completed') must still persist the completed tool call."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(base_dir=tmp_path / "repository")

    class OneToolSDK:
        closed = False

        async def query(self, prompt, **kwargs):
            yield AgentEvent.tool_call("call-notify-race", "run_command", {"command": "ls"})
            yield AgentEvent.tool_result(
                "call-notify-race",
                "file_a.py",
                is_error=False,
                content_preview="file_a.py",
                tool_name="run_command",
            )
            yield AgentEvent.done(status="completed")

        async def aclose(self):
            self.closed = True

    class CancellingRPC:
        def __init__(self):
            self.events: list[tuple[str, dict[str, Any]]] = []
            self.cancelled_once = False

        async def notify(self, method: str, params: dict[str, Any]):
            if (
                method == "item/completed"
                and params.get("item", {}).get("id") == "call-notify-race"
                and not self.cancelled_once
            ):
                self.cancelled_once = True
                raise asyncio.CancelledError()
            self.events.append((method, deepcopy(params)))

    service = AppServerService(repository=repository, default_workspace=workspace, llm_factory=lambda _: object())
    rpc, sdk = CancellingRPC(), OneToolSDK()
    config = AppConfig(llm=LLMSettings(api_key=""))
    monkeypatch.setattr("backend.config.load_config", lambda **_: config)
    monkeypatch.setattr("backend.sdk.create_session", lambda **_: sdk)
    monkeypatch.setattr("backend.services.tool_registry_factory.build_tool_registry", lambda *_, **__: ToolRegistry())

    tid = (await service.handle_thread_start({"cwd": str(workspace)}, rpc))["thread"]["id"]
    active = ActiveTurn(tid, "turn-notify-race", asyncio.Event())
    await run_thread_turn(
        session=rpc,
        service=service,
        thread_id=tid,
        turn_id="turn-notify-race",
        params={"input": [{"type": "text", "text": "List files"}]},
        active_turn=active,
    )

    loaded = await service.handle_thread_read({"threadId": tid, "includeTurns": True}, rpc)
    turns = loaded["thread"]["turns"]
    assert len(turns) == 1
    assert turns[0]["status"] == "interrupted"
    items_by_id = {item["id"]: item for item in turns[0]["items"]}
    assert "call-notify-race" in items_by_id
    assert items_by_id["call-notify-race"]["status"] == "completed"
    assert items_by_id["call-notify-race"].get("aggregatedOutput") == "file_a.py"
