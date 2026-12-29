from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.config import AppConfig, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.workspace import recent_projects
from backend.ws.handlers import workspace as workspace_handlers


def test_recent_workspace_store_clear_reloads_under_lock_and_preserves_directories(
    tmp_path,
) -> None:
    first_project = tmp_path / "first-project"
    second_project = tmp_path / "second-project"
    first_project.mkdir()
    second_project.mkdir()
    store_path = tmp_path / "recent_projects.json"

    stale_store = recent_projects.RecentProjectStore(store_path)
    writer = recent_projects.RecentProjectStore(store_path)
    writer.add(str(first_project), "first", "python")
    writer.add(str(second_project), "second", "node")

    assert stale_store.clear() == 2
    assert recent_projects.RecentProjectStore(store_path).list(clean=False) == []
    assert first_project.is_dir()
    assert second_project.is_dir()


def test_recent_workspace_handlers_are_idempotent_and_publish_list_before_result(
    monkeypatch,
    tmp_path,
) -> None:
    project = tmp_path / "user-project"
    project.mkdir()
    store_path = tmp_path / "recent_projects.json"
    monkeypatch.setattr(recent_projects, "DEFAULT_STORE_PATH", store_path)
    recent_projects.RecentProjectStore().add(str(project), "user-project", "python")

    events: list[tuple[str, object]] = []

    class _Session:
        active_conversation_id = ""
        is_connected = True
        ws_manager = None
        conversation_repo = ConversationRepository(tmp_path / "conversations")

        async def send_conversation_list(self):
            events.append(("inventory", {}))

        async def send_payload(self, payload, *, log_context):
            events.append(("payload", payload))

        async def emit_command_result(self, command, message, *, level, data):
            events.append(("result", {"command": command, "message": message, "level": level, "data": data}))

    session = _Session()
    asyncio.run(workspace_handlers.handle_workspace_recent_remove(
        session,
        {"path": str(project)},
    ))

    assert [kind for kind, _value in events] == ["payload", "result"]
    assert events[0][1] == {"type": "workspace.recent.list", "projects": []}
    assert events[1][1]["data"] == {"path": str(project), "removed": True}
    assert project.is_dir()

    events.clear()
    asyncio.run(workspace_handlers.handle_workspace_recent_remove(
        session,
        {"path": str(project)},
    ))
    assert events[1][1]["data"] == {"path": str(project), "removed": False}
    assert project.is_dir()


def test_recent_workspace_clear_reports_count_without_deleting_projects(
    monkeypatch,
    tmp_path,
) -> None:
    projects = [tmp_path / "one", tmp_path / "two"]
    for project in projects:
        project.mkdir()
    store_path = tmp_path / "recent_projects.json"
    monkeypatch.setattr(recent_projects, "DEFAULT_STORE_PATH", store_path)
    store = recent_projects.RecentProjectStore()
    for project in projects:
        store.add(str(project), project.name, "python")

    events: list[tuple[str, object]] = []

    class _Session:
        ws_manager = None
        is_connected = True
        conversation_repo = SimpleNamespace(
            storage_root=tmp_path / "conversations",
            remove_project_memberships=lambda *_args: False,
            thread_sections=SimpleNamespace(remove_project=lambda *_args: False),
        )

        async def send_payload(self, payload, *, log_context):
            events.append(("payload", payload))

        async def emit_command_result(self, command, message, *, level, data):
            events.append(("result", {"command": command, "message": message, "level": level, "data": data}))

    asyncio.run(workspace_handlers.handle_workspace_recent_clear(_Session(), {}))

    assert [kind for kind, _value in events] == ["payload", "result"]
    assert events[0][1] == {"type": "workspace.recent.list", "projects": []}
    assert events[1][1]["data"] == {"removed_count": 2}
    assert all(project.is_dir() for project in projects)


@pytest.mark.parametrize("operation", ["remove", "clear"])
def test_recent_workspace_explicit_mutation_does_not_claim_success_when_persistence_fails(
    monkeypatch,
    tmp_path,
    operation: str,
) -> None:
    project = tmp_path / "durable-project"
    project.mkdir()
    store_path = tmp_path / "recent_projects.json"
    store = recent_projects.RecentProjectStore(store_path)
    store.add(str(project), project.name, "python")

    def fail_write(*_args, **_kwargs):
        raise OSError("disk is read-only")

    monkeypatch.setattr(recent_projects, "atomic_write_text", fail_write)

    with pytest.raises(recent_projects.RecentProjectPersistenceError):
        if operation == "remove":
            store.remove(str(project))
        else:
            store.clear()

    persisted = recent_projects.RecentProjectStore(store_path).list(clean=False)
    assert [entry.path for entry in persisted] == [str(project.resolve())]
    assert project.is_dir()


@pytest.mark.parametrize(
    ("handler", "command", "payload"),
    [
        (workspace_handlers.handle_workspace_recent_remove, "workspace.recent.remove", {"path": "C:/project"}),
        (workspace_handlers.handle_workspace_recent_clear, "workspace.recent.clear", {}),
    ],
)
def test_recent_workspace_handler_returns_retryable_error_on_persistence_failure(
    monkeypatch,
    tmp_path,
    handler,
    command: str,
    payload: dict[str, object],
) -> None:
    def fail_mutation(*_args, **_kwargs):
        raise recent_projects.RecentProjectPersistenceError("write failed")

    target = (
        "backend.services.workspace_service.remove_workspace_recent"
        if command.endswith("remove")
        else "backend.services.workspace_service.clear_workspace_recent"
    )
    monkeypatch.setattr(target, fail_mutation)
    monkeypatch.setattr(recent_projects, "DEFAULT_STORE_PATH", tmp_path / "recent.json")
    session = SimpleNamespace(
        conversation_repo=ConversationRepository(tmp_path / "conversations"), ws_manager=None, is_connected=True,
        send_conversation_list=AsyncMock(),
        send_payload=AsyncMock(),
        emit_command_result=AsyncMock(),
    )

    asyncio.run(handler(session, payload))

    session.send_payload.assert_not_awaited()
    result = session.emit_command_result.await_args
    assert result.args[0] == command
    assert result.kwargs["level"] == "error"
    assert result.kwargs["data"]["reason"] == "persistence_failed"
    assert result.kwargs["data"]["retryable"] is True


def test_workspace_set_accepts_camel_case_workspace_root_alias(monkeypatch) -> None:
    captured: dict[str, object] = {}

    async def activate(_session, data, *, command: str) -> bool:
        captured.update(data)
        captured["command"] = command
        return True

    monkeypatch.setattr(
        workspace_handlers,
        "_activate_workspace_for_command",
        activate,
    )

    handled = asyncio.run(
        workspace_handlers.handle_workspace_set(
            SimpleNamespace(),
            {"workspaceRoot": "C:/project"},
        )
    )

    assert handled is True
    assert captured["path"] == "C:/project"
    assert captured["command"] == "workspace.set"


@pytest.mark.parametrize("command", ["workspace.import", "workspace.switch", "workspace.set"])
def test_workspace_activation_errors_reply_to_the_requested_command(tmp_path, command: str) -> None:
    session = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="")),
        send_event=AsyncMock(),
    )

    handled = asyncio.run(workspace_handlers.HANDLERS[command](
        session, {"path": str(tmp_path / "missing-project")},
    ))

    assert handled is True
    event = session.send_event.await_args.args[0]
    assert event.type == "command.result"
    assert event.data["command"] == command
    assert event.data["level"] == "error"
    assert event.data["message"] == f"Session workspace does not exist: {tmp_path / 'missing-project'}"
    assert event.data["data"]["error_code"] == "workspace_missing"
