"""Boundaries copied from agents_md.rs and codex-home/instructions/mod.rs."""
from pathlib import Path

import pytest

from backend.agent import instruction_discovery as instructions
from backend.agent.context import ContextBuilder
from backend.commands.catalog import get_enabled_composer_command_catalog
from backend.commands.registry import CommandRegistry
from backend.commands.slash_commands import register_all_slash_commands


@pytest.fixture
def roots(tmp_path, monkeypatch):
    home, repo = tmp_path / "home", tmp_path / "repo"
    home.mkdir()
    (repo / ".git").mkdir(parents=True)
    monkeypatch.setattr(instructions, "get_minicode_config_home_dir", lambda: home)
    instructions.clear_guideline_cache()
    yield home, repo
    instructions.clear_guideline_cache()


def test_project_override_is_selected_even_when_empty_and_does_not_probe_fallbacks(roots, monkeypatch):
    _home, repo = roots
    override = repo / "AGENTS.override.md"
    override.write_text(" \n", encoding="utf-8")
    (repo / "AGENTS.md").write_text("must not replace selected project override", encoding="utf-8")
    (repo / "TEAM.md").write_text("must not replace selected project override", encoding="utf-8")
    original = Path.stat

    def stat(path, *args, **kwargs):
        assert path not in {repo / "AGENTS.md", repo / "TEAM.md"}
        return original(path, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", stat)
    bundle = instructions.load_project_guideline_bundle(repo, project_doc_fallback_filenames=["TEAM.md"])
    assert bundle.blocks == () and bundle.rendered_markdown == ""


def test_home_override_empty_falls_back_and_invalid_utf8_is_lossy(roots):
    home, repo = roots
    (home / "AGENTS.override.md").write_text(" \n", encoding="utf-8")
    (home / "AGENTS.md").write_bytes(b" \nGlobal\xff guidance \n")
    bundle = instructions.load_project_guideline_bundle(repo)
    assert bundle.rendered_markdown == "Global\ufffd guidance"
    assert bundle.blocks[0].path == home / "AGENTS.md"


def test_raw_project_contents_do_not_expand_at_references_or_frontmatter(roots, monkeypatch):
    home, repo = roots
    nested = repo / "package"
    nested.mkdir()
    (home / "AGENTS.md").write_text("  Global guidance  \n", encoding="utf-8")
    raw = "\ufeff\n---\npaths: [\"*.py\"]\n---\n@inside.md\n@../outside.md\n"
    (repo / "AGENTS.md").write_text(raw, encoding="utf-8")
    (nested / "AGENTS.md").write_text(" Nested guidance \n", encoding="utf-8")
    forbidden = {repo / "inside.md", repo.parent / "outside.md"}
    for path in forbidden:
        path.write_text("unsourced imported content", encoding="utf-8")
    original = Path.read_bytes

    def read(path):
        assert path not in forbidden
        return original(path)

    monkeypatch.setattr(Path, "read_bytes", read)
    bundle = instructions.load_project_guideline_bundle(nested)
    assert bundle.rendered_markdown == "Global guidance\n\n--- project-doc ---\n\n" + raw + "\n\n Nested guidance \n"
    assert [block.path for block in bundle.blocks] == [home / "AGENTS.md", repo / "AGENTS.md", nested / "AGENTS.md"]
    assert all(block.to_markdown() == block.content for block in bundle.blocks)


def test_home_failure_retains_last_good_warns_once_and_absence_clears(roots, monkeypatch):
    home, repo = roots
    path = home / "AGENTS.md"
    path.write_text("Last successful guidance", encoding="utf-8")
    assert instructions.load_project_guideline_bundle(repo).rendered_markdown == "Last successful guidance"
    path.write_text("Unreadable changed guidance", encoding="utf-8")
    original = Path.read_bytes
    failed = True

    def read(candidate):
        if failed and candidate == path:
            raise PermissionError("actual read failure")
        return original(candidate)

    monkeypatch.setattr(Path, "read_bytes", read)
    instructions.clear_guideline_cache()
    first = instructions.load_project_guideline_bundle(repo)
    second = instructions.load_project_guideline_bundle(repo)
    assert first.rendered_markdown == second.rendered_markdown == "Last successful guidance"
    assert len(first.warnings) == 1
    assert second.warnings == ()
    # Provider warnings are delivered once; project cached budget warnings remain separate.
    warnings = []
    instructions._load_user_instructions(warnings)
    assert warnings == []
    failed = False
    assert instructions.load_project_guideline_bundle(repo).rendered_markdown == "Unreadable changed guidance"
    path.unlink()
    assert instructions.load_project_guideline_bundle(repo).rendered_markdown == ""


def test_project_read_failure_propagates_without_inventing_model_instructions(roots, monkeypatch):
    _home, repo = roots
    path = repo / "AGENTS.md"
    path.write_text("Actual project guidance", encoding="utf-8")
    original = Path.read_bytes

    def read(candidate):
        if candidate == path:
            raise PermissionError("project file unreadable")
        return original(candidate)

    monkeypatch.setattr(Path, "read_bytes", read)
    with pytest.raises(PermissionError, match="project file unreadable"):
        instructions.load_project_guideline_bundle(repo)


def test_zero_project_budget_does_not_probe_project_files(roots, monkeypatch):
    home, repo = roots
    (home / "AGENTS.md").write_text("Global guidance", encoding="utf-8")

    def discover(*args, **kwargs):
        raise AssertionError("Source skips project discovery when its byte budget is zero")

    monkeypatch.setattr(instructions, "_iter_guideline_specs", discover)
    assert instructions.load_project_guideline_bundle(repo, project_doc_max_bytes=0).rendered_markdown == "Global guidance"


def test_inherited_global_snapshot_and_project_docs_use_native_separator(roots):
    home, repo = roots
    (home / "AGENTS.md").write_text("Current host should not replace inherited snapshot", encoding="utf-8")
    (repo / "AGENTS.md").write_text(" Project raw contents \n", encoding="utf-8")
    builder = ContextBuilder(workspace_root=repo)
    builder._use_inherited_user_instructions = True
    builder._inherited_user_instructions = "Inherited global snapshot"
    assert builder._get_project_guidelines() == "Inherited global snapshot\n\n--- project-doc ---\n\n Project raw contents \n"


def test_reasoning_selection_does_not_publish_a_phantom_effort_slash(roots):
    _home, repo = roots
    assert "effort" not in {entry["command"] for entry in get_enabled_composer_command_catalog(repo)}
    registry = CommandRegistry()
    register_all_slash_commands(registry, repo)
    assert not registry.dispatch_slash_sync("/effort")
    assert registry.dispatch_slash_sync("/model")


def test_configured_fallback_preserves_valid_filename_whitespace(roots):
    _home, repo = roots
    (repo / " TEAM.md ").write_text("Literal configured filename", encoding="utf-8")
    (repo / "TEAM.md").write_text("Unsourced filename normalization", encoding="utf-8")
    bundle = instructions.load_project_guideline_bundle(repo, project_doc_fallback_filenames=[" TEAM.md "])
    assert bundle.rendered_markdown == "Literal configured filename"
    assert bundle.blocks[0].path.name == " TEAM.md "


def test_context_captures_raw_global_snapshot_before_inheritance(roots):
    home, repo = roots
    (home / "AGENTS.md").write_text("  Global snapshot  \n", encoding="utf-8")
    (repo / "AGENTS.md").write_text(" Project raw contents \n", encoding="utf-8")
    builder = ContextBuilder(workspace_root=repo)
    assert builder._get_project_guidelines() == "Global snapshot\n\n--- project-doc ---\n\n Project raw contents \n"
    assert builder._last_host_user_instructions == "Global snapshot"
