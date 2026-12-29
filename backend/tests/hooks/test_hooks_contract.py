"""Hooks: JSON stdout contract + new events (post_tool_use_failure, post_compact)."""

from __future__ import annotations

import asyncio
import json
import shlex
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from backend.hooks.dispatcher import HookExecution, compile_hook_matcher
from backend.hooks.manager import (
    HookEvent,
    HookManager,
    HookResult,
    _HookEntry,
    _parse_json_stdout,
)
from backend.hooks.reducer import reduce_hook_executions
from backend.hooks.models import HookContext
from backend.hooks.runners import (
    HookExecutionResult,
    _entry_timeout_seconds,
)


def test_parse_json_stdout_object():
    assert _parse_json_stdout('{"decision": "block", "feedback": "nope"}') == {
        "decision": "block",
        "feedback": "nope",
    }


def test_parse_json_stdout_rejects_non_json():
    assert _parse_json_stdout("plain text output") is None
    assert _parse_json_stdout("") is None
    assert _parse_json_stdout("42") is None  # bare number, not an object


def test_parse_json_stdout_tolerates_whitespace():
    assert _parse_json_stdout('  \n  {"feedback": "x"}  \n') == {"feedback": "x"}


def test_hook_manager_has_one_dispatch_and_execution_pipeline():
    assert callable(HookManager._run_event)
    assert callable(HookManager._execute_entry)
    for legacy_name in (
        "_run_event_legacy",
        "_exec_prompt_hook",
        "_exec_agent_hook",
        "_exec",
    ):
        assert not hasattr(HookManager, legacy_name)


def test_hook_result_additional_context_property():
    assert HookResult(additional_contexts=(HookContext("ctx"),)).has_additional_context is True
    assert HookResult().has_additional_context is False
    assert HookResult(additional_contexts=(HookContext("   "),)).has_additional_context is False


def test_hook_result_updated_input_property():
    assert HookResult(updated_input="rewrite this").has_updated_input is True
    assert HookResult().has_updated_input is False
    assert HookResult(updated_input="   ").has_updated_input is False


def test_new_hook_events_exist():
    # The new events must be registered so has_hooks/run_* can target them.
    assert HookEvent.POST_TOOL_USE_FAILURE.value == "post_tool_use_failure"
    assert HookEvent.NOTIFICATION.value == "notification"
    assert HookEvent.POST_COMPACT.value == "post_compact"
    assert HookEvent.PERMISSION_REQUEST.value == "permission_request"
    assert HookEvent.PERMISSION_DENIED.value == "permission_denied"
    assert HookEvent.STOP_FAILURE.value == "stop_failure"
    assert HookEvent.SUBAGENT_START.value == "subagent_start"
    assert HookEvent.SUBAGENT_STOP.value == "subagent_stop"
    assert HookEvent.TEAMMATE_IDLE.value == "teammate_idle"
    assert HookEvent.TASK_CREATED.value == "task_created"
    assert HookEvent.TASK_COMPLETED.value == "task_completed"
    assert HookEvent.ELICITATION.value == "elicitation"
    assert HookEvent.ELICITATION_RESULT.value == "elicitation_result"
    assert HookEvent.CONFIG_CHANGE.value == "config_change"
    assert HookEvent.WORKTREE_CREATE.value == "worktree_create"
    assert HookEvent.WORKTREE_REMOVE.value == "worktree_remove"
    assert HookEvent.INSTRUCTIONS_LOADED.value == "instructions_loaded"
    assert HookEvent.CWD_CHANGED.value == "cwd_changed"
    assert HookEvent.FILE_CHANGED.value == "file_changed"
    assert HookEvent.SESSION_END.value == "session_end"


def test_discovery_event_registry_is_the_model_event_registry():
    from backend.hooks.discovery import _EVENT_KEYS
    from backend.hooks.models import HookEvent as ModelHookEvent

    assert _EVENT_KEYS == {event.value for event in ModelHookEvent}


def test_event_mismatch_cannot_apply_hook_decisions():
    from backend.hooks.dispatcher import HookExecution
    from backend.hooks.reducer import reduce_hook_executions

    entry = type(
        "Entry",
        (),
        {
            "entry_id": "mismatch",
            "source": "project",
            "source_path": "hooks.json",
            "display_order": 0,
            "configured_order": 0,
            "completion_order": 0,
            "duration_ms": 1,
            "status_message": "",
            "additional_context_limit": None,
        },
    )()
    reduction = reduce_hook_executions(
        HookEvent.PRE_TOOL_USE,
        [
            HookExecution(
                entry=entry,
                stdout=(
                    '{"event":"post_tool_use","permission_decision":"deny",'
                    '"permission_decision_reason":"wrong event",'
                    '"updated_input":{"blocked":true},'
                    '"additional_context":"wrong context","feedback":"wrong"}'
                ),
                stderr="",
                exit_code=2,
                configured_order=0,
                completion_order=0,
                duration_ms=1,
            )
        ],
        expected_event_name="pre_tool_use",
    )
    assert reduction.blocked is False
    assert reduction.permission_decision == ""
    assert reduction.updated_input is None
    assert reduction.additional_context == ""
    assert reduction.feedback is None


def _runtime_entry(**overrides: object) -> _HookEntry:
    values: dict[str, object] = {
        "matcher": compile_hook_matcher("*"),
        "raw_matcher": "*",
        "hook_type": "command",
        "entry_id": "hook-1",
        "source": "project",
        "source_path": "hooks.json",
        "command": "unused",
    }
    values.update(overrides)
    return _HookEntry(**values)


def _python_hook_command(script: Path) -> tuple[str, str]:
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        return f"& {quote(sys.executable)} {quote(script)}", "powershell"
    return f"{shlex.quote(sys.executable)} {shlex.quote(str(script))}", "bash"


def _hook_tool_context(events: list[tuple[str, dict[str, object]]]) -> SimpleNamespace:
    async def emit_event(event_type: str, payload: dict[str, object]) -> None:
        events.append((event_type, payload))

    return SimpleNamespace(
        emit_event=emit_event,
        metadata={"conversation_id": "conversation-1"},
        conversation_id="conversation-1",
        session_id="session-1",
        cancel_event=None,
    )


def test_condition_matcher_is_prepared_once_for_preview_and_execution(monkeypatch) -> None:
    matching = _runtime_entry(
        entry_id="matching",
        raw_matcher="run_command",
        matcher=compile_hook_matcher("run_command"),
        condition="run_command(git status:*)",
    )
    skipped = _runtime_entry(
        entry_id="skipped",
        raw_matcher="run_command",
        matcher=compile_hook_matcher("run_command"),
        condition="run_command(npm install:*)",
    )
    manager = HookManager(hooks={HookEvent.PRE_TOOL_USE: [matching, skipped]})
    registry_calls: list[str] = []
    validation_calls: list[dict[str, object]] = []

    class Registry:
        def get_tool(self, name: str) -> object:
            registry_calls.append(name)
            return SimpleNamespace(policy_identity=name, policy_aliases=(), policy_deny_aliases=())

    def validate(_tool: object, arguments: dict[str, object]) -> str:
        validation_calls.append(dict(arguments))
        return ""

    executed: list[str] = []

    async def execute_entry(
        self: HookManager,
        entry: _HookEntry,
        event: HookEvent,
        env_extras: dict[str, str] | None,
        **_kwargs: object,
    ) -> HookExecutionResult:
        del self, event, env_extras
        executed.append(entry.entry_id)
        return HookExecutionResult('{"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":"matched"}}', "", 0)

    monkeypatch.setattr("backend.tools.base.validate_tool_input", validate)
    monkeypatch.setattr(HookManager, "_execute_entry", execute_entry)
    manager.bind_runtime(llm=None, tool_registry=Registry(), tool_context=None)
    fields = {
        "TOOL_NAME": "run_command",
        "TOOL_ARGS_JSON": json.dumps({"command": "git status --short"}),
    }

    preview = manager.preview(
        HookEvent.PRE_TOOL_USE,
        match_target="run_command",
        env_extras=fields,
    )
    result = asyncio.run(
        manager.run_pre_tool("run_command", {"command": "git status --short"})
    )

    assert [item["key"] for item in preview] == ["matching"]
    assert executed == ["matching"]
    assert result.additional_context == "matched"
    assert registry_calls == ["run_command", "run_command"]
    assert validation_calls == [
        {"command": "git status --short"},
        {"command": "git status --short"},
    ]


def test_stdout_async_claim_does_not_background_a_sync_hook(tmp_path) -> None:
    script = tmp_path / "dynamic_hook.py"
    script.write_text(
        "\n".join(
            (
                "import json, sys, time",
                "sys.stdin.readline()",
                'print(json.dumps({"async": True, "asyncTimeout": 1}), flush=True)',
                "time.sleep(0.15)",
                "from pathlib import Path",
                "Path(__file__).with_suffix('.finished').write_text('done')",
            )
        ),
        encoding="utf-8",
    )
    command, shell = _python_hook_command(script)
    entry = _runtime_entry(command=command, shell=shell, async_timeout=2.0)
    manager = HookManager(
        hooks={HookEvent.USER_PROMPT_SUBMIT: [entry]},
        workspace_root=tmp_path,
    )
    events: list[tuple[str, dict[str, object]]] = []
    manager.bind_runtime(
        llm=None,
        tool_registry=SimpleNamespace(),
        tool_context=_hook_tool_context(events),
    )

    async def scenario() -> None:
        result = await manager.run_user_prompt_submit("hello")
        assert script.with_suffix('.finished').exists()
        assert 'asyncTimeout' in result.stdout
        assert manager.pending_async_hooks == 0

    asyncio.run(scenario())

    assert manager.pending_async_hooks == 0
    assert manager.take_async_context() == ()
    assert events == []


def test_config_async_hook_is_session_owned_and_drained(tmp_path) -> None:
    script = tmp_path / "configured_async_hook.py"
    script.write_text(
        "\n".join(
            (
                "import json, sys, time",
                "sys.stdin.readline()",
                "time.sleep(0.15)",
                'print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": "configured context"}}), flush=True)',
            )
        ),
        encoding="utf-8",
    )
    command, shell = _python_hook_command(script)
    # Generous timeout: under full-suite load Windows process spawn plus the
    # scripted 0.15s sleep can approach a tighter budget, which would flake
    # the drain assertion below. The contract under test is session ownership
    # and context capture, not timeout enforcement.
    entry = _runtime_entry(command=command, shell=shell, run_async=True, async_timeout=10.0)
    manager = HookManager(
        hooks={HookEvent.USER_PROMPT_SUBMIT: [entry]},
        workspace_root=tmp_path,
    )
    manager.bind_runtime(
        llm=None,
        tool_registry=SimpleNamespace(),
        tool_context=_hook_tool_context([]),
    )

    async def scenario() -> None:
        result = await manager.run_user_prompt_submit("hello")
        assert result.run_summaries == ()
        assert manager.pending_async_hooks == 1
        await manager.drain_async_hooks()

    asyncio.run(scenario())

    assert manager.pending_async_hooks == 0
    assert manager.take_async_context() == (HookContext("configured context",
        {"provenance": {"type": "harness", "hook": True}}),)


def test_config_async_hook_parses_all_stdout_as_one_response(tmp_path) -> None:
    script = tmp_path / "multi_object_hook.py"
    script.write_text(
        "import json, sys\n"
        "sys.stdin.readline()\n"
        "print(json.dumps({'async': True}))\n"
        "print(json.dumps({'additional_context': 'not a standalone response'}))\n",
        encoding="utf-8",
    )
    command, shell = _python_hook_command(script)
    entry = _runtime_entry(command=command, shell=shell, run_async=True, async_timeout=10.0)
    events: list[tuple[str, dict[str, object]]] = []
    manager = HookManager(hooks={HookEvent.USER_PROMPT_SUBMIT: [entry]}, workspace_root=tmp_path)
    manager.bind_runtime(llm=None, tool_registry=SimpleNamespace(), tool_context=_hook_tool_context(events))

    async def scenario() -> None:
        await manager.run_user_prompt_submit("hello")
        await manager.drain_async_hooks()

    asyncio.run(scenario())
    assert manager.take_async_context() == ()
    assert "not a standalone response" in str(events[0][1]["content"])


def test_configured_async_timeout_terminates_owned_process(tmp_path) -> None:
    import psutil

    script = tmp_path / "timed_async_hook.py"
    script.write_text(
        "\n".join(
            (
                "import json, os, sys, time",
                "from pathlib import Path",
                "sys.stdin.readline()",
                "Path(__file__).with_suffix('.pid').write_text(str(os.getpid()))",
                'print(json.dumps({"async": True, "asyncTimeout": 100000}), flush=True)',
                "time.sleep(10)",
                "Path(__file__).with_suffix('.finished').write_text('natural completion')",
            )
        ),
        encoding="utf-8",
    )
    command, shell = _python_hook_command(script)
    entry = _runtime_entry(command=command, shell=shell, run_async=True, async_timeout=1.5)
    events: list[tuple[str, dict[str, object]]] = []
    manager = HookManager(
        hooks={HookEvent.USER_PROMPT_SUBMIT: [entry]},
        workspace_root=tmp_path,
    )
    manager.bind_runtime(
        llm=None,
        tool_registry=SimpleNamespace(),
        tool_context=_hook_tool_context(events),
    )

    async def scenario() -> None:
        await manager.run_user_prompt_submit("hello")
        await manager.drain_async_hooks()

    asyncio.run(scenario())

    assert not psutil.pid_exists(int(script.with_suffix('.pid').read_text()))
    assert not script.with_suffix('.finished').exists()
    assert manager.pending_async_hooks == 0
    assert len(events) == 1
    assert events[0][1]["status"] == "failed"
    assert "timed out after 1.5s" in str(events[0][1].get("content", ""))


def test_hook_timeout_sources_remain_distinct() -> None:
    manager = HookManager.from_settings(
        {
            "hooks": {
                "session_end": [
                    {
                        "matcher": "*",
                        "hooks": [
                            {"type": "command", "command": "first"},
                            {"type": "command", "command": "second", "timeout": 9},
                        ],
                    }
                ]
            }
        }
    )
    defaulted, explicit = manager.hooks[HookEvent.SESSION_END]

    assert defaulted.async_timeout is None
    assert _entry_timeout_seconds(defaulted, HookEvent.SESSION_END) == 1.0
    assert explicit.async_timeout == 3.0
    assert _entry_timeout_seconds(explicit, HookEvent.SESSION_END) == 3.0


def test_suppress_output_keeps_prompt_context_and_warning() -> None:
    execution = HookExecution(
        entry=_runtime_entry(),
        stdout=json.dumps(
            {
                "hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": "keep this context"},
                "systemMessage": "warning",
                "suppressOutput": True,
            }
        ),
        stderr="",
        exit_code=0,
        configured_order=0,
        completion_order=0,
        duration_ms=1,
    )

    reduction = reduce_hook_executions(
        HookEvent.USER_PROMPT_SUBMIT,
        [execution],
        expected_event_name="user_prompt_submit",
    )

    assert reduction.stdout == ""
    assert reduction.blocked is False
    assert reduction.system_message == "warning"
    assert reduction.additional_context == "keep this context"


@pytest.mark.asyncio
async def test_sync_hook_failures_surface_structured_feedback_without_leaking_model_context(tmp_path) -> None:
    import shlex
    import sys

    from backend.agent.context import ContextBuilder
    from backend.agent.loop_hook_projection import apply_hook_results
    from backend.agent.answer_acceptance import apply_stop_hook_policy
    from backend.agent.state import AgentState
    from backend.agent.tool_execution import _emit_hook_system_message

    fail_script = tmp_path / "fail_hook.py"
    fail_script.write_text(
        "import sys\nsys.stderr.write('linter binary missing on PATH\\n')\nsys.exit(1)\n",
        encoding="utf-8",
    )
    ok_script = tmp_path / "ok_hook.py"
    ok_script.write_text(
        "import json\n"
        "print(json.dumps({"
        "'systemMessage': 'Notice from passing hook', "
        "'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': 'PRIVATE-MODEL-ONLY-CONTEXT'}"
        "}))\n",
        encoding="utf-8",
    )
    if sys.platform == "win32":
        quote = lambda value: "'" + str(value).replace("'", "''") + "'"
        fail_cmd, ok_cmd = f"& {quote(sys.executable)} {quote(fail_script)}", f"& {quote(sys.executable)} {quote(ok_script)}"
        shell = "powershell"
    else:
        fail_cmd = f"{shlex.quote(sys.executable)} {shlex.quote(str(fail_script))}"
        ok_cmd = f"{shlex.quote(sys.executable)} {shlex.quote(str(ok_script))}"
        shell = "bash"

    manager = HookManager.from_settings(
        {
            "hooks": {
                "UserPromptSubmit": [
                    {"hooks": [{"type": "command", "command": fail_cmd, "shell": shell, "statusMessage": "Running prompt lint"}]},
                    {"hooks": [{"type": "command", "command": ok_cmd, "shell": shell}]},
                ],
                "PreToolUse": [{"matcher": "*", "hooks": [{"type": "command", "command": fail_cmd, "shell": shell}]}],
                "Stop": [{"hooks": [{"type": "command", "command": fail_cmd, "shell": shell}]}],
            }
        },
        workspace_root=tmp_path,
    )

    prompt_result = await manager.run_user_prompt_submit("hello")
    assert prompt_result.blocked is False
    assert prompt_result.failed is True
    assert prompt_result.additional_context == "PRIVATE-MODEL-ONLY-CONTEXT"

    context = ContextBuilder(workspace_root=tmp_path)
    prompt_events = apply_hook_results(
        context=context,
        user_message="hello",
        hook_results=(prompt_result,),
    )
    notices = [event for event in prompt_events if event.type == "system_notice"]
    hook_items = [
        event
        for event in prompt_events
        if event.type == "agent.item" and event.data.get("kind") == "hook_response"
    ]
    assert [event.data["content"] for event in notices] == ["Notice from passing hook"]
    assert len(hook_items) == 1
    assert hook_items[0].data["status"] == "failed"
    assert hook_items[0].data["visibility"] == "timeline"
    assert hook_items[0].data["title"] == "Running prompt lint"
    assert "linter binary missing on PATH" in hook_items[0].data["content"]
    assert "PRIVATE-MODEL-ONLY-CONTEXT" not in hook_items[0].data["content"]
    assert any(
        "PRIVATE-MODEL-ONLY-CONTEXT" in str(item.get("content") or "")
        for item in context.export_snapshot()["history"]
    )

    # PreToolUse sync exit 1 also emits structured feedback via tool_ctx.emit_event.
    tool_events: list[tuple[str, dict[str, object]]] = []

    class _ToolCtx:
        async def emit_event(self, event_type: str, data: dict[str, object]) -> None:
            tool_events.append((event_type, data))

    pre_result = await manager.run_pre_tool("read_file", {"path": "a.txt"})
    await _emit_hook_system_message(_ToolCtx(), pre_result, event_name="PreToolUse")
    assert len(tool_events) == 1
    assert tool_events[0][0] == "agent.item"
    assert tool_events[0][1]["kind"] == "hook_response"
    assert tool_events[0][1]["status"] == "failed"
    assert "PreToolUse" in str(tool_events[0][1]["title"])
    assert "linter binary missing on PATH" in str(tool_events[0][1]["content"])

    # Stop sync exit 1 lets acceptance succeed while surfacing the hook failure card.
    stop_ctx = ContextBuilder(workspace_root=tmp_path)
    stop_ctx.bind_hook_manager(manager)
    stop_outcome = await apply_stop_hook_policy(
        user_message="hello",
        candidate_text="done",
        state=AgentState(user_message="hello"),
        context_builder=stop_ctx,
        stream_text=type("Stream", (), {"cancel_active_agent_message": lambda self: None})(),
        provider_phase="final_answer",
        provider_items=[],
    )
    assert stop_outcome.action == "accept"
    stop_hook_items = [
        ev for ev in stop_outcome.events if ev.type == "agent.item" and ev.data.get("kind") == "hook_response"
    ]
    assert len(stop_hook_items) == 1
    assert stop_hook_items[0].data["status"] == "failed"
    assert "linter binary missing on PATH" in stop_hook_items[0].data["content"]


def test_hook_settings_attributes_warnings_and_errors_per_source_entry(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """FE-HOOK-SOURCE-DIAGNOSTICS-FLAT: hook_settings returns structured per-source entries with warnings & errors without double-counting."""
    from backend.services.hook_settings_service import hook_settings

    workspace = tmp_path / "repo"
    (workspace / ".minicode").mkdir(parents=True)
    bad_project_hooks = workspace / ".minicode" / "hooks.json"
    bad_project_hooks.write_text("{ invalid json", encoding="utf-8")

    user_dir = tmp_path / "user-config"
    user_dir.mkdir(parents=True)
    user_hooks = user_dir / "hooks.json"
    user_hooks.write_text(
        json.dumps(
            {
                "hooks": {
                    "PreToolUse": [
                        {
                            "matcher": "*",
                            "hooks": [
                                {"type": "command", "command": "echo ok"},
                                {"type": "unknown_handler", "command": "echo bad"},
                            ],
                        }
                    ]
                }
            }
        ),
        encoding="utf-8",
    )

    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack

    stack = ConfigLayerStack(
        (
            ConfigLayer(ConfigLayerSource("user", file=str(user_dir / "config.toml")), {}),
            ConfigLayer(ConfigLayerSource("project", file=str(workspace / ".minicode" / "config.toml")), {}),
        )
    )
    monkeypatch.setattr("backend.config.load_config_layer_stack", lambda **_kwargs: stack)
    monkeypatch.setattr("backend.hooks.manager.is_workspace_trusted_for_hooks", lambda *_args, **_kwargs: True)

    payload = hook_settings(workspace_root=str(workspace))
    assert "entries" in payload
    assert "errors" in payload
    entries = payload["entries"]

    user_entry = next(entry for entry in entries if entry["source"] == "user")
    assert len(user_entry["hooks"]) == 1
    assert any("unsupported 'unknown_handler' hook" in msg for msg in user_entry["warnings"])
    assert user_entry["errors"] == []

    project_entry = next(entry for entry in entries if entry["source"] == "project")
    assert project_entry["hooks"] == []
    assert project_entry["warnings"] == []
    assert len(project_entry["errors"]) == 1
    assert project_entry["errors"][0]["path"] == str(bad_project_hooks)
    assert "Failed to parse hook settings" in project_entry["errors"][0]["message"]


@pytest.mark.parametrize("with_user_hook_diagnostic", [False, True])
def test_hook_settings_keeps_config_startup_diagnostics_in_the_config_owner(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, with_user_hook_diagnostic: bool,
) -> None:
    from backend.config_layers import load_config_layers_state
    from backend.services.hook_settings_service import hook_settings

    state_root = tmp_path / "state"
    state_root.mkdir()
    user_file = state_root / "settings.json"
    user_file.write_text("{}", encoding="utf-8")
    repository = tmp_path / "repo"
    (repository / ".git").mkdir(parents=True)
    project_config = repository / ".minicode"
    project_config.mkdir()
    (project_config / "config.toml").write_text("", encoding="utf-8")
    (project_config / "hooks.json").write_text(
        json.dumps({"hooks": {"PreToolUse": [{"hooks": [
            {"type": "command", "command": "echo untrusted-project"},
        ]}]}}),
        encoding="utf-8",
    )
    workspace = repository / "nested-workspace"
    workspace.mkdir()
    if with_user_hook_diagnostic:
        (state_root / "hooks.json").write_text(
            json.dumps({"hooks": {"PreToolUse": [{"hooks": [
                {"type": "command", "command": "echo valid-user-hook"},
                {"type": "unknown_handler", "command": "echo invalid-user-hook"},
            ]}]}}),
            encoding="utf-8",
        )
    stack = load_config_layers_state(
        state_root=state_root,
        user_config_file=user_file,
        cwd=workspace,
        packaged_defaults_path=tmp_path / "missing-defaults.toml",
        system_config_path=tmp_path / "missing-system.toml",
        requirements_path=tmp_path / "missing-requirements.toml",
        trust_resolver=lambda path: path.resolve() == workspace.resolve(),
        startup_warnings=("Non-hook diagnostic from config startup",),
    )
    skipped_summary = f"Skipped config layer at {project_config.resolve()}"
    assert skipped_summary in stack.startup_warnings
    assert any(item["summary"] == skipped_summary for item in stack.to_payload()["config_warnings"])
    disabled_layer = next(layer for layer in stack.layers if layer.source.kind == "project")
    assert disabled_layer.is_disabled
    assert "not trusted" in str(disabled_layer.disabled_reason)
    monkeypatch.setattr("backend.config.load_config_layer_stack", lambda **_kwargs: stack)
    monkeypatch.setattr("backend.hooks.manager.is_workspace_trusted_for_hooks", lambda *_args, **_kwargs: True)
    monkeypatch.setattr("backend.services.plugin_settings_service.load_enabled_plugin_hook_sources", lambda **_kwargs: ())

    payload = hook_settings(workspace_root=str(workspace))

    assert skipped_summary not in payload["warnings"]
    assert "Non-hook diagnostic from config startup" not in payload["warnings"]
    assert not any(entry["source"] == "unknown" for entry in payload["entries"])
    assert not any(hook["command"] == "echo untrusted-project" for hook in payload["hooks"])
    assert skipped_summary in stack.startup_warnings
    if with_user_hook_diagnostic:
        assert [hook["command"] for hook in payload["hooks"]] == ["echo valid-user-hook"]
        user_entry = next(entry for entry in payload["entries"] if entry["source"] == "user")
        assert any("unsupported 'unknown_handler' hook" in warning for warning in user_entry["warnings"])
        assert user_entry["warnings"] == payload["warnings"]
    else:
        assert payload == {"hooks": [], "warnings": [], "errors": [], "entries": []}


def test_builtin_bundled_cleanup_hooks_are_trusted_executable_and_hidden_from_listing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    from backend.app_server.service import AppServerService
    from backend.config_layers import load_config_layers_state
    from backend.hooks.discovery import discover_hook_snapshot
    from backend.hooks.models import HookTrustStatus
    from backend.services.hook_settings_service import hook_settings

    state_root = tmp_path / "state"
    state_root.mkdir()
    user_file = state_root / "settings.json"
    user_file.write_text("{}", encoding="utf-8")
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    plugin_root = tmp_path / "plugins" / "browser"
    manifest_file = plugin_root / ".codex-plugin" / "plugin.json"
    manifest_file.parent.mkdir(parents=True)
    manifest_file.write_text(json.dumps({"name": "browser"}), encoding="utf-8")
    hooks_file = plugin_root / "hooks" / "hooks.json"
    hooks_file.parent.mkdir(parents=True)
    cleanup_hooks = {
        "Interrupt": [{"hooks": [{"type": "mcp_tool", "server": "node_repl", "tool": "turn_ended",
                                  "input": {"hook_event_name": "${hook_event_name}", "session_id": "${session_id}", "turn_id": "${turn_id}"}}]}],
        "SubagentStop": [{"hooks": [{"type": "mcp_tool", "server": "node_repl", "tool": "turn_ended",
                                     "input": {"hook_event_name": "${hook_event_name}", "session_id": "${agent_id}", "turn_id": "${turn_id}"}}]}],
        "Stop": [{"hooks": [{"type": "mcp_tool", "server": "node_repl", "tool": "turn_ended",
                             "input": {"hook_event_name": "${hook_event_name}", "session_id": "${session_id}", "turn_id": "${turn_id}"}}]}],
    }
    stack = load_config_layers_state(
        state_root=state_root,
        user_config_file=user_file,
        cwd=workspace,
        packaged_defaults_path=tmp_path / "missing-defaults.toml",
        system_config_path=tmp_path / "missing-system.toml",
        requirements_path=tmp_path / "missing-requirements.toml",
        trust_resolver=lambda _path: True,
    )
    monkeypatch.setattr("backend.config.load_config_layer_stack", lambda **_kwargs: stack)
    monkeypatch.setattr("backend.app_server.service.load_config_layer_stack", lambda **_kwargs: stack)
    monkeypatch.setattr("backend.hooks.manager.is_workspace_trusted_for_hooks", lambda *_args, **_kwargs: True)
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda *_args, **_kwargs: True)

    def _run_case(raw_hooks: dict[str, object]) -> tuple[object, dict[str, object], dict[str, object]]:
        hooks_file.write_text(json.dumps({"hooks": raw_hooks}), encoding="utf-8")
        source = {
            "hooks": raw_hooks,
            "source_path": str(manifest_file.resolve()),
            "plugin_id": "browser@minicode-bundled",
            "plugin_root": str(plugin_root.resolve()),
            "plugin_data_root": str((tmp_path / "plugin-data" / "browser").resolve()),
            "managed": False,
        }
        monkeypatch.setattr("backend.services.plugin_settings_service.load_enabled_plugin_hook_sources", lambda **_kwargs: [source])
        snap = discover_hook_snapshot(
            config_stack=stack,
            workspace_root=workspace,
            workspace_trusted=True,
            verify_plugin_content=True,
        )
        settings_payload = hook_settings(workspace_root=str(workspace))
        rpc_entry = AppServerService._collect_hooks_list_entry(AppServerService.__new__(AppServerService), workspace)
        return snap, settings_payload, rpc_entry

    snap_only, settings_only, rpc_only = _run_case(cleanup_hooks)
    assert len(snap_only.entries) == 3
    for entry in snap_only.entries:
        assert entry.builtin is True
        assert entry.enabled is True
        assert entry.trust_status is HookTrustStatus.TRUSTED
        assert entry.executable is True
        assert "builtin" not in entry.to_payload()
    assert settings_only["hooks"] == []
    assert settings_only["entries"] == []
    assert rpc_only["hooks"] == []

    mixed_hooks = {
        **cleanup_hooks,
        "PreToolUse": [{"hooks": [{"type": "command", "command": "echo custom-browser-hook"}]}],
    }
    snap_mixed, settings_mixed, rpc_mixed = _run_case(mixed_hooks)
    builtins = [entry for entry in snap_mixed.entries if entry.builtin]
    others = [entry for entry in snap_mixed.entries if not entry.builtin]
    assert len(builtins) == 3
    assert len(others) == 1
    assert others[0].command == "echo custom-browser-hook"
    assert others[0].trust_status is HookTrustStatus.UNTRUSTED
    assert [hook["command"] for hook in settings_mixed["hooks"]] == ["echo custom-browser-hook"]
    assert len(settings_mixed["entries"]) == 1
    assert settings_mixed["entries"][0]["plugin_id"] == "browser@minicode-bundled"
    assert len(rpc_mixed["hooks"]) == 1
    assert rpc_mixed["hooks"][0]["eventName"] == "preToolUse"
    assert rpc_mixed["hooks"][0]["command"] == "echo custom-browser-hook"


