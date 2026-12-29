from __future__ import annotations

import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.artifact.store import ArtifactStore
from backend.config import PermissionSettings
from backend.permissions.checker import PermissionChecker, evaluate_permission_decision
from backend.permissions.context import PermissionContext
from backend.sandbox.policy import (
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    PermissionProfile,
    SandboxPolicy,
    sandbox_policy_from_config_snapshot,
)
from backend.sandbox.runner import (
    SandboxCapability,
    SandboxRunner,
    SandboxUnavailableError,
    _bubblewrap_command,
    _container_policy_masks,
    _container_targets_for_path,
    _expand_unreadable_glob,
    _policy_path_is_writable,
    _seatbelt_profile,
)
from backend.tools.base import PermissionLevel
from backend.tools.command_tool import RunCommandTool


def _managed_policy(
    workspace: Path,
    *entries: FileSystemSandboxEntry,
    protect_workspace_metadata: bool = False,
) -> SandboxPolicy:
    return SandboxPolicy(
        permission_profile=PermissionProfile.managed(
            FileSystemSandboxPolicy.restricted(list(entries))
        ),
        workspace_root=workspace,
        protect_workspace_metadata=protect_workspace_metadata,
    )


def _path_entry(path: Path, access: FileSystemAccessMode) -> FileSystemSandboxEntry:
    return FileSystemSandboxEntry(FileSystemPath.path(path), access)


def test_nested_access_uses_most_specific_path_then_access_tiebreaker(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    public = workspace / "docs" / "public"
    private_public = workspace / "private" / "public"
    public.mkdir(parents=True)
    private_public.mkdir(parents=True)
    policy = _managed_policy(
        workspace,
        FileSystemSandboxEntry(
            FileSystemPath.special(FileSystemSpecialPath.ROOT),
            FileSystemAccessMode.READ,
        ),
        _path_entry(workspace, FileSystemAccessMode.WRITE),
        _path_entry(workspace / "docs", FileSystemAccessMode.READ),
        _path_entry(public, FileSystemAccessMode.WRITE),
        _path_entry(workspace / "private", FileSystemAccessMode.DENY),
        _path_entry(private_public, FileSystemAccessMode.READ),
        _path_entry(private_public, FileSystemAccessMode.WRITE),
    )
    resolved = policy.resolve(cwd=workspace)

    assert resolved.resolve_access(workspace / "src") is FileSystemAccessMode.WRITE
    assert resolved.resolve_access(workspace / "docs" / "guide.md") is FileSystemAccessMode.READ
    assert resolved.resolve_access(public / "index.md") is FileSystemAccessMode.WRITE
    assert resolved.resolve_access(workspace / "private" / "token") is FileSystemAccessMode.DENY
    assert resolved.resolve_access(private_public / "index.md") is FileSystemAccessMode.WRITE


def test_lexical_parent_traversal_cannot_match_workspace_write_root(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    resolved = _managed_policy(
        workspace,
        _path_entry(workspace, FileSystemAccessMode.WRITE),
    ).resolve(cwd=workspace)

    assert resolved.resolve_access(workspace / ".." / "outside.txt") is FileSystemAccessMode.DENY
    assert resolved.resolve_access(workspace / "nested" / ".." / "file.txt") is FileSystemAccessMode.WRITE


def test_root_read_with_deny_is_a_baseline_not_full_disk_read(tmp_path: Path) -> None:
    denied = tmp_path / "secret"
    policy = _managed_policy(
        tmp_path,
        FileSystemSandboxEntry(
            FileSystemPath.special(FileSystemSpecialPath.ROOT),
            FileSystemAccessMode.READ,
        ),
        _path_entry(denied, FileSystemAccessMode.DENY),
    )
    resolved = policy.resolve(cwd=tmp_path)

    assert resolved.root_read_baseline is True
    assert resolved.full_disk_read is False
    assert resolved.resolve_access(tmp_path / "public") is FileSystemAccessMode.READ
    assert resolved.resolve_access(denied) is FileSystemAccessMode.DENY


def test_escalation_preserves_deny_read_entries(tmp_path: Path) -> None:
    denied = tmp_path / "secret"
    policy = _managed_policy(
        tmp_path,
        _path_entry(tmp_path, FileSystemAccessMode.WRITE),
        _path_entry(denied, FileSystemAccessMode.DENY),
    )

    escalated = policy.escalated_preserving_denied_reads().resolve(cwd=tmp_path)

    assert escalated.root_write_baseline is True
    assert escalated.resolve_access(tmp_path / "other") is FileSystemAccessMode.WRITE
    assert escalated.resolve_access(denied) is FileSystemAccessMode.DENY


def test_skip_missing_entry_is_not_resolved_or_materialized(tmp_path: Path) -> None:
    missing = tmp_path / "other-platform"
    policy = _managed_policy(
        tmp_path,
        FileSystemSandboxEntry(
            FileSystemPath.path(missing),
            FileSystemAccessMode.READ,
            missing_path_behavior="skip",
        ),
    )

    resolved = policy.resolve(cwd=tmp_path)

    assert all(path != missing for path, _access in resolved.resolved_entries)
    assert not missing.exists()


def test_explicit_nested_metadata_write_reopens_only_nested_root(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    hooks = workspace / ".git" / "hooks"
    hooks.mkdir(parents=True)
    policy = _managed_policy(
        workspace,
        _path_entry(workspace, FileSystemAccessMode.WRITE),
        _path_entry(hooks, FileSystemAccessMode.WRITE),
        protect_workspace_metadata=True,
    )

    resolved = policy.resolve(cwd=workspace)
    workspace_root = next(root for root in resolved.writable_roots if root.root == workspace)

    assert ".git" in workspace_root.protected_metadata_names
    assert resolved.resolve_access(hooks / "pre-commit") is FileSystemAccessMode.WRITE


def test_read_only_profile_does_not_gain_tmp_write(tmp_path: Path) -> None:
    policy = _managed_policy(
        tmp_path,
        FileSystemSandboxEntry(
            FileSystemPath.special(FileSystemSpecialPath.ROOT),
            FileSystemAccessMode.READ,
        ),
    )
    resolved = policy.resolve(cwd=tmp_path)
    command = _bubblewrap_command("true", resolved)

    assert not _policy_path_is_writable(resolved, Path("/tmp"))
    assert "'--tmpfs' '/tmp'" not in command


def test_container_masks_every_alias_for_denied_path(tmp_path: Path) -> None:
    parent = tmp_path / "parent"
    workspace = parent / "workspace"
    denied = workspace / "secret"
    denied.mkdir(parents=True)
    policy = _managed_policy(
        workspace,
        _path_entry(parent, FileSystemAccessMode.READ),
        _path_entry(workspace, FileSystemAccessMode.WRITE),
        _path_entry(denied, FileSystemAccessMode.DENY),
    )
    resolved = policy.resolve(cwd=workspace)

    targets = _container_targets_for_path(denied, resolved, workspace)
    masks = _container_policy_masks(resolved, workspace)

    assert "/workspace/secret" in targets
    assert "/readable/0/workspace/secret" in targets
    assert len(targets) == len(set(targets))
    assert all(any(f"={target}:" in arg for arg in masks) for target in targets)


def test_container_reopens_nested_write_after_read_only_parent(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    docs = workspace / "docs"
    public = docs / "public"
    public.mkdir(parents=True)
    policy = _managed_policy(
        workspace,
        _path_entry(workspace, FileSystemAccessMode.WRITE),
        _path_entry(docs, FileSystemAccessMode.READ),
        _path_entry(public, FileSystemAccessMode.WRITE),
    )
    masks = _container_policy_masks(policy.resolve(cwd=workspace), workspace)

    docs_mount = next(index for index, arg in enumerate(masks) if ":/workspace/docs:ro" in arg)
    public_mount = next(
        index for index, arg in enumerate(masks) if ":/workspace/docs/public:rw" in arg
    )
    assert docs_mount < public_mount


def test_synthetic_mount_targets_are_removed_only_by_owned_lifecycle(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    policy = _managed_policy(
        workspace,
        _path_entry(workspace, FileSystemAccessMode.WRITE),
        protect_workspace_metadata=True,
    )
    runner = SandboxRunner(policy)

    ready_file = runner._prepare_synthetic_mount_targets(policy.resolve(cwd=workspace))
    # The protected metadata set is MiniCode's own
    # (DEFAULT_PROTECTED_METADATA_NAMES in backend/sandbox/policy.py); the
    # legacy ``.agents`` name is no longer part of it. Only ``.git`` and
    # ``.minicode`` are directory-shaped placeholders, the rest are files
    # (_protected_metadata_target_is_directory).
    created_dirs = [workspace / ".git", workspace / ".minicode"]
    created_files = [
        workspace / ".mcp.json",
        workspace / ".gitconfig",
        workspace / ".gitmodules",
        workspace / "settings.json",
        workspace / "settings.local.json",
    ]
    created = created_dirs + created_files
    assert ready_file is not None
    assert all(path.is_dir() for path in created_dirs)
    assert all(path.is_file() for path in created_files)

    runner._cleanup_sandbox_setup_state()

    assert all(not path.exists() for path in created)
    assert not ready_file.exists()


def test_seatbelt_directory_filters_cover_inode_and_descendants(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    denied = workspace / "secret"
    denied.mkdir(parents=True)
    policy = _managed_policy(
        workspace,
        _path_entry(workspace, FileSystemAccessMode.WRITE),
        _path_entry(denied, FileSystemAccessMode.DENY),
    )

    from backend.sandbox.runner import _normalize_top_level_system_alias

    profile = _seatbelt_profile(policy.resolve(cwd=workspace))
    escaped = str(_normalize_top_level_system_alias(denied)).replace("\\", "\\\\")

    assert f'(literal "{escaped}")' in profile
    assert f'(subpath "{escaped}")' in profile
    assert "deny file-read* file-read-metadata file-write*" in profile


def test_unreadable_glob_includes_hidden_ignored_and_symlink_target(tmp_path: Path) -> None:
    hidden = tmp_path / ".hidden.env"
    ignored = tmp_path / "ignored.env"
    target = tmp_path / "target.env"
    hidden.write_text("hidden", encoding="utf-8")
    ignored.write_text("ignored", encoding="utf-8")
    target.write_text("target", encoding="utf-8")
    (tmp_path / ".gitignore").write_text("ignored.env\n", encoding="utf-8")

    matches = _expand_unreadable_glob(str(tmp_path / "*.env"), None)

    assert hidden.absolute() in matches
    assert ignored.absolute() in matches
    try:
        link = tmp_path / "linked.env"
        link.symlink_to(target)
    except OSError:
        return
    matches = _expand_unreadable_glob(str(tmp_path / "*.env"), None)
    assert link.absolute() in matches
    assert target.resolve() in matches


def test_unreadable_glob_scan_failure_and_match_cap_fail_closed(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import backend.sandbox.runner as runner_module
    scandir = runner_module.os.scandir

    def denied_scan(path):
        if Path(path) == tmp_path:
            raise PermissionError("scan failed")
        return scandir(path)

    monkeypatch.setattr(runner_module.os, "scandir", denied_scan)
    with pytest.raises(SandboxUnavailableError, match="scan failed"):
        _expand_unreadable_glob(str(tmp_path / "*.env"), None)

    entries = [SimpleNamespace(
        path=str(tmp_path / f"item-{index}.env"), is_symlink=lambda: False,
        is_file=lambda **_kwargs: True, is_dir=lambda **_kwargs: False,
    ) for index in range(8193)]
    monkeypatch.setattr(
        runner_module.os, "scandir", lambda path: iter(entries) if Path(path) == tmp_path else scandir(path),
    )
    with pytest.raises(SandboxUnavailableError, match="8192"):
        _expand_unreadable_glob(str(tmp_path / "*.env"), None)


def test_managed_read_deny_cannot_be_reopened_by_user_allow_read(tmp_path: Path) -> None:
    denied = tmp_path / "secret"
    policy = sandbox_policy_from_config_snapshot(
        tmp_path,
        sandbox_mode="workspace-write",
        sandbox_settings={
            "enabled": True,
            "filesystem": {"allowRead": [str(denied)]},
        },
        requirements_deny_read=[str(denied)],
    )

    assert policy.resolve(cwd=tmp_path).resolve_access(denied) is FileSystemAccessMode.DENY


@pytest.mark.asyncio
async def test_legacy_command_flags_do_not_replace_frozen_source_authority(
    tmp_path: Path,
) -> None:
    policy = sandbox_policy_from_config_snapshot(
        tmp_path,
        sandbox_mode="workspace-write",
        sandbox_settings={
            "enabled": True,
            "excludedCommands": ["docker:*"],
        },
    )
    from backend.permissions.context import ToolExecutionContext
    from backend.llm.base import ToolCallEvent
    from backend.tests.support.native_command_harness import configure_command_context, authorize_command_call

    permission = PermissionContext(
        sandbox_auto_allow_commands=policy.auto_allow_commands_if_sandboxed,
        sandbox_excluded_commands=policy.excluded_commands,
        allow_unsandboxed_commands=policy.allow_unsandboxed_commands,
    )
    tool = RunCommandTool(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    context = configure_command_context(tool, ToolExecutionContext(permission, workspace_root=tmp_path), sandbox_policy=policy)
    assert policy.auto_allow_commands_if_sandboxed is True
    assert policy.excluded_commands == ("docker:*",)
    for command in ("python -V", "docker ps"):
        captured = await authorize_command_call(ToolCallEvent(id="sandboxed-command", name=tool.name, arguments={"command": command}), context)
        assert not captured.error, captured.error
        assert captured.request.exec_policy.kind == "skip"
        assert captured.permission_decision.permission_level is PermissionLevel.AUTO
        assert captured.request.exec_policy.command.sandbox_permissions == "use_default"
        assert captured.request.exec_policy.command.policy.resolve(cwd=tmp_path).resolve_access(tmp_path / "inside").can_write
    escalated = await authorize_command_call(ToolCallEvent(id="escalated-command", name=tool.name,
        arguments={"command": "python -V", "sandbox_permissions": "require_escalated"}), context)
    assert not escalated.error, escalated.error
    assert escalated.request.exec_policy.kind == "needs_approval"
    assert escalated.permission_decision.permission_level is PermissionLevel.CONFIRM


def test_auto_allow_command_requires_approval_when_network_is_not_isolated(tmp_path, monkeypatch) -> None:
    checker = PermissionChecker(PermissionSettings(), tmp_path)
    context = PermissionContext(
        mode="auto",
        workspace_root=tmp_path,
        sandbox_mode="workspace-write",
        sandbox_auto_allow_commands=True,
        session_overrides={"run_command": PermissionLevel.AUTO},
    )
    tool = RunCommandTool(ArtifactStore(storage_dir=tmp_path / "artifacts"))

    monkeypatch.setattr(SandboxRunner, "capability", lambda self, **kwargs: SandboxCapability(
        available=True, backend="low-integrity", filesystem_isolated=True, network_isolated=False,
    ))
    decision = evaluate_permission_decision(
        checker, "run_command", {"command": "python -V"}, context=context, tool=tool,
    )
    assert decision.decision == "ask"
    assert decision.matched_rule_source == "sandbox_capability"
    assert decision.matched_rule == "network_not_isolated"

    monkeypatch.setattr(SandboxRunner, "capability", lambda self, **kwargs: SandboxCapability(
        available=True, backend="bubblewrap", filesystem_isolated=True, network_isolated=True,
    ))
    isolated = evaluate_permission_decision(
        checker, "run_command", {"command": "python -V"}, context=context, tool=tool,
    )
    assert isolated.decision == "allow"


@pytest.mark.asyncio
async def test_managed_unsandboxed_false_blocks_escalation_before_execution(tmp_path: Path, monkeypatch) -> None:
    from unittest.mock import AsyncMock
    from backend.agent.context import ContextBuilder
    from backend.agent.state import AgentState
    from backend.agent.tool_batch_runner import ToolBatchRunner
    from backend.llm.base import ToolCallEvent
    from backend.permissions.context import ToolExecutionContext
    from backend.tests.support.native_command_harness import configure_command_context

    policy = sandbox_policy_from_config_snapshot(
        tmp_path,
        sandbox_mode="workspace-write",
        sandbox_settings={"enabled": True},
        managed_sandbox_settings={"allowUnsandboxedCommands": False},
    )
    permission = PermissionContext(
        allow_unsandboxed_commands=policy.allow_unsandboxed_commands,
        sandbox_auto_allow_commands=policy.auto_allow_commands_if_sandboxed,
    )
    tool = RunCommandTool(ArtifactStore(storage_dir=tmp_path / "artifacts"))
    context = configure_command_context(tool, ToolExecutionContext(permission, workspace_root=tmp_path), sandbox_policy=policy)
    foreground, background = AsyncMock(), AsyncMock()
    monkeypatch.setattr(tool, "_execute_foreground", foreground)
    monkeypatch.setattr(tool, "_execute_background", background)
    approvals = []
    async def approve(call_id):
        approvals.append(call_id)
        return {"action": "approve", "decision": "approved"}
    builder = ContextBuilder()
    builder.bind_tool_context(context)
    state = AgentState(user_message="Inspect the command policy")
    batch = ToolBatchRunner(ctx=builder, state=state, tool_registry=context.tool_registry,
        permission_checker=context.permission_checker, approval_handler=approve, skill_manager=None,
        permission_context=permission, tool_ctx=context)
    events = [event async for event in batch.run([ToolCallEvent(id="managed-escalation", name=tool.name,
        arguments={"command": "echo original", "sandbox_permissions": "require_escalated"})])]
    assert policy.allow_unsandboxed_commands is False
    assert approvals == ["managed-escalation"]
    assert len([event for event in events if event.type == "approval_request"]) == 1
    assert state.tool_calls[-1].status == "failed"
    assert state.tool_calls[-1].error_kind == "execution_error"
    assert any(event.type == "tool_result" and "Managed sandbox policy does not allow" in str(event.data.get("summary")) for event in events)
    foreground.assert_not_awaited()
    background.assert_not_awaited()


def test_dialog_authored_content_rules_reach_the_sandbox_filesystem_policy(tmp_path: Path) -> None:
    """The approval dialog's "always allow/deny" persists content_*_rules.

    The permission checker merges ``content_allow_rules`` with ``allow`` (and the
    deny pair), but the sandbox read only ``allow``/``deny``, so every rule the
    dialog wrote was invisible to the filesystem policy.
    """

    def build(permissions: dict[str, object]):
        return sandbox_policy_from_config_snapshot(
            tmp_path,
            sandbox_mode="workspace-write",
            sandbox_settings={"enabled": True, "fileSystem": {}},
            permission_settings=permissions,
        )

    def entries(policy):
        file_system = policy.permission_profile.file_system
        return [
            (str(entry.path.value), entry.access.value)
            for entry in (file_system.entries or ())
        ]

    settings_spelling = entries(build({"deny": ["read_file(secrets/**)"]}))
    dialog_spelling = entries(build({"content_deny_rules": ["read_file(secrets/**)"]}))

    assert settings_spelling == dialog_spelling
    assert settings_spelling != entries(build({}))
    assert any(access == "deny" for _path, access in dialog_spelling)

    both = entries(
        build({"deny": ["read_file(a/**)"], "content_deny_rules": ["read_file(b/**)"]})
    )
    denied = {path for path, access in both if access == "deny"}
    assert any(path.replace("\\", "/").endswith("a/**") for path in denied)
    assert any(path.replace("\\", "/").endswith("b/**") for path in denied)
