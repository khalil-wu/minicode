"""An unreadable instruction or memory file must not stop every turn."""

from __future__ import annotations

from pathlib import Path

import pytest

from backend.agent.instruction_discovery import load_project_guideline_bundle
from backend.agent.context import ContextBuilder
from backend.agent import instruction_discovery as instructions
from backend.memory.file_memory import FileMemory


def test_project_instruction_reader_propagates_non_not_found_errors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path.resolve()
    (root / ".git").mkdir()
    locked = root / "AGENTS.md"
    locked.write_text("Always run the unit tests.", encoding="utf-8")
    original_read_bytes = Path.read_bytes

    def read_bytes(path: Path) -> bytes:
        if path == locked:
            raise PermissionError(13, "Permission denied", str(path))
        return original_read_bytes(path)

    monkeypatch.setattr(Path, "read_bytes", read_bytes)
    with pytest.raises(PermissionError, match="Permission denied"):
        load_project_guideline_bundle(workspace_dir=root)


@pytest.mark.parametrize("inherited", [False, True])
def test_unsandboxed_host_owner_skips_entire_failed_project_group_and_retains_global_snapshot(
        tmp_path, monkeypatch, caplog, inherited):
    home = tmp_path / "home"
    home.mkdir()
    (home / "AGENTS.md").write_text("Current global instructions")
    root = tmp_path / "repository"
    (root / ".git").mkdir(parents=True)
    (root / "AGENTS.md").write_text("Partial project must be discarded")
    workspace = root / "nested"
    workspace.mkdir()
    locked = workspace / "AGENTS.md"
    locked.write_text("Unreadable project instructions")
    monkeypatch.setattr(instructions, "get_minicode_config_home_dir", lambda: home)
    instructions.clear_guideline_cache()
    original = Path.read_bytes
    def read(path):
        if path == locked:
            raise PermissionError(13, "Permission denied", str(path))
        if inherited and path.parent == home:
            raise AssertionError("Inherited source instructions must not reread the host")
        return original(path)
    monkeypatch.setattr(Path, "read_bytes", read)
    builder = ContextBuilder(workspace_root=workspace)
    builder._project_instructions_trusted = True
    builder._use_inherited_user_instructions = inherited
    builder._inherited_user_instructions = "Inherited global snapshot" if inherited else ""
    expected = "Inherited global snapshot" if inherited else "Current global instructions"
    assert builder._get_project_guidelines() == expected
    assert "error trying to find AGENTS.md docs" in caplog.text
    assert builder._latest_project_instruction_warnings == ()


def test_undecodable_memory_summary_leaves_the_turn_without_memory(tmp_path: Path) -> None:
    memory = FileMemory(tmp_path / "memories")
    (tmp_path / "memories" / "memory_summary.md").write_bytes(b"v1\nsummary with a bad byte \xff\n")

    assert memory.get_context() == ""
