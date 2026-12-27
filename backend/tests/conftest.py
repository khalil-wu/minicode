from __future__ import annotations

import asyncio
import os
from pathlib import Path

import pytest


def _current_thread_event_loop() -> asyncio.AbstractEventLoop | None:
    policy = asyncio.get_event_loop_policy()
    local = getattr(policy, "_local", None)
    if local is None:
        return None
    return getattr(local, "_loop", None)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_teardown(item: pytest.Item, nextitem: pytest.Item | None):
    """Close orphan event loops created by pytest-asyncio's teardown helper.

    pytest-asyncio==0.26.0 calls ``_provide_clean_event_loop()`` in its
    ``event_loop`` finalizer, installing a brand-new unmarked event loop on the
    thread policy. When the next test is synchronous (calling ``asyncio.run()``)
    or the session ends, that replacement loop is dropped unclosed and emits a
    ``ResourceWarning``. Closing only a newly installed, unmarked, idle loop
    across async -> non-async/EOF boundaries avoids masking real loop leaks.
    """
    loop_before = _current_thread_event_loop()
    yield
    if item.get_closest_marker("asyncio") is None:
        return
    if nextitem is not None and nextitem.get_closest_marker("asyncio") is not None:
        return
    loop_after = _current_thread_event_loop()
    if (
        loop_after is not None
        and loop_after is not loop_before
        and not loop_after.is_closed()
        and not loop_after.is_running()
        and not getattr(loop_after, "__pytest_asyncio", False)
    ):
        loop_after.close()
        asyncio.set_event_loop(None)


@pytest.fixture(autouse=True)
def isolate_runtime_data_dirs(monkeypatch: pytest.MonkeyPatch, tmp_path, isolate_all_runtime_data_dirs):
    # Checkpoints and background-task records resolve through
    # MINICODE_STATE_ROOT, so without this they land in the real ~/.minicode and
    # one run can read another run's leftovers.
    state_root = Path(os.environ["MINICODE_STATE_ROOT"])
    conversations = tmp_path / "conversations"
    attachments = tmp_path / "attachments"
    artifacts = tmp_path / "artifacts"
    checkpoints = tmp_path / "checkpoints"
    settings_file = state_root / "settings.json"
    vault_file = state_root / "vault.json"
    provider_models_file = state_root / "models-store.json"

    monkeypatch.setenv("MINICODE_DISABLE_SYSTEM_PROXY", "1")
    for name in (
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "CUSTOM_API_KEY",
        "OPENAI_BASE_URL",
        "OPENAI_MODEL",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_MODEL",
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

    monkeypatch.setattr("backend.config_helpers.SETTINGS_FILE", settings_file, raising=False)
    monkeypatch.setattr("backend.vault.store.VAULT_FILE", vault_file, raising=False)
    monkeypatch.setattr(
        "backend.llm.provider_models.PROVIDER_MODELS_FILE",
        provider_models_file,
        raising=False,
    )
    monkeypatch.setattr("backend.conversations.repository.CONVERSATION_DATA_DIR", conversations, raising=False)
    monkeypatch.setattr("backend.ws.handler.CONVERSATION_DATA_DIR", conversations, raising=False)
    monkeypatch.setattr("backend.attachments.store.ATTACHMENT_DATA_DIR", attachments, raising=False)
    monkeypatch.setattr("backend.artifact.store.ARTIFACT_DATA_DIR", artifacts, raising=False)
    monkeypatch.setattr("backend.checkpoint.store.CHECKPOINT_DATA_DIR", checkpoints, raising=False)
    runtime_root = state_root / "data" / "agent-runtime"
    monkeypatch.setattr(
        "backend.agent.runtime.METRICS_FILE",
        runtime_root / "metrics" / "agent_metrics.jsonl",
    )
    monkeypatch.setattr(
        "backend.agent.runtime.SWARM_DIR",
        runtime_root / "swarm",
    )
    monkeypatch.setattr(
        "backend.workspace.state.WORKSPACE_STATE_FILE",
        tmp_path / "active_workspace.json",
        raising=False,
    )

    from backend.workspace.state import clear_active_workspace_root

    clear_active_workspace_root()
    yield

    clear_active_workspace_root()
    # Session isolation is a guarantee, not a best effort: a stale import here
    # silently leaked WebSocket session state across this whole suite. A test
    # that substitutes the manager entirely has nothing real to reset, so only
    # the genuine singleton is required to support the reset.
    from backend.api._state import ws_manager as _ws_manager
    from backend.ws.manager import WebSocketManager

    if isinstance(_ws_manager, WebSocketManager):
        _ws_manager.reset_for_tests()
