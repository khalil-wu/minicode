"""Real local host creation, durable URI ownership and turn permission projection."""
from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime
import errno
from pathlib import Path
from types import SimpleNamespace

import pytest
import pytest_asyncio

from backend.agent.conversation_query_guard import ConversationQueryGuardRegistry
from backend.agent.environment_runtime import (
    prepare_run_environments, resolve_environment_config, thread_environment_defaults,
)
from backend.agent.environment_selection import (
    EnvironmentConfig, EnvironmentConfigState, ThreadEnvironments,
    TurnEnvironmentRequest, TurnEnvironmentSelection,
)
from backend.agent.run_context import RunContext
from backend.agent.visualization_roots import (
    is_optional_visualization_directory_error,
    local_visualization_directory_uri,
)
from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
from backend.conversations.models import ConversationSummary
from backend.conversations.repository import ConversationLifecycleBusyError, ConversationRepository
from backend.environments.errors import ExecutorRpcError
from backend.environments.manager import EnvironmentManager, LocalEnvironment
from backend.permissions.context import PermissionContext
from backend.sandbox.policy import (
    FileSystemAccessMode, FileSystemPath, FileSystemSandboxEntry,
    FileSystemSandboxPolicy, FileSystemSpecialPath, NetworkSandboxPolicy,
    PermissionProfile,
)
from backend.workspace.executor_local import LocalExecutionEnvironmentBackend
from backend.workspace.executor_paths import ExecutorPath


@pytest_asyncio.fixture
async def local_turn(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    repository = ConversationRepository(tmp_path / "data")
    record = repository.create_conversation(title="Local visualization", workspace_root=str(workspace),
        transcript=[{"role": "user", "content": "Render the actual result"}],
        context_snapshot={"owned": "original"})
    backend = LocalExecutionEnvironmentBackend()
    manager = EnvironmentManager(tmp_path / "executor-config", local_backend=backend, environ={})
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "config.toml")), {"sandbox_workspace_write": {"exclude_tmpdir_env_var": True, "exclude_slash_tmp": True}}),))
    permission = PermissionContext(mode="confirm", sandbox_mode="workspace-write",
        conversation_id=record.id, workspace_root=workspace)
    run = RunContext(environment_manager=manager, conversation_repository=repository,
        session_source="desktop", cancel_event=asyncio.Event())
    guards = ConversationQueryGuardRegistry()
    claim = guards.try_start(record.id, owner_id="fixture-turn", owner=run)
    assert claim is not None
    state_root = tmp_path / "state"
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", state_root)
    monkeypatch.setattr("backend.agent.visualization_roots.conversation_query_guards", lambda: guards)
    fixture = SimpleNamespace(workspace=workspace, repository=repository, record=record,
        backend=backend, manager=manager, stack=stack, permission=permission, run=run,
        guards=guards, claim=claim, state_root=state_root, extra_owners=[], extra_snapshots=[])
    try:
        yield fixture
    finally:
        guards.end(claim)
        await run.close_environment_snapshots()
        for snapshot in fixture.extra_snapshots:
            await snapshot.aclose()
        for owner in fixture.extra_owners:
            await owner.aclose()
        if run.thread_environments is not None:
            await run.thread_environments.aclose()
        await manager.close()


async def prepare(fixture):
    return await prepare_run_environments(fixture.run, agent_session=None,
        permission_context=fixture.permission, config_stack=fixture.stack,
        workspace_root=fixture.workspace, conversation_id=fixture.record.id)


def writable(attachment, uri):
    return attachment.permission_scope.resolve_access(uri) is FileSystemAccessMode.WRITE


@pytest.mark.parametrize(("created_at", "utc_date"), [
    ("2026-11-16T00:01:00+14:00", "2026/11/15"),
    ("2026-11-15T23:59:00-12:00", "2026/11/16"),
    ("2026-01-01T00:01:00+14:00", "2025/12/31"),
])
def test_canonical_uri_uses_actual_created_at_in_utc(tmp_path, created_at, utc_date):
    record = ConversationSummary(id="owned-thread", title="Owned", created_at=created_at,
        updated_at=datetime.now(UTC).isoformat())
    assert local_visualization_directory_uri(record, tmp_path) == (
        tmp_path.joinpath("visualizations", *utc_date.split("/"), "owned-thread").as_uri())


@pytest.mark.parametrize("error", [
    PermissionError(errno.EACCES, "denied"), OSError(errno.EROFS, "read-only"),
    ExecutorRpcError(-32000, "create directory: ENOSPC: disk full"),
    ExecutorRpcError(-32000, "unavailable (os error 206)"),
])
def test_optional_directory_errors_keep_exact_native_forms(error):
    assert is_optional_visualization_directory_error(error)


@pytest.mark.parametrize("error", [
    ExecutorRpcError(13, "executor transport disconnected"), RuntimeError("EACCESsuffix"),
    RuntimeError("prefix EACCESsuffix"), OSError(errno.EBUSY, "busy"),
    asyncio.CancelledError("EACCES"), KeyboardInterrupt("EACCES"),
])
def test_unknown_transport_and_cancellation_errors_are_not_optional(error):
    assert not is_optional_visualization_directory_error(error)


@pytest.mark.asyncio
async def test_real_host_creation_commits_one_uri_and_projects_actual_tool_scope(local_turn, monkeypatch):
    fixture = local_turn
    before = fixture.repository.get_conversation(fixture.record.id)
    calls = []
    create = fixture.backend.filesystem.create_directory
    async def observe(path, **options):
        calls.append((path, options))
        await create(path, **options)
    monkeypatch.setattr(fixture.backend.filesystem, "create_directory", observe)
    snapshot = await prepare(fixture)
    saved = fixture.repository.get_conversation_summary(fixture.record.id)
    uri = saved.visualization_directory_uri
    assert Path(ExecutorPath.parse(uri).native).is_dir()
    assert calls == [(uri, {"sandbox": None, "recursive": True, "follow_symlinks": True})]
    local = snapshot.local()
    assert local.environment.filesystem is fixture.backend.filesystem
    assert snapshot.runtime_workspace_roots == local.selection.runtime_workspace_roots == (uri,)
    assert uri in local.permission_scope.sandbox_context()["workspaceRoots"]
    assert writable(local, uri)
    after = fixture.repository.get_conversation(fixture.record.id)
    assert after.updated_at == before.updated_at
    assert after.transcript == before.transcript and after.context_snapshot == before.context_snapshot
    assert after.read_state == before.read_state
    reopened = ConversationRepository(fixture.repository.storage_root)
    assert reopened.get_conversation_summary(fixture.record.id).visualization_directory_uri == uri
    monkeypatch.setattr("backend.config_helpers.STATE_ROOT", fixture.state_root / "new-location")
    await prepare(fixture)
    assert calls[-1][0] == uri
    assert not (fixture.state_root / "new-location").exists()


@pytest.mark.asyncio
async def test_initial_snapshot_waits_for_host_creation_and_lifecycle_fences_deletion(local_turn, monkeypatch):
    fixture = local_turn
    entered, release = asyncio.Event(), asyncio.Event()
    create = fixture.backend.filesystem.create_directory
    async def held_create(path, **options):
        entered.set()
        await release.wait()
        await create(path, **options)
    monkeypatch.setattr(fixture.backend.filesystem, "create_directory", held_create)
    task = asyncio.create_task(prepare(fixture))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        assert fixture.run.initial_turn_environments is None
        assert fixture.repository.get_conversation_summary(fixture.record.id).visualization_directory_uri == ""
        with pytest.raises(ConversationLifecycleBusyError):
            fixture.repository.delete_conversation(fixture.record.id)
    finally:
        release.set()
        snapshot = await task
    assert snapshot is fixture.run.initial_turn_environments
    assert snapshot.runtime_workspace_roots


@pytest.mark.parametrize("mode", ["read-only", "external-sandbox"])
@pytest.mark.asyncio
async def test_read_only_and_external_do_not_materialize_or_expand_scope(local_turn, mode):
    fixture = local_turn
    fixture.permission = replace(fixture.permission, sandbox_mode=mode)
    snapshot = await prepare(fixture)
    assert not fixture.state_root.exists()
    assert snapshot.runtime_workspace_roots == ()
    assert snapshot.local().config.sandbox_mode == mode
    assert snapshot.local().permission_scope.workspace_root_uris == (fixture.workspace.as_uri(),)
    assert fixture.repository.get_conversation_summary(fixture.record.id).visualization_directory_uri == ""


@pytest.mark.asyncio
async def test_full_access_keeps_profile_and_uses_real_host_creation(local_turn):
    fixture = local_turn
    fixture.permission = replace(fixture.permission, mode="bypass", sandbox_mode="danger-full-access", approval_policy="never")
    snapshot = await prepare(fixture)
    uri = snapshot.runtime_workspace_roots[0]
    assert snapshot.local().config.permission_profile == PermissionProfile.disabled()
    assert uri in snapshot.local().permission_scope.workspace_root_uris
    assert Path(ExecutorPath.parse(uri).native).is_dir()


@pytest.mark.asyncio
async def test_optional_failure_after_success_removes_real_write_grant_and_retains_uri(local_turn, monkeypatch, caplog):
    fixture = local_turn
    before = await prepare(fixture)
    uri = before.runtime_workspace_roots[0]
    async def unavailable(*args, **kwargs):
        raise OSError(errno.ENOSPC, "actual optional directory failure")
    monkeypatch.setattr(fixture.backend.filesystem, "create_directory", unavailable)
    after = await prepare(fixture)
    assert before.local().environment is after.local().environment
    assert after.runtime_workspace_roots == () and after.unavailable_runtime_workspace_roots == (uri,)
    assert uri not in after.local().permission_scope.workspace_root_uris
    assert not writable(after.local(), uri)
    assert writable(after.local(), fixture.workspace.as_uri())
    assert fixture.repository.get_conversation_summary(fixture.record.id).visualization_directory_uri == uri
    assert "Optional turn directory unavailable" in caplog.text


@pytest.mark.asyncio
async def test_first_optional_failure_does_not_commit_uri(local_turn, monkeypatch):
    fixture = local_turn
    async def unavailable(*args, **kwargs):
        raise PermissionError(errno.EACCES, "host directory denied")
    monkeypatch.setattr(fixture.backend.filesystem, "create_directory", unavailable)
    snapshot = await prepare(fixture)
    assert snapshot.runtime_workspace_roots == () and len(snapshot.unavailable_runtime_workspace_roots) == 1
    assert fixture.repository.get_conversation_summary(fixture.record.id).visualization_directory_uri == ""
    assert not fixture.state_root.exists()


@pytest.mark.asyncio
async def test_unknown_host_error_propagates_and_never_publishes_initial_snapshot(local_turn, monkeypatch):
    fixture = local_turn
    failure = ExecutorRpcError(-32000, "actual executor protocol failure")
    async def failed(*args, **kwargs):
        raise failure
    monkeypatch.setattr(fixture.backend.filesystem, "create_directory", failed)
    with pytest.raises(ExecutorRpcError) as caught:
        await prepare(fixture)
    assert caught.value is failure and fixture.run.initial_turn_environments is None
    assert fixture.repository.get_conversation_summary(fixture.record.id).visualization_directory_uri == ""


@pytest.mark.parametrize("during_create", [False, True])
@pytest.mark.asyncio
async def test_cancelled_turn_cannot_commit_or_publish_directory(local_turn, monkeypatch, during_create):
    fixture = local_turn
    if during_create:
        async def cancelled(*args, **kwargs):
            fixture.guards.end(fixture.claim)
            raise asyncio.CancelledError()
        monkeypatch.setattr(fixture.backend.filesystem, "create_directory", cancelled)
    else:
        fixture.run.cancel_event.set()
    with pytest.raises(asyncio.CancelledError):
        await prepare(fixture)
    assert fixture.run.initial_turn_environments is None
    assert fixture.repository.get_conversation_summary(fixture.record.id).visualization_directory_uri == ""


@pytest.mark.parametrize("origin", ["Thread", "Ready", "Pending"])
@pytest.mark.asyncio
async def test_ready_thread_pending_inherit_and_retarget_keep_original_scope_sources(local_turn, origin):
    fixture = local_turn
    cwd = fixture.workspace.as_uri()
    uri = (fixture.state_root / "visualizations" / "owned-root").as_uri()
    preserved_read = FileSystemSandboxEntry(FileSystemPath("path", uri), FileSystemAccessMode.READ)
    denied = FileSystemSandboxEntry(FileSystemPath("path", (fixture.workspace / "secret").as_uri()), FileSystemAccessMode.DENY)
    profile = PermissionProfile.managed(FileSystemSandboxPolicy.restricted([
        FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
        FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.PROJECT_ROOTS), FileSystemAccessMode.WRITE),
        preserved_read, denied,
    ], glob_scan_max_depth=7), network=NetworkSandboxPolicy.RESTRICTED)
    ready = EnvironmentConfig(profile, (cwd,), sandbox_mode="workspace-write")
    defaults = thread_environment_defaults(fixture.permission, fixture.stack)
    owner = ThreadEnvironments(fixture.manager, defaults, resolve_config=resolve_environment_config)
    fixture.extra_owners.append(owner)
    state = {"Thread": EnvironmentConfigState.from_thread(), "Ready": EnvironmentConfigState.ready(ready),
        "Pending": EnvironmentConfigState.pending()}[origin]
    selection = TurnEnvironmentSelection.from_request(TurnEnvironmentRequest("local", cwd, (cwd,), state))
    await owner.update_selections((selection,))
    if origin == "Pending":
        await owner.environment_ready(selection, ready)
    await owner.set_runtime_workspace_roots((uri,), ())
    snapshot = await owner.snapshot()
    fixture.extra_snapshots.append(snapshot)
    attachment = snapshot.local()
    assert writable(attachment, uri)
    if origin != "Thread":
        assert attachment.input_selection().config.value.permission_profile == profile
    inherited = ThreadEnvironments(fixture.manager, defaults, resolve_config=resolve_environment_config, inherited=snapshot)
    retargeted = ThreadEnvironments.retarget(fixture.manager, defaults, resolve_config=resolve_environment_config,
        attachment=attachment, cwd=cwd, workspace_roots=(cwd,))
    fixture.extra_owners.extend((inherited, retargeted))
    for target in (owner, inherited, retargeted):
        await target.set_runtime_workspace_roots((), (uri,))
        captured = await target.snapshot()
        fixture.extra_snapshots.append(captured)
        current = captured.local()
        assert current.environment is attachment.environment
        assert not writable(current, uri) and uri not in current.permission_scope.workspace_root_uris
        if origin != "Thread":
            assert preserved_read in current.config.permission_profile.file_system.entries
            assert denied in current.config.permission_profile.file_system.entries
            assert current.config.permission_profile.file_system.glob_scan_max_depth == 7
            assert current.config.permission_profile.network is NetworkSandboxPolicy.RESTRICTED


@pytest.mark.asyncio
async def test_same_attachment_root_update_keeps_original_registered_local_filesystem(local_turn):
    fixture = local_turn
    snapshot = await prepare(fixture)
    original = snapshot.local().environment
    replacement_backend = LocalExecutionEnvironmentBackend()
    replacement = LocalEnvironment(replacement_backend)
    fixture.manager.environments["local"] = replacement
    try:
        uri = (fixture.state_root / "new-root").as_uri()
        await fixture.run.thread_environments.set_runtime_workspace_roots((uri,), ())
        updated = await fixture.run.capture_turn_environments()
        assert updated.local().environment is original
        assert updated.local().environment.filesystem is fixture.backend.filesystem
        assert replacement.borrowers == 0
    finally:
        fixture.manager.environments["local"] = original
        await replacement.close()


@pytest.mark.asyncio
async def test_unavailable_root_removes_only_its_exact_write_entry(local_turn):
    fixture = local_turn
    cwd = fixture.workspace.as_uri()
    uri = (fixture.state_root / "owned-root").as_uri()
    sibling = (fixture.state_root / "owned-root-sibling").as_uri()
    read = FileSystemSandboxEntry(FileSystemPath("path", uri), FileSystemAccessMode.READ)
    deny = FileSystemSandboxEntry(FileSystemPath("path", uri + "/blocked"), FileSystemAccessMode.DENY)
    sibling_write = FileSystemSandboxEntry(FileSystemPath("path", sibling), FileSystemAccessMode.WRITE)
    profile = PermissionProfile.managed(FileSystemSandboxPolicy.restricted([
        FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
        FileSystemSandboxEntry(FileSystemPath("path", uri), FileSystemAccessMode.WRITE),
        read, deny, sibling_write,
    ], glob_scan_max_depth=9), network=NetworkSandboxPolicy.RESTRICTED)
    config = EnvironmentConfig(profile, (cwd,), sandbox_mode="workspace-write")
    defaults = thread_environment_defaults(fixture.permission, fixture.stack)
    owner = ThreadEnvironments(fixture.manager, defaults, resolve_config=resolve_environment_config)
    fixture.extra_owners.append(owner)
    selection = TurnEnvironmentSelection.from_request(TurnEnvironmentRequest("local", cwd, (cwd,),
        EnvironmentConfigState.ready(config)))
    await owner.update_selections((selection,))
    await owner.set_runtime_workspace_roots((), (uri,))
    snapshot = await owner.snapshot()
    fixture.extra_snapshots.append(snapshot)
    local = snapshot.local()
    assert not writable(local, uri) and writable(local, sibling)
    assert local.permission_scope.resolve_access(uri + "/blocked") is FileSystemAccessMode.DENY
    assert local.config.permission_profile.file_system.entries == (profile.file_system.entries[0], read, deny, sibling_write)
    assert local.config.permission_profile.file_system.glob_scan_max_depth == 9
    assert local.config.permission_profile.network is NetworkSandboxPolicy.RESTRICTED


@pytest.mark.asyncio
async def test_clone_gets_own_unpublished_directory_identity(local_turn):
    fixture = local_turn
    snapshot = await prepare(fixture)
    parent_uri = snapshot.runtime_workspace_roots[0]
    child = fixture.repository.clone_conversation(fixture.record.id)
    assert child.visualization_directory_uri == ""
    assert child.parent_conversation_id == fixture.record.id
    assert fixture.repository.get_conversation_summary(fixture.record.id).visualization_directory_uri == parent_uri
    child_uri = local_visualization_directory_uri(child.to_summary(), fixture.state_root)
    assert child_uri != parent_uri and not Path(ExecutorPath.parse(child_uri).native).exists()
