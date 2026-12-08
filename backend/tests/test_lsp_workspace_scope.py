from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from backend.lsp import client as lsp_client
from backend.lsp.client import LSPManager


def test_lsp_availability_uses_the_same_workspace_as_server_start(tmp_path: Path, monkeypatch) -> None:
    workspace = tmp_path / "workspace"
    source_directory = workspace / "src"
    source_directory.mkdir(parents=True)
    executable_roots = []
    sandbox_roots = []

    def resolve_executable(server: str, workspace_root: str) -> str:
        executable_roots.append(workspace_root)
        return "trusted-language-server"

    def sandbox_runner(workspace_root: str, sandbox_policy=None):
        sandbox_roots.append(workspace_root)
        return SimpleNamespace(capability=lambda: SimpleNamespace(available=True))

    monkeypatch.setattr(lsp_client, "_resolve_server_executable", resolve_executable)
    monkeypatch.setattr(lsp_client, "_lsp_sandbox_runner", sandbox_runner)

    assert LSPManager().is_available(str(source_directory / "sample.py"), str(workspace))
    assert executable_roots == [str(workspace.resolve())]
    assert sandbox_roots == [str(workspace.resolve())]
