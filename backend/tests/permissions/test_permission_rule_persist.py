"""add_permission_content_rule: persists a Tool(content) rule to settings.json."""

from __future__ import annotations

import importlib
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock

import pytest

import backend.config as config_mod
from backend.services.permission_content_service import add_permission_content_rule as add_rule_command
from backend.ws.handlers import conversation as conversation_handlers


def test_add_content_allow_rule_appends_and_dedups(monkeypatch):
    stored: dict[str, Any] = {"permissions": {"content_allow_rules": ["run_command(git status)"]}}
    written: list[dict[str, Any]] = []

    monkeypatch.setattr(config_mod, "_load_settings_json", lambda: stored)
    monkeypatch.setattr(config_mod, "_write_settings_json", lambda data: written.append(data))

    result = config_mod.add_permission_content_rule("run_command(npm run:*)")
    assert "run_command(npm run:*)" in result
    assert "run_command(git status)" in result

    # Writing again with the same rule is a no-op (dedup).
    written.clear()
    again = config_mod.add_permission_content_rule("run_command(npm run:*)")
    assert again.count("run_command(npm run:*)") == 1
    assert written == []  # nothing persisted when no change


def test_add_content_deny_rule_writes_deny_list(monkeypatch):
    stored: dict[str, Any] = {"permissions": {}}
    written: list[dict[str, Any]] = []

    monkeypatch.setattr(config_mod, "_load_settings_json", lambda: stored)
    monkeypatch.setattr(config_mod, "_write_settings_json", lambda data: written.append(data))

    result = config_mod.add_permission_content_rule("run_command(rm -rf:*)", deny=True)
    assert result == ["run_command(rm -rf:*)"]
    assert written[0]["permissions"]["content_deny_rules"] == ["run_command(rm -rf:*)"]
    # allow list untouched
    assert written[0]["permissions"].get("content_allow_rules") is None


@pytest.mark.parametrize("rule", ["run_command(npm run)", "run_command(npm *)", "run_command(npm run:*)"])
def test_exact_glob_and_prefix_command_rules_are_saved(monkeypatch, rule):
    stored = {"permissions": {}}
    written = []
    monkeypatch.setattr(config_mod, "_load_settings_json", lambda: stored)
    monkeypatch.setattr(config_mod, "_write_settings_json", lambda data: written.append(data))
    assert config_mod.add_permission_content_rule(rule) == [rule]
    assert written[0]["permissions"]["content_allow_rules"] == [rule]


@pytest.mark.parametrize("rule", ["run_command(pwsh *)", "run_command(bash -c:*)", "run_command(C:/Windows/System32/cmd.exe /c)"])
def test_wrapper_command_rules_remain_rejected(monkeypatch, rule):
    monkeypatch.setattr(config_mod, "_write_settings_json", lambda _data: pytest.fail("rejected rule was saved"))
    with pytest.raises(ValueError, match="shell or command wrapper"):
        config_mod.add_permission_content_rule(rule)


def test_add_blank_rule_is_noop(monkeypatch):
    written: list[dict[str, Any]] = []
    monkeypatch.setattr(config_mod, "_load_settings_json", lambda: {"permissions": {}})
    monkeypatch.setattr(config_mod, "_write_settings_json", lambda data: written.append(data))

    assert config_mod.add_permission_content_rule("   ") == []
    assert written == []


def test_content_rule_command_requires_explicit_global_scope(monkeypatch):
    called = False

    def save_rule(_rule: str, *, deny: bool = False):
        nonlocal called
        called = True
        return []

    monkeypatch.setattr(config_mod, "add_permission_content_rule", save_rule)

    rejected = add_rule_command("run_command(git:*)", scope="workspace")

    assert rejected.outcome.level == "warning"
    assert rejected.outcome.data == {"scope": "workspace"}
    assert rejected.should_emit_config_change is False
    assert called is False


def test_content_rule_command_reports_global_scope(monkeypatch):
    monkeypatch.setattr(
        config_mod,
        "add_permission_content_rule",
        lambda rule, *, deny=False: [rule],
    )

    saved = add_rule_command("run_command(git:*)", scope="global")

    assert saved.outcome.level == "success"
    assert saved.outcome.data["scope"] == "global"
    assert saved.should_emit_config_change is True


@pytest.mark.asyncio
async def test_permission_rule_hook_can_prevent_the_write(monkeypatch):
    from backend.hooks.manager import HookResult
    from unittest.mock import Mock
    writer = Mock()
    monkeypatch.setattr("backend.services.permission_content_service.add_permission_content_rule", writer)
    monkeypatch.setattr("backend.hooks.runtime.run_config_change_hook", AsyncMock(return_value=HookResult(blocked=True, feedback="veto")))
    emit = AsyncMock()
    session = SimpleNamespace(emit_command_result=emit)
    await conversation_handlers.handle_permissions_content_rule_add(session, {"rule": "run_command(*)"})
    writer.assert_not_called()
    assert emit.await_args.kwargs["level"] == "error"
