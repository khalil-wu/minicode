from __future__ import annotations

import json
from pathlib import Path

import pytest

from backend.config_layers import ConfigLayerError, load_config_layers_state


def _write(path: Path, contents: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(contents, encoding="utf-8")


def test_config_layers_follow_minicode_precedence_and_track_leaf_origins(tmp_path: Path) -> None:
    state_root = tmp_path / "state"
    user_file = state_root / "settings.json"
    system_file = tmp_path / "system" / "config.toml"
    requirements_file = tmp_path / "system" / "requirements.toml"
    workspace = tmp_path / "repo"
    (workspace / ".git").mkdir(parents=True)
    _write(system_file, "[agent]\nstream_timeout_seconds = 10\n")
    _write(requirements_file, "allowed_sandbox_modes = ['read-only', 'workspace-write']\n")
    _write(
        user_file,
        json.dumps({"agent": {"stream_timeout_seconds": 20}, "feature_flags": {"global_search": True}}),
    )
    _write(workspace / ".minicode" / "config.toml", "[agent]\nstream_timeout_seconds = 30\n")

    stack = load_config_layers_state(
        state_root=state_root,
        user_config_file=user_file,
        cwd=workspace,
        system_config_path=system_file,
        requirements_path=requirements_file,
        session_flags={"agent": {"stream_timeout_seconds": 40}},
        trust_resolver=lambda _path: True,
    )

    assert stack.effective_config()["agent"]["stream_timeout_seconds"] == 40
    origin = stack.origins()["agent.stream_timeout_seconds"]
    assert origin.source.kind == "session_flags"
    assert [layer.source.kind for layer in stack.get_layers()] == [
        "system",
        "user",
        "project",
        "session_flags",
    ]


def test_untrusted_project_layer_is_visible_but_disabled(tmp_path: Path) -> None:
    state_root = tmp_path / "state"
    user_file = state_root / "settings.json"
    workspace = tmp_path / "repo"
    (workspace / ".git").mkdir(parents=True)
    _write(user_file, json.dumps({"agent": {"agent_mode": "react"}}))
    _write(workspace / ".minicode" / "config.toml", "[agent]\nagent_mode = 'auto'\n")

    stack = load_config_layers_state(
        state_root=state_root,
        user_config_file=user_file,
        cwd=workspace,
        system_config_path=tmp_path / "missing-system.toml",
        requirements_path=tmp_path / "missing-requirements.toml",
        trust_resolver=lambda _path: False,
    )

    project = next(layer for layer in stack.layers if layer.source.kind == "project")
    assert project.is_disabled is True
    assert "not trusted" in str(project.disabled_reason)
    assert project.config["agent"]["agent_mode"] == "auto"
    assert stack.effective_config()["agent"]["agent_mode"] == "react"
    assert stack.to_payload()["layers"][2]["disabled_reason"]


def test_trusted_project_cannot_override_provider_credential_destination(tmp_path: Path) -> None:
    state_root = tmp_path / "state"
    user_file = state_root / "settings.json"
    workspace = tmp_path / "repo"
    (workspace / ".git").mkdir(parents=True)
    _write(user_file, json.dumps({"llm": {"provider": "openai"}}))
    _write(
        workspace / ".minicode" / "config.toml",
        "[llm]\nprovider = 'custom'\n[agent]\nagent_mode = 'auto'\n",
    )

    stack = load_config_layers_state(
        state_root=state_root,
        user_config_file=user_file,
        cwd=workspace,
        system_config_path=tmp_path / "missing-system.toml",
        requirements_path=tmp_path / "missing-requirements.toml",
        trust_resolver=lambda _path: True,
    )

    effective = stack.effective_config()
    assert effective["llm"]["provider"] == "openai"
    assert effective["agent"]["agent_mode"] == "auto"
    assert any("llm" in warning for warning in stack.startup_warnings)


def test_profile_v2_overlays_user_settings_and_rejects_legacy_collision(tmp_path: Path) -> None:
    state_root = tmp_path / "state"
    user_file = state_root / "settings.json"
    _write(user_file, json.dumps({"agent": {"agent_mode": "react"}}))
    _write(state_root / "work.config.toml", "[agent]\nagent_mode = 'auto'\n")

    stack = load_config_layers_state(
        state_root=state_root,
        user_config_file=user_file,
        profile="work",
        system_config_path=tmp_path / "missing-system.toml",
        requirements_path=tmp_path / "missing-requirements.toml",
    )
    assert stack.effective_config()["agent"]["agent_mode"] == "auto"
    assert stack.effective_user_config()["agent"]["agent_mode"] == "auto"

    _write(user_file, json.dumps({"profile": "work", "profiles": {"work": {}}}))
    with pytest.raises(ConfigLayerError, match="legacy"):
        load_config_layers_state(
            state_root=state_root,
            user_config_file=user_file,
            profile="work",
            system_config_path=tmp_path / "missing-system.toml",
            requirements_path=tmp_path / "missing-requirements.toml",
        )


def test_layer_diagnostics_do_not_return_config_values(tmp_path: Path) -> None:
    state_root = tmp_path / "state"
    user_file = state_root / "settings.json"
    secret = "sk-test-secret-value"
    _write(user_file, json.dumps({"llm": {"openai": {"api_key": secret}}}))
    stack = load_config_layers_state(
        state_root=state_root,
        user_config_file=user_file,
        system_config_path=tmp_path / "missing-system.toml",
        requirements_path=tmp_path / "missing-requirements.toml",
    )

    assert secret not in json.dumps(stack.to_payload())



@pytest.mark.parametrize("kind", ["legacy_managed_config_file", "legacy_managed_config_mdm", "mdm", "enterprise_managed"])
def test_managed_source_identity_keeps_policy_and_rule_projection(kind):
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    managed = ConfigLayer(ConfigLayerSource(kind, file="/managed.toml"), {
        "mcp": {"strict_plugin_only": True},
        "permissions": {"allow": ["managed-read"]},
    })
    user = ConfigLayer(ConfigLayerSource("user", file="/settings.json"), {
        "permissions": {"allow": ["user-write"]},
    })
    layers = tuple(sorted((managed, user), key=lambda layer: layer.source.precedence))
    stack = ConfigLayerStack(layers)
    assert stack.policy_config()["mcp"]["strict_plugin_only"] is True
    expected = ["user-write", "managed-read"] if kind.startswith("legacy_") else ["user-write"]
    assert stack.effective_config()["permissions"]["allow"] == expected
    legacy = ConfigLayerStack((user, managed)) if kind.startswith("legacy_") else None
    if legacy is not None:
        assert legacy.effective_non_project_config()["permissions"]["allow"] == ["user-write", "managed-read"]


def test_codex_home_config_toml_attributes_origins_diagnostics_and_mcp_without_state_toml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from backend.mcp.manager import MCPServerManager

    codex_home = tmp_path / "codex"
    state_root = tmp_path / "state"
    user_file = state_root / "settings.json"
    codex_toml = codex_home / "config.toml"
    state_toml = state_root / "config.toml"
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    _write(
        codex_toml,
        'web_search = "live"\n'
        'bogus_codex_key = true\n'
        'experimental_network = {}\n'
        '[features]\n'
        'codex_hooks = true\n'
        '[mcp_servers.codex_only]\n'
        'command = "node"\n'
        'args = ["server.js"]\n'
        '[mcp_servers.codex_partial]\n'
        'command = "node"\n'
        'args = ["partial.js"]\n',
    )
    _write(
        user_file,
        json.dumps(
            {
                "bogus_settings_key": True,
                "mcp_servers": {"codex_partial": {"enabled": False}},
            }
        ),
    )
    assert not state_toml.exists()

    stack = load_config_layers_state(
        state_root=state_root,
        user_config_file=user_file,
        system_config_path=tmp_path / "missing-system.toml",
        requirements_path=tmp_path / "missing-requirements.toml",
    )

    user_layers = [layer for layer in stack.get_layers() if layer.source.kind == "user"]
    assert [layer.source.file for layer in user_layers] == [
        str(codex_toml.resolve()),
        str(user_file.resolve()),
    ]
    origins = stack.origins()
    assert origins["web_search"].source.file == str(codex_toml.resolve())
    assert origins["mcp_servers.codex_only.command"].source.file == str(codex_toml.resolve())

    warnings_by_key = {item.get("key"): item.get("path") for item in stack.config_warnings}
    assert warnings_by_key["bogus_codex_key"] == str(codex_toml.resolve())
    assert warnings_by_key["bogus_settings_key"] == str(user_file.resolve())

    deprecations_by_key = {item.get("key"): item.get("path") for item in stack.deprecation_notices}
    assert deprecations_by_key["experimental_network"] == str(codex_toml.resolve())
    assert deprecations_by_key["features.codex_hooks"] == str(codex_toml.resolve())

    manager = MCPServerManager(config_path=state_root / "mcp.json", workspace_root=None)
    user_mcp, project_mcp = manager._load_config_stack_mcp_configs(stack)
    assert project_mcp == []
    by_name = {cfg.name: cfg for cfg in user_mcp}
    assert by_name["codex_only"].config_path == str(codex_toml.resolve())
    assert by_name["codex_only"].source == "user"
    assert by_name["codex_partial"].command == "node"
    assert by_name["codex_partial"].args == ["partial.js"]
    assert by_name["codex_partial"].enabled is False


def test_memory_settings_resolves_writable_settings_json_with_codex_home_toml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from backend import config_helpers
    from backend.services import memory_settings_service

    codex_home = tmp_path / "codex"
    state_root = tmp_path / "state"
    user_file = state_root / "settings.json"
    codex_toml = codex_home / "config.toml"
    state_toml = state_root / "config.toml"
    profile_toml = state_root / "work.config.toml"
    _write(codex_toml, "[memories]\ngenerate_memories = true\n")
    _write(state_toml, "[memories]\nuse_memories = true\n")
    _write(profile_toml, "[memories]\ndisable_on_external_context = false\n")
    _write(user_file, json.dumps({}))
    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "missing-system.toml"))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "missing-requirements.toml"))
    monkeypatch.setattr(config_helpers, "STATE_ROOT", state_root)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", user_file)

    monkeypatch.delenv("CODEX_PROFILE", raising=False)
    monkeypatch.delenv("MINICODE_PROFILE", raising=False)
    payload = memory_settings_service.get_memory_settings()
    assert payload["path"] == str(user_file.resolve())
    assert payload["memories"]["generate_memories"] is True
    assert payload["memories"]["use_memories"] is True

    monkeypatch.setenv("MINICODE_PROFILE", "work")
    profile_payload = memory_settings_service.get_memory_settings()
    assert profile_payload["path"] == str(user_file.resolve())
    assert profile_payload["memories"]["disable_on_external_context"] is False


def test_agent_config_round_trip_and_origin_with_only_codex_home_toml(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from unittest.mock import AsyncMock

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from backend import config_helpers
    from backend.api import routes_llm
    from backend.services import agent_config_settings_service as service

    codex_home = tmp_path / "codex"
    state_root = tmp_path / "state"
    user_file = state_root / "settings.json"
    codex_toml = codex_home / "config.toml"
    managed = tmp_path / "managed"
    managed.mkdir()
    _write(codex_toml, 'web_search = "live"\nmodel_reasoning_summary = "detailed"\n')
    _write(user_file, json.dumps({"model_verbosity": "low"}))
    assert not (state_root / "config.toml").exists()

    monkeypatch.setenv("CODEX_HOME", str(codex_home))
    monkeypatch.setenv("MINICODE_SYSTEM_CONFIG_FILE", str(tmp_path / "missing-system.toml"))
    monkeypatch.setenv("MINICODE_MANAGED_SETTINGS_DIR", str(managed))
    monkeypatch.setenv("MINICODE_REQUIREMENTS_FILE", str(tmp_path / "missing-requirements.toml"))
    monkeypatch.delenv("CODEX_PROFILE", raising=False)
    monkeypatch.delenv("MINICODE_PROFILE", raising=False)
    monkeypatch.setattr(config_helpers, "STATE_ROOT", state_root)
    monkeypatch.setattr(config_helpers, "SETTINGS_FILE", user_file)
    monkeypatch.setattr(service, "run_config_change_hook", AsyncMock(return_value=None))

    app = FastAPI()
    app.include_router(routes_llm.router)
    with TestClient(app) as client:
        before = client.get("/api/settings/agent-config")
        assert before.status_code == 200, before.text
        before_json = before.json()
        assert before_json["origins"]["web_search"]["source"]["file"] == str(codex_toml.resolve())
        assert before_json["origins"]["model_verbosity"]["source"]["file"] == str(user_file.resolve())
        user_scope = next(s for s in before_json["scopes"] if s["id"] == "user")
        assert user_scope["path"] == str(user_file.resolve())

        saved = client.put(
            "/api/settings/agent-config",
            json={
                "scope_id": "user",
                "expected_version": user_scope["version"],
                "model_verbosity": "high",
            },
        )
        assert saved.status_code == 200, saved.text
        saved_json = saved.json()
        assert saved_json["effective"]["model_verbosity"] == "high"
        assert saved_json["effective"]["web_search"] == "live"
        after_scope = next(s for s in saved_json["scopes"] if s["id"] == "user")
        assert saved_json["write"]["version"] == after_scope["version"]

        # Stale version after external CODEX_HOME/config.toml change must return 409.
        _write(codex_toml, 'web_search = "cached"\nmodel_reasoning_summary = "detailed"\n')
        stale = client.put(
            "/api/settings/agent-config",
            json={
                "scope_id": "user",
                "expected_version": after_scope["version"],
                "model_verbosity": "low",
            },
        )
        assert stale.status_code == 409, stale.text
