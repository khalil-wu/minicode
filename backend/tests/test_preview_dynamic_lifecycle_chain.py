from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.agent.message import AgentEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.preview import launcher, verifier
from backend.services.workspace_service import resolve_requested_workspace
from backend.tools.preview_tool import PreviewServerTool
from backend.ws.handlers.preview import handle_preview_launch_start, handle_preview_launch_stop


def session_for(workspace):
    conversation = SimpleNamespace(id="A", workspace_root=str(workspace), worktree_path="")
    return SimpleNamespace(
        session_id="dynamic-preview-session", active_conversation_id="A",
        conversation_repo=SimpleNamespace(get_conversation_summary=lambda _: conversation),
        session_lifecycle=SimpleNamespace(workspace_root=workspace, current_workspace_root=lambda: workspace),
        resolve_requested_workspace=lambda value: resolve_requested_workspace(workspace, value),
        send_event=AsyncMock(),
    )


@pytest.fixture
def controlled_spawn(monkeypatch):
    spawned = []
    reaped = True
    cleanup_gate = None
    cleanup_entered = asyncio.Event()

    class Runner:
        def __init__(self, policy):
            self.policy = policy

        async def spawn_shell_interactive(self, command, **kwargs):
            process = SimpleNamespace(pid=3000 + len(spawned), returncode=None,
                stdout=asyncio.StreamReader(), stderr=asyncio.StreamReader())
            process.on_exit = kwargs["on_exit"]
            spawned.append(process)
            return process

        async def terminate(self, process):
            cleanup_entered.set()
            if cleanup_gate is not None:
                await cleanup_gate.wait()
            if reaped:
                process.returncode = 0
                process.stdout.feed_eof()
                process.stderr.feed_eof()
                process.on_exit()
            return reaped

    def set_cleanup(value, gate=None):
        nonlocal reaped, cleanup_gate
        reaped, cleanup_gate = value, gate
        cleanup_entered.clear()

    monkeypatch.setattr(launcher, "SandboxRunner", Runner)
    monkeypatch.setattr(launcher, "_RUNNING", {})
    return SimpleNamespace(spawned=spawned, set_cleanup=set_cleanup, cleanup_entered=cleanup_entered)


async def stop_owned(process):
    await launcher.stop_preview_launch(process.config.name, session_id=process.session_id,
        conversation_id=process.conversation_id, workspace_root=process.workspace_root)


@pytest.mark.asyncio
@pytest.mark.parametrize("reaped", [False, True], ids=["failure", "success"])
@pytest.mark.parametrize("switch_owner", [False, True], ids=["same-owner", "switched-owner"])
async def test_stop_handler_projects_real_monitor_cleanup_and_preserves_retry_handle(
    tmp_path, controlled_spawn, reaped, switch_owner,
):
    session = session_for(tmp_path)

    async def broadcast(event):
        await session.send_event(AgentEvent(type=event["type"], data={k: v for k, v in event.items() if k != "type"}))

    config = launcher.PreviewLaunchConfig("web", "controlled", str(tmp_path), 4181, "http://127.0.0.1:4181")
    process = await launcher._start_preview_config(config, broadcast, session_id=session.session_id,
        conversation_id="A", workspace_root=tmp_path)
    other = await launcher._start_preview_config(config, None, session_id=session.session_id,
        conversation_id="B", workspace_root=tmp_path)
    await launcher.mark_preview_ready(process)
    gate = asyncio.Event()
    controlled_spawn.set_cleanup(reaped, gate)
    task = asyncio.create_task(handle_preview_launch_stop(session, {
        "conversation_id": "A", "workspace_root": str(tmp_path), "name": "web", "client_command_id": "stop-one",
    }))
    try:
        await asyncio.wait_for(controlled_spawn.cleanup_entered.wait(), 2)
        if switch_owner:
            session.active_conversation_id = "B"
        gate.set()
        await asyncio.wait_for(task, 2)
        events = [call.args[0] for call in session.send_event.await_args_list]
        (tmp_path / "stop-wire.json").write_text(json.dumps([
            {"type": event.type, **event.data} for event in events
        ], ensure_ascii=False, indent=2))
        result = events[-1]
        assert result.type == "command.result"
        result_scope = result.data if reaped else result.data["data"]
        assert result_scope["conversation_id"] == "A"
        assert result_scope["request_id"] == "stop-one"
        assert launcher._RUNNING.get(other.id) is other and other.is_active
        if reaped:
            assert result.data["level"] == "success"
            assert process.id not in launcher._RUNNING
            assert not any(event.type == "preview.server.unhealthy" for event in events)
        else:
            assert result.data["level"] == "error"
            [unhealthy] = [event for event in events if event.type == "preview.server.unhealthy"]
            assert unhealthy.data["conversation_id"] == "A"
            assert unhealthy.data["workspace_root"] == str(tmp_path)
            assert unhealthy.data["cleanup_pending"] is True
            assert unhealthy.data["cleanup_reason"] == "preview_cleanup_unproven"
            assert launcher._RUNNING[process.id] is process and process.status == "unhealthy"
            controlled_spawn.set_cleanup(True)
            # A new user command must be issued from its active owner; the
            # first request's late feedback was retained by A after switching.
            session.active_conversation_id = "A"
            await handle_preview_launch_stop(session, {
                "conversation_id": "A", "workspace_root": str(tmp_path), "name": "web", "client_command_id": "stop-retry",
            })
            assert session.send_event.await_args.args[0].data["level"] == "success"
            assert process.id not in launcher._RUNNING
    finally:
        gate.set()
        controlled_spawn.set_cleanup(True)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await stop_owned(process)
        await stop_owned(other)


@pytest.mark.asyncio
@pytest.mark.parametrize("surface", ["websocket", "tool"])
@pytest.mark.parametrize("old_reply", [200, 503], ids=["late-success", "late-failure"])
async def test_start_follows_stdout_address_and_discards_old_probe_result(
    tmp_path, monkeypatch, controlled_spawn, surface, old_reply,
):
    old_url, new_url = "http://127.0.0.1:4182", "http://127.0.0.1:4183/app"
    config = launcher.PreviewLaunchConfig("web", "controlled", str(tmp_path), 4182, old_url)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _p: True)
    monkeypatch.setattr(launcher, "load_preview_launch_configs", lambda _: [config])
    session = session_for(tmp_path)
    entered, old_release, new_entered = asyncio.Event(), asyncio.Event(), asyncio.Event()
    requests = []
    cancelled = []

    async def http_leaf(url, timeout):
        requests.append({"url": url, "timeout": timeout})
        if url == old_url:
            entered.set()
            try:
                await old_release.wait()
            except asyncio.CancelledError:
                cancelled.append(url)
                raise
            return verifier.PreviewVerification(url, old_reply < 500, old_reply, 1)
        assert url == new_url
        new_entered.set()
        return verifier.PreviewVerification(url, True, 200, 1)

    monkeypatch.setattr(verifier, "_verify_preview_url_http", http_leaf)
    context = ToolExecutionContext(permission=PermissionContext(), session_id=session.session_id,
        conversation_id="A", workspace_root=tmp_path)
    operation = handle_preview_launch_start(session, {"conversation_id": "A", "workspace_root": str(tmp_path),
        "name": "web", "client_command_id": "dynamic-start"}) if surface == "websocket" else PreviewServerTool().execute(
            {"action": "start", "name": "web", "timeout": 1}, context)
    task = asyncio.create_task(operation)
    process = None
    try:
        await asyncio.wait_for(entered.wait(), 2)
        [process] = launcher.running_preview_processes(session_id=session.session_id, conversation_id="A", workspace_root=tmp_path)
        process.process.stdout.feed_data((new_url + "\n").encode())
        await asyncio.wait_for(process.ready_event.wait(), 2)
        # The new address must be probed while the obsolete response is pending.
        try:
            await asyncio.wait_for(new_entered.wait(), 0.4)
        finally:
            old_release.set()
        result = await asyncio.wait_for(task, 2)
        assert cancelled == [old_url]
        if surface == "websocket":
            event = session.send_event.await_args.args[0]
            assert event.data["level"] == "success" and event.data["conversation_id"] == "A"
            payload = event.data["data"]
            assert payload["process"]["url"] == payload["verification"]["url"] == new_url
        else:
            assert not result.is_error
            payload = json.loads(result.content)
            assert payload["url"] == payload["verification"]["url"] == new_url
        assert requests[1]["timeout"] <= requests[0]["timeout"]
        (tmp_path / "address-wire.json").write_text(json.dumps({"requests": requests, "payload": payload}, indent=2))
    finally:
        old_release.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        if process is not None:
            await stop_owned(process)


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 404, 503])
async def test_current_address_uses_real_loopback_http_and_existing_status_rule(
    tmp_path, monkeypatch, controlled_spawn, status,
):
    received = []
    writers = set()

    async def serve(reader, writer):
        writers.add(writer)
        try:
            received.append((await reader.readuntil(b"\r\n\r\n")).decode())
            writer.write(f"HTTP/1.1 {status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()
            writers.discard(writer)

    server = await asyncio.start_server(serve, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    url = f"http://127.0.0.1:{port}/actual"
    config = launcher.PreviewLaunchConfig("web", "controlled", str(tmp_path), port, url)
    process = await launcher._start_preview_config(config, None, session_id="http-session", conversation_id="A", workspace_root=tmp_path)
    try:
        result = await verifier.wait_until_ready("http://127.0.0.1:9", timeout=0.15, interval=0.01, process=process)
        assert result.url == url and result.status_code == status
        assert result.ok is (status < 500)
        assert received and all(request.startswith("GET /actual HTTP/1.1") for request in received)
        (tmp_path / "http-wire.json").write_text(json.dumps({"requests": received, "result": result.to_dict()}, indent=2))
    finally:
        await stop_owned(process)
        server.close()
        await server.wait_closed()
        for writer in tuple(writers):
            writer.close()
            await writer.wait_closed()


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["stop", "replace", "unhealthy"])
async def test_changed_address_never_resurrects_a_stopped_or_replaced_process(tmp_path, monkeypatch, controlled_spawn, change):
    config = launcher.PreviewLaunchConfig("web", "controlled", str(tmp_path), 4184, "http://127.0.0.1:4184")
    process = await launcher._start_preview_config(config, None, session_id="url-owner", conversation_id="A", workspace_root=tmp_path)
    gate, entered = asyncio.Event(), asyncio.Event()

    async def http_leaf(url, timeout):
        entered.set()
        await gate.wait()
        return verifier.PreviewVerification(url, True, 200, 1)

    monkeypatch.setattr(verifier, "_verify_preview_url_http", http_leaf)
    task = asyncio.create_task(verifier.wait_until_ready(process.effective_url, timeout=1, process=process))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        process.process.stdout.feed_data(b"http://127.0.0.1:4185\n")
        await asyncio.wait_for(process.ready_event.wait(), 2)
        if change == "stop":
            process._stop_event.set()
        elif change == "replace":
            launcher._RUNNING[process.id] = SimpleNamespace(id=process.id)
        else:
            process.status = "unhealthy"
            process.cleanup_pending = True
        gate.set()
        with pytest.raises(verifier.PreviewProcessChangedError):
            await asyncio.wait_for(task, 2)
    finally:
        gate.set()
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        # Restore only this fixture slot so its real monitor can clean up.
        launcher._RUNNING[process.id] = process
        controlled_spawn.set_cleanup(True)
        await stop_owned(process)


@pytest.mark.asyncio
async def test_address_switch_consumes_the_original_deadline(tmp_path, monkeypatch, controlled_spawn):
    config = launcher.PreviewLaunchConfig("web", "controlled", str(tmp_path), 4186, "http://127.0.0.1:4186")
    process = await launcher._start_preview_config(config, None, session_id="deadline-owner", conversation_id="A", workspace_root=tmp_path)
    entered = asyncio.Event()
    budgets = []

    async def http_leaf(url, timeout):
        budgets.append(timeout)
        if url == config.url:
            entered.set()
            await asyncio.Event().wait()
        await asyncio.sleep(max(0, timeout))
        return verifier.PreviewVerification(url, False, 503, 1, "HTTP 503")

    monkeypatch.setattr(verifier, "_verify_preview_url_http", http_leaf)
    started = asyncio.get_running_loop().time()
    task = asyncio.create_task(verifier.wait_until_ready(config.url, timeout=0.3, process=process))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        await asyncio.sleep(0.12)
        process.process.stdout.feed_data(b"http://127.0.0.1:4187\n")
        result = await asyncio.wait_for(task, 0.6)
        elapsed = asyncio.get_running_loop().time() - started
        assert result.url == "http://127.0.0.1:4187" and not result.ok
        assert len(budgets) == 2 and budgets[1] < budgets[0] - 0.08
        assert elapsed < 0.4
    finally:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await stop_owned(process)


@pytest.mark.asyncio
async def test_cancelling_readiness_cancels_the_owned_http_probe(tmp_path, monkeypatch, controlled_spawn):
    config = launcher.PreviewLaunchConfig("web", "controlled", str(tmp_path), 4188, "http://127.0.0.1:4188")
    process = await launcher._start_preview_config(config, None, session_id="cancel-owner", conversation_id="A", workspace_root=tmp_path)
    entered, cancelled = asyncio.Event(), asyncio.Event()

    async def http_leaf(url, timeout):
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    monkeypatch.setattr(verifier, "_verify_preview_url_http", http_leaf)
    task = asyncio.create_task(verifier.wait_until_ready(config.url, timeout=1, process=process))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        assert cancelled.is_set()
    finally:
        await stop_owned(process)
