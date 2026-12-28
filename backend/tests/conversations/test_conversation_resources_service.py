import asyncio
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.artifact.store import ArtifactStore
from backend.attachments.store import AttachmentStore
from backend.services.chat_api_service import ChatApiServiceError
from backend.services.conversation_resources_service import background_command_detail, conversation_resource_page
from backend.terminal.manager import BackgroundCommand, BackgroundCommandManager
from backend.terminal.task_output import get_task_output_path
from backend.terminal.task_persistence import save_task


def test_resources_cold_inventory_pages_searches_and_keeps_composite_owners(tmp_path):
    root = str(tmp_path / "workspace")
    artifacts = ArtifactStore(storage_dir=tmp_path / "artifacts")
    artifact_id = artifacts.save("old output", source="tool_exec", conversation_id="owner", workspace_root=root, media_type="text/plain")
    artifacts.save("private", source="foreign", conversation_id="other", workspace_root=root)
    attachments = AttachmentStore(tmp_path / "attachments")
    attachments.save(artifact_id=artifact_id, content="upload", metadata={"conversation_id": "owner", "workspace_root": root,
        "attachment": {"file_name": "old-image.png", "media_type": "image/png", "size_bytes": 6}})
    attachments.save(artifact_id="different-workspace", content="private", metadata={"conversation_id": "owner", "workspace_root": str(tmp_path / "other"),
        "attachment": {"file_name": "private.txt"}})
    transcript = [{"id": "old-producer", "turn_id": "old-turn", "role": "assistant", "timestamp": 1000,
        "artifacts": [{"artifactId": artifact_id, "summary": "historical-report.txt"}],
        "tool_calls": [{"id": "old-call", "name": "tool_exec", "artifact_id": artifact_id, "artifact_kind": "text", "artifact_media_type": "text/plain"}]}]
    transcript += [{"id": f"later-{index}", "role": "assistant", "content": "later", "timestamp": 1001 + index} for index in range(100)]
    conversation = SimpleNamespace(id="owner", archived=False, workspace_root=root, transcript=transcript)
    session = SimpleNamespace(conversation_repo=SimpleNamespace(get_conversation=lambda identifier: conversation if identifier == "owner" else None),
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda record: record.workspace_root),
        artifact_store=ArtifactStore(storage_dir=tmp_path / "artifacts"), attachment_store=AttachmentStore(tmp_path / "attachments"))
    manager = SimpleNamespace(get_session=lambda identifier: session if identifier == "session" else None)
    first = conversation_resource_page(session_id="session", conversation_id="owner", ws_manager=manager, limit=1, expected_workspace_root=root)
    second = conversation_resource_page(session_id="session", conversation_id="owner", ws_manager=manager, limit=1, after=first["after"], expected_workspace_root=root)
    assert first["total"] == 2 and first["has_more"] and not second["has_more"]
    assert {first["items"][0]["source"], second["items"][0]["source"]} == {"artifact", "attachment"}
    searched = conversation_resource_page(session_id="session", conversation_id="owner", ws_manager=manager, query="historical-report", kind="execution")
    assert searched["items"][0]["message_id"] == "old-producer"
    assert searched["items"][0]["turn_id"] == "old-turn"
    images = conversation_resource_page(session_id="session", conversation_id="owner", ws_manager=manager, kind="image")
    assert [item["name"] for item in images["items"]] == ["old-image.png"]
    with pytest.raises(ChatApiServiceError, match="workspace changed"):
        conversation_resource_page(session_id="session", conversation_id="owner", ws_manager=manager, expected_workspace_root=str(tmp_path / "other"))


def test_background_detail_reads_owned_log_cursor_and_terminal_state(tmp_path):
    output = tmp_path / "command.log"
    output.write_text("first line\nsecond line\n", encoding="utf-8")
    manager = BackgroundCommandManager(session_id="session")
    manager._commands["selected"] = BackgroundCommand(command_id="selected", command="owned command", cwd=str(tmp_path),
        conversation_id="owner", output_path=str(output), status="completed", started_at=10, completed_at=12, exit_code=0)
    session = SimpleNamespace(session_id="session", background_manager=manager,
        conversation_repo=SimpleNamespace(get_conversation_summary=lambda identifier: SimpleNamespace(archived=False)))
    first = background_command_detail(session, "owner", "selected", cursor=0, max_chars=6)
    second = background_command_detail(session, "owner", "selected", cursor=first["next_cursor"], max_chars=100)
    assert first["has_more"] and first["output"] + second["output"] == output.read_bytes().decode("utf-8")
    assert second["status"] == "completed" and second["exit_code"] == 0 and not second["has_more"]
    with pytest.raises(ChatApiServiceError, match="not found"):
        background_command_detail(session, "other", "selected", cursor=0, max_chars=100)


def test_background_history_reads_durable_log_without_claiming_a_live_process(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    save_task("session", "prior", "old command", "old run", str(tmp_path), None, 10, 0, status="interrupted", conversation_id="owner", cleanup_completed_at=12)
    path = get_task_output_path("session", "owner", "prior")
    path.write_text("retained output", encoding="utf-8")
    session = SimpleNamespace(session_id="session", background_manager=BackgroundCommandManager(session_id="session"),
        conversation_repo=SimpleNamespace(get_conversation_summary=lambda identifier: SimpleNamespace(archived=False)))
    detail = background_command_detail(session, "owner", "prior", cursor=0, max_chars=100)
    assert detail["output"] == "retained output" and detail["status"] == "unknown" and detail["managed"] is False


@pytest.mark.asyncio
async def test_stop_endpoint_calls_only_selected_manager_command_with_owner(tmp_path, monkeypatch):
    from backend.api import _state, routes_chat
    from backend.ws.command_scope import CommandScope

    output = tmp_path / "stop.log"
    output.write_text("before stop", encoding="utf-8")
    manager = BackgroundCommandManager(session_id="session")
    command = BackgroundCommand(command_id="selected", command="owned command", conversation_id="owner", output_path=str(output), started_at=10)
    manager._commands[command.command_id] = command
    async def cancel(identifier, *, conversation_id):
        command.status = "cancelled"
        command.completed_at = 12
        command.exit_code = -1
        return True
    manager.cancel = AsyncMock(side_effect=cancel)
    session = SimpleNamespace(background_manager=manager, conversation_repo=SimpleNamespace(get_conversation_summary=lambda identifier: SimpleNamespace(archived=False)))
    monkeypatch.setattr(_state, "ws_manager", SimpleNamespace(get_session=lambda identifier: session))
    monkeypatch.setattr(routes_chat, "resolve_command_scope", lambda session, data: CommandScope(data["conversation_id"], "", ""))
    result = await routes_chat.stop_background_command("owner", "selected", "session")
    manager.cancel.assert_awaited_once_with("selected", conversation_id="owner")
    assert result["stopped"] and result["status"] == "cancelled" and result["output"] == "before stop"


@pytest.mark.asyncio
async def test_shared_owner_session_reads_and_stops_peer_and_retained_background_commands(tmp_path, monkeypatch):
    from fastapi import HTTPException

    from backend.api import _state, routes_chat
    from backend.ws.conversation_stream import public_thread_payload

    output = tmp_path / "shared.log"
    output.write_text("chunk-1\nchunk-2\n", encoding="utf-8")
    owner_manager = BackgroundCommandManager(session_id="window-a")
    peer_manager = BackgroundCommandManager(session_id="window-b")
    command = BackgroundCommand(
        command_id="bg_shared_cmd",
        command="python worker.py",
        conversation_id="shared-conv",
        output_path=str(output),
        started_at=10,
    )
    owner_manager._commands[command.command_id] = command

    async def cancel(identifier, *, conversation_id):
        assert conversation_id == "shared-conv"
        command.status = "cancelled"
        command.completed_at = 20
        command.exit_code = -1
        command.transition(phase="cancelled", status="cancelled")
        return True

    owner_manager.cancel = AsyncMock(side_effect=cancel)
    summary_repo = SimpleNamespace(
        get_conversation_summary=lambda identifier: SimpleNamespace(id=identifier, archived=False, workspace_root="")
        if identifier in {"shared-conv", "other-conv"}
        else None,
    )
    session_a = SimpleNamespace(
        session_id="window-a",
        active_conversation_id="shared-conv",
        background_manager=owner_manager,
        conversation_repo=summary_repo,
    )
    session_b = SimpleNamespace(
        session_id="window-b",
        active_conversation_id="shared-conv",
        background_manager=peer_manager,
        conversation_repo=summary_repo,
        resolve_requested_workspace=lambda path: path,
        session_lifecycle=SimpleNamespace(current_workspace_root=lambda: None, workspace_root=None),
    )
    # Even when window-a disconnected (gone from get_session, retained only in resource_sessions),
    # window-b resolves window-a as the true owner.
    ws_manager = SimpleNamespace(
        get_session=lambda identifier: session_b if identifier == "window-b" else None,
        resource_sessions=lambda: (session_b, session_a),
    )
    monkeypatch.setattr(_state, "ws_manager", ws_manager)

    first = await routes_chat.background_command("shared-conv", "bg_shared_cmd", session_id="window-b", cursor=0, max_chars=8)
    second = await routes_chat.background_command("shared-conv", "bg_shared_cmd", session_id="window-b", cursor=first["next_cursor"], max_chars=100)
    assert first["output"] + second["output"] == "chunk-1\nchunk-2\n"
    assert second["managed"] is True

    stopped = await routes_chat.stop_background_command("shared-conv", "bg_shared_cmd", session_id="window-b")
    owner_manager.cancel.assert_awaited_once_with("bg_shared_cmd", conversation_id="shared-conv")
    assert stopped["stopped"] is True and stopped["status"] == "cancelled"

    # Negative isolation checks: wrong conversation is 404 on GET and 409 (stale owner) on POST stop.
    with pytest.raises(HTTPException) as wrong_conv_get:
        await routes_chat.background_command("other-conv", "bg_shared_cmd", session_id="window-b")
    assert wrong_conv_get.value.status_code == 404

    with pytest.raises(HTTPException) as stale_owner_stop:
        await routes_chat.stop_background_command("other-conv", "bg_shared_cmd", session_id="window-b")
    assert stale_owner_stop.value.status_code == 409

    assert public_thread_payload({"type": "background.started", "command_id": "bg_shared_cmd", "conversation_id": "shared-conv"}) is not None


def test_persisted_background_task_resolves_across_owner_sessions_without_cross_conversation_leak(tmp_path, monkeypatch):
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    save_task(
        "old-window",
        "bg_persisted",
        "sleep 5",
        "persisted run",
        str(tmp_path),
        None,
        10,
        0,
        status="interrupted",
        conversation_id="shared-conv",
        cleanup_completed_at=12,
    )
    path = get_task_output_path("old-window", "shared-conv", "bg_persisted")
    path.write_text("from old window log", encoding="utf-8")

    session_b = SimpleNamespace(
        session_id="new-window",
        background_manager=BackgroundCommandManager(session_id="new-window"),
        conversation_repo=SimpleNamespace(get_conversation_summary=lambda identifier: SimpleNamespace(archived=False)),
    )
    ws_manager = SimpleNamespace(resource_sessions=lambda: (session_b,))
    detail = background_command_detail(session_b, "shared-conv", "bg_persisted", cursor=0, max_chars=100, ws_manager=ws_manager)
    assert detail["managed"] is False
    assert detail["output"] == "from old window log"

    with pytest.raises(ChatApiServiceError, match="not found"):
        background_command_detail(session_b, "other-conv", "bg_persisted", cursor=0, max_chars=100, ws_manager=ws_manager)



@pytest.mark.asyncio
async def test_new_session_observes_cleanup_pending_stops_cold_orphan_and_rejects_live_owner(
    tmp_path,
    monkeypatch,
) -> None:
    import subprocess
    import sys
    from fastapi import HTTPException
    from backend.api import _state, routes_chat
    from backend.terminal.task_persistence import get_process_start_time

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    dead_owner_child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    live_owner_child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    try:
        save_task(
            "dead-session",
            "bg_orphan_cold",
            "sleep 60",
            "cold orphan",
            str(tmp_path),
            dead_owner_child.pid,
            10.0,
            60_000,
            status="running",
            conversation_id="conv-a",
            process_start_time=get_process_start_time(dead_owner_child.pid),
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
        )
        # Seed a second task still owned by our currently running Python test process.
        save_task(
            "other-live-session",
            "bg_foreign_live",
            "sleep 60",
            "live owner command",
            str(tmp_path),
            live_owner_child.pid,
            10.0,
            60_000,
            status="running",
            conversation_id="conv-a",
            process_start_time=get_process_start_time(live_owner_child.pid),
        )
        log_path = get_task_output_path("dead-session", "conv-a", "bg_orphan_cold")
        log_path.write_text("orphan output\n", encoding="utf-8")

        emitted: list[list] = []

        async def emit_recovered(tasks):
            emitted.append(list(tasks))
            return []

        summary_repo = SimpleNamespace(
            get_conversation_summary=lambda identifier: SimpleNamespace(
                id=identifier,
                archived=False,
                workspace_root="",
            ) if identifier in {"conv-a", "conv-b"} else None,
        )
        new_session = SimpleNamespace(
            session_id="new-session",
            active_conversation_id="conv-a",
            background_manager=BackgroundCommandManager(session_id="new-session"),
            conversation_repo=summary_repo,
            resolve_requested_workspace=lambda path: path,
            session_lifecycle=SimpleNamespace(
                current_workspace_root=lambda: None,
                workspace_root=None,
                _emit_recovered_background_tasks=emit_recovered,
            ),
        )
        monkeypatch.setattr(
            _state,
            "ws_manager",
            SimpleNamespace(
                get_session=lambda identifier: new_session if identifier == "new-session" else None,
                resource_sessions=lambda: (new_session,),
            ),
        )

        # GET on the new session before conversation recovery must report cleanup_pending=True.
        detail_before = await routes_chat.background_command(
            "conv-a",
            "bg_orphan_cold",
            session_id="new-session",
            cursor=0,
            max_chars=20000,
        )
        assert detail_before["status"] == "unknown"
        assert detail_before["managed"] is False
        assert detail_before["cleanup_pending"] is True
        assert detail_before["output"] == "orphan output\n"

        # POST /stop from the new session reaps the orphan instead of returning 404.
        stopped_first = await routes_chat.stop_background_command("conv-a", "bg_orphan_cold", session_id="new-session")
        dead_owner_child.wait(timeout=10)
        assert stopped_first["stopped"] is True
        assert stopped_first["cleanup_pending"] is False
        assert len(emitted) == 1 and emitted[0][0].task_id == "bg_orphan_cold"

        # A repeated stop remains 200 and reports stopped=False once already reconciled.
        stopped_second = await routes_chat.stop_background_command("conv-a", "bg_orphan_cold", session_id="new-session")
        assert stopped_second["stopped"] is False
        assert stopped_second["cleanup_pending"] is False

        # Mismatched active conversation returns 409; missing/cross-conversation lookup on active conv returns 404.
        with pytest.raises(HTTPException) as stale_conv:
            await routes_chat.stop_background_command("conv-b", "bg_orphan_cold", session_id="new-session")
        assert stale_conv.value.status_code == 409

        new_session.active_conversation_id = "conv-b"
        with pytest.raises(HTTPException) as wrong_conv:
            await routes_chat.stop_background_command("conv-b", "bg_orphan_cold", session_id="new-session")
        assert wrong_conv.value.status_code == 404
        new_session.active_conversation_id = "conv-a"

        # Tasks owned by another live MiniCode PID cannot be stopped across processes (409).
        with pytest.raises(HTTPException) as live_owner_stop:
            await routes_chat.stop_background_command("conv-a", "bg_foreign_live", session_id="new-session")
        assert live_owner_stop.value.status_code == 409
        assert live_owner_child.poll() is None
    finally:
        for proc in (dead_owner_child, live_owner_child):
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)


@pytest.mark.skipif(os.name == "nt", reason="POSIX process group ownership recovery")
@pytest.mark.asyncio
async def test_persisted_exited_leader_same_pgid_descendant_reports_pending_and_stops_cleanly(
    tmp_path,
    monkeypatch,
) -> None:
    import os
    import signal
    import subprocess
    import sys
    import time
    from backend.api import _state, routes_chat
    from backend.terminal.task_persistence import (
        get_process_group_id,
        get_process_session_id,
        get_process_start_time,
        is_process_alive,
    )

    monkeypatch.setenv("MINICODE_STATE_ROOT", str(tmp_path))
    ready_file = tmp_path / "leader.ready"
    child_ready_file = tmp_path / "child.ready"
    release_file = tmp_path / "leader.release"
    desc_script = tmp_path / "_descendant_worker.py"
    desc_script.write_text(
        "\n".join(
            [
                "import pathlib, signal, sys, time",
                "signal.signal(signal.SIGTERM, signal.SIG_IGN)",
                "pathlib.Path(sys.argv[1]).write_text('ok\\n', encoding='utf-8')",
                "time.sleep(60)",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    spawner_script = tmp_path / "_spawner_worker.py"
    spawner_script.write_text(
        "\n".join(
            [
                "import os, pathlib, subprocess, sys, time",
                "desc_script, ready_path, child_ready_path, release_path = (",
                "    sys.argv[1],",
                "    pathlib.Path(sys.argv[2]),",
                "    pathlib.Path(sys.argv[3]),",
                "    pathlib.Path(sys.argv[4]),",
                ")",
                "child = subprocess.Popen([sys.executable, desc_script, str(child_ready_path)])",
                "d = time.monotonic() + 5.0",
                "while not child_ready_path.exists() and time.monotonic() < d:",
                "    time.sleep(0.01)",
                "ready_path.write_text(f'{os.getpid()},{child.pid}\\n', encoding='utf-8')",
                "while not release_path.exists() and time.monotonic() < d:",
                "    time.sleep(0.01)",
                "os._exit(0)",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    proc = subprocess.Popen(
        [sys.executable, str(spawner_script), str(desc_script), str(ready_file), str(child_ready_file), str(release_file)],
        start_new_session=True,
    )
    tracked_pids: list[int] = [proc.pid]
    try:
        deadline = time.monotonic() + 5.0
        while not ready_file.exists() or not ready_file.read_text(encoding="utf-8").endswith("\n"):
            if time.monotonic() >= deadline:
                raise TimeoutError("Exited-leader fixture did not become ready")
            time.sleep(0.01)
        leader_pid, child_pid = map(int, ready_file.read_text(encoding="utf-8").strip().split(","))
        tracked_pids.append(child_pid)
        leader_start = get_process_start_time(leader_pid)
        pgid = get_process_group_id(leader_pid)
        psid = get_process_session_id(leader_pid, expected_pgid=pgid)
        save_task(
            "dead-session",
            "bg_leader_gone",
            "sleep 60",
            "exited leader with live descendant",
            str(tmp_path),
            leader_pid,
            10.0,
            60_000,
            status="running",
            conversation_id="conv-a",
            process_start_time=leader_start,
            process_group_id=pgid,
            process_session_id=psid,
            owner_pid=2_147_483_647,
            owner_start_time=1.0,
        )
        release_file.write_text("exit\n", encoding="utf-8")
        proc.wait(timeout=5)
        assert is_process_alive(leader_pid) is False
        assert is_process_alive(child_pid) is True
        log_path = get_task_output_path("dead-session", "conv-a", "bg_leader_gone")
        log_path.write_text("exited leader output\n", encoding="utf-8")

        emitted: list[list] = []

        async def emit_recovered(tasks):
            emitted.append(list(tasks))
            return []

        summary_repo = SimpleNamespace(
            get_conversation_summary=lambda identifier: SimpleNamespace(
                id=identifier,
                archived=False,
                workspace_root="",
            ) if identifier == "conv-a" else None,
        )
        new_session = SimpleNamespace(
            session_id="new-session",
            active_conversation_id="conv-a",
            background_manager=BackgroundCommandManager(session_id="new-session"),
            conversation_repo=summary_repo,
            resolve_requested_workspace=lambda path: path,
            session_lifecycle=SimpleNamespace(
                current_workspace_root=lambda: None,
                workspace_root=None,
                _emit_recovered_background_tasks=emit_recovered,
            ),
        )
        monkeypatch.setattr(
            _state,
            "ws_manager",
            SimpleNamespace(
                get_session=lambda identifier: new_session if identifier == "new-session" else None,
                resource_sessions=lambda: (new_session,),
            ),
        )

        detail_before = await routes_chat.background_command(
            "conv-a",
            "bg_leader_gone",
            session_id="new-session",
            cursor=0,
            max_chars=20000,
        )
        assert detail_before["status"] == "unknown"
        assert detail_before["managed"] is False
        assert detail_before["cleanup_pending"] is True

        stopped_first = await routes_chat.stop_background_command(
            "conv-a",
            "bg_leader_gone",
            session_id="new-session",
        )
        assert stopped_first["stopped"] is True
        assert stopped_first["cleanup_pending"] is False
        assert len(emitted) == 1 and emitted[0][0].task_id == "bg_leader_gone"

        wait_deadline = time.monotonic() + 5.0
        while is_process_alive(child_pid) is not False and time.monotonic() < wait_deadline:
            await asyncio.sleep(0.02)
        assert is_process_alive(child_pid) is False

        stopped_second = await routes_chat.stop_background_command(
            "conv-a",
            "bg_leader_gone",
            session_id="new-session",
        )
        assert stopped_second["stopped"] is False
        assert stopped_second["cleanup_pending"] is False
    finally:
        release_file.write_text("exit\n", encoding="utf-8")
        for pid in tracked_pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except OSError:
                pass
        if proc.poll() is None:
            proc.kill()
        try:
            proc.wait(timeout=5)
        except Exception:
            pass
