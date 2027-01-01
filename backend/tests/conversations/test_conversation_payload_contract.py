from __future__ import annotations

import asyncio
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from backend.services.conversation_payload_service import (
    parse_conversation_create_request,
)
from backend.ws.handlers.conversation import handle_conversation_create
from backend.ws.session_lifecycle import SessionLifecycle
from backend.agent.message import AgentEvent


def test_conversation_create_permission_mode_defaults_only_when_absent_or_blank() -> None:
    for payload in ({}, {"permission_mode": ""}, {"permission_mode": "  "}):
        request = parse_conversation_create_request(payload)
        assert request.permission_mode == "confirm"
        assert request.error_event is None


def test_conversation_create_can_persist_a_main_task_without_activating_it() -> None:
    assert parse_conversation_create_request({"conversation_type":"main", "activate":False}).activate is False
    assert parse_conversation_create_request({"conversation_type":"main"}).activate is True
    assert parse_conversation_create_request({"conversation_type":"side_chat", "activate":True}).activate is False


def test_conversation_create_rejects_invalid_explicit_permission_mode() -> None:
    request = parse_conversation_create_request({"permission_mode": "unattended"})

    assert request.permission_mode == "confirm"
    assert request.error_event is not None
    assert request.error_event.data["error_code"] == "invalid_permission_mode"


def test_conversation_create_handler_does_not_create_on_invalid_permission_mode() -> None:
    events = []

    async def send_event(event) -> None:
        events.append(event)

    session = SimpleNamespace(send_event=send_event)
    created = asyncio.run(handle_conversation_create(
        session,
        {"permission_mode": "unattended"},
    ))

    assert created is True
    assert len(events) == 1
    assert events[0].type == "command.result"
    assert events[0].data["level"] == "error"
    assert events[0].data["data"]["error_code"] == "invalid_permission_mode"


def test_conversation_create_rejects_permission_mode_disallowed_by_managed_requirements() -> None:
    from backend.config import AppConfig, LLMSettings
    from backend.config_layers import ConfigLayerStack
    from backend.config_requirements import RequirementSource, RequirementsLayerEntry, compose_requirements

    requirements = compose_requirements([RequirementsLayerEntry(
        RequirementSource("system_requirements_toml", location="requirements.toml"),
        {"allowed_approval_policies": ["on-request"], "allowed_sandbox_modes": ["read-only", "workspace-write"]},
    )])
    events = []

    async def send_event(event) -> None:
        events.append(event)

    session = SimpleNamespace(config=AppConfig(llm=LLMSettings(api_key=""), config_layer_stack=ConfigLayerStack(layers=(), requirements=requirements)),
                              send_event=send_event)
    assert asyncio.run(handle_conversation_create(session, {"permission_mode": "bypass"})) is True
    assert len(events) == 1
    assert events[0].type == "command.result"
    assert events[0].data["level"] == "error"
    assert "Managed requirement" in events[0].data["message"]


def test_official_conversation_create_forwards_reasoning_effort(monkeypatch, tmp_path) -> None:
    from backend.config import AppConfig, LLMSettings

    create = AsyncMock(side_effect=ValueError("unsupported reasoning effort"))
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda _: True)
    monkeypatch.setattr(
        "backend.services.official_agents_service.get_official_agents_service",
        lambda: SimpleNamespace(create_bound_conversation=create),
    )
    session = SimpleNamespace(
        config=AppConfig(llm=LLMSettings(api_key="")),
        active_conversation_id="existing",
        conversation_repo=Mock(),
        event_outbox=SimpleNamespace(client_command_id=""),
        git_branch_for=Mock(return_value=""),
        send_event=AsyncMock(),
    )
    for effort in ("high", None):
        payload = {
            "workspace_root": str(tmp_path),
            "official_connection_id": "account",
            "official_model": "native-model",
        }
        if effort is not None:
            payload["official_reasoning_effort"] = effort
        assert asyncio.run(handle_conversation_create(session, payload)) is True
        assert create.await_args.kwargs["reasoning_effort"] == effort
        assert create.await_args.args[1:] == ("account", "native-model")
        assert session.send_event.await_args.args[0].data["level"] == "error"
    session.conversation_repo.create_conversation.assert_not_called()


def test_isolated_worktree_failure_does_not_leave_a_shared_success_record(
    monkeypatch,
    tmp_path: Path,
) -> None:
    conversation = SimpleNamespace(
        id="conv-isolation-failure",
        revision=1,
        workspace_root=str(tmp_path),
        execution_cwd=str(tmp_path),
        worktree_path="",
        git_isolated=True,
    )
    deleted: list[str] = []
    events = []

    class Repository:
        def delete_conversation(self, conversation_id: str, *, expected_revision: int) -> bool:
            assert expected_revision == conversation.revision
            deleted.append(conversation_id)
            return True

    async def send_event(event) -> None:
        events.append(event)

    session = SimpleNamespace(
        conversation_repo=Repository(),
        main_worktree_root=lambda root: root,
        active_conversation_id=conversation.id,
        active_conversation=conversation,
        send_event=send_event,
    )
    lifecycle = SessionLifecycle(session)
    from backend.config import load_config_layer_stack
    from backend.permissions.context import PermissionContext

    session.permission_context_for_conversation = lambda _conversation, **_kwargs: PermissionContext(workspace_root=tmp_path)
    session.config = SimpleNamespace(config_layer_stack=load_config_layer_stack(cwd=tmp_path))
    monkeypatch.setattr(
        "backend.services.conversation_payload_service.create_isolated_worktree_binding",
        lambda *_args, **_kwargs: SimpleNamespace(
            created=False,
            error_event=AgentEvent.error("worktree unavailable"),
            conversation_id=conversation.id,
        ),
    )

    result = asyncio.run(lifecycle.create_isolated_conversation_worktree(conversation))

    assert result is None
    assert deleted == [conversation.id]
    assert len(events) == 1
    assert events[0].type == "command.result"
    assert events[0].data["level"] == "error"


@pytest.mark.parametrize("ephemeral", [False, True])
def test_isolated_worktree_rollback_checks_latest_revision_under_delete_lock(
    tmp_path: Path, ephemeral: bool,
) -> None:
    from backend.conversations.repository import ConversationRepository

    store = tmp_path / "conversations"
    repo = ConversationRepository(store)
    draft = repo.create_conversation(git_isolated=True, ephemeral=ephemeral, memory_mode="disabled")
    observed = repo.get_conversation(draft.id)
    assert observed is not None
    # A change can land after the lifecycle handler's read but before delete.
    writer = repo if ephemeral else ConversationRepository(store)
    changed = writer.rename_conversation(draft.id, "Keep this conversation")
    assert changed is not None and changed.revision != observed.revision

    assert not repo.delete_conversation(draft.id, expected_revision=observed.revision)
    retained = repo.get_conversation(draft.id)
    assert retained is not None and retained.title == "Keep this conversation"
    assert repo.delete_conversation(draft.id, expected_revision=changed.revision)
    assert repo.get_conversation(draft.id) is None


@pytest.mark.parametrize("failure", [
    "exception", "missing", "committed", "changed_record", "foreign_owner", "dirty", "advanced", "moved_ref",
    "concurrent_write", "setup_failed", "setup_dirty", "setup_concurrent_write", "status_error",
])
def test_isolated_worktree_binding_failure_reconciles_only_owned_resources(
    monkeypatch, tmp_path: Path, failure: str,
) -> None:
    from backend.config_layers import ConfigLayerStack
    from backend.permissions.context import PermissionContext

    draft = SimpleNamespace(
        id="draft", workspace_root=str(tmp_path), execution_cwd=str(tmp_path),
        worktree_path="", git_isolated=True, revision=1,
    )
    path = tmp_path / "isolated" / draft.id
    binding = dict(worktree_path=str(path), workspace_root=str(path), git_branch="codex/draft")
    setup_failed = failure.startswith("setup_")
    setup_message = f"The worktree was retained at {path}. Setup failed"
    created = SimpleNamespace(
        created=not setup_failed, notice_event=None, setup_failed=setup_failed,
        error_event=AgentEvent.error(setup_message) if setup_failed else None, **binding,
    )
    current = SimpleNamespace(**vars(draft))
    if failure == "committed":
        vars(current).update(binding)
    elif failure == "changed_record":
        current.revision += 1
    repo = SimpleNamespace(
        update_workspace_binding=Mock(
            side_effect=None if failure == "missing" else OSError("failed write"), return_value=None,
        ),
        get_conversation=Mock(return_value=current),
        delete_conversation=Mock(return_value=not failure.endswith("concurrent_write")),
    )
    manager = SimpleNamespace(
        list_worktrees=Mock(side_effect=[
            [SimpleNamespace(path=path, branch=created.git_branch, commit="start")], [],
        ]),
        _rev_parse=Mock(return_value="new" if failure == "advanced" else "start"),
        has_local_changes=Mock(
            side_effect=OSError("status unavailable") if failure == "status_error" else None,
            return_value=failure.endswith("dirty"),
        ),
        remove_worktree=Mock(return_value=True),
        _git_ok=Mock(return_value=failure != "moved_ref"),
    )
    monkeypatch.setattr("backend.services.conversation_payload_service.create_isolated_worktree_binding",
                        Mock(return_value=created))
    monkeypatch.setattr("backend.workspace.worktree.WorktreeManager", Mock(return_value=manager))
    monkeypatch.setattr("backend.workspace.worktree.isolated_worktree_root", lambda _: path.parent)
    monkeypatch.setattr("backend.services.worktree_settings_service.worktree_owner_thread_id",
                        lambda _: "other" if failure == "foreign_owner" else draft.id)
    session = SimpleNamespace(
        conversation_repo=repo, main_worktree_root=lambda root: root,
        active_conversation_id=draft.id, active_conversation=draft, send_event=AsyncMock(),
        config=SimpleNamespace(config_layer_stack=ConfigLayerStack(())),
        permission_context_for_conversation=lambda *_a, **_kw: PermissionContext(workspace_root=tmp_path),
    )

    result = asyncio.run(SessionLifecycle(session).create_isolated_conversation_worktree(draft))

    if setup_failed:
        repo.update_workspace_binding.assert_not_called()
    else:
        repo.update_workspace_binding.assert_called_once_with(draft.id, git_isolated=True, **binding)
        repo.get_conversation.assert_called_once_with(draft.id)
    if failure in {"committed", "changed_record"}:
        repo.delete_conversation.assert_not_called()
    else:
        repo.delete_conversation.assert_called_once_with(draft.id, expected_revision=draft.revision)
    if failure.endswith("concurrent_write"):
        manager.list_worktrees.assert_not_called()
    clean = failure in {"exception", "missing", "setup_failed"}
    if clean or failure == "moved_ref":
        manager.remove_worktree.assert_called_once_with(path, force=False, run_environment=False)
        manager._git_ok.assert_called_once_with(
            tmp_path, "update-ref", "--no-deref", "-d", "refs/heads/codex/draft", "start",
        )
    else:
        manager.remove_worktree.assert_not_called()
        manager._git_ok.assert_not_called()
    if failure == "committed":
        assert result is current
        session.send_event.assert_not_awaited()
        return
    assert result is None
    session.send_event.assert_awaited_once()
    event = session.send_event.await_args.args[0]
    assert event.type == "command.result"
    assert event.data["level"] == "error"
    if setup_failed:
        assert event.data["message"] == ("Setup failed" if clean else setup_message)
    else:
        assert event.data["data"]["reason"] == "workspace_binding_failed"
    assert event.data["data"]["rollback_completed"] is clean
    assert event.data["data"]["recovery_required"] is not clean
