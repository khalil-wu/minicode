from __future__ import annotations

import shlex
import sys
from dataclasses import replace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.state import AgentState
from backend.agent.tool_execution import store_result
from backend.artifact.store import ArtifactStore
from backend.config import AppConfig, LLMSettings
from backend.feature_flags import FeatureFlags
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox import SandboxPolicy
from backend.services.tool_registry_factory import build_tool_registry
from backend.tests.support.native_command_harness import configure_command_context, execute_command_call


@pytest.mark.asyncio
@pytest.mark.parametrize("unified_exec", [False, True], ids=["one-shot", "foreground"])
@pytest.mark.parametrize("max_output_tokens", [None, 50000, 120])
async def test_real_native_exec_large_output_uses_source_raw_and_model_projections(
    tmp_path, monkeypatch, unified_exec, max_output_tokens
):
    from backend.tools import command_tool
    from backend.agent import tool_result_persistence

    full = "SOURCE_BEGIN\n" + "retained command output\n" * 4000 + "SOURCE_END\n"
    config = AppConfig(llm=LLMSettings(api_key=""),
        feature_flags=FeatureFlags({"unified_exec": unified_exec}))
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    registry = build_tool_registry(store, workspace_root=tmp_path, config=config, mcp_manager=None)
    assert "exec_command" in registry.list_tools()
    assert "read_file" not in registry.list_tools()
    persisted = []

    def unavailable(*args, **kwargs):
        raise OSError("artifact storage must not own native command observations")

    original = command_tool.persist_tool_result

    def record_persistence(*args, **kwargs):
        persisted.append(args[0])
        return original(*args, **kwargs)

    monkeypatch.setattr(store, "save", unavailable)
    monkeypatch.setattr(command_tool, "persist_tool_result", record_persistence)
    monkeypatch.setattr(tool_result_persistence, "TOOL_RESULT_DATA_DIR", tmp_path / "tool-results")
    tool = registry.get_tool("exec_command")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass", workspace_root=tmp_path),
        workspace_root=tmp_path, conversation_id="native-foreground", tool_call_id="native-output")
    configure_command_context(tool, context, sandbox_policy=SandboxPolicy.bypass())
    context.model_execution = replace(context.model_execution,
        config=replace(context.model_execution.config, feature_flags=config.feature_flags),
        model_info=replace(context.model_execution.model_info, truncation_policy={"mode": "bytes", "limit": 10000}))
    context.run_context.model_execution = context.model_execution
    context.run_context.active_tool_registry = registry
    context.tool_registry = registry
    code = "import sys; sys.stdout.write(" + repr(full) + ")"
    args = {"cmd": shlex.quote(sys.executable) + " -c " + shlex.quote(code),
        "workdir": str(tmp_path), "login": False}
    if max_output_tokens is not None:
        args["max_output_tokens"] = max_output_tokens
    call = ToolCallEvent(id=context.tool_call_id, name="exec_command", arguments=args)
    result = await execute_command_call(call, context)
    assert not result.is_error, result.content
    assert not persisted
    assert result.artifact_id is None and result.artifact_preview is None
    code_output = result.runtime_metadata["code_mode_result"]["output"]
    if max_output_tokens is None or max_output_tokens == 50000:
        assert code_output == full
    else:
        assert code_output.startswith("Warning: truncated output (original token count:")
        assert "SOURCE_BEGIN" in code_output and "SOURCE_END" in code_output
        assert len(code_output) < len(full)
    assert result.native_tool_output == result.content
    assert "SOURCE_BEGIN" in result.content and "SOURCE_END" in result.content
    assert result.runtime_metadata["hook_output"].startswith("Warning: truncated output")
    assert "Output:" not in result.runtime_metadata["hook_output"]
    prompt = ContextBuilder()
    prompt.bind_tool_context(context)
    state = AgentState(user_message="Inspect the output")
    await prompt.start_turn(state.user_message, state)
    prompt.append_assistant_tool_calls([call])
    event = store_result(call, result, prompt, state, iteration_id="native-output-iteration",
        turn_id="native-output-turn", tool_ctx=context, tool_registry=registry)
    assert event.data["stdout_preview"] == full
    assert state.tool_calls[-1].stdout_preview == full
    messages = await prompt.build(state)
    observed = next(message for message in messages if message.role == "tool")
    assert "SOURCE_BEGIN" in observed.content and "SOURCE_END" in observed.content
    assert "read_file" not in observed.content and "persisted-output" not in observed.content
    assert "Full output saved" not in observed.content and "artifact" not in observed.content
    assert len(observed.content.encode()) <= 12000
