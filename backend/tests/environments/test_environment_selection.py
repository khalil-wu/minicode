"""Thread authority and original leases through the real executor transport."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import sys

import pytest
import pytest_asyncio

from backend.agent.environment_selection import (
    EnvironmentConfig, EnvironmentConfigState, FailedTurnEnvironment,
    ThreadEnvironmentDefaults, ThreadEnvironments, TurnEnvironmentRequest,
    TurnEnvironmentSelection, default_thread_environment_requests,
)
from backend.environments.manager import EnvironmentManager
from backend.permissions.context import PermissionContext
from backend.sandbox.policy import FileSystemSandboxPolicy, PermissionProfile
from backend.tests.environments.test_environments import PEER, configure


async def capture_config(selection, config, environment, peer_info):
    assert environment.client.connection.connected and environment.client.session_id == "owned-stdio-session"
    return config


class Case:
    def __init__(self, manager, cwd):
        self.manager, self.cwd = manager, cwd
        self.owners, self.snapshots = [], []
        self.defaults = ThreadEnvironmentDefaults(
            EnvironmentConfig(PermissionProfile.disabled(), (cwd,), sandbox_mode="danger-full-access"), "disabled")

    def owner(self, *, defaults=None, inherited=None, resolver=capture_config):
        owner = ThreadEnvironments(self.manager, defaults or self.defaults,
            resolve_config=resolver, inherited=inherited)
        self.owners.append(owner)
        return owner

    def selection(self, name="test", *, config=None, cwd=None):
        path = cwd or self.cwd
        return TurnEnvironmentSelection.from_request(TurnEnvironmentRequest(name, path, (path,),
            config or EnvironmentConfigState.from_thread()))

    async def snapshot(self, owner):
        snapshot = await owner.snapshot()
        self.snapshots.append(snapshot)
        return snapshot


@pytest_asyncio.fixture
async def environment_case(tmp_path):
    entries = [{"id": name, "program": sys.executable, "args": [str(PEER)],
        "cwd": str(tmp_path), "skills": {"required": [f"{name}-required"]}}
        for name in ("test", "other")]
    configure(tmp_path, entries, default="other")
    case = Case(EnvironmentManager(tmp_path), tmp_path.as_uri())
    try:
        yield case
    finally:
        for owner in case.owners:
            await owner.aclose()
        for snapshot in case.snapshots:
            await snapshot.aclose()
        await case.manager.close()


@pytest.mark.asyncio
async def test_default_order_captures_all_actual_executors_without_host_metadata(environment_case):
    case = environment_case
    requests = default_thread_environment_requests(case.manager, case.cwd, (case.cwd,))
    assert [item.environment_id for item in requests] == ["other", "test"]
    owner = case.owner()
    await owner.update_selections(TurnEnvironmentSelection.from_request(item) for item in requests)
    snapshot = await case.snapshot(owner)
    assert [item.selection.environment_id for item in snapshot.turn_environments()] == ["other", "test"]
    assert [item.config.kind for item in snapshot.all_selections()] == ["FromThread", "FromThread"]
    assert [item.skill_names for item in snapshot.required_skills()] == [("other-required",), ("test-required",)]
    ready = snapshot.primary()
    assert ready.peer_info["providerId"] == "owned-stdio-test-peer"
    assert ready.permission_scope.platform_os is None and ready.permission_scope.user_home_uri is None
    assert ready.permission_scope.sandbox_context()["permissions"] == {"type": "disabled"}


@pytest.mark.asyncio
async def test_pending_primary_roots_and_failed_requirements_do_not_authorize_full_access(environment_case):
    case = environment_case
    pending_cwd = case.cwd + "/pending"
    owner = case.owner()
    await owner.update_selections((case.selection(config=EnvironmentConfigState.pending(), cwd=pending_cwd),
        case.selection("other")))
    captured = await case.snapshot(owner)
    assert captured.primary().selection.environment_id == "other"
    assert captured.primary_workspace_root_uris() == (pending_cwd,)
    assert not captured.has_full_access("never", PermissionProfile.disabled())
    assert len(captured.starting()) == 1
    await owner.environment_failed(case.selection(cwd=pending_cwd), "Owner rejected this attachment")
    failed = await case.snapshot(owner)
    assert isinstance(failed.environments[0], FailedTurnEnvironment)
    assert failed.environments[0].error == "Owner rejected this attachment"
    assert len(failed.required_skills()) == 2 and len(failed.inheritable_selections()) == 1
    assert not failed.has_full_access("never", PermissionProfile.disabled())


@pytest.mark.asyncio
async def test_same_id_replacement_and_child_keep_the_original_object_until_last_lease(environment_case):
    case = environment_case
    owner = case.owner()
    await owner.update_selections((case.selection(),))
    captured = await case.snapshot(owner)
    original = captured.primary().environment
    replacement = case.manager.upsert({"id": "test", "program": "unavailable-replacement-program"})
    child = case.owner(inherited=captured)
    child_snapshot = await case.snapshot(child)
    assert child_snapshot.primary().environment is original
    assert replacement is not original and not original.closed
    await owner.aclose()
    await captured.aclose()
    assert not original.closed
    await child.aclose()
    assert not original.closed
    await child_snapshot.aclose()
    assert original.closed
    assert original.client.connection.transport.child.returncode == 0
    assert replacement.client.connection is None


@pytest.mark.asyncio
async def test_child_reinfers_thread_config_but_keeps_owner_config(environment_case):
    case = environment_case
    owner_config = replace(case.defaults.common, allow_login_shell=False)
    owner = case.owner()
    await owner.update_selections((case.selection(), case.selection("other", config=EnvironmentConfigState.ready(owner_config))))
    parent = await case.snapshot(owner)
    child_profile = PermissionProfile.managed(FileSystemSandboxPolicy.restricted(()))
    child_defaults = replace(case.defaults, common=replace(case.defaults.common, permission_profile=child_profile))
    child = case.owner(defaults=child_defaults, inherited=parent)
    snapshot = await case.snapshot(child)
    assert snapshot.turn_environments()[0].config.permission_profile == child_profile
    assert snapshot.turn_environments()[0].config_origin == "Thread"
    assert snapshot.turn_environments()[1].config == owner_config
    assert snapshot.turn_environments()[1].config_origin == "Owner"
    assert not snapshot.has_full_access("never", PermissionProfile.disabled())


@pytest.mark.asyncio
@pytest.mark.parametrize("owner_failure", [False, True])
async def test_child_follows_original_pending_result_through_its_receiving_owner(environment_case, owner_failure):
    case = environment_case
    owner = case.owner()
    selection = case.selection(config=EnvironmentConfigState.pending())
    await owner.update_selections((selection,))
    parent = await case.snapshot(owner)
    child = case.owner(inherited=parent)
    before = await case.snapshot(child)
    assert before.starting()[0].selection.config.kind == "Pending"
    if owner_failure:
        await owner.environment_failed(selection, "The original owner could not supply config")
    else:
        await owner.environment_ready(selection, case.defaults.common)
    async with asyncio.timeout(5):
        while child.selections()[0].config.kind == "Pending":
            await asyncio.sleep(0)
    after = await case.snapshot(child)
    if owner_failure:
        assert isinstance(after.environments[0], FailedTurnEnvironment)
        assert after.environments[0].error == "The original owner could not supply config"
    else:
        assert after.primary().environment is parent.starting()[0].environment
        assert after.primary().config_origin == "Owner"
        assert after.primary().config == case.defaults.common
    await asyncio.gather(*(item.resolution for item in before.starting()), return_exceptions=True)
    refreshed = before.refresh_readiness()
    assert isinstance(refreshed.environments[0], FailedTurnEnvironment) == owner_failure


@pytest.mark.asyncio
async def test_old_snapshot_only_advances_its_startup_and_does_not_adopt_new_selection(environment_case):
    case = environment_case
    entered, release = asyncio.Event(), asyncio.Event()

    async def waiting_config(selection, config, environment, peer_info):
        entered.set()
        await release.wait()
        return config

    owner = case.owner(resolver=waiting_config)
    await owner.update_selections((case.selection(),))
    old = owner.snapshot_now()
    case.snapshots.append(old)
    await entered.wait()
    owner.resolve_config = capture_config
    await owner.update_selections((case.selection("other"),))
    current = await case.snapshot(owner)
    release.set()
    await old.starting()[0].wait_until_ready()
    refreshed = old.refresh_readiness()
    assert refreshed.primary().selection.environment_id == "test"
    assert current.primary().selection.environment_id == "other"
    assert refreshed.primary().environment is not current.primary().environment


@pytest.mark.asyncio
async def test_configuration_updates_do_not_widen_owner_authority_or_accept_stale_workspace(environment_case):
    case = environment_case
    owner = case.owner()
    selected = case.selection(config=EnvironmentConfigState.ready(case.defaults.common))
    await owner.update_selections((selected,))
    with pytest.raises(ValueError, match="owner-provided"):
        await owner.update_selections((case.selection(),))
    with pytest.raises(ValueError, match="requested workspace"):
        await owner.environment_ready(case.selection(cwd=case.cwd + "/other-workspace"), case.defaults.common)
    roots = ({"id": "wrong-root", "location": {"type": "environment", "environmentId": "other", "path": case.cwd}},)
    with pytest.raises(ValueError, match="belong to environment"):
        await owner.environment_ready(selected, replace(case.defaults.common, selected_capability_roots=roots))
    assert owner.selections() == (selected,)


@pytest.mark.asyncio
async def test_failed_connection_retains_selection_and_required_skill_with_no_local_fallback(environment_case):
    case = environment_case
    case.manager.upsert({"id": "test", "program": "unavailable-original-executor", "skills": {"required": ["must-remain-required"]}})
    owner = case.owner()
    await owner.update_selections((case.selection(),))
    snapshot = await case.snapshot(owner)
    assert snapshot.primary() is None and snapshot.local() is None
    assert snapshot.all_selections()[0].config.kind == "FromThread"
    assert snapshot.required_skills()[0].skill_names == ("must-remain-required",)
    assert snapshot.environments[0].error == str(case.manager.get_environment("test").client.failure)
    assert not snapshot.has_full_access("never", PermissionProfile.disabled())


@pytest.mark.asyncio
async def test_owner_roots_and_thread_profile_are_frozen_at_the_actual_step(environment_case):
    case = environment_case
    roots = ({"id": "selected-root", "location": {"type": "environment", "environmentId": "other", "path": case.cwd}},)
    owner_config = replace(case.defaults.common, selected_capability_roots=roots)
    owner = case.owner()
    await owner.update_selections((case.selection(), case.selection("other", config=EnvironmentConfigState.ready(owner_config))))
    before = await case.snapshot(owner)
    narrow = PermissionProfile.managed(FileSystemSandboxPolicy.restricted(()))
    await owner.set_active_thread_defaults(replace(case.defaults, common=replace(case.defaults.common, permission_profile=narrow)))
    after = await case.snapshot(owner)
    assert before.turn_environments()[1].config.selected_capability_roots == roots
    assert after.turn_environments()[1].config.selected_capability_roots == roots
    assert after.primary().config.selected_capability_roots == ()
    assert before.primary().environment.selected_capability_roots() == ()
    assert before.primary().permission_scope.permission_profile.enforcement.value == "disabled"
    assert after.primary().permission_scope.permission_profile == narrow
    permission = PermissionContext(environment_scope=before.primary().permission_scope)
    assert permission.environment_scope.environment_id == "test"


@pytest.mark.asyncio
async def test_new_pending_cycle_does_not_reuse_the_first_owner_configuration(environment_case):
    case = environment_case
    owner = case.owner()
    selected = case.selection(config=EnvironmentConfigState.pending())
    await owner.update_selections((selected,))
    await owner.environment_ready(selected, case.defaults.common)
    first = await case.snapshot(owner)
    await owner.update_selections((selected,))
    pending = await case.snapshot(owner)
    assert pending.primary() is None and len(pending.starting()) == 1
    child = case.owner(inherited=pending)
    child_before = await case.snapshot(child)
    assert child_before.primary() is None
    narrowed = replace(case.defaults.common, allow_login_shell=False)
    await owner.environment_ready(selected, narrowed)
    async with asyncio.timeout(5):
        while child.selections()[0].config.kind == "Pending":
            await asyncio.sleep(0)
    child_after = await case.snapshot(child)
    assert child_after.primary().config == narrowed
    assert first.primary().config.allow_login_shell


@pytest.mark.asyncio
async def test_failed_snapshot_keeps_evidence_without_retaining_a_retired_executor(environment_case):
    case = environment_case
    original = case.manager.upsert({"id": "test", "program": "unavailable-failed-binding"})
    owner = case.owner()
    await owner.update_selections((case.selection(),))
    failed = await case.snapshot(owner)
    assert isinstance(failed.environments[0], FailedTurnEnvironment)
    case.manager.upsert({"id": "test", "program": sys.executable, "args": [str(PEER)]})
    await owner.update_selections((case.selection(),))
    ready = await case.snapshot(owner)
    assert ready.primary().environment is not original
    assert original.closed
    assert failed.all_selections()[0].config.kind == "FromThread"


@pytest.mark.asyncio
async def test_snapshot_clone_is_an_independent_lease_while_readiness_view_is_same_capture(environment_case):
    case = environment_case
    owner = case.owner()
    await owner.update_selections((case.selection(),))
    snapshot = await case.snapshot(owner)
    original = snapshot.primary().environment
    cloned = snapshot.clone()
    case.snapshots.append(cloned)
    view = snapshot.refresh_readiness()
    assert original.borrowers == 3  # thread + original capture + cloned capture
    case.manager.upsert({"id": "test", "program": "unused-replacement"})
    await owner.aclose()
    await view.aclose()
    assert not original.closed and cloned.primary().environment is original
    await snapshot.aclose()
    assert original.borrowers == 1
    await cloned.aclose()
    assert original.closed


@pytest.mark.asyncio
async def test_target_config_read_error_is_a_failed_attachment_with_its_real_evidence(environment_case):
    case = environment_case

    async def read_target_config(selection, config, environment, peer_info):
        await environment.filesystem.read_file(selection.cwd + "/missing-target-config",
            sandbox={"permissions": {"type": "disabled"}, "cwd": selection.cwd,
                "workspaceRoots": list(config.workspace_roots), "windowsSandboxLevel": "disabled",
                "useLegacyLandlock": False})
        return config

    owner = case.owner(resolver=read_target_config)
    await owner.update_selections((case.selection(),))
    snapshot = await case.snapshot(owner)
    assert isinstance(snapshot.environments[0], FailedTurnEnvironment)
    assert "missing-target-config" in snapshot.environments[0].error
    assert snapshot.required_skills()[0].skill_names == ("test-required",)
    assert not snapshot.has_full_access("never", PermissionProfile.disabled())


@pytest.mark.asyncio
async def test_configured_none_has_no_implicit_local_attachment(tmp_path):
    configure(tmp_path, [{"id": "test", "program": "unstarted-executor"}], default="none")
    async with EnvironmentManager(tmp_path) as manager:
        cwd = tmp_path.as_uri()
        defaults = ThreadEnvironmentDefaults(EnvironmentConfig(PermissionProfile.disabled(), (cwd,), sandbox_mode="danger-full-access"), "disabled")
        async with ThreadEnvironments(manager, defaults, resolve_config=capture_config) as owner:
            requests = default_thread_environment_requests(manager, cwd, (cwd,))
            assert requests == ()
            await owner.update_selections(())
            async with await owner.snapshot() as snapshot:
                assert snapshot.environments == () and snapshot.local() is None
                assert snapshot.has_full_access("never", PermissionProfile.disabled())
                assert not snapshot.has_full_access("on-request", PermissionProfile.disabled())
                assert manager.get_environment("test").client.connection is None


@pytest.mark.asyncio
@pytest.mark.parametrize("rules", [{}, {"prefix_rules": []},
    {"prefix_rules": [{"pattern": [{"token": "git"}], "decision": "allow"}]}])
async def test_owner_ready_exec_rules_are_rejected_by_the_actual_source_requirements_parser(environment_case, rules):
    from backend.permissions.native_execpolicy import NativeExecPolicyError, NativeExecPolicyProcessError

    case = environment_case
    owner = case.owner()
    configured = replace(case.defaults.common, exec_policy=rules)
    with pytest.raises((NativeExecPolicyError, NativeExecPolicyProcessError)):
        await owner.update_selections((case.selection(config=EnvironmentConfigState.ready(configured)),))
    assert owner.selections() == ()
    assert case.manager.get_environment("test").client.connection is None


@pytest.mark.asyncio
async def test_owner_ready_retains_exact_requirements_shape_and_thread_draft_has_none(environment_case):
    from backend.agent.environment_runtime import thread_environment_defaults
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack

    case = environment_case
    owner = case.owner()
    rules = {"prefix_rules": [{"pattern": [{"token": "git"}], "decision": "forbidden"}]}
    configured = replace(case.defaults.common, exec_policy=rules)
    await owner.update_selections((case.selection(config=EnvironmentConfigState.ready(configured)),))
    snapshot = await case.snapshot(owner)
    assert snapshot.primary().config.exec_policy == rules
    stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file="owned-config.json"),
        {"exec_policy": {"prefix_rules": [{"decision": "allow"}]}}),))
    assert thread_environment_defaults(PermissionContext(), stack).common.exec_policy is None


@pytest.mark.asyncio
async def test_turn_iteration_runtime_refreshes_same_turn_when_pending_environment_becomes_ready_and_reuses_unchanged(
    tmp_path, monkeypatch,
):
    from types import SimpleNamespace
    from backend.agent.context import ContextBuilder
    from backend.agent.run_context import RunContext
    from backend.agent.state import AgentState
    from backend.agent.turn_iteration_runtime import TurnIterationRuntime
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.feature_flags import FeatureFlags
    from backend.permissions.checker import PermissionChecker
    from backend.config import PermissionSettings
    from backend.permissions.context import ToolExecutionContext
    from backend.tools.registry import ToolRegistry
    from backend.tools.toolsets import ToolsetPolicy
    import backend.agent.environment_runtime as env_runtime

    dir_a, dir_b, cfg_dir = tmp_path / "dir_a", tmp_path / "dir_b", tmp_path / "mgr"
    cfg_dir.mkdir()
    for folder, marker in ((dir_a, "ENV_A_READY_AGENTS"), (dir_b, "ENV_B_BECAME_READY_AGENTS")):
        folder.mkdir()
        (folder / ".git").mkdir()
        (folder / "AGENTS.md").write_text(marker, encoding="utf-8")

    peer_meta = tmp_path / "peer_with_meta.py"
    peer_meta.write_text(
        PEER.read_text(encoding="utf-8").replace(
            '    if method == "fs/readFile":\n',
            '    if method == "fs/getMetadata":\n'
            '        target = path(params["path"])\n'
            '        if not target.exists():\n'
            '            raise FileNotFoundError(str(target))\n'
            '        return {"isFile": target.is_file(), "isDirectory": target.is_dir(), "isSymlink": target.is_symlink()}\n'
            '    if method == "fs/readFile":\n',
        ).replace(
            '    except Exception as error:\n'
            '        send({"id": message.get("id"), "error": {"code": -32000, "message": str(error)}})',
            '    except FileNotFoundError as error:\n'
            '        send({"id": message.get("id"), "error": {"code": -32004, "message": str(error)}})\n'
            '    except Exception as error:\n'
            '        send({"id": message.get("id"), "error": {"code": -32000, "message": str(error)}})',
        ),
        encoding="utf-8",
    )
    configure(cfg_dir, [
        {"id": "other", "program": sys.executable, "args": [str(peer_meta)], "cwd": str(dir_a)},
        {"id": "test", "program": sys.executable, "args": [str(peer_meta)], "cwd": str(dir_b)},
    ], default="other")
    defaults = ThreadEnvironmentDefaults(
        EnvironmentConfig(PermissionProfile.disabled(), (dir_a.as_uri(),), sandbox_mode="danger-full-access"),
        "disabled",
    )

    async with EnvironmentManager(cfg_dir) as manager:
        async with ThreadEnvironments(manager, defaults, resolve_config=env_runtime.resolve_environment_config) as owner:
            sel_a = TurnEnvironmentSelection.from_request(
                TurnEnvironmentRequest("other", dir_a.as_uri(), (dir_a.as_uri(),), EnvironmentConfigState.from_thread())
            )
            sel_b = TurnEnvironmentSelection.from_request(
                TurnEnvironmentRequest("test", dir_b.as_uri(), (dir_b.as_uri(),), EnvironmentConfigState.pending())
            )
            await owner.update_selections((sel_a, sel_b))

            llm = SimpleNamespace(
                _settings=SimpleNamespace(
                    supports_search_tool=False,
                    model="test-model",
                    provider="custom",
                    context_window=100_000,
                ),
                supports_hosted_web_search=lambda: False,
                hosted_web_search_supports_cached=lambda: False,
                supports_session_prewarm=False,
            )
            run_context = RunContext()
            run_context.environment_manager = manager
            run_context.thread_environments = owner
            run_context.session_source = "other"
            run_context.exec_policy_owner = SimpleNamespace(sources=())
            stack = ConfigLayerStack((ConfigLayer(ConfigLayerSource("user", file=str(tmp_path / "cfg.json")), {}),))
            run_context.model_execution = SimpleNamespace(
                llm=llm,
                model_info=None,
                model_runtime=None,
                provider="custom",
                model="test-model",
                thinking_level="",
                config=SimpleNamespace(
                    config_layer_stack=stack,
                    feature_flags=FeatureFlags({}),
                    mcp_optional_startup_grace_ms=50,
                    llm=SimpleNamespace(supports_search_tool=False, api_key="test"),
                    token_budget=SimpleNamespace(total=100_000, reserved_response_tokens=1_000),
                ),
            )

            real_refresh = env_runtime.refresh_run_environment_capabilities
            refresh_calls: list[list[str]] = []

            async def spied_refresh(*args, **kwargs):
                prepared = await real_refresh(*args, **kwargs)
                refresh_calls.append([env.selection.environment_id for env in run_context.turn_environments.turn_environments()])
                return prepared

            monkeypatch.setattr(env_runtime, "refresh_run_environment_capabilities", spied_refresh)
            monkeypatch.setattr("backend.network.runtime.prepare_environment_network_step", lambda **_kwargs: asyncio.sleep(0, result=SimpleNamespace()))
            monkeypatch.setattr("backend.mcp.node_repl.register_node_companion", lambda *_a, **_kw: asyncio.sleep(0))
            monkeypatch.setattr("backend.mcp.cua_repl.register_cua_companion", lambda *_a, **_kw: asyncio.sleep(0))
            monkeypatch.setattr("backend.agent.shell_version.shell_version_for_environment", lambda *_a, **_kw: asyncio.sleep(0, result="zsh"))
            monkeypatch.setattr("backend.tools.plugin_install.bind_plugin_install_tools", lambda *_a, **_kw: asyncio.sleep(0))
            monkeypatch.setattr("backend.agent.turn_iteration_runtime.derive_turn_tool_schema_state", lambda **_kwargs: SimpleNamespace(
                tool_schemas=[], tool_names=[], runtime_guidance="", deferred_tools_prompt_block="", model_catalog=None))
            monkeypatch.setattr("backend.agent.turn_iteration_runtime.effective_toolset_policy", lambda **_kw: ToolsetPolicy())
            monkeypatch.setattr("backend.tools.environment_policy.policy_for_environment_snapshot", lambda p, *_a, **_kw: p)

            registry = ToolRegistry()
            tool_ctx = ToolExecutionContext(conversation_id="conv_env_1", turn_id="turn_same", permission=PermissionContext(), run_context=run_context)
            context = ContextBuilder(workspace_root=dir_a)
            context.bind_tool_context(tool_ctx)
            context.bind_llm(llm)
            context.auto_compaction_disabled = True
            state = AgentState(user_message="Continue", workspace_root=dir_a)
            turn_kernel = SimpleNamespace(
                refresh_live_permission_context=lambda: None,
                take_boundary_input=lambda **_kw: asyncio.sleep(0, result=SimpleNamespace(consumed_steer=None, has_new_input=False)),
                run_record=SimpleNamespace(agent_path="/root"),
            )
            runtime = TurnIterationRuntime(
                context=context,
                state=state,
                llm=llm,
                tool_registry=registry,
                permission_checker=PermissionChecker(PermissionSettings(), workspace_root=dir_a),
                tool_context=tool_ctx,
                turn_kernel=turn_kernel,
                metadata={"turn_id": "turn_same"},
                workspace_root=dir_a,
                mcp_catalog=lambda _reg: asyncio.sleep(0, result=(1, {})),
                active_toolset_policy_factory=lambda *, permission_context: ToolsetPolicy(),
                populate_prompt_context=lambda **_kw: None,
                run_record=turn_kernel.run_record,
            )

            try:
                # Step 1: initial turn preparation captures "other" Ready and "test" Pending/starting.
                await runtime.prepare(previous_tool_schema_state=None, initial_turn_pending=False, pending_turn_context=[])
                assert refresh_calls == [["other"]]
                await context._ensure_environment_project_instructions()
                assert "ENV_A_READY_AGENTS" in context._environment_project_doc_text
                assert "ENV_B_BECAME_READY_AGENTS" not in context._environment_project_doc_text

                # Step 2: no environment change -> reuses prepared capabilities without redundant refresh.
                await runtime.prepare(previous_tool_schema_state=None, initial_turn_pending=False, pending_turn_context=[])
                assert len(refresh_calls) == 1

                # B finishes starting mid-turn while remaining on the exact same turn_id ("turn_same").
                ready_b_cfg = replace(defaults.common, workspace_roots=(dir_b.as_uri(),))
                await owner.environment_ready(
                    TurnEnvironmentSelection.from_request(TurnEnvironmentRequest("test", dir_b.as_uri(), (dir_b.as_uri(),))),
                    ready_b_cfg,
                )

                # Step 3: same turn sees readiness change, refreshes snapshot & captures B's AGENTS.md!
                await runtime.prepare(previous_tool_schema_state=None, initial_turn_pending=False, pending_turn_context=[])
                assert refresh_calls == [["other"], ["other", "test"]]
                assert not run_context.turn_environments.starting()
                await context._ensure_environment_project_instructions()
                assert "ENV_A_READY_AGENTS" in context._environment_project_doc_text
                assert "ENV_B_BECAME_READY_AGENTS" in context._environment_project_doc_text

                # Step 4: after refresh settled, subsequent unchanged step reuses again.
                await runtime.prepare(previous_tool_schema_state=None, initial_turn_pending=False, pending_turn_context=[])
                assert len(refresh_calls) == 2
            finally:
                await run_context.close_environment_snapshots()
                if run_context.environment_retirement_tasks:
                    await asyncio.gather(*tuple(run_context.environment_retirement_tasks), return_exceptions=True)


@pytest.mark.asyncio
async def test_inherited_local_retargets_child_cwd_and_worktree_while_remote_keeps_executor_cwd(tmp_path):
    from backend.agent.environment_runtime import prepare_thread_environments
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

    parent_ws = tmp_path / "parent"
    child_subdir = parent_ws / "nested" / "child"
    outside_worktree = tmp_path / "worktree-isolated"
    parent_ws.mkdir(parents=True)
    child_subdir.mkdir(parents=True)
    outside_worktree.mkdir(parents=True)

    # LocalEnvironment manager (configured with no remote servers -> only "local" executor).
    local_manager = EnvironmentManager(tmp_path / "local-env-cfg", local_backend=LocalExecutionEnvironmentBackend(), environ={})
    defaults = ThreadEnvironmentDefaults(
        EnvironmentConfig(PermissionProfile.disabled(), (parent_ws.as_uri(),), sandbox_mode="danger-full-access"),
        "disabled",
    )
    try:
        parent_owner = await prepare_thread_environments(
            manager=local_manager,
            defaults=defaults,
            cwd_uri=parent_ws.as_uri(),
            workspace_root_uris=(parent_ws.as_uri(),),
        )
        parent_snapshot = await parent_owner.snapshot()
        try:
            assert parent_snapshot.primary().selection.cwd == parent_ws.as_uri()
            child_owner = await prepare_thread_environments(
                manager=local_manager,
                defaults=defaults,
                cwd_uri=child_subdir.as_uri(),
                workspace_root_uris=(child_subdir.as_uri(),),
                inherited=parent_snapshot,
            )
            child_snap = await child_owner.snapshot()
            try:
                assert child_snap.primary().selection.cwd == child_subdir.as_uri()
                # Inside parent workspace: retain parent workspace_roots authority boundary.
                assert child_snap.primary().selection.workspace_roots == (parent_ws.as_uri(),)
                assert parent_snapshot.primary().selection.cwd == parent_ws.as_uri()
            finally:
                await child_snap.aclose()
                await child_owner.aclose()

            wt_owner = await prepare_thread_environments(
                manager=local_manager,
                defaults=defaults,
                cwd_uri=outside_worktree.as_uri(),
                workspace_root_uris=(outside_worktree.as_uri(),),
                inherited=parent_snapshot,
            )
            wt_snap = await wt_owner.snapshot()
            try:
                assert wt_snap.primary().selection.cwd == outside_worktree.as_uri()
                assert wt_snap.primary().selection.workspace_roots == (outside_worktree.as_uri(),)
            finally:
                await wt_snap.aclose()
                await wt_owner.aclose()
        finally:
            await parent_snapshot.aclose()
            await parent_owner.aclose()
    finally:
        await local_manager.close()

    # Remote Environment does NOT overwrite remote executor cwd with local inherited_cwd_uri.
    entries = [{"id": "remote", "program": sys.executable, "args": [str(PEER)], "cwd": str(parent_ws)}]
    configure(tmp_path, entries, default="remote")
    remote_manager = EnvironmentManager(tmp_path, local_backend=LocalExecutionEnvironmentBackend(), environ={})
    try:
        remote_owner = await prepare_thread_environments(
            manager=remote_manager,
            defaults=defaults,
            cwd_uri="file:///remote/repo",
            workspace_root_uris=("file:///remote/repo",),
        )
        remote_snap = await remote_owner.snapshot()
        try:
            child_remote = await prepare_thread_environments(
                manager=remote_manager,
                defaults=defaults,
                cwd_uri=child_subdir.as_uri(),
                workspace_root_uris=(child_subdir.as_uri(),),
                inherited=remote_snap,
            )
            child_remote_snap = await child_remote.snapshot()
            try:
                assert child_remote_snap.primary().selection.cwd == "file:///remote/repo"
            finally:
                await child_remote_snap.aclose()
                await child_remote.aclose()
        finally:
            await remote_snap.aclose()
            await remote_owner.aclose()
    finally:
        await remote_manager.close()
