from __future__ import annotations

import pytest

from backend.agent.context import ContextBuilder
from backend.artifact.store import ArtifactStore
from backend.llm.base import ToolCallEvent
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.agent.public_projection import project_public_subagent_result
from backend.tools.base import (
    MAX_TOOL_RESULT_BYTES,
    MAX_TOOL_RESULT_CHARS,
    MAX_TOOL_RESULT_LINES,
    truncate_text_head,
    truncate_text_tail,
    truncate_tool_result,
)


def test_pi_head_truncation_keeps_complete_utf8_lines() -> None:
    line = "汉字" * 40
    result = truncate_text_head(
        "\n".join([line] * 20),
        max_lines=20,
        max_bytes=1_000,
    )

    assert result.truncated is True
    assert result.truncated_by == "bytes"
    assert result.output_bytes <= 1_000
    assert result.content.splitlines()
    assert all(rendered == line for rendered in result.content.splitlines())


def test_pi_head_truncation_uses_the_2000_line_contract() -> None:
    result = truncate_text_head("\n".join(f"line {index}" for index in range(2_001)))

    assert result.truncated is True
    assert result.truncated_by == "lines"
    assert result.output_lines == MAX_TOOL_RESULT_LINES
    assert result.content.splitlines()[-1] == "line 1999"


def test_minicode_generic_result_limit_counts_characters_not_utf8_bytes() -> None:
    content = "\n".join(["汉" * 1_000] * 40)

    assert len(content) < MAX_TOOL_RESULT_CHARS
    assert len(content.encode("utf-8")) > MAX_TOOL_RESULT_BYTES
    assert truncate_tool_result(content) == content

    oversized = "\n".join(["汉" * 1_000] * 51)
    rendered = truncate_tool_result(oversized)
    assert "50000 character limit" in rendered
    assert len(rendered.split("\n\n", 1)[0]) <= MAX_TOOL_RESULT_CHARS


def test_tail_truncation_reuses_the_shared_50_kib_cap() -> None:
    content = "x" * (MAX_TOOL_RESULT_BYTES + 137)

    result = truncate_text_tail(content)

    assert result.truncated is True
    assert result.truncated_by == "bytes"
    assert result.last_line_partial is True
    assert result.output_bytes == MAX_TOOL_RESULT_BYTES
    assert result.content == "x" * MAX_TOOL_RESULT_BYTES

    # Multibyte UTF-8 boundary stays valid and strictly within max_bytes.
    utf8_line = "汉" * 400
    utf8_result = truncate_text_tail(utf8_line, max_bytes=1_000)
    assert utf8_result.truncated is True
    assert utf8_result.truncated_by == "bytes"
    assert utf8_result.last_line_partial is True
    assert utf8_result.output_bytes <= 1_000
    assert utf8_result.content.encode("utf-8").decode("utf-8") == utf8_result.content


def test_public_subagent_result_caps_content_and_error() -> None:
    projected = project_public_subagent_result(
        {
            "subagent_id": "sub-1",
            "status": "completed",
            "content": "a" * (MAX_TOOL_RESULT_CHARS + 250),
            "error": "e" * 12_250,
        }
    )

    assert len(projected["content"]) == MAX_TOOL_RESULT_CHARS
    assert projected["content"].endswith("...")
    assert len(projected["error"]) == 12_000
    assert projected["error"].endswith("...")


@pytest.mark.asyncio
async def test_read_file_truncation_avoids_duplicate_preview_in_history_and_cold_restore(tmp_path) -> None:
    from backend.agent.environment_runtime import resolve_environment_config, thread_environment_defaults
    from backend.agent.environment_selection import TurnEnvironmentRequest, TurnEnvironmentSelection, ThreadEnvironments
    from backend.agent.run_context import RunContext
    from backend.agent.state import AgentState
    from backend.config_layers import ConfigLayerStack
    from backend.environments import EnvironmentManager
    from backend.tests.environments.test_environments import configure
    from backend.tools.read_file import ReadFileTool
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    lines = [f"LINE_{idx:04d} audit boundary data" for idx in range(1, 2501)]
    (workspace / "long_lines.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    (workspace / "byte_heavy.txt").write_text("\n".join("B" * 200 for _ in range(400)), encoding="utf-8")
    (workspace / "giant_single.txt").write_text("X" * 60_000, encoding="utf-8")
    (workspace / "short.txt").write_text("short one\nshort two\n", encoding="utf-8")

    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    tool = ReadFileTool(store)
    ctx = ToolExecutionContext(permission=PermissionContext(), workspace_root=workspace)

    # 1. Local ReadFileTool on 2500 lines
    res = await tool.execute({"file_path": "long_lines.txt"}, ctx)
    assert not res.is_error and res.artifact_id and res.artifact_preview
    builder = ContextBuilder(workspace_root=workspace)
    builder.append_assistant_tool_calls([
        ToolCallEvent(id="call-local-long", name="read_file", arguments={"file_path": "long_lines.txt"}),
    ])
    builder.append_tool_result("call-local-long", "read_file", res, workspace_root=workspace)
    model_text = str(builder._history[-1].content or "")
    assert model_text.count("LINE_0001 audit boundary data") == 1
    assert model_text.count("LINE_1312 audit boundary data") == 1
    assert "--- artifact preview ---" not in model_text
    assert "content_hash:" in model_text
    assert store.get(res.artifact_id) == (workspace / "long_lines.txt").read_text(encoding="utf-8")

    # Cold restore keeps the deduplicated single preview
    cold = ContextBuilder(workspace_root=workspace)
    cold.load_snapshot(builder.export_snapshot())
    rendered = cold._render_prompt_messages(AgentState(user_message="check", workspace_root=workspace), workspace)
    cold_tool = next(m for m in rendered if m.tool_call_id == "call-local-long")
    assert cold_tool.content.count("LINE_0001 audit boundary data") == 1
    assert "--- artifact preview ---" not in cold_tool.content

    # Byte truncation, single giant line, and short file
    res_bytes = await tool.execute({"file_path": "byte_heavy.txt"}, ctx)
    bytes_ctx_str = res_bytes.to_context_string()
    assert res_bytes.artifact_id
    assert "--- artifact preview ---" not in bytes_ctx_str
    assert len(bytes_ctx_str.encode("utf-8")) < 60_000
    assert bytes_ctx_str.count("     1→" + ("B" * 200)) == 1
    res_single = await tool.execute({"file_path": "giant_single.txt"}, ctx)
    assert "exceeds" in res_single.to_context_string() and "--- artifact preview ---" not in res_single.to_context_string()
    res_short = await tool.execute({"file_path": "short.txt"}, ctx)
    assert not res_short.artifact_id and res_short.to_context_string().count("short one") == 1

    # 2. Executor ReadFileTool path via local ExecutionEnvironment
    config_dir = tmp_path / "envcfg"
    config_dir.mkdir()
    configure(config_dir, [], default="local", include_local=True)
    manager = EnvironmentManager(config_dir, local_backend=LocalExecutionEnvironmentBackend())
    stack = ConfigLayerStack(layers=())
    perm = PermissionContext(mode="bypass", sandbox_mode="danger-full-access", workspace_root=workspace)
    owner = ThreadEnvironments(manager, thread_environment_defaults(perm, stack), resolve_config=resolve_environment_config)
    await owner.update_selections((TurnEnvironmentSelection.from_request(TurnEnvironmentRequest("local", workspace.as_uri(), (workspace.as_uri(),))),))
    snapshot = await owner.snapshot()
    try:
        exec_env = snapshot.primary()
        exec_ctx = ToolExecutionContext(
            permission=PermissionContext(mode="bypass", sandbox_mode="danger-full-access", workspace_root=workspace,
                                         environment_scope=exec_env.permission_scope),
            run_context=RunContext(turn_environments=snapshot),
            turn_environment=exec_env,
            workspace_root=workspace,
        )
        exec_res = await tool.execute({"file_path": "long_lines.txt"}, exec_ctx)
        assert not exec_res.is_error and exec_res.artifact_id and exec_res.artifact_preview
        exec_ctx_str = exec_res.to_context_string()
        assert exec_ctx_str.count("LINE_0001 audit boundary data") == 1
        assert "--- artifact preview ---" not in exec_ctx_str
        assert "content_hash:" in exec_ctx_str
        exec_single = await tool.execute({"file_path": "giant_single.txt"}, exec_ctx)
        assert "exceeds" in exec_single.to_context_string() and "--- artifact preview ---" not in exec_single.to_context_string()
    finally:
        await snapshot.aclose()
        await owner.aclose()
        await manager.close()
