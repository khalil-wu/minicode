from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from backend.bootstrap.app import AppBootstrap
from backend.services import workspace_service


def test_pr_automation_poll_deduplicates_connected_workspaces(monkeypatch, tmp_path) -> None:
    project = tmp_path / "project"
    project.mkdir()

    class _Session:
        is_connected = True

        def __init__(self):
            self.session_lifecycle = SimpleNamespace(
                current_workspace_root=lambda: project,
            )

    sessions = {"one": _Session(), "two": _Session()}
    bootstrap = AppBootstrap(
        build_tool_registry=lambda *_args, **_kwargs: None,
        create_session_llm=lambda *_args, **_kwargs: None,
        ws_manager=SimpleNamespace(_sessions=sessions),
        on_mcp_status_change=lambda *_args: None,
    )
    calls = []

    monkeypatch.setattr("backend.services.workspace_service.read_pr_automation", lambda _root: {"auto_fix": True})

    async def fake_status(session, data):
        calls.append((session, data))
        return True

    monkeypatch.setattr("backend.ws.handlers.workspace.handle_git_pr_status", fake_status)

    asyncio.run(bootstrap._poll_pr_automation_once())

    assert len(calls) == 1


@pytest.mark.asyncio
async def test_disabling_auto_merge_updates_the_exact_remote_pr_before_local_state(tmp_path, monkeypatch):
    workspace_service.write_pr_automation(tmp_path, {"auto_merge": True})
    view = AsyncMock(return_value=(0, json.dumps({"number": 7, "state": "OPEN", "headRefName": "feature", "statusCheckRollup": []})))
    mutation = AsyncMock(return_value=(0, ""))
    monkeypatch.setattr(workspace_service.shutil, "which", lambda _: "gh")
    monkeypatch.setattr(workspace_service, "_run_gh_pr_view", view)
    monkeypatch.setattr(workspace_service, "_run_gh_pr_merge_auto", mutation)
    monkeypatch.setattr(workspace_service, "github_repository_context", AsyncMock(return_value={
        "is_git_repo": True, "eligible": True, "host": "github.com", "branch": "feature",
    }))
    result = await workspace_service.set_git_pr_automation_payload(tmp_path, {
        "auto_merge": False, "expected_pr_number": 7, "expected_branch": "feature",
    })
    mutation.assert_awaited_once_with("gh", cwd=str(tmp_path), pr_number=7, enabled=False, host="github.com")
    assert result["automation"]["auto_merge"] is False
