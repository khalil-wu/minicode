from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.agent.environment_selection import (
    EnvironmentConfig,
    EnvironmentConfigState,
    ThreadEnvironmentDefaults,
    ThreadEnvironments,
    TurnEnvironmentRequest,
    TurnEnvironmentSelection,
)
from backend.app_server.service import AppServerService
from backend.config import AppConfig, FeatureFlags, LLMSettings
from backend.conversations.repository import ConversationRepository
from backend.environments import EnvironmentManager
from backend.sandbox.policy import PermissionProfile
from backend.tests.environments.test_environments import configure as configure_environments
from backend.tests.support.app_server_session import RecordingSession
from backend.tools.agent_tools import _select_inherited_subagent_environments


PEER = Path(__file__).resolve().parents[1] / "fixtures" / "environments_stdio_peer.py"


@pytest.mark.asyncio
async def test_w11rpc12_dual_store_active_vs_configured_and_subagent_inheritance(tmp_path):
    ws_a = tmp_path / "ws_a"
    ws_b = tmp_path / "ws_b"
    ws_a.mkdir()
    ws_b.mkdir()
    configure_environments(
        tmp_path,
        [
            {"id": "env_a", "program": sys.executable, "args": [str(PEER)], "cwd": str(ws_a)},
            {"id": "env_b", "program": sys.executable, "args": [str(PEER)], "cwd": str(ws_b)},
        ],
        default="env_a",
    )
    manager = EnvironmentManager(tmp_path)

    async def _resolve_config(sel, cfg, _env, _info):
        return EnvironmentConfig(
            PermissionProfile.disabled(),
            sel.workspace_roots,
            sandbox_mode="danger-full-access",
        )

    defaults = ThreadEnvironmentDefaults(
        EnvironmentConfig(PermissionProfile.disabled(), (ws_a.as_uri(),), sandbox_mode="danger-full-access"),
        "disabled",
    )
    owner = ThreadEnvironments(manager, defaults, resolve_config=_resolve_config)
    try:
        sel_a = TurnEnvironmentSelection.from_request(
            TurnEnvironmentRequest(
                environment_id="env_a",
                cwd=ws_a.as_uri(),
                workspace_roots=(ws_a.as_uri(),),
                config=EnvironmentConfigState.from_thread(),
            )
        )
        sel_b = TurnEnvironmentSelection.from_request(
            TurnEnvironmentRequest(
                environment_id="env_b",
                cwd=ws_b.as_uri(),
                workspace_roots=(ws_b.as_uri(),),
                config=EnvironmentConfigState.from_thread(),
            )
        )
        # Start active turn on environment A
        await owner.update_selections((sel_a,))
        active_snap = await owner.snapshot()
        assert active_snap.primary() is not None
        assert active_snap.primary().selection.environment_id == "env_a"

        # Publish configured environment B via live AppServerService.handle_thread_settings_update
        repo = ConversationRepository(str(tmp_path / "env_srv.db"))
        service = AppServerService(repository=repo, default_workspace=tmp_path)
        service._environment_manager = manager
        sess = RecordingSession()
        conv = repo.create_conversation(title="env-live", workspace_root=str(ws_a), execution_cwd=str(ws_a))
        rt = service.thread_runtime(service._store_id(), conv.id)
        rt.thread_environments = owner
        await service.handle_thread_settings_update(
            {
                "threadId": conv.id,
                "environments": [{"environmentId": "env_b", "cwd": ws_b.as_uri(), "workspaceRoots": [ws_b.as_uri()]}],
            },
            sess,
        )

        active_now = owner.snapshot_now()
        configured_now = owner.configured_snapshot_now()
        try:
            assert [e.selection.environment_id for e in active_now.environments] == ["env_a"]
            assert [e.selection.environment_id for e in configured_now.environments] == ["env_b"]
        finally:
            await active_now.aclose()
            await configured_now.aclose()

        # Verify subagent inheritance toggle in backend/tools/agent_tools.py
        parent_run_on = SimpleNamespace(
            thread_environments=owner,
            turn_environments=active_snap,
            model_execution=SimpleNamespace(
                config=AppConfig(
                    llm=LLMSettings(api_key="test-key"),
                    feature_flags=FeatureFlags(flags={"subagent_thread_environments": True}),
                )
            ),
        )
        inherited_on = _select_inherited_subagent_environments(parent_run_on, llm_resolution=None)
        assert inherited_on is not None
        try:
            assert [e.selection.environment_id for e in inherited_on.environments] == ["env_b"]
        finally:
            await inherited_on.aclose()

        parent_run_off = SimpleNamespace(
            thread_environments=owner,
            turn_environments=active_snap,
            model_execution=SimpleNamespace(
                config=AppConfig(
                    llm=LLMSettings(api_key="test-key"),
                    feature_flags=FeatureFlags(flags={"subagent_thread_environments": False}),
                )
            ),
        )
        inherited_off = _select_inherited_subagent_environments(parent_run_off, llm_resolution=None)
        assert inherited_off is not None
        try:
            assert [e.selection.environment_id for e in inherited_off.environments] == ["env_a"]
        finally:
            await inherited_off.aclose()

        # Verify active turn snapshot was never mutated by configured update
        assert active_snap.primary().selection.environment_id == "env_a"
        await active_snap.aclose()
    finally:
        await owner.aclose()
        await manager.close()
