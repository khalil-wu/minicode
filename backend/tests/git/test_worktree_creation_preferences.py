from __future__ import annotations

import asyncio
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response

from backend.api.routes_worktree_settings import (
    WorktreeRepositoryPreferenceRequest, get_worktree_repositories,
    get_worktree_settings, put_worktree_repository, put_worktree_settings,
)
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services import worktree_settings_service as settings
from backend.tests.git.test_worktree_settings_chain import git, repository
from backend.tools.base import PermissionLevel
from backend.tools.worktree_tools import CreateWorktreeTool


@pytest.fixture
def source_repo(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "WORKTREE_PREFERENCES_FILE", tmp_path / "preferences.json")
    monkeypatch.setattr(settings, "MANAGED_WORKTREES_FILE", tmp_path / "managed.json")
    return repository(tmp_path / "repo")


def test_repository_rules_follow_common_dir_and_reset_without_overwriting_other_preferences(source_repo, tmp_path, monkeypatch):
    from backend.workspace.recent_projects import RecentProjectStore

    linked = tmp_path / "linked"
    git(source_repo, "worktree", "add", "-b", "linked", str(linked))
    alias = tmp_path / "repo-alias"
    alias.symlink_to(source_repo, target_is_directory=True)
    monkeypatch.setattr(RecentProjectStore, "list", lambda self: [SimpleNamespace(workspace_roots=[str(source_repo), str(linked), str(alias)])])
    rows = get_worktree_repositories(Response())["repositories"]
    assert len(rows) == 1 and rows[0]["preference"] is None
    descriptor = settings.WorktreeRepository.model_validate(rows[0]["repository"])
    assert descriptor.common_dir == str(source_repo / ".git")
    defaults = get_worktree_settings(Response())
    assert defaults["default_creation_preference"] == "ask" and defaults["confirm_before_delete"] is True
    saved = put_worktree_repository(WorktreeRepositoryPreferenceRequest(
        repository=descriptor, preference="dirty", cwd=str(linked)), Response())
    assert saved["repositories"][0]["preference"] == "dirty"
    for cwd in (source_repo, linked, alias):
        assert settings.effective_worktree_creation_preference(cwd) == "dirty"
    put_worktree_settings(settings.WorktreePreferences(default_creation_preference="never", confirm_before_delete=False), Response())
    assert settings.effective_worktree_creation_preference(linked) == "dirty"
    assert get_worktree_settings(Response())["confirm_before_delete"] is False
    put_worktree_repository(WorktreeRepositoryPreferenceRequest(repository=descriptor, preference=None), Response())
    assert settings.effective_worktree_creation_preference(source_repo) == "never"
    assert get_worktree_settings(Response())["repository_preferences"] == []
    assert get_worktree_settings(Response())["confirm_before_delete"] is False


def test_repository_update_rejects_changed_identity_and_global_endpoint_bypass(source_repo, tmp_path):
    first = settings.resolve_worktree_repository(source_repo)
    other = repository(tmp_path / "other")
    with pytest.raises(HTTPException) as error:
        put_worktree_repository(WorktreeRepositoryPreferenceRequest(repository=first, preference="always", cwd=str(other)), Response())
    assert error.value.status_code == 409
    assert settings.get_worktree_preferences().repository_preferences == []
    with pytest.raises(HTTPException) as error:
        put_worktree_settings(settings.WorktreePreferences(repository_preferences=[
            settings.WorktreeRepositoryPreference(**first.model_dump(), preference="always")]), Response())
    assert error.value.status_code == 400
    # A remembered repository remains removable after the checkout disappears.
    settings.update_worktree_repository_preference(first, "always", cwd=str(source_repo))
    source_repo.rename(tmp_path / "moved")
    settings.update_worktree_repository_preference(first, None)
    assert settings.get_worktree_preferences().repository_preferences == []


async def tool_context(root, answer="once", *, handler=None):
    events = []

    async def emit(kind, data):
        events.append((kind, data))

    async def respond(request_id):
        assert request_id == "worktree-call"
        return {"action": "accept", "content": {"preference": answer}}

    permission = PermissionContext(mode="bypass", workspace_root=root)
    context = ToolExecutionContext(permission=permission, workspace_root=root,
        emit_event=emit, approval_handler=handler or respond, tool_call_id="worktree-call",
        cancel_event=asyncio.Event())
    return context, events


@pytest.mark.asyncio
async def test_ask_once_uses_owned_elicitation_and_reaches_real_git_without_remembering(source_repo):
    tool = CreateWorktreeTool()
    context, events = await tool_context(source_repo)
    tool = await tool.prepare_for_execution(context, {})
    assert tool.check_permission({}, context.permission) is PermissionLevel.AUTO
    result = await tool.execute({"path": "allowed-once", "branch": "allowed-once", "new_branch": True}, context)
    assert not result.is_error, result.content
    created = settings.managed_worktree_root() / "allowed-once"
    assert (created / "tracked.txt").read_text() == "original content\n"
    assert git(created, "rev-parse", "--git-common-dir").strip() == str(source_repo / ".git")
    assert [(kind, event["tool_call_id"]) for kind, event in events] == [("ask_user", "worktree-call")]
    assert events[0][1]["schema"]["properties"]["preference"]["default"] == "once"
    assert settings.effective_worktree_creation_preference(source_repo) == "ask"


@pytest.mark.asyncio
async def test_remembered_dirty_is_guidance_and_reuses_rule_for_linked_worktrees(source_repo):
    context, events = await tool_context(source_repo, "dirty")
    (source_repo / "untracked.txt").write_text("user's unfinished work\n")
    tool = CreateWorktreeTool()
    first = await tool.execute({"path": "remembered", "branch": "remembered", "new_branch": True}, context)
    assert not first.is_error, first.content
    assert settings.effective_worktree_creation_preference(source_repo) == "dirty"
    assert (source_repo / "untracked.txt").read_text() == "user's unfinished work\n"
    assert "including untracked files" in settings.worktree_preference_context(source_repo)
    linked = settings.managed_worktree_root() / "remembered"
    second_context, second_events = await tool_context(linked)
    second = await tool.execute({"path": "next-request", "branch": "next-request", "new_branch": True}, second_context)
    assert not second.is_error, second.content
    assert len(events) == 1 and second_events == []


@pytest.mark.asyncio
async def test_prompt_never_declines_now_but_keeps_explicit_creation_available(source_repo):
    context, _ = await tool_context(source_repo, "never")
    tool = CreateWorktreeTool()
    declined = await tool.execute({"path": "declined", "branch": "declined", "new_branch": True}, context)
    assert declined.is_error and "This request was declined" in declined.content
    assert not (settings.managed_worktree_root() / "declined").exists()
    assert settings.effective_worktree_creation_preference(source_repo) == "never"
    explicit_context, events = await tool_context(source_repo)
    explicit = await tool.execute({"path": "explicit", "branch": "explicit", "new_branch": True}, explicit_context)
    assert not explicit.is_error, explicit.content
    assert events == []
    # Explicit UI/agent isolation still uses the ordinary manager unconditionally.
    from backend.workspace.worktree import WorktreeManager
    assert WorktreeManager(source_repo).create_worktree(settings.managed_worktree_root() / "manual", branch="manual", new_branch=True)


@pytest.mark.asyncio
async def test_cancelled_or_stale_prompt_never_creates_or_remembers(source_repo, tmp_path):
    prompt = asyncio.Event()

    async def wait(_request_id):
        prompt.set()
        await asyncio.Future()

    context, _ = await tool_context(source_repo, handler=wait)
    pending = asyncio.create_task(CreateWorktreeTool().execute({"path": "cancelled"}, context))
    await asyncio.wait_for(prompt.wait(), 3)
    context.cancel_event.set()
    with pytest.raises(asyncio.CancelledError):
        await pending
    assert not settings.managed_worktree_root().exists()
    assert settings.get_worktree_preferences().repository_preferences == []

    # Git commonDir uses path identity, so replace with a different linked
    # checkout whose actual commonDir differs from the originally shown repo.
    other = repository(tmp_path / "other")
    async def replaced(_request_id):
        source_repo.rename(tmp_path / "old-repo")
        git(other, "worktree", "add", "-b", "replacement", str(source_repo))
        return {"action": "accept", "content": {"preference": "always"}}

    stale_context, _ = await tool_context(source_repo, handler=replaced)
    result = await CreateWorktreeTool().execute({"path": "stale"}, stale_context)
    assert result.is_error and "repository changed" in result.content
    assert settings.get_worktree_preferences().repository_preferences == []
    assert not settings.managed_worktree_root().exists()


@pytest.mark.asyncio
async def test_runtime_context_refreshes_effective_preference_and_never_reads_remote_paths(source_repo):
    from backend.agent.context import ContextBuilder
    from backend.agent.state import AgentState

    builder = ContextBuilder(workspace_root=source_repo)
    state = AgentState(user_message="Edit the project", workspace_root=source_repo)
    state.prompt_context["cwd"] = str(source_repo)
    await builder.start_turn("Edit the project", state)
    assert "<worktree_preference>ask</worktree_preference>" in builder._history[-1].runtime_context
    settings.update_worktree_preferences(settings.WorktreePreferences(default_creation_preference="always"))
    await builder.build(state)
    assert "<worktree_preference>always</worktree_preference>" in builder._build_runtime_context_prefix(state)
    context, _ = await tool_context(source_repo)
    context.turn_environment = SimpleNamespace(is_remote=True)
    builder._tool_execution_context = context
    await builder._ensure_worktree_preference_context(source_repo)
    assert builder._worktree_preference_context == ""


@pytest.mark.asyncio
async def test_prepared_tool_keeps_explicit_policy_plan_and_path_restrictions(source_repo, tmp_path, monkeypatch):
    from backend.config import PermissionSettings
    from backend.permissions.checker import PermissionChecker

    context, _ = await tool_context(source_repo)
    tool = await CreateWorktreeTool().prepare_for_execution(context, {})
    permission = replace(context.permission, mode="confirm")
    args = {"path": str(source_repo / "child")}
    # Permission evaluation must never launch synchronous Git on the loop.
    monkeypatch.setattr(settings, "resolve_worktree_repository", lambda *_: pytest.fail("sync permission discovery"))
    for field, expected in (("require_confirm", PermissionLevel.CONFIRM),
                            ("require_diff_review", PermissionLevel.DIFF_REVIEW),
                            ("always_deny", PermissionLevel.ALWAYS_DENY)):
        checker = PermissionChecker(PermissionSettings(**{field: ["create_worktree"]}), source_repo)
        decision = checker.evaluate("create_worktree", args, context=permission, tool=tool)
        assert decision.permission_level is expected, (field, decision)
        if field != "always_deny":
            refused = checker.evaluate("create_worktree", args, context=replace(permission, approval_policy="never"), tool=tool)
            assert refused.decision == "deny"
    checker = PermissionChecker(PermissionSettings(), source_repo)
    assert checker.evaluate("create_worktree", args, context=replace(permission, mode="plan"), tool=tool).decision == "deny"
    assert checker.evaluate("create_worktree", args, context=replace(permission,
        session_overrides={"create_worktree": PermissionLevel.CONFIRM}), tool=tool).decision == "ask"
    denied = checker.evaluate("create_worktree", {"path": str(tmp_path / "outside")}, context=permission, tool=tool)
    assert denied.decision != "allow" and not denied.capability_allowed


@pytest.mark.asyncio
async def test_missing_owner_and_expired_deadline_do_not_create(source_repo):
    import time

    context, events = await tool_context(source_repo)
    context.approval_handler = None
    missing = await CreateWorktreeTool().execute({"path": "missing-owner"}, context)
    assert missing.is_error and "prompt is unavailable" in missing.content
    assert events == [] and not settings.managed_worktree_root().exists()
    context, events = await tool_context(source_repo)
    context.deadline_monotonic = time.monotonic() - 1
    expired = await CreateWorktreeTool().execute({"path": "expired"}, context)
    assert expired.is_error
    assert events == [] and not settings.managed_worktree_root().exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("preference", ["always", "dirty", "never"])
async def test_settings_changes_settle_pending_prompt_without_saving_a_repository_override(source_repo, preference):
    waiting, cancelled = asyncio.Event(), asyncio.Event()

    async def late_response(_request_id):
        waiting.set()
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            cancelled.set()
            return {"action": "accept", "content": {"preference": "never"}}

    context, _ = await tool_context(source_repo, handler=late_response)
    operation = asyncio.create_task(CreateWorktreeTool().execute({"path": "setting", "branch": "setting", "new_branch": True}, context))
    await asyncio.wait_for(waiting.wait(), 3)
    await asyncio.to_thread(put_worktree_settings, settings.WorktreePreferences(default_creation_preference=preference), Response())
    result = await asyncio.wait_for(operation, 5)
    assert result.is_error is (preference == "never"), result.content
    assert cancelled.is_set()
    assert settings.get_worktree_preferences().repository_preferences == []
    assert (settings.managed_worktree_root() / "setting").exists() is (preference != "never")
    assert not settings._PREFERENCE_SUBSCRIPTIONS


@pytest.mark.asyncio
async def test_repository_ask_rule_filters_global_changes_and_repository_answer_settles_other_waiters(source_repo):
    descriptor = settings.resolve_worktree_repository(source_repo)
    settings.update_worktree_repository_preference(descriptor, "ask", cwd=str(source_repo))
    changes = []
    subscription = settings.WorktreePreferenceSubscription(descriptor, changes.append)
    settings.update_worktree_preferences(settings.WorktreePreferences(default_creation_preference="always"))
    assert subscription.active and changes == []
    settings.update_worktree_repository_preference(descriptor, "dirty", cwd=str(source_repo))
    assert changes == ["dirty"] and not subscription.active
    assert subscription.answer("never", descriptor) == "dirty"
    assert settings.effective_worktree_creation_preference(source_repo) == "dirty"
    assert not settings._PREFERENCE_SUBSCRIPTIONS


@pytest.mark.asyncio
async def test_worktree_preflight_captures_repository_and_reports_metadata_refusal(source_repo, monkeypatch):
    from backend.agent.context import ContextBuilder
    from backend.agent.loop_preflight import PhaseDeadlineExceeded
    from backend.agent.tool_execution import _authorize_final_tool_request
    from backend.config import PermissionSettings
    from backend.llm.base import ToolCallEvent
    from backend.permissions.checker import PermissionChecker
    from backend.tools.registry import ToolRegistry

    context, _ = await tool_context(source_repo)
    registry = ToolRegistry()
    registry.register(CreateWorktreeTool())
    checker = PermissionChecker(PermissionSettings(), source_repo)
    async def authorize():
        return await _authorize_final_tool_request(ToolCallEvent(id="worktree-call", name="create_worktree",
            arguments={"path": str(source_repo / "new-worktree")}), tool_registry=registry,
            permission_checker=checker, permission_context=context.permission, tool_ctx=context)

    captured = await authorize()
    assert captured.error == ""
    assert captured.request.prepared_tool._preference_repository.common_dir == str(source_repo / ".git")
    assert captured.permission_decision.permission_level is PermissionLevel.AUTO
    settings.update_worktree_repository_preference(settings.resolve_worktree_repository(source_repo), "always", cwd=str(source_repo))

    async def denied(*_args):
        raise PermissionError("captured Git denied")
    monkeypatch.setattr(settings, "resolve_execution_worktree_repository", denied)
    refused = await authorize()
    assert refused.error_kind == "worktree_context_unavailable" and refused.error == "captured Git denied"
    builder = ContextBuilder(workspace_root=source_repo)
    builder._tool_execution_context = context
    await builder._ensure_worktree_preference_context(source_repo)
    assert "<worktree_preference>ask</worktree_preference>" in builder._worktree_preference_context

    async def expired(*_args):
        raise PhaseDeadlineExceeded
    monkeypatch.setattr(settings, "resolve_execution_worktree_repository", expired)
    with pytest.raises(PhaseDeadlineExceeded):
        await authorize()
