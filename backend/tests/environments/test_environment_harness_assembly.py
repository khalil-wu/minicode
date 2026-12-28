"""Production SDK and ContextBuilder against real local/Source attachments."""
from __future__ import annotations

from contextlib import aclosing
from dataclasses import replace
from types import SimpleNamespace
import os

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.environment_prompt import load_environment_project_instructions
from backend.agent.environment_selection import TurnEnvironmentRequest, TurnEnvironmentSelection, TurnEnvironmentSnapshot
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.agent.state import AgentState
from backend.config import AgentSettings
from backend.llm.base import LLMAdapter, LLMMessage, StreamEvent, StreamEventType
from backend.sdk import create_session, create_tool_registry
from backend.tests.executor.test_executor_tool_admission import executor_host
from backend.tests.executor.test_executor_tool_admission import batch


class CaptureModel(LLMAdapter):
    def __init__(self):
        self.requests = []

    async def simple_chat(self, messages, **kwargs):
        raise AssertionError("No auxiliary model request expected")

    async def stream_chat(self, messages, tools=None, metadata=None):
        self.requests.append(messages)
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Captured the accepted environment.", phase="final_answer")
        yield StreamEvent(type=StreamEventType.DONE)


@pytest.mark.asyncio
async def test_context_builder_reads_selected_project_docs_and_git_without_controller_workspace(executor_host, tmp_path, monkeypatch):
    host = executor_host
    target = tmp_path / "selected-target"
    target.mkdir()
    (target / ".git").mkdir()
    (target / "AGENTS.override.md").write_text("TARGET_OVERRIDE_ONLY", encoding="utf-8")
    (target / "AGENTS.md").write_text("TARGET_ORDINARY_MUST_NOT_WIN", encoding="utf-8")
    (host.workspace / "AGENTS.md").write_text("CONTROLLER_PROJECT_MUST_NOT_LEAK", encoding="utf-8")
    identity = host.environments.primary().selection.environment_id
    request = TurnEnvironmentRequest(identity, target.as_uri(), (target.as_uri(),))
    await host.owner.update_selections((TurnEnvironmentSelection.from_request(request),))
    captured = await host.owner.snapshot()
    host.context.run_context.turn_environments = captured
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(host.context)
    try:
        await builder._ensure_environment_project_instructions()
        await builder._ensure_git_status_context(host.workspace)
        state = AgentState(user_message="Use the selected executor", workspace_root=host.workspace)
        def forbidden_host_read(*args):
            pytest.fail("A captured executor must not discover controller shell or project details")
        monkeypatch.setattr("backend.agent.prompting.build_static_environment_info", forbidden_host_read)
        state.workspace_context = SimpleNamespace(get_project_summary=forbidden_host_read)
        prompt = "\n".join(message.content for message in builder._render_prompt_messages(state, host.workspace))
        assert "TARGET_OVERRIDE_ONLY" in prompt
        assert "CONTROLLER_PROJECT_MUST_NOT_LEAK" not in prompt
        assert "TARGET_ORDINARY_MUST_NOT_WIN" not in prompt
        assert builder._git_status_workspace == target.as_uri()
        assert "host_environment" not in {section["name"] for section in state.prompt_context["prompt_section_summary"]["sections"]}
        xml = builder._build_environment_context_xml(state)
        assert str(target) in xml and str(host.workspace) not in xml
        assert (await load_environment_project_instructions(captured, max_bytes=6)).text == "TARGET"
    finally:
        await captured.aclose()


@pytest.mark.asyncio
async def test_empty_captured_environment_prompt_never_uses_host_paths_or_shell(executor_host, monkeypatch):
    host = executor_host
    host.context.run_context.turn_environments = TurnEnvironmentSnapshot()
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(host.context)
    state = AgentState(user_message="Observe no executor", workspace_root=host.workspace)
    await builder._ensure_environment_project_instructions()
    await builder._ensure_git_status_context(host.workspace)
    monkeypatch.setattr("backend.agent.prompting.build_static_environment_info",
        lambda *args: pytest.fail("An empty captured environment must not discover a host shell"))
    prompt = builder._build_prompt_parts(state, host.workspace)
    assert "Host Environment" not in prompt.render_system()
    xml = builder._build_environment_context_xml(state)
    assert "<environment " not in xml and "<environments>" not in xml
    assert "<cwd>" not in xml and "<shell>" not in xml and "<filesystem>" not in xml
    assert builder._git_status_context == ""


def test_prompt_without_executor_snapshot_retains_host_context(tmp_path, monkeypatch):
    monkeypatch.setattr("backend.agent.prompting.build_static_environment_info", lambda *_: "HOST_ENVIRONMENT")
    state = AgentState(user_message="local input", workspace_root=tmp_path)
    state.workspace_context = SimpleNamespace(get_project_summary=lambda: "HOST_PROJECT")
    builder = ContextBuilder(workspace_root=tmp_path)
    prompt = builder._build_prompt_parts(state, tmp_path).render_system()
    assert "HOST_ENVIRONMENT" in prompt and "HOST_PROJECT" in prompt


@pytest.mark.asyncio
async def test_project_docs_share_budget_across_original_ready_attachments(executor_host, tmp_path):
    host = executor_host
    source = os.environ.get("MINICODE_SOURCE_EXECUTOR")
    if source is None:
        pytest.skip("requires an explicitly selected owned Source exec-server peer for the second attachment")
    first, second = tmp_path / "first", tmp_path / "second"
    for directory, text in ((first, "FIRST_"), (second, "SECOND_")):
        directory.mkdir()
        (directory / ".git").mkdir()
        (directory / "AGENTS.md").write_text(text, encoding="utf-8")
    source_home = tmp_path / "second-source-home"
    source_home.mkdir()
    host.manager.upsert({"id": "second", "program": source,
        "args": ["exec-server", "--listen", "stdio", "--concurrent-requests", "4"],
        "cwd": str(second), "env": {"CODEX_HOME": str(source_home)}})
    identity = host.environments.primary().selection.environment_id
    await host.owner.update_selections(tuple(TurnEnvironmentSelection.from_request(TurnEnvironmentRequest(name,
        directory.as_uri(), (directory.as_uri(),))) for name, directory in ((identity, first), ("second", second))))
    async with await host.owner.snapshot() as snapshot:
        text = (await load_environment_project_instructions(snapshot, max_bytes=8)).text
        assert f"for `{identity}` with root" in text and "for `second` with root" in text
        assert "FIRST_" in text and text.endswith("SE") and "SECOND_" not in text


@pytest.mark.asyncio
async def test_compaction_restores_real_target_bytes_without_reauthorizing_discarded_reads(executor_host, tmp_path):
    host = executor_host
    target = tmp_path / "compaction-target"
    target.mkdir()
    (target / "same-name.txt").write_text("REAL_TARGET_RESTORED_BYTES", encoding="utf-8")
    (host.workspace / "same-name.txt").write_text("CONTROLLER_FILE_MUST_NOT_RESTORE", encoding="utf-8")
    identity = host.environments.primary().selection.environment_id
    await host.owner.update_selections((TurnEnvironmentSelection.from_request(TurnEnvironmentRequest(identity,
        target.as_uri(), (target.as_uri(),))),))
    captured = await host.owner.snapshot()
    host.context.run_context.turn_environments = captured
    builder = ContextBuilder(workspace_root=host.workspace)
    builder.bind_tool_context(host.context)
    host.builder = builder
    host.context.metadata["_executor_read_file_hashes"] = builder.executor_read_file_hashes()
    host.context.metadata["_executor_observed_files"] = builder.executor_observed_files()
    try:
        _, result, _ = await batch(host, "read_file", {"file_path": "same-name.txt"})
        assert not result["is_error"], result
        assert builder.executor_read_file_hashes() and builder.executor_observed_files()
        await builder._ensure_environment_project_instructions()
        builder._install_compacted_history([LLMMessage(role="user", content="Preserved summary")],
            removed_prefix=0, recent_count=0, restore_state=host.state)
        await builder._restore_executor_files_after_compaction(host.state)
        assert not builder.executor_read_file_hashes()
        assert builder._workspace_root == host.workspace
        notes = "\n".join(note["content"] for note in builder._persistent_notes)
        assert "REAL_TARGET_RESTORED_BYTES" in notes and "CONTROLLER_FILE_MUST_NOT_RESTORE" not in notes
        cold = ContextBuilder(workspace_root=host.workspace)
        cold.load_snapshot(builder.export_snapshot())
        assert cold.executor_read_file_hashes() == {} and cold.executor_observed_files() == {}
    finally:
        await captured.aclose()


@pytest.mark.asyncio
async def test_sdk_session_and_fork_keep_actual_attachment_after_same_id_registry_replacement(executor_host, tmp_path):
    host = executor_host
    model = CaptureModel()
    runtime = AgentRuntime(metrics_file=tmp_path / "sdk-runtime/metrics.jsonl", enable_lease_heartbeat=False)
    original = host.environments.primary().environment
    identity = host.environments.primary().selection.environment_id
    request = TurnEnvironmentRequest(identity, host.workspace.as_uri(), (host.workspace.as_uri(),))
    config = replace(host.snapshot.config, agent=AgentSettings(code_mode_only=False, max_iterations=2))
    parent = create_session(session_id="actual-env-parent", workspace_root=host.workspace,
        llm=model, config=config, tool_registry=create_tool_registry(), artifact_store=host.context.artifact_store,
        permission_context=host.context.permission, run_context=RunContext(agent_runtime=runtime),
        environment_manager=host.manager, environment_requests=(request,))
    child = None

    async def collect(stream):
        async with aclosing(stream):
            events = [event async for event in stream]
        assert next(event for event in reversed(events) if event.type == "done").data["status"] == "completed", events

    try:
        await collect(parent.query("Capture original executor"))
        assert parent._thread_environments is not None and not parent._thread_environments.closed
        child = parent.fork(session_id="actual-env-child")
        if identity != "local":
            replacement = host.manager.upsert({"id": identity, "program": "minicode-owned-unused-replacement"})
            assert replacement is not original
        await parent.aclose()
        await collect(child.query("Use the inherited original executor"))
        async with await child._thread_environments.snapshot() as captured:
            assert captured.primary().environment is original
        assert len(model.requests) == 2
        assert all(any("<environment_context>" in message.content for message in messages) for messages in model.requests)
    finally:
        if child is not None:
            await child.aclose()
        await parent.aclose()
        runtime.close(release_lease=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
@pytest.mark.parametrize("stage", ["process/start", "process/write", "body", "ok"])
async def test_environment_hook_deadline_covers_start_write_and_body_and_retains_late_cleanup(
    executor_host, tmp_path, stage
):
    import asyncio
    import shutil
    import sys
    import time
    from backend.agent.environment_selection import EnvironmentConfigState
    from backend.hooks.environment import with_tool_environment_hooks
    from backend.tests.environments.test_environments import PEER
    from backend.tests.hooks.test_hooks_contract import _python_hook_command

    host = executor_host
    peer = tmp_path / "delayed_peer.py"
    peer_text = PEER.read_text(encoding="utf-8")
    if stage in {"process/start", "process/write"}:
        peer_text = peer_text.replace(
            "def call(method, params):\n",
            f"def call(method, params):\n    if method == {stage!r}:\n        __import__('time').sleep(0.7)\n",
        )
    if os.name != "nt":
        peer_text = peer_text.replace("else {}))", 'else {"start_new_session": True}))')
        peer_text = peer_text.replace(
            'state["child"].terminate()',
            '__import__("os").killpg(state["child"].pid, __import__("signal").SIGTERM)',
        )
    peer.write_text(peer_text, encoding="utf-8")
    script = host.workspace / "hook.py"
    script.write_text(
        "import sys,time\nfrom pathlib import Path\n"
        "sys.stdin.readline()\n"
        + ("time.sleep(0.7)\n" if stage == "body" else "")
        + "Path('completed').write_text('hook completed')\n"
        "print('{}', flush=True)\n",
        encoding="utf-8",
    )
    command, _shell = _python_hook_command(script)
    shell_name = "powershell" if sys.platform == "win32" else "bash"
    shell_path = shutil.which("powershell" if sys.platform == "win32" else "bash") or shutil.which("sh")
    assert shell_path
    host.manager.upsert(
        {
            "id": "delayed",
            "program": sys.executable,
            "args": [str(peer)],
            "cwd": str(host.workspace),
            "env": {"MINICODE_TEST_SHELL_NAME": shell_name, "MINICODE_TEST_SHELL_PATH": shell_path},
        }
    )
    hook_timeout = 3.0 if stage == "ok" else 0.2
    config = replace(
        host.environments.primary().config,
        environment_hooks={
            "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": command, "timeout": hook_timeout}]}]
        },
    )
    cwd = host.workspace.as_uri()
    request = TurnEnvironmentRequest("delayed", cwd, (cwd,), EnvironmentConfigState.ready(config))
    await host.owner.update_selections((TurnEnvironmentSelection.from_request(request),))
    async with await host.owner.snapshot() as snapshot:
        host.context.run_context.turn_environments = snapshot
        hook_manager = with_tool_environment_hooks(host.context, snapshot.turn_environments())
        started = time.monotonic()
        result = await asyncio.wait_for(hook_manager.run_pre_tool("Bash", {"command": "echo audit"}), timeout=4.5)
        elapsed = time.monotonic() - started
        if stage == "ok":
            assert not result.failed, result
            assert (host.workspace / "completed").exists()
        else:
            assert result.failed
            assert any("timed out" in err for err in result.errors), result
            assert elapsed < 0.55, elapsed
            assert not (host.workspace / "completed").exists()
        delayed_env = host.manager.get_environment("delayed")
        assert delayed_env is not None
        async with asyncio.timeout(3.5):
            while delayed_env.client.cleanup_tasks:
                await asyncio.gather(*tuple(delayed_env.client.cleanup_tasks), return_exceptions=True)
        assert not delayed_env.client.processes
        assert not (host.workspace / "completed").exists() if stage != "ok" else True


@pytest.mark.asyncio
async def test_ancestor_project_instruction_probes_run_concurrently_in_root_to_cwd_order(tmp_path):
    import asyncio
    import time
    from types import SimpleNamespace
    from backend.agent.environment_selection import EnvironmentConfig, EnvironmentConfigState, TurnEnvironment, TurnEnvironmentRequest, TurnEnvironmentSelection
    from backend.sandbox.policy import PermissionProfile

    repo = tmp_path / "repo"
    cursor = repo
    expected_layers: list[str] = []
    (repo / ".git").mkdir(parents=True)
    for depth in range(13):
        if depth > 0:
            cursor = cursor / f"dir_{depth}"
            cursor.mkdir()
        if depth == 5:
            (cursor / "AGENTS.override.md").write_text(f"OVERRIDE_L{depth}", encoding="utf-8")
            (cursor / "AGENTS.md").write_text(f"SHADOWED_L{depth}", encoding="utf-8")
            expected_layers.append(f"OVERRIDE_L{depth}")
        else:
            (cursor / "AGENTS.md").write_text(f"LAYER_{depth}", encoding="utf-8")
            expected_layers.append(f"LAYER_{depth}")

    from pathlib import Path
    from backend.workspace.executor_paths import ExecutorPath
    from backend.workspace.executor_service import ExecutorRpcError

    active_probes = 0
    max_in_flight = 0

    class _ConcurrentFS:
        async def get_metadata(self, uri: str, sandbox=None):
            nonlocal active_probes, max_in_flight
            active_probes += 1
            max_in_flight = max(max_in_flight, active_probes)
            try:
                await asyncio.sleep(0.04)
                local = Path(ExecutorPath.parse(uri).native)
                if not local.exists():
                    raise ExecutorRpcError(-32004, "No such file or directory")
                return {"isFile": local.is_file(), "isDirectory": local.is_dir()}
            finally:
                active_probes -= 1

        async def read_file(self, uri: str, sandbox=None):
            local = Path(ExecutorPath.parse(uri).native)
            return local.read_bytes()

    cwd_uri = cursor.as_uri()
    req = TurnEnvironmentRequest("local", cwd_uri, (cwd_uri,), EnvironmentConfigState.ready(
        EnvironmentConfig(PermissionProfile.disabled(), (cwd_uri,), sandbox_mode="danger-full-access")))
    selection = TurnEnvironmentSelection.from_request(req)
    scope = SimpleNamespace(platform_os=None, has_full_disk_read_access=lambda: True)

    class _Snap:
        def turn_environments(self):
            return (SimpleNamespace(selection=selection, permission_scope=scope, environment=SimpleNamespace(filesystem=_ConcurrentFS())),)

    started = time.monotonic()
    instructions = await load_environment_project_instructions(_Snap())
    elapsed = time.monotonic() - started

    assert max_in_flight >= 8, f"expected concurrent ancestor probes, got max_in_flight={max_in_flight}"
    assert elapsed < 0.65, f"expected bounded concurrent duration, took {elapsed:.3f}s"
    assert instructions.text.split("\n\n") == expected_layers
    assert "SHADOWED_L5" not in instructions.text

    # Failure during concurrent probe cancels and drains remaining sibling tasks cleanly.
    call_count = 0
    leaked_tasks: list[asyncio.Task[object]] = []

    class _FailingFS(_ConcurrentFS):
        async def get_metadata(self, uri: str, sandbox=None):
            nonlocal call_count
            call_count += 1
            if "AGENTS.override.md" in uri and call_count > 1:
                if "dir_3" in uri:
                    raise ExecutorRpcError(-32000, "unexpected transport failure")
                await asyncio.sleep(0.2)
            return await super().get_metadata(uri, sandbox=sandbox)

    sandbox_scope = SimpleNamespace(
        platform_os=None,
        has_full_disk_read_access=lambda: False,
        sandbox_context=lambda: {"permissions": {"type": "read-only"}},
    )

    class _FailSnap:
        def turn_environments(self):
            return (SimpleNamespace(selection=selection, permission_scope=sandbox_scope, environment=SimpleNamespace(filesystem=_FailingFS())),)

    before_tasks = set(asyncio.all_tasks())
    with pytest.raises(ExecutorRpcError, match="unexpected transport failure"):
        await load_environment_project_instructions(_FailSnap())
    await asyncio.sleep(0)
    after_tasks = set(asyncio.all_tasks()) - before_tasks
    leaked_tasks.extend(task for task in after_tasks if not task.done())
    assert not leaked_tasks


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_environment_project_instructions_budget_warnings_matrix(executor_host, tmp_path):
    from backend.agent.environment_prompt import (
        EnvironmentProjectInstructions,
        PROJECT_DOC_BUDGET_GUIDANCE,
    )

    host = executor_host
    identity = host.environments.primary().selection.environment_id

    async def load_for(ws_root, nested_dir, *, max_bytes: int):
        request = TurnEnvironmentRequest(identity, nested_dir.as_uri(), (ws_root.as_uri(),))
        await host.owner.update_selections((TurnEnvironmentSelection.from_request(request),))
        snap = await host.owner.snapshot()
        try:
            return await load_environment_project_instructions(snap, max_bytes=max_bytes)
        finally:
            await snap.aclose()

    # Case A: root AGENTS.md = 222 bytes + nested AGENTS.override.md = 14 bytes under max_bytes=96.
    ws_a = tmp_path / "case-a"
    nested_a = ws_a / "nested"
    (ws_a / ".git").mkdir(parents=True)
    nested_a.mkdir()
    root_a = ("ROOT_A_RULE " * 20)[:222]
    assert len(root_a.encode("utf-8")) == 222
    (ws_a / "AGENTS.md").write_text(root_a, encoding="utf-8")
    (nested_a / "AGENTS.override.md").write_text("NESTED_A_OVER!", encoding="utf-8")

    res_a = await load_for(ws_a, nested_a, max_bytes=96)
    assert res_a.text == root_a[:96]
    assert "NESTED_A_OVER" not in res_a.text
    assert len(res_a.warnings) == 2
    assert "Loaded only 96 of 222 bytes" in res_a.warnings[0]
    assert str(ws_a / "AGENTS.md") in res_a.warnings[0]
    assert identity in res_a.warnings[0]
    assert "96-byte" in res_a.warnings[0]
    assert PROJECT_DOC_BUDGET_GUIDANCE in res_a.warnings[0]
    assert "Skipped project instructions" in res_a.warnings[1]
    assert str(nested_a / "AGENTS.override.md") in res_a.warnings[1]
    assert identity in res_a.warnings[1]
    assert "96-byte" in res_a.warnings[1]
    assert PROJECT_DOC_BUDGET_GUIDANCE in res_a.warnings[1]

    # Case C: root AGENTS.md = exact 96 bytes + nested AGENTS.override.md = 14 bytes under max_bytes=96.
    ws_c = tmp_path / "case-c"
    nested_c = ws_c / "nested"
    (ws_c / ".git").mkdir(parents=True)
    nested_c.mkdir()
    root_c = ("ROOT_C_EXACT_" + "Z" * 96)[:96]
    assert len(root_c.encode("utf-8")) == 96
    (ws_c / "AGENTS.md").write_text(root_c, encoding="utf-8")
    (nested_c / "AGENTS.override.md").write_text("NESTED_C_OVER!", encoding="utf-8")

    res_c = await load_for(ws_c, nested_c, max_bytes=96)
    assert res_c.text == root_c
    assert "NESTED_C_OVER" not in res_c.text
    assert len(res_c.warnings) == 1
    assert "Loaded only" not in res_c.warnings[0]
    assert "Skipped project instructions" in res_c.warnings[0]
    assert str(nested_c / "AGENTS.override.md") in res_c.warnings[0]
    assert PROJECT_DOC_BUDGET_GUIDANCE in res_c.warnings[0]

    # Case B: root 10B + override-wins + ignored same-dir AGENTS.md + unrelated sibling directory -> 0 warnings.
    ws_b = tmp_path / "case-b"
    nested_b = ws_b / "nested"
    sibling_b = ws_b / "sibling"
    (ws_b / ".git").mkdir(parents=True)
    nested_b.mkdir()
    sibling_b.mkdir()
    (ws_b / "AGENTS.md").write_text("ROOT_B_10_", encoding="utf-8")
    (nested_b / "AGENTS.md").write_text("SHADOWED_B_MUST_NOT_WIN", encoding="utf-8")
    (nested_b / "AGENTS.override.md").write_text("NESTED_B_OVER!", encoding="utf-8")
    (sibling_b / "AGENTS.md").write_text("SIBLING_B_OUTSIDE_CWD", encoding="utf-8")

    res_b = await load_for(ws_b, nested_b, max_bytes=96)
    assert res_b.warnings == ()
    assert res_b.text == "ROOT_B_10_\n\nNESTED_B_OVER!"
    assert "SHADOWED_B_MUST_NOT_WIN" not in res_b.text
    assert "SIBLING_B_OUTSIDE_CWD" not in res_b.text

    # Case Zero: max_bytes=0 returns empty instructions with no warnings.
    assert await load_for(ws_a, nested_a, max_bytes=0) == EnvironmentProjectInstructions("")


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_session_emits_project_instruction_budget_warnings_across_turns_compaction_and_restore(
    executor_host, tmp_path
):
    from backend.agent.environment_prompt import PROJECT_DOC_BUDGET_GUIDANCE
    from backend.config_layers import ConfigLayer, ConfigLayerSource, ConfigLayerStack
    from backend.llm.base import ToolCallEvent
    from backend.tools.read_file import ReadFileTool

    host = executor_host
    identity = host.environments.primary().selection.environment_id
    stack = ConfigLayerStack(
        layers=(
            ConfigLayer(
                source=ConfigLayerSource(kind="user", file=str(tmp_path / "user-config.toml")),
                config={"project_doc_max_bytes": 96},
            ),
        )
    )
    config = replace(
        host.snapshot.config,
        agent=AgentSettings(code_mode_only=False, max_iterations=4),
        config_layer_stack=stack,
    )
    runtime = AgentRuntime(metrics_file=tmp_path / "budget-runtime/metrics.jsonl", enable_lease_heartbeat=False)

    class _ScriptedBudgetModel(LLMAdapter):
        def __init__(self, *, use_tool_first: bool = False):
            self.requests = []
            self.use_tool_first = use_tool_first
            self._used_tool_for_turn = False

        def begin_turn(self, *, use_tool: bool = False) -> None:
            self.use_tool_first = use_tool
            self._used_tool_for_turn = False

        async def simple_chat(self, messages, **kwargs):
            raise AssertionError("No auxiliary model request expected")

        async def stream_chat(self, messages, tools=None, metadata=None):
            self.requests.append(messages)
            if self.use_tool_first and not self._used_tool_for_turn:
                self._used_tool_for_turn = True
                yield StreamEvent(
                    type=StreamEventType.TOOL_CALL,
                    tool_calls=[ToolCallEvent(id="read-ev", name="read_file", arguments={"file_path": "evidence.txt"})],
                )
                yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
                return
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="Done.", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

    async def collect_turn(session, prompt: str, *, conversation_id: str):
        async with aclosing(session.query(prompt, metadata={"conversation_id": conversation_id})) as stream:
            events = [event async for event in stream]
        assert next(event for event in reversed(events) if event.type == "done").data["status"] == "completed", events
        return events

    def budget_notices(events):
        return [
            event
            for event in events
            if event.type == "system_notice"
            and isinstance(event.data.get("data"), dict)
            and event.data["data"].get("kind") == "project_instructions_budget_warning"
        ]

    # Fixture A (root 222B + nested override), C (root 96B + nested override), B (root 10B + valid override + sibling).
    ws_a = tmp_path / "sess-a"
    nested_a = ws_a / "nested"
    (ws_a / ".git").mkdir(parents=True)
    nested_a.mkdir()
    root_a = ("SESSION_A_RULE " * 20)[:222]
    (ws_a / "AGENTS.md").write_text(root_a, encoding="utf-8")
    (nested_a / "AGENTS.override.md").write_text("NESTED_A_OVER!", encoding="utf-8")
    (nested_a / "evidence.txt").write_text("EVIDENCE_IN_NESTED_A\n", encoding="utf-8")

    ws_c = tmp_path / "sess-c"
    nested_c = ws_c / "nested"
    (ws_c / ".git").mkdir(parents=True)
    nested_c.mkdir()
    root_c = ("SESSION_C_EXACT_" + "C" * 96)[:96]
    (ws_c / "AGENTS.md").write_text(root_c, encoding="utf-8")
    (nested_c / "AGENTS.override.md").write_text("NESTED_C_OVER!", encoding="utf-8")

    ws_b = tmp_path / "sess-b"
    nested_b = ws_b / "nested"
    sibling_b = ws_b / "sibling"
    (ws_b / ".git").mkdir(parents=True)
    nested_b.mkdir()
    sibling_b.mkdir()
    (ws_b / "AGENTS.md").write_text("ROOT_B_10_", encoding="utf-8")
    (nested_b / "AGENTS.md").write_text("SHADOWED_B_AGENTS", encoding="utf-8")
    (nested_b / "AGENTS.override.md").write_text("NESTED_B_OVER!", encoding="utf-8")
    (sibling_b / "AGENTS.md").write_text("SIBLING_B_OUTSIDE", encoding="utf-8")

    model_a = _ScriptedBudgetModel(use_tool_first=True)
    model_restored = _ScriptedBudgetModel(use_tool_first=False)
    model_c = _ScriptedBudgetModel(use_tool_first=False)
    model_b = _ScriptedBudgetModel(use_tool_first=False)

    req_a = TurnEnvironmentRequest(identity, nested_a.as_uri(), (ws_a.as_uri(),))
    req_c = TurnEnvironmentRequest(identity, nested_c.as_uri(), (ws_c.as_uri(),))
    req_b = TurnEnvironmentRequest(identity, nested_b.as_uri(), (ws_b.as_uri(),))

    registry = create_tool_registry(ReadFileTool(host.context.artifact_store))
    session_a = create_session(
        session_id="session-a",
        workspace_root=ws_a,
        llm=model_a,
        config=config,
        tool_registry=registry,
        artifact_store=host.context.artifact_store,
        permission_context=host.context.permission,
        run_context=RunContext(agent_runtime=runtime),
        environment_manager=host.manager,
        environment_requests=(req_a,),
        metadata={"conversation_id": "session-a"},
    )
    session_a_restored = None
    session_c = create_session(
        session_id="session-c",
        workspace_root=ws_c,
        llm=model_c,
        config=config,
        tool_registry=create_tool_registry(),
        artifact_store=host.context.artifact_store,
        permission_context=host.context.permission,
        run_context=RunContext(agent_runtime=runtime),
        environment_manager=host.manager,
        environment_requests=(req_c,),
        metadata={"conversation_id": "session-c"},
    )
    session_b = create_session(
        session_id="session-b",
        workspace_root=ws_b,
        llm=model_b,
        config=config,
        tool_registry=create_tool_registry(),
        artifact_store=host.context.artifact_store,
        permission_context=host.context.permission,
        run_context=RunContext(agent_runtime=runtime),
        environment_manager=host.manager,
        environment_requests=(req_b,),
        metadata={"conversation_id": "session-b"},
    )

    try:
        # Session A turn 1 (multi-step tool iteration): emits 2 warnings once, keeps truncated root at user level.
        events_a1 = await collect_turn(session_a, "Read evidence.txt", conversation_id="session-a")
        notices_a1 = budget_notices(events_a1)
        assert len(notices_a1) == 2
        assert all(n.data["conversation_id"] == "session-a" and n.data["level"] == "warning" for n in notices_a1)
        assert all(n.data["content"] == n.data["message"] and PROJECT_DOC_BUDGET_GUIDANCE in n.data["content"] for n in notices_a1)
        assert str(ws_a / "AGENTS.md") in notices_a1[0].data["content"]
        assert "Loaded only 96 of 222 bytes" in notices_a1[0].data["content"]
        assert str(nested_a / "AGENTS.override.md") in notices_a1[1].data["content"]
        assert "Skipped project instructions" in notices_a1[1].data["content"]
        assert len(model_a.requests) == 2
        assert all(
            any(msg.role == "user" and root_a[:96] in msg.content and root_a[96:] not in msg.content and "NESTED_A_OVER" not in msg.content for msg in req)
            for req in model_a.requests
        )
        assert any("EVIDENCE_IN_NESTED_A" in str(msg.content) for msg in model_a.requests[1])

        # Session A turn 2 (warm unchanged turn): does not re-emit identical warnings.
        model_a.begin_turn(use_tool=False)
        events_a2 = await collect_turn(session_a, "Second turn without edits", conversation_id="session-a")
        assert budget_notices(events_a2) == []

        # Compaction window transition on A: next turn re-emits once, then stays silent again on unchanged follow-up.
        session_a.context_builder.start_new_context_window(
            AgentState(user_message="compact", conversation_id="session-a", workspace_root=ws_a)
        )
        events_a3 = await collect_turn(session_a, "Post compaction turn", conversation_id="session-a")
        assert len(budget_notices(events_a3)) == 2
        events_a4 = await collect_turn(session_a, "Post compaction unchanged turn", conversation_id="session-a")
        assert budget_notices(events_a4) == []

        # Cold restore on A via exported snapshot: re-emits once in fresh ContextBuilder/session.
        saved_snapshot = session_a.context_builder.export_snapshot()
        restored_ctx = ContextBuilder(llm=model_restored, workspace_root=ws_a)
        restored_ctx.load_snapshot(saved_snapshot)
        session_a_restored = create_session(
            session_id="session-a",
            workspace_root=ws_a,
            llm=model_restored,
            config=config,
            context_builder=restored_ctx,
            tool_registry=create_tool_registry(),
            artifact_store=host.context.artifact_store,
            permission_context=host.context.permission,
            run_context=RunContext(agent_runtime=runtime),
            environment_manager=host.manager,
            environment_requests=(req_a,),
            metadata={"conversation_id": "session-a"},
        )
        events_a_restored = await collect_turn(session_a_restored, "Cold restored turn", conversation_id="session-a")
        assert len(budget_notices(events_a_restored)) == 2
        assert all(str(ws_a / "AGENTS.md") in notices.data["content"] or str(nested_a / "AGENTS.override.md") in notices.data["content"] for notices in budget_notices(events_a_restored))

        # Session C (exact 96B root + skipped nested override): emits exactly 1 skip warning under owner session-c.
        events_c = await collect_turn(session_c, "Check C", conversation_id="session-c")
        notices_c = budget_notices(events_c)
        assert len(notices_c) == 1
        assert notices_c[0].data["conversation_id"] == "session-c"
        assert str(nested_c / "AGENTS.override.md") in notices_c[0].data["content"]
        assert "Loaded only" not in notices_c[0].data["content"]
        assert str(ws_a) not in notices_c[0].data["content"]

        # Session B (under budget, override wins, sibling ignored): emits 0 warnings and isolates from A/C.
        events_b = await collect_turn(session_b, "Check B", conversation_id="session-b")
        assert budget_notices(events_b) == []
        assert any(
            msg.role == "user"
            and "ROOT_B_10_" in msg.content
            and "NESTED_B_OVER!" in msg.content
            and msg.content.index("ROOT_B_10_") < msg.content.index("NESTED_B_OVER!")
            and "SHADOWED_B_AGENTS" not in msg.content
            and "SIBLING_B_OUTSIDE" not in msg.content
            for msg in model_b.requests[0]
        )
    finally:
        if session_a_restored is not None:
            await session_a_restored.aclose()
        await session_b.aclose()
        await session_c.aclose()
        await session_a.aclose()
        runtime.close(release_lease=True)
