from __future__ import annotations

import pytest

from backend.artifact.store import ArtifactStore
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.sandbox.policy import SandboxPolicy
from backend.sandbox.runner import SandboxCapability, SandboxRunner, SandboxUnavailableError
from backend.tools.base import validate_tool_input
from backend.tools.read_file import ReadFileTool


@pytest.mark.parametrize("field", ["start_line", "end_line"])
@pytest.mark.parametrize("value", [0, -1, True, 1.5, "2"])
def test_read_range_rejects_invalid_values_at_existing_schema_boundary(tmp_path, field, value):
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    try:
        assert validate_tool_input(ReadFileTool(store), {"file_path": "source.py", field: value})
    finally:
        store.shutdown()


@pytest.mark.asyncio
async def test_repeated_focused_reads_keep_real_content_and_edit_hash_without_unused_range_ledger(tmp_path):
    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    path = tmp_path / "source.py"
    path.write_text("first\nsecond\n", encoding="utf-8")
    context = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=tmp_path)
    reader = ReadFileTool(store)
    try:
        args = {"file_path": "source.py", "start_line": 2, "end_line": 2}
        assert validate_tool_input(reader, args) == ""
        first = await reader.execute(args, context)
        second = await reader.execute(args, context)
        assert not first.is_error and not second.is_error
        assert first.content == second.content
        assert "second" in second.content and "write-safe full-file" in second.content
        assert "_read_file_hashes" in context.metadata
        assert "_read_file_ranges" not in context.metadata
    finally:
        store.shutdown()


def test_unavailable_windows_policy_does_not_select_retired_token_launcher(tmp_path, monkeypatch):
    import backend.sandbox.runner as runner_module
    import backend.sandbox.windows_native as native

    monkeypatch.setattr(runner_module.sys, "platform", "win32")
    monkeypatch.setattr(native, "discover_runtime", lambda: (None, "test native unavailable"))
    monkeypatch.setattr(runner_module, "_container_runtime", lambda: ("", "", "test container unavailable"))
    capability = SandboxRunner(SandboxPolicy.workspace_default(tmp_path)).capability(cwd=tmp_path)
    assert not capability.available
    assert "another Low-labelled workspace" in capability.reason
    assert not capability.filesystem_isolated and not capability.network_isolated


def test_retired_backend_has_no_wrapping_branch_or_temp_ownership(tmp_path):
    runner = SandboxRunner(SandboxPolicy.workspace_default(tmp_path))
    capability = SandboxCapability(available=True, backend="low-integrity", filesystem_isolated=True, network_isolated=False)
    with pytest.raises(SandboxUnavailableError, match="Unsupported sandbox backend"):
        runner._wrap_command("unused", capability, cwd=tmp_path)
    assert not hasattr(runner, "_low_integrity_temp_dir")


@pytest.mark.asyncio
async def test_read_file_range_never_fabricates_phantom_blank_lines_local_and_executor(tmp_path) -> None:
    from backend.agent.environment_runtime import resolve_environment_config, thread_environment_defaults
    from backend.agent.environment_selection import TurnEnvironmentRequest, TurnEnvironmentSelection, ThreadEnvironments
    from backend.agent.run_context import RunContext
    from backend.config_layers import ConfigLayerStack
    from backend.environments import EnvironmentManager
    from backend.tests.environments.test_environments import configure
    from backend.workspace.executor_local import LocalExecutionEnvironmentBackend
    from backend.workspace.executor_service import uses_executor_io

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    lines_2500 = [f"LINE_{idx:04d}" for idx in range(1, 2501)]
    (workspace / "large.txt").write_text("\n".join(lines_2500) + "\n", encoding="utf-8")
    (workspace / "abc.txt").write_text("A\nB\nC\n", encoding="utf-8")
    (workspace / "blank_mid.txt").write_text("A\n\nC\n", encoding="utf-8")
    (workspace / "no_eof_nl.txt").write_text("A\nB", encoding="utf-8")
    (workspace / "crlf.txt").write_bytes(b"A\r\nB\r\nC\r\n")
    (workspace / "empty.txt").write_text("", encoding="utf-8")
    (workspace / "one_nl.txt").write_text("\n", encoding="utf-8")
    (workspace / "two_nl.txt").write_text("\n\n", encoding="utf-8")

    store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    reader = ReadFileTool(store)
    local_ctx = ToolExecutionContext(permission=PermissionContext(mode="bypass"), workspace_root=workspace)

    config_dir = tmp_path / "execfg"
    config_dir.mkdir()
    configure(config_dir, [], default="local", include_local=True)
    manager = EnvironmentManager(config_dir, local_backend=LocalExecutionEnvironmentBackend())
    stack = ConfigLayerStack(layers=())
    base_perm = PermissionContext(mode="bypass", sandbox_mode="danger-full-access", workspace_root=workspace)
    owner = ThreadEnvironments(manager, thread_environment_defaults(base_perm, stack), resolve_config=resolve_environment_config)
    await owner.update_selections((TurnEnvironmentSelection.from_request(TurnEnvironmentRequest("local", workspace.as_uri(), (workspace.as_uri(),))),))
    snapshot = await owner.snapshot()
    try:
        exec_env = snapshot.primary()
        exec_ctx = ToolExecutionContext(
            permission=PermissionContext(
                mode="bypass",
                sandbox_mode="danger-full-access",
                workspace_root=workspace,
                environment_scope=exec_env.permission_scope,
            ),
            run_context=RunContext(turn_environments=snapshot),
            turn_environment=exec_env,
            workspace_root=workspace,
        )
        assert not uses_executor_io(local_ctx)
        assert uses_executor_io(exec_ctx)

        for ctx in (local_ctx, exec_ctx):
            r_bounds = await reader.execute({"file_path": "large.txt", "start_line": 2001, "end_line": 2003}, ctx)
            assert not r_bounds.is_error
            assert "  2001→LINE_2001" in r_bounds.content
            assert "  2003→LINE_2003" in r_bounds.content
            assert "2004→" not in r_bounds.content
            assert "write-safe full-file version" in r_bounds.content

            r_past = await reader.execute({"file_path": "large.txt", "start_line": 3001}, ctx)
            assert not r_past.is_error
            assert "3001→" not in r_past.content
            assert "exceeds end of file (2500 lines)" in r_past.content
            assert "range_hash:" in r_past.content and "write-safe full-file version" in r_past.content

            r_abc = await reader.execute({"file_path": "abc.txt", "start_line": 1, "end_line": 2}, ctx)
            assert not r_abc.is_error
            assert "     1→A\n     2→B\n\n[" in r_abc.content
            assert "3→" not in r_abc.content

            r_blank = await reader.execute({"file_path": "blank_mid.txt", "start_line": 1, "end_line": 2}, ctx)
            assert not r_blank.is_error
            assert "     1→A\n     2→\n\n[" in r_blank.content
            assert "3→" not in r_blank.content

            r_no_nl = await reader.execute({"file_path": "no_eof_nl.txt"}, ctx)
            assert not r_no_nl.is_error and "     1→A\n     2→B\n\n[" in r_no_nl.content and "3→" not in r_no_nl.content

            r_crlf = await reader.execute({"file_path": "crlf.txt", "start_line": 1, "end_line": 2}, ctx)
            assert not r_crlf.is_error and "\r" not in r_crlf.content
            assert "     1→A\n     2→B\n\n[" in r_crlf.content and "3→" not in r_crlf.content

            r_empty = await reader.execute({"file_path": "empty.txt"}, ctx)
            assert not r_empty.is_error and "[Empty file]" in r_empty.content and "1→" not in r_empty.content

            r_one = await reader.execute({"file_path": "one_nl.txt"}, ctx)
            assert not r_one.is_error and "     1→\n\n[" in r_one.content and "2→" not in r_one.content

            r_two = await reader.execute({"file_path": "two_nl.txt"}, ctx)
            assert not r_two.is_error and "     1→\n     2→\n\n[" in r_two.content and "3→" not in r_two.content
    finally:
        await snapshot.aclose()
        await owner.aclose()
        await manager.close()
        store.shutdown()
