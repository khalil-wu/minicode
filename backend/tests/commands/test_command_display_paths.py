from __future__ import annotations

import pytest

from backend.agent.command_actions import parse_command_actions
from backend.agent.tool_events import tool_call_start_event
from backend.llm.base import ToolCallEvent


@pytest.mark.parametrize(
    "command,expected_type,expected_path,expected_query,expected_name",
    [
        ("rg --files webview/src", "listFiles", "webview", None, None),
        ("ls ./dist", "listFiles", ".", None, None),
        ("rg TODO packages/app/node_modules/", "search", "app", "TODO", None),
        ("find app/build -type f", "listFiles", "app", None, None),
        ("ls packages/app", "listFiles", "app", None, None),
        ("rg --files src/", "listFiles", "src", None, None),
        ("ls build/src/", "listFiles", "build/src", None, None),
        ("rg --files foo/build/dist/src/", "listFiles", "foo", None, None),
        ("rg foo/bar webview/src", "search", "webview", "foo/bar", None),
        ("cat webview/src/main.ts", "read", "/audit/project/webview/src/main.ts", None, "main.ts"),
    ],
)
def test_core_015_short_display_path_parity(command, expected_type, expected_path, expected_query, expected_name):
    call = ToolCallEvent(id="path-test", name="exec_command", arguments={"cmd": command, "shell": "/bin/zsh", "login": False})
    event = tool_call_start_event(call, started_epoch=1, iteration_id="iter-1", workspace_root="/audit/project")
    actions = event.data["command_actions"]
    assert len(actions) == 1
    action = actions[0]
    assert action["type"] == expected_type
    assert action["path"] == expected_path
    if expected_query is not None:
        assert action["query"] == expected_query
    if expected_name is not None:
        assert action["name"] == expected_name


def test_core_015_windows_separator_short_display_path():
    from backend.agent.command_actions import _short_path

    assert _short_path(r"packages\app\src\\") == "app"
    assert _short_path(r"packages\app\node_modules\\") == "app"
    assert _short_path(r".\dist") == "."
    assert _short_path(r"src\\") == "src"
    assert parse_command_actions("ls packages/app/src/", "/workspace", powershell=False)[0]["path"] == "app"
