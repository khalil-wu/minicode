from __future__ import annotations

import logging
from types import SimpleNamespace

import pytest

from backend.config import PermissionSettings, permission_settings_from_config
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext
from backend.tools.base import PermissionLevel
from backend.tools.write_file import WriteFileTool


def test_permission_metadata_failure_keeps_the_stricter_level_and_is_logged(
    tmp_path, caplog: pytest.LogCaptureFixture
) -> None:
    def broken_side_effect(_args):
        raise RuntimeError("side-effect metadata failed")

    tool = SimpleNamespace(
        name="broken_metadata_tool",
        policy_identity="broken_metadata_tool",
        policy_aliases=(),
        policy_deny_aliases=(),
        permission=PermissionLevel.DIFF_REVIEW,
        check_permission=lambda _args, _context: None,
        is_read_only=lambda _args: False,
        get_side_effect_kind=broken_side_effect,
        get_schema=lambda: SimpleNamespace(parameters={}),
    )
    checker = PermissionChecker(PermissionSettings(), tmp_path)

    with caplog.at_level(logging.WARNING, logger="backend.permissions.checker"):
        level = checker.check(
            "broken_metadata_tool",
            {},
            context=PermissionContext(mode="auto"),
            tool=tool,
        )

    assert level == PermissionLevel.DIFF_REVIEW
    assert "Failed to determine" in caplog.text


def test_auto_does_not_silently_accept_workspace_edits(tmp_path) -> None:
    checker = PermissionChecker(permission_settings_from_config({}), tmp_path)
    tool = WriteFileTool()
    args = {"file_path": "new.txt", "content": "hello"}

    assert checker.check(
        "write_file",
        args,
        context=checker.build_context(mode="auto"),
        tool=tool,
    ) == PermissionLevel.DIFF_REVIEW
    assert checker.check(
        "write_file",
        args,
        context=checker.build_context(mode="bypass"),
        tool=tool,
    ) == PermissionLevel.AUTO
