from __future__ import annotations

import asyncio
from dataclasses import replace
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.preview import launcher, verifier
from backend.services.workspace_service import resolve_requested_workspace
from backend.services.preview_service import preview_launch_detected_event
from backend.tools.preview_tool import PreviewServerTool
from backend.ws.handlers.preview import handle_preview_launch_start


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", ["tool", "websocket"])
@pytest.mark.parametrize("completion", ["live", "unhealthy", "cleanup-pending", "replaced", "removed", "stopping", "exited"])
async def test_start_readiness_retains_the_original_process_and_request_owner(tmp_path, monkeypatch, surface, completion):
    process = launcher.PreviewLaunchProcess(
        id="start-owner", config=launcher.PreviewLaunchConfig("web", "controlled", str(tmp_path), 49123, "http://127.0.0.1:49123"),
        process=SimpleNamespace(pid=123, returncode=None), session_id="session", conversation_id="conversation-a", workspace_root=str(tmp_path),
    )
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _p: True)
    monkeypatch.setattr(launcher, "_RUNNING", {process.id: process})
    monkeypatch.setattr(launcher, "start_preview_launch", AsyncMock(return_value=process))
    monkeypatch.setattr("backend.preview.start_preview_launch", AsyncMock(return_value=process))
    requested = asyncio.Event()
    release = asyncio.Event()

    async def http_reply(url, timeout):
        requested.set()
        await release.wait()
        return verifier.PreviewVerification(url, True, 200, 1)

    monkeypatch.setattr(verifier, "_verify_preview_url_http", http_reply)
    conversation = SimpleNamespace(id=process.conversation_id, workspace_root=str(tmp_path), worktree_path="")
    session = SimpleNamespace(
        session_id=process.session_id, active_conversation_id=process.conversation_id,
        conversation_repo=SimpleNamespace(get_conversation_summary=lambda _: conversation),
        session_lifecycle=SimpleNamespace(workspace_root=tmp_path, current_workspace_root=lambda: tmp_path),
        resolve_requested_workspace=lambda requested: resolve_requested_workspace(tmp_path, requested),
        send_event=AsyncMock(),
    )
    context = ToolExecutionContext(permission=PermissionContext(), session_id=process.session_id, conversation_id=process.conversation_id, workspace_root=tmp_path)
    operation = PreviewServerTool().execute({"action": "start", "timeout": 1}, context) if surface == "tool" else handle_preview_launch_start(
        session, {"conversation_id": process.conversation_id, "workspace_root": str(tmp_path), "request_id": "start-1"},
    )
    task = asyncio.create_task(operation)
    try:
        await asyncio.wait_for(requested.wait(), timeout=2)
        if completion == "unhealthy":
            process.status = "unhealthy"
            process.cleanup_pending = True
        elif completion == "cleanup-pending":
            process.cleanup_pending = True
        elif completion == "replaced":
            launcher._RUNNING[process.id] = replace(process, process=SimpleNamespace(pid=124, returncode=None))
        elif completion == "removed":
            launcher._RUNNING.pop(process.id)
        elif completion == "stopping":
            process.status = "stopping"
        elif completion == "exited":
            process.status = "exited"
            process.process.returncode = 0
        session.active_conversation_id = "conversation-b"
        release.set()
        result = await asyncio.wait_for(task, timeout=2)
        if surface == "tool":
            assert result.is_error is (completion != "live")
            if completion == "live":
                assert json.loads(result.content)["status"] == "ready"
        else:
            event = session.send_event.await_args.args[0]
            assert event.data["conversation_id"] == "conversation-a"
            assert event.data["workspace_root"] == str(tmp_path)
            assert event.data["request_id"] == "start-1"
            if completion == "live":
                assert event.type == "command.result" and event.data["level"] == "success"
                assert event.data["data"]["verification"]["ok"] is True
                assert any(call.args[0].type == "preview.verified" for call in session.send_event.await_args_list)
            else:
                assert event.type == "command.result" and event.data["level"] == "error"
                assert not any(call.args[0].type == "preview.verified" for call in session.send_event.await_args_list)
        if completion == "replaced":
            assert launcher._RUNNING[process.id].process.pid == 124
            assert launcher._RUNNING[process.id].status == "starting"
            assert not await launcher.mark_preview_ready(process)
    finally:
        release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)


def test_detected_preview_projection_uses_the_bound_port_and_url(tmp_path):
    process = launcher.PreviewLaunchProcess(
        id="detected", config=launcher.PreviewLaunchConfig("web", "controlled", str(tmp_path), 5173, "http://127.0.0.1:5173"),
        process=SimpleNamespace(pid=123, returncode=None), detected_url="http://127.0.0.1:5174/app", detected_port=5174,
    )
    event = preview_launch_detected_event(process)
    assert event.data["port"] == process.to_dict()["port"] == 5174
    assert event.data["url"] == process.to_dict()["url"] == "http://127.0.0.1:5174/app"


@pytest.mark.asyncio
async def test_preview_start_handoffs_lifecycle_lock_and_stop_interrupts_readiness_probe(tmp_path, monkeypatch):
    import time
    from starlette.websockets import WebSocketState
    from backend.agent.message import UserCommand
    from backend.artifact.store import ArtifactStore
    from backend.config import AppConfig, LLMSettings, PermissionSettings
    from backend.conversations.repository import ConversationRepository
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry
    from backend.ws.handler import WebSocketSession
    from backend.ws.manager import WebSocketManager

    class _Socket:
        client_state = WebSocketState.CONNECTED
        application_state = WebSocketState.CONNECTED

        def __init__(self) -> None:
            self.messages: list[dict] = []

        async def send_json(self, payload: dict) -> None:
            self.messages.append(payload)

    ws_a = tmp_path / "ws-a"
    ws_b = tmp_path / "ws-b"
    ws_a.mkdir()
    ws_b.mkdir()
    repo = ConversationRepository(tmp_path / "conversations")
    conv_a = repo.create_conversation(conversation_id="conv_prev_a", workspace_root=str(ws_a))
    conv_b = repo.create_conversation(conversation_id="conv_prev_b", workspace_root=str(ws_b))

    manager = WebSocketManager()
    socket = _Socket()
    session = WebSocketSession(
        session_id="preview-lock-session",
        websocket=socket,
        llm=None,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        tool_registry=ToolRegistry(),
        permission_checker=PermissionChecker(PermissionSettings(), ws_a),
        config=AppConfig(llm=LLMSettings(api_key="fixture", model="m")),
        mcp_manager=None,
        ws_manager=manager,
    )
    session.conversation_repo = repo
    session.active_conversation_id = conv_a.id
    session.session_lifecycle.workspace_root = ws_a
    # Pre-bind workspace context on ws_b or use real activation without global trust failure
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _p: True)
    monkeypatch.setattr("backend.services.workspace_service.is_workspace_trusted", lambda _p: True, raising=False)
    monkeypatch.setattr(session.session_lifecycle, "switch_workspace_for_conversation", AsyncMock(return_value=True))

    process = launcher.PreviewLaunchProcess(
        id="preview-handoff-proc",
        config=launcher.PreviewLaunchConfig("web", "node server.js", str(ws_a), 49222, "http://127.0.0.1:49222"),
        process=SimpleNamespace(pid=4321, returncode=None),
        session_id=session.session_id,
        conversation_id=conv_a.id,
        workspace_root=str(ws_a),
    )
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _p: True)
    monkeypatch.setattr(launcher, "_RUNNING", {process.id: process})
    monkeypatch.setattr(launcher, "start_preview_launch", AsyncMock(return_value=process))
    monkeypatch.setattr("backend.preview.start_preview_launch", AsyncMock(return_value=process))
    monkeypatch.setattr(launcher, "terminate_process_tree", AsyncMock(return_value=True))

    probe_entered = asyncio.Event()
    http_gate = asyncio.Event()

    async def slow_probe(url, timeout):
        probe_entered.set()
        await http_gate.wait()
        return verifier.PreviewVerification(url, True, 200, 1)

    monkeypatch.setattr(verifier, "_verify_preview_url_http", slow_probe)
    mark_ready_calls = 0
    orig_mark = launcher.mark_preview_ready

    async def spy_mark_ready(launched, broadcast=None):
        nonlocal mark_ready_calls
        mark_ready_calls += 1
        return await orig_mark(launched, broadcast)

    monkeypatch.setattr(launcher, "mark_preview_ready", spy_mark_ready)
    monkeypatch.setattr("backend.preview.mark_preview_ready", spy_mark_ready)

    try:
        start_cmd = UserCommand.from_ws_message({
            "type": "preview.launch.start",
            "client_command_id": "cmd-start-1",
            "conversation_id": conv_a.id,
            "workspace_root": str(ws_a),
            "name": "web",
        })
        start_task = asyncio.create_task(
            session.command_dispatcher._handle_command(start_cmd, session.connection_generation)
        )
        await asyncio.wait_for(probe_entered.wait(), timeout=2)

        # Conversation switch must NOT block behind the 20s readiness wait.
        t0 = time.monotonic()
        switch_cmd = UserCommand.from_ws_message({
            "type": "conversation.switch",
            "client_command_id": "cmd-switch-1",
            "conversation_id": conv_b.id,
        })
        await asyncio.wait_for(
            session.command_dispatcher._handle_command(switch_cmd, session.connection_generation),
            timeout=1.5,
        )
        assert (time.monotonic() - t0) < 1.0
        assert session.active_conversation_id == conv_b.id

        # Switch back to conv_a (also non-blocking) and issue preview.launch.stop;
        # stop must execute immediately and interrupt the readiness probe on start_task.
        switch_back_cmd = UserCommand.from_ws_message({
            "type": "conversation.switch",
            "client_command_id": "cmd-switch-back",
            "conversation_id": conv_a.id,
        })
        await asyncio.wait_for(
            session.command_dispatcher._handle_command(switch_back_cmd, session.connection_generation),
            timeout=1.5,
        )
        assert session.active_conversation_id == conv_a.id

        t1 = time.monotonic()
        stop_cmd = UserCommand.from_ws_message({
            "type": "preview.launch.stop",
            "client_command_id": "cmd-stop-1",
            "conversation_id": conv_a.id,
            "workspace_root": str(ws_a),
            "name": "web",
        })
        await asyncio.wait_for(
            session.command_dispatcher._handle_command(stop_cmd, session.connection_generation),
            timeout=1.5,
        )
        await asyncio.wait_for(start_task, timeout=1.5)
        assert (time.monotonic() - t1) < 1.0

        http_gate.set()
        await asyncio.sleep(0)
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()

        assert mark_ready_calls == 0
        start_receipt = next(
            m for m in socket.messages
            if m.get("type") == "command.result" and m.get("command") == "preview.launch.start"
        )
        assert start_receipt["level"] == "error"
        assert start_receipt["conversation_id"] == conv_a.id
        assert not any(m.get("type") == "preview.verified" for m in socket.messages)
    finally:
        http_gate.set()
        launcher._RUNNING.pop(process.id, None)
        await session.run_manager.shutdown_notification_wakes()
        session.run_manager.close_durable_queue()


@pytest.mark.asyncio
async def test_preview_monitor_tracks_latest_generation_across_reconnect_without_breaking_short_command_isolation(tmp_path, monkeypatch):
    import sys
    from starlette.websockets import WebSocketState
    from backend.agent.message import UserCommand
    from backend.artifact.store import ArtifactStore
    from backend.config import AppConfig, LLMSettings, PermissionSettings
    from backend.conversations.repository import ConversationRepository
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry
    from backend.ws.handler import WebSocketSession
    from backend.ws.manager import WebSocketManager

    class _Socket:
        client_state = WebSocketState.CONNECTED
        application_state = WebSocketState.CONNECTED

        def __init__(self) -> None:
            self.messages: list[dict] = []

        async def send_json(self, payload: dict) -> None:
            self.messages.append(payload)

    ws_root = tmp_path / "ws-preview"
    ws_root.mkdir()
    minicode_dir = ws_root / ".minicode"
    minicode_dir.mkdir()
    trigger_file = tmp_path / "emit_after_reconnect.flag"
    server_script = tmp_path / "controlled_preview_server.py"
    server_script.write_text(
        "import sys, time\n"
        "from pathlib import Path\n"
        f"trigger = Path({repr(str(trigger_file))})\n"
        "print('http://127.0.0.1:49321 BOOT_READY', flush=True)\n"
        "deadline = time.monotonic() + 10.0\n"
        "while time.monotonic() < deadline:\n"
        "    if trigger.exists():\n"
        "        print('POST_RECONNECT_STDOUT_MARKER', flush=True)\n"
        "        print('POST_RECONNECT_STDERR_MARKER', file=sys.stderr, flush=True)\n"
        "        trigger.unlink(missing_ok=True)\n"
        "    time.sleep(0.02)\n",
        encoding="utf-8",
    )
    (minicode_dir / "launch.json").write_text(
        json.dumps({
            "configurations": [
                {
                    "name": "web",
                    "command": f"{json.dumps(sys.executable)} {json.dumps(str(server_script))}",
                    "cwd": ".",
                    "port": 49321,
                    "url": "http://127.0.0.1:49321",
                }
            ]
        }),
        encoding="utf-8",
    )

    repo = ConversationRepository(tmp_path / "conversations")
    conv = repo.create_conversation(conversation_id="conv_prev_reconnect", workspace_root=str(ws_root))
    manager = WebSocketManager()
    socket_1 = _Socket()
    monkeypatch.setattr(launcher, "_RUNNING", {})
    monkeypatch.setattr(verifier, "_verify_preview_url_http", AsyncMock(
        return_value=verifier.PreviewVerification("http://127.0.0.1:49321", True, 200, 1)
    ))
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _p: True)
    monkeypatch.setattr("backend.services.workspace_service.is_workspace_trusted", lambda _p: True, raising=False)

    session = WebSocketSession(
        session_id="preview-reconnect-session",
        websocket=socket_1,
        llm=None,
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"),
        tool_registry=ToolRegistry(),
        permission_checker=PermissionChecker(PermissionSettings(), ws_root),
        config=AppConfig(llm=LLMSettings(api_key="fixture", model="m")),
        mcp_manager=None,
        ws_manager=manager,
    )
    session.conversation_repo = repo
    session.active_conversation_id = conv.id
    session.session_lifecycle.workspace_root = ws_root

    try:
        start_cmd = UserCommand.from_ws_message({
            "type": "preview.launch.start",
            "client_command_id": "cmd-launch-gen1",
            "conversation_id": conv.id,
            "workspace_root": str(ws_root),
            "name": "web",
        })
        await asyncio.wait_for(
            session.command_dispatcher._handle_command(start_cmd, session.connection_generation),
            timeout=5,
        )
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()
        last_conn1_seq = max(m["seq"] for m in socket_1.messages if isinstance(m.get("seq"), int))

        # Simulate warm websocket reconnect on the same session (connection_generation advances 1 -> 2).
        socket_2 = _Socket()
        session.attach_websocket(socket_2)
        assert session.connection_generation == 2

        # Short-lived command work still bound to stale generation 1 must NOT be delivered to conn2.
        with session.event_outbox.bind_connection_generation(1):
            stale_sent = await session.send_payload(
                {"type": "status", "conversation_id": conv.id, "message": "stale short reply"},
                log_context="stale.short.command",
                envelope=False,
            )
            assert stale_sent is False
        assert not any(m.get("message") == "stale short reply" for m in socket_2.messages)

        # Trigger live output from the monitor started during generation 1 -> must stream directly to conn2.
        trigger_file.write_text("go", encoding="utf-8")
        async def _wait_for_markers():
            for _ in range(100):
                await session.event_outbox.drain_delivery()
                seen = [
                    m for m in socket_2.messages
                    if m.get("type") == "preview.server.output"
                    and m.get("line") in {"POST_RECONNECT_STDOUT_MARKER", "POST_RECONNECT_STDERR_MARKER"}
                ]
                if len(seen) >= 2:
                    return seen
                await asyncio.sleep(0.03)
            raise AssertionError(f"Expected stdout/stderr markers on conn2, got: {socket_2.messages}")

        marker_events = await asyncio.wait_for(_wait_for_markers(), timeout=5)
        for marker_event in marker_events:
            assert not marker_event.get("client_command_id")

        # Subsequent normal event (empty diff.git_staged) stays contiguous without a replay hole.
        assert await session.send_payload(
            {
                "type": "diff.git_staged",
                "conversation_id": conv.id,
                "workspace_root": str(ws_root),
                "is_git_repo": True,
                "files": [],
            },
            log_context="diff.git_staged",
        ) is True

        # Stop the preview cleanly and verify continuous replay seqs + stop output/events on conn2.
        stop_cmd = UserCommand.from_ws_message({
            "type": "preview.launch.stop",
            "client_command_id": "cmd-stop-gen2",
            "conversation_id": conv.id,
            "workspace_root": str(ws_root),
            "name": "web",
        })
        await asyncio.wait_for(
            session.command_dispatcher._handle_command(stop_cmd, session.connection_generation),
            timeout=5,
        )
        await session.event_outbox.drain_delivery()
        await session.event_outbox.drain_persistence()

        replayable_conn2 = [m for m in socket_2.messages if isinstance(m.get("seq"), int)]
        assert replayable_conn2
        expected_prev = last_conn1_seq
        for frame in replayable_conn2:
            assert frame["previous_replay_seq"] == expected_prev
            assert frame["seq"] == expected_prev + 1
            expected_prev = frame["seq"]

        assert any(m.get("type") == "preview.launch.stopped" for m in socket_2.messages)
    finally:
        await launcher.stop_all_preview_launches()
        launcher._RUNNING.clear()
        await session.session_lifecycle.shutdown(reason="preview_test")
        await session.run_manager.shutdown_notification_wakes()
        session.run_manager.close_durable_queue()
