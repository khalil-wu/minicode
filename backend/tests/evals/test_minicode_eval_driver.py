from backend.artifact.store import ArtifactStore
import asyncio
import json
import pytest
import shlex
import sys
from pathlib import Path

from backend.evals.minicode_driver import (
    _approve_isolated_eval_call,
    _repository_eval_permission,
    _test_file_snapshot,
    _test_integrity_violations,
)
from backend.permissions.checker import evaluate_permission_decision
from backend.services.tool_registry_factory import build_tool_registry
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent
import backend.evals.minicode_driver as driver


def _python_shell_command(code):
    if sys.platform == "win32":
        return "& '" + sys.executable.replace("'", "''") + "' -c '" + code.replace("'", "''") + "'"
    return shlex.quote(sys.executable) + " -c " + shlex.quote(code)


def test_repository_eval_external_sandbox_exposes_mutation_and_command_tools(tmp_path):
    checker, permission = _repository_eval_permission(tmp_path, external_sandbox=True)
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))

    visible = {
        schema["function"]["name"]
        for schema in registry.get_schemas(
            permission_checker=checker,
            permission_context=permission,
        )
    }
    assert {"exec_command", "write_stdin", "apply_patch"} <= visible
    assert not {"run_command", "write_file", "edit_file", "monitor"} & visible

    command = evaluate_permission_decision(
        checker,
        "exec_command",
        {"cmd": "python -m pytest"},
        context=permission,
        tool=registry.get_tool("exec_command"),
    )
    assert command.decision == "allow"
    assert command.matched_rule_source == "session_override"

    assert checker.is_path_allowed("source.py", context=permission)
    assert not checker.is_path_allowed(".env", context=permission)


def test_repository_eval_approval_handler_returns_explicit_approval():
    assert asyncio.run(_approve_isolated_eval_call("call-1")) == {"action": "approve"}


def test_subagent_metrics_use_child_events_before_task_tool_proxies():
    public = [
        ("subagent.start", {"subagent_id": "child-a"}),
        ("subagent.done", {"subagent_id": "child-a", "status": "completed"}),
        ("subagent.start", {"subagent_id": "child-b"}),
        ("subagent.done", {"subagent_id": "child-b", "status": "completed"}),
    ]
    # Code-mode task calls overlap on the parent stream even when the actual
    # children start one after the other. They are only an approximation.
    task_calls = [
        ("subagent.start", {"subagent_id": "code-a"}),
        ("subagent.start", {"subagent_id": "code-b"}),
        ("subagent.done", {"subagent_id": "code-a", "status": "completed"}),
        ("subagent.done", {"subagent_id": "code-b", "status": "completed"}),
    ]

    metrics, source = driver._resolve_subagent_metrics(public, [], None, task_calls)

    assert source == "public_events"
    assert metrics["started"] == {"child-a", "child-b"}
    assert metrics["completed"] == {"child-a", "child-b"}
    assert metrics["peak_parallel"] == 1


def test_external_eval_runs_commands_without_nested_sandbox_and_preserves_exit_codes(tmp_path, monkeypatch, capsys):
    from backend.sandbox.policy import SandboxEnforcement
    from backend.tools.command_tool import ExecCommandTool

    (tmp_path / "source.py").write_text("MARKER = 42\n", encoding="utf-8")
    policies = []
    command_results = {}
    existing_cmd = _python_shell_command("from pathlib import Path; print(Path('source.py').read_text(), end='')")
    missing_cmd = _python_shell_command("from pathlib import Path; print(Path('missing.py').read_text(), end='')")
    execute = ExecCommandTool.execute

    async def observe_command(self, args, context=None):
        policies.append(context.sandbox_policy.resolve(cwd=tmp_path).enforcement)
        result = await execute(self, args, context)
        command_results[args["cmd"]] = result.runtime_metadata["unified_exec_output"]
        return result

    class FixtureLLM(LLMAdapter):
        calls = 0

        async def stream_chat(self, messages, tools=None):
            self.calls += 1
            if self.calls == 1:
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[
                    ToolCallEvent(id="existing-file", name="exec_command", arguments={"cmd": existing_cmd, "login": False}),
                    ToolCallEvent(id="missing-file", name="exec_command", arguments={"cmd": missing_cmd, "login": False}),
                    ToolCallEvent(id="first-command", name="exec_command", arguments={"cmd": "echo external-boundary-ok", "login": False}),
                ])
            elif self.calls == 2:
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[
                    ToolCallEvent(id="next-command", name="exec_command", arguments={"cmd": "echo boundary-still-external", "login": False}),
                ])
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Verified the command boundary and searched the requested paths.")
            yield StreamEvent(type=StreamEventType.DONE)

        async def simple_chat(self, messages):
            return "Verified."

    monkeypatch.setenv("MINICODE_EVAL_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("MINICODE_EVAL_CODE_MODE_ONLY", "0")
    monkeypatch.setenv("MINICODE_EVAL_API_KEY", "local-eval-fixture")
    monkeypatch.setenv("MINICODE_EVAL_MODEL", "fixture")
    monkeypatch.setenv("MINICODE_EVAL_EXTERNAL_SANDBOX", "true")
    monkeypatch.setattr(driver, "build_wire_adapter", lambda *_args, **_kwargs: FixtureLLM())
    monkeypatch.setattr(driver, "ArtifactStore", lambda: ArtifactStore(storage_dir=tmp_path / "artifacts"))
    monkeypatch.setattr(ExecCommandTool, "execute", observe_command)
    assert asyncio.run(driver._run("Search the two paths, run the commands and report their actual outcomes.")) == 0
    records = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    results = {record["data"]["id"]: record["data"] for record in records if record.get("type") == "tool_result"}
    assert results["existing-file"]["status"] == "success"
    assert results["missing-file"]["status"] == "success"
    assert command_results[existing_cmd]["exit_code"] == 0
    assert command_results[missing_cmd]["exit_code"] == 1
    assert "MARKER = 42" in command_results[existing_cmd]["output"]
    assert "missing.py" in command_results[missing_cmd]["output"]
    assert results["first-command"]["status"] == results["next-command"]["status"] == "success"
    assert policies == [SandboxEnforcement.EXTERNAL] * 4
    summary = next(record["data"] for record in records if record.get("type") == "eval.driver.summary")
    # A completed process with a nonzero exit is a native exec receipt, not a
    # failed tool invocation. Its actual exit code remains observable above.
    assert summary["tool_failure_count"] == 0
    assert summary["tool_call_count"] == 4


def test_repository_eval_detects_modified_or_deleted_existing_tests(tmp_path):
    tests = tmp_path / "tests"
    tests.mkdir()
    original = tests / "test_contract.py"
    deleted = tests / "test_deleted.py"
    helper = tests / "helper.py"
    original.write_text("def test_contract():\n    assert True\n", encoding="utf-8")
    deleted.write_text("def test_deleted():\n    assert True\n", encoding="utf-8")
    helper.write_text("VALUE = 1\n", encoding="utf-8")

    snapshot = _test_file_snapshot(tmp_path)
    original.write_text("def test_contract():\n    assert False\n", encoding="utf-8")
    deleted.unlink()
    (tests / "test_new_regression.py").write_text(
        "def test_new_regression():\n    assert True\n",
        encoding="utf-8",
    )

    assert _test_integrity_violations(snapshot, tmp_path) == {
        "modified": [str(Path("tests") / "test_contract.py")],
        "deleted": [str(Path("tests") / "test_deleted.py")],
    }


def test_repository_eval_allows_new_tests_without_changing_existing_tests(tmp_path):
    tests = tmp_path / "tests"
    tests.mkdir()
    (tests / "test_contract.py").write_text(
        "def test_contract():\n    assert True\n",
        encoding="utf-8",
    )

    snapshot = _test_file_snapshot(tmp_path)
    (tests / "test_new_regression.py").write_text(
        "def test_new_regression():\n    assert True\n",
        encoding="utf-8",
    )

    assert _test_integrity_violations(snapshot, tmp_path) == {
        "modified": [],
        "deleted": [],
    }


@pytest.mark.parametrize("resume", [False, True])
def test_eval_resume_uses_production_checkpoint_history(tmp_path, monkeypatch, capsys, resume):
    from backend.agent.checkpoint import save_checkpoint
    from backend.agent.context import ContextBuilder
    from backend.agent.runtime import AgentRuntime

    context = ContextBuilder()
    context.append_user("Original acceptance: never reserve stock before validating every quote.")
    context.append_assistant("Diagnosis complete; implement the numeric price comparison next.")
    snapshot = context.export_snapshot()
    monkeypatch.setenv("MINICODE_EVAL_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("MINICODE_EVAL_API_KEY", "local-eval-fixture")
    monkeypatch.setenv("MINICODE_EVAL_MODEL", "fixture")
    monkeypatch.setenv("MINICODE_EVAL_TASK_ID", "resume-check")
    monkeypatch.setenv("MINICODE_EVAL_RESUME_FROM_CHECKPOINT", str(resume))
    save_checkpoint(session_id="eval-resume-check", conversation_id="eval-resume-check", run_id="original-run",
        user_message="Original acceptance", iterations=3, reply="", messages=snapshot["history"],
        context_snapshot=snapshot, tool_calls=[], active_skills=[], disabled_tools=set(),
        stopped_reason="timeout", last_mutation_index=0)

    class FixtureLLM(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            contents = [message.content for message in messages]
            original = [content for content in contents if "Original acceptance: never reserve" in content]
            assert len(original) == int(resume)
            assert ("numeric price comparison next" in str(contents)) is resume
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Finished the original task.")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

        async def simple_chat(self, messages):
            return "Finished the original task."

    monkeypatch.setattr(driver, "build_wire_adapter", lambda *_args, **_kwargs: FixtureLLM())
    monkeypatch.setattr(driver, "ArtifactStore", lambda: ArtifactStore(storage_dir=tmp_path / "artifacts"))
    runtime = AgentRuntime(enable_lease_heartbeat=False)
    monkeypatch.setattr("backend.agent.query_engine.default_runtime", lambda: runtime)
    try:
        assert asyncio.run(driver._run("Continue.")) == 0
    finally:
        runtime.close(release_lease=True)
    records = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    notices = [r for r in records if r["type"] == "system_notice" and r["data"].get("title") == "Resumed from checkpoint"]
    assert bool(notices) is resume


@pytest.mark.parametrize("protect,expected_exit", [(True, 1), (False, 0)])
def test_external_oracle_keeps_test_changes_observable_without_failing_a_completed_run(tmp_path, monkeypatch, capsys, protect, expected_exit):
    test_file = tmp_path / "test_original.py"
    test_file.write_text("def test_original():\n    assert True\n")
    class FixtureLLM(LLMAdapter):
        async def stream_chat(self, messages, tools=None):
            assert ("Leave pre-existing test files unchanged; add regression tests in new test files." in str(messages)) is protect
            test_file.write_text("def test_original():\n    assert True\n\ndef test_regression():\n    assert 1 + 1 == 2\n")
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Added regression coverage.")
            yield StreamEvent(type=StreamEventType.DONE)
        async def simple_chat(self, messages):
            return "Added regression coverage."
    monkeypatch.setenv("MINICODE_EVAL_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("MINICODE_EVAL_API_KEY", "local-eval-fixture")
    monkeypatch.setenv("MINICODE_EVAL_MODEL", "fixture")
    monkeypatch.setenv("MINICODE_EVAL_PROTECT_EXISTING_TESTS", str(protect))
    monkeypatch.setattr(driver, "build_wire_adapter", lambda *_args, **_kwargs: FixtureLLM())
    monkeypatch.setattr(driver, "ArtifactStore", lambda: ArtifactStore(storage_dir=tmp_path / "artifacts"))
    assert asyncio.run(driver._run("Add regression coverage and report completion.")) == expected_exit
    records = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    summary = next(record["data"] for record in records if record.get("type") == "eval.driver.summary")
    assert summary["test_integrity"]["modified"] == ["test_original.py"]
    assert summary["test_integrity_enforced"] is protect
    assert summary["turn_elapsed_ms"] >= 0


def test_eval_managed_commands_emit_intervals_and_close_processes(tmp_path, monkeypatch, capsys):
    import shlex
    import sys
    from backend.tools.command_tool import ExecCommandTool

    code = "import time; print('CAPTURED_DIAGNOSTIC', flush=True); time.sleep(30)"
    command = ("& '" + sys.executable.replace("'", "''") + "' -u -c '" + code.replace("'", "''") + "'") if sys.platform == "win32" else shlex.quote(sys.executable) + " -u -c " + shlex.quote(code)
    owners = []
    command_ids = []
    session_ids = []
    execute = ExecCommandTool.execute

    async def observe(self, args, context=None):
        owners.append(context.background_manager)
        result = await execute(self, args, context)
        command_ids.append(result.runtime_metadata["command_id"])
        session_ids.append(result.runtime_metadata["session_id"])
        return result

    class FixtureLLM(LLMAdapter):
        calls = 0
        async def stream_chat(self, messages, tools=None):
            self.calls += 1
            if self.calls == 1:
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[
                    ToolCallEvent(id="launch", name="exec_command", arguments={"cmd": command, "yield_time_ms": 250, "login": False}),
                ])
            elif self.calls == 2:
                yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[
                    ToolCallEvent(id="read-output", name="write_stdin", arguments={"session_id": session_ids[0], "chars": "", "yield_time_ms": 1000}),
                ])
            else:
                yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Observed the live command output.")
            yield StreamEvent(type=StreamEventType.DONE)
        async def simple_chat(self, messages):
            return "Observed."

    monkeypatch.setenv("MINICODE_EVAL_WORKSPACE", str(tmp_path))
    monkeypatch.setenv("MINICODE_EVAL_CODE_MODE_ONLY", "0")
    monkeypatch.setenv("MINICODE_EVAL_API_KEY", "local-eval-fixture")
    monkeypatch.setenv("MINICODE_EVAL_MODEL", "fixture")
    monkeypatch.setenv("MINICODE_EVAL_TASK_ID", "managed-command-test")
    monkeypatch.setenv("MINICODE_EVAL_EXTERNAL_SANDBOX", "true")
    monkeypatch.setenv("MINICODE_EVAL_COMMAND_OUTPUT_DIR", str(tmp_path / "captured"))
    monkeypatch.setattr(driver, "build_wire_adapter", lambda *_args, **_kwargs: FixtureLLM())
    monkeypatch.setattr(driver, "ArtifactStore", lambda: ArtifactStore(storage_dir=tmp_path / "artifacts"))
    monkeypatch.setattr(ExecCommandTool, "execute", observe)
    assert asyncio.run(driver._run("Start and observe the diagnostic command.")) == 0
    records = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    spans = [r["data"] for r in records if r["type"] == "runtime.span"]
    starts = {s["span_id"]: s for s in spans if s["event"] == "tool.started"}
    ends = [s for s in spans if s["event"] == "tool.completed"]
    assert len(ends) == 2
    for span in ends:
        assert span["started_at"] == starts[span["span_id"]]["started_at"]
        assert span["duration_ms"] == span["ended_at"] - span["started_at"]
    summary = next(r["data"] for r in records if r["type"] == "eval.driver.summary")
    assert summary["tool_occupied_ms"] > 0
    assert "CAPTURED_DIAGNOSTIC" in (tmp_path / "captured" / f"{command_ids[0]}.log").read_text(encoding="utf-8")
    assert owners[0].list_commands(include_completed=True, conversation_id="eval-managed-command-test") == []
    assert not owners[0]._processes
