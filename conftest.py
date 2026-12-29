from __future__ import annotations

import os

import pytest


@pytest.fixture(autouse=True)
def isolate_all_runtime_data_dirs(monkeypatch: pytest.MonkeyPatch, tmp_path, tmp_path_factory):
    """One isolation owner for both test trees and every mutable runtime path."""
    scoped_key_prefixes = (
        "OPENAI_API_KEY_", "ANTHROPIC_API_KEY_", "CUSTOM_API_KEY_",
        "MINICODE_OPENAI_IMAGE_API_KEY_", "MINICODE_ANTHROPIC_IMAGE_API_KEY_",
        "MINICODE_CUSTOM_IMAGE_API_KEY_",
    )
    for name in tuple(os.environ):
        if name.startswith(scoped_key_prefixes):
            monkeypatch.delenv(name)
    # User configuration lives outside the workspace, as it does in the app.
    # Native sandbox protection may materialize a missing workspace settings.json.
    state_root = tmp_path_factory.mktemp("runtime-state")
    monkeypatch.setenv("MINICODE_STATE_ROOT", str(state_root))
    # The native config hierarchy also reads Codex's user config. Isolate that
    # source inside the test process so developer profiles never override the
    # explicit provider/model, approvals, or feature flags under test.
    codex_config_root = state_root / "codex-user"
    codex_config_root.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(codex_config_root))
    conversations = tmp_path / "conversations"
    data_root = tmp_path / "state" / "data"
    monkeypatch.setattr("backend.agent.plans.STATE_ROOT", state_root)
    monkeypatch.setattr("backend.agent.parent_notification_outbox.OUTBOX_ROOT", data_root / "parent_notifications")
    monkeypatch.setattr("backend.memory.file_memory.DATA_ROOT", data_root)
    monkeypatch.setattr("backend.memory.file_memory.MEMORY_DIR", data_root / "memory")
    monkeypatch.setattr("backend.workspace.recent_projects.DEFAULT_STORE_PATH", data_root / "recent_projects.json")
    monkeypatch.setattr("backend.workspace.trust.TRUSTED_WORKSPACES_FILE", state_root / "trusted_workspaces.json")
    monkeypatch.setattr("backend.config.SETTINGS_FILE", state_root / "settings.json", raising=False)
    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", state_root / "settings.json", raising=False)
    # backend.config loads the project .env on import. Clear provider overrides
    # afterwards so both suites use their own settings, including on cold replay.
    for name in (
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "CUSTOM_API_KEY",
        "OPENAI_BASE_URL",
        "OPENAI_REASONING_EFFORT",
        "ANTHROPIC_BASE_URL",
        "CUSTOM_BASE_URL",
        "CUSTOM_MODEL",
        "CUSTOM_WIRE_API",
        "CUSTOM_REASONING_EFFORT",
        "CUSTOM_SMALL_FAST_MODEL",
        "CUSTOM_RESPONSES_REASONING_SUMMARY",
        "CUSTOM_PROMPT_CACHE_RETENTION",
        "CUSTOM_MAX_TOKENS",
        "CUSTOM_THINKING_BUDGET",
        "OPENAI_PROMPT_CACHE_RETENTION",
    ):
        monkeypatch.delenv(name, raising=False)

    monkeypatch.setattr("backend.services.git_settings_service.GIT_PREFERENCES_FILE", state_root / "git-preferences.json")
    monkeypatch.setattr("backend.services.worktree_settings_service.WORKTREE_PREFERENCES_FILE", state_root / "worktree-preferences.json")
    monkeypatch.setattr("backend.services.local_environment_settings.SELECTIONS_FILE", state_root / "local-environment-selections.json")
    monkeypatch.setattr("backend.services.local_environment_settings.SHELL_ENVIRONMENTS_FILE", state_root / "local-environment-shell.json")
    monkeypatch.setattr("backend.services.pet_hatch_service.SETTINGS_FILE", state_root / "settings.json")
    monkeypatch.setattr("backend.services.worktree_settings_service.MANAGED_WORKTREES_FILE", state_root / "managed-worktrees.json")
    monkeypatch.setattr("backend.vault.store.VAULT_FILE", state_root / "vault.json", raising=False)
    monkeypatch.setattr("backend.conversations.repository.CONVERSATION_DATA_DIR", conversations, raising=False)
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", conversations, raising=False)
    monkeypatch.setattr("backend.ws.run_manager.CONVERSATION_DATA_DIR", conversations)
    monkeypatch.setattr("backend.attachments.store.ATTACHMENT_DATA_DIR", tmp_path / "attachments", raising=False)
    monkeypatch.setattr("backend.artifact.store.ARTIFACT_DATA_DIR", tmp_path / "artifacts", raising=False)
    monkeypatch.setattr("backend.checkpoint.store.CHECKPOINT_DATA_DIR", tmp_path / "checkpoints", raising=False)
    monkeypatch.setattr(
        "backend.workspace.state.WORKSPACE_STATE_FILE",
        tmp_path / "active_workspace.json",
        raising=False,
    )
    # Production secrets use the OS credential store. Tests use the same
    # keyring API with an in-memory backend so they never touch the developer's
    # real Windows Credential Manager or depend on a desktop keyring in CI.
    keyring_values: dict[tuple[str, str], str] = {}

    def get_password(service: str, name: str) -> str | None:
        return keyring_values.get((service, name))

    def set_password(service: str, name: str, value: str) -> None:
        keyring_values[(service, name)] = value

    def delete_password(service: str, name: str) -> None:
        from keyring.errors import PasswordDeleteError

        if keyring_values.pop((service, name), None) is None:
            raise PasswordDeleteError("missing test credential")

    monkeypatch.setattr("keyring.get_password", get_password)
    monkeypatch.setattr("keyring.set_password", set_password)
    monkeypatch.setattr("keyring.delete_password", delete_password)

    from backend.workspace.state import clear_active_workspace_root

    clear_active_workspace_root()
    yield
    for name in tuple(os.environ):
        if name.startswith(scoped_key_prefixes):
            os.environ.pop(name)
    clear_active_workspace_root()
    for manager_path in ("backend.main._ws_manager", "backend.api._state.ws_manager"):
        module_name, attr = manager_path.rsplit(".", 1)
        try:
            module = __import__(module_name, fromlist=[attr])
            getattr(module, attr).reset_for_tests()
        except Exception:
            pass
