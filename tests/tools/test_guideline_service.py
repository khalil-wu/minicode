from __future__ import annotations

from contextlib import contextmanager
import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory

import backend.agent.instruction_discovery as instruction_discovery
from backend.agent.instruction_discovery import (
    load_matching_project_rules,
    load_project_guideline_bundle,
    load_project_guidelines,
)


@contextmanager
def _workspace_tmp_dir(tmp_path: Path):
    with TemporaryDirectory(prefix=".guideline-test-", dir=tmp_path) as directory:
        root = Path(directory)
        # Stop discovery before reaching instructions belonging to the test host.
        (root / ".git").mkdir()
        yield root


def _project_blocks(bundle):
    """Ignore optional user-level instructions supplied by the test host."""
    return [block for block in bundle.blocks if block.source_kind != "user_instruction"]


def test_guideline_bundle_preserves_native_instruction_priority_and_provenance(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as workspace_dir:
        nested = workspace_dir / "package"
        nested.mkdir()
        (workspace_dir / "AGENTS.md").write_text("root guidance", encoding="utf-8")
        (nested / "AGENTS.md").write_text("nested guidance", encoding="utf-8")
        rules_dir = workspace_dir / ".minicode" / "rules"
        rules_dir.mkdir(parents=True)
        (rules_dir / "10-style.md").write_text("legacy style rule", encoding="utf-8")

        bundle = load_project_guideline_bundle(workspace_dir=nested, include_user_instructions=False)
        blocks = bundle.blocks
        assert [block.source_kind for block in blocks] == ["project_instruction", "project_instruction"]
        assert [block.path for block in blocks] == [workspace_dir / "AGENTS.md", nested / "AGENTS.md"]
        assert [block.scope for block in blocks] == [str(workspace_dir), str(nested)]
        assert blocks[-1].priority > blocks[0].priority
        assert bundle.rendered_markdown.index("root guidance") < bundle.rendered_markdown.index("nested guidance")
        assert "legacy style rule" not in bundle.rendered_markdown


def test_guideline_bundle_loads_explicit_fallback_without_legacy_rules(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as workspace_dir:
        legacy = workspace_dir / ".minicode"
        (legacy / "rules").mkdir(parents=True)
        (legacy / "INSTRUCTIONS.md").write_text("legacy instructions", encoding="utf-8")
        (legacy / "rules" / "global.md").write_text("legacy rule", encoding="utf-8")
        (workspace_dir / "WORKFLOW.md").write_text("project instructions", encoding="utf-8")
        excluded = load_project_guideline_bundle(workspace_dir, include_user_instructions=False)
        assert excluded.blocks == ()
        bundle = load_project_guideline_bundle(workspace_dir, include_user_instructions=False,
            project_doc_fallback_filenames=["WORKFLOW.md"])
        assert [block.path.name for block in bundle.blocks] == ["WORKFLOW.md"]
        assert bundle.rendered_markdown == "project instructions"


def test_guideline_bundle_loads_nested_instructions_root_to_cwd(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as temp_dir:
        project_root = Path(temp_dir)
        (project_root / ".git").mkdir(exist_ok=True)
        nested = project_root / "packages" / "feature"
        nested.mkdir(parents=True)
        (project_root / ".minicode").mkdir()
        (nested / ".minicode").mkdir()
        (project_root / "AGENTS.md").write_text("root instructions", encoding="utf-8")
        (nested / "AGENTS.override.md").write_text("nested instructions", encoding="utf-8")

        project_blocks = _project_blocks(
            load_project_guideline_bundle(workspace_dir=nested)
        )

        assert [block.path for block in project_blocks] == [
            project_root / "AGENTS.md",
            nested / "AGENTS.override.md",
        ]


def test_instruction_walk_stops_at_project_root(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as temp_dir:
        parent = Path(temp_dir)
        project_root = parent / "repo"
        nested = project_root / "packages" / "feature"
        nested.mkdir(parents=True)
        (project_root / ".git").mkdir()
        (parent / ".minicode").mkdir()
        (project_root / ".minicode").mkdir()
        (parent / "AGENTS.md").write_text("outside instructions", encoding="utf-8")
        (project_root / "AGENTS.md").write_text("repo instructions", encoding="utf-8")

        project_blocks = _project_blocks(
            load_project_guideline_bundle(workspace_dir=nested)
        )
        paths = [block.path for block in project_blocks]

        assert parent / "AGENTS.md" not in paths
        assert project_root / "AGENTS.md" in paths


def test_native_user_and_project_instructions_exclude_managed_and_recursive_legacy_rules(monkeypatch, tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as root:
        managed, user, workspace = root / "managed", root / "user", root / "workspace"
        for base in (managed, user, workspace / ".minicode"):
            (base / "rules" / "nested").mkdir(parents=True)
            (base / "INSTRUCTIONS.md").write_text("legacy instructions", encoding="utf-8")
            (base / "rules" / "nested" / "style.md").write_text("legacy rule", encoding="utf-8")
        (managed / "AGENTS.md").write_text("managed file is not a native provider", encoding="utf-8")
        (user / "AGENTS.md").write_text(" user instructions ", encoding="utf-8")
        (workspace / "AGENTS.md").write_text(" project instructions ", encoding="utf-8")
        monkeypatch.setattr(instruction_discovery, "_get_managed_minicode_dir", lambda: managed)
        monkeypatch.setattr(instruction_discovery, "get_minicode_config_home_dir", lambda: user)
        instruction_discovery.clear_guideline_cache()
        bundle = load_project_guideline_bundle(workspace)
        assert [block.source_kind for block in bundle.blocks] == ["user_instruction", "project_instruction"]
        assert [block.path for block in bundle.blocks] == [user / "AGENTS.md", workspace / "AGENTS.md"]
        assert bundle.rendered_markdown == "user instructions\n\n--- project-doc ---\n\n project instructions "


def test_guideline_bundle_prefers_local_instruction_override(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as temp_dir:
        workspace_dir = Path(temp_dir)
        minicode_dir = workspace_dir / ".minicode"
        minicode_dir.mkdir()
        (workspace_dir / "AGENTS.md").write_text("base instructions", encoding="utf-8")
        (workspace_dir / "AGENTS.override.md").write_text(
            "override instructions", encoding="utf-8"
        )

        bundle = load_project_guideline_bundle(workspace_dir=workspace_dir)
        project_blocks = _project_blocks(bundle)

        assert [block.path.name for block in project_blocks] == ["AGENTS.override.md"]
        assert "override instructions" in bundle.rendered_markdown
        assert "base instructions" not in bundle.rendered_markdown


def test_guideline_bundle_supports_additional_directories(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as temp_dir:
        workspace_dir = Path(temp_dir)
        extra_dir = workspace_dir / "packages" / "feature-a"
        extra_dir.mkdir(parents=True)
        (extra_dir / ".minicode").mkdir()
        (extra_dir / "AGENTS.md").write_text("feature guidance", encoding="utf-8")

        bundle = load_project_guideline_bundle(
            workspace_dir=workspace_dir,
            additional_directories=[extra_dir],
        )
        project_blocks = _project_blocks(bundle)

        assert len(project_blocks) == 1
        assert project_blocks[0].path == extra_dir / "AGENTS.md"
        assert project_blocks[0].scope == str(extra_dir)


def test_guideline_bundle_cache_invalidates_when_files_change(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as temp_dir:
        workspace_dir = Path(temp_dir)
        (workspace_dir / ".minicode").mkdir()
        guideline_path = workspace_dir / "AGENTS.md"
        guideline_path.write_text("first guidance", encoding="utf-8")

        first = load_project_guideline_bundle(workspace_dir=workspace_dir)
        guideline_path.write_text("updated guidance", encoding="utf-8")
        second = load_project_guideline_bundle(workspace_dir=workspace_dir)

        assert "first guidance" in first.rendered_markdown
        assert "updated guidance" in second.rendered_markdown
        assert first.rendered_markdown != second.rendered_markdown


def test_guideline_include_skips_non_text_files(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as workspace_dir:
        (workspace_dir / ".minicode").mkdir()
        (workspace_dir / "AGENTS.md").write_text(
            "root guidance\n@../payload.pdf",
            encoding="utf-8",
        )
        (workspace_dir / "payload.pdf").write_bytes(b"%PDF secret binary body")

        bundle = load_project_guideline_bundle(workspace_dir=workspace_dir)

        assert "root guidance" in bundle.rendered_markdown
        assert "secret binary body" not in bundle.rendered_markdown
        assert all(block.path.name != "payload.pdf" for block in bundle.blocks)


def test_raw_at_references_and_compact_load_do_not_create_hooks(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as workspace_dir:
        root, child = workspace_dir / "AGENTS.md", workspace_dir / "child.md"
        root.write_text("root\n@child.md", encoding="utf-8")
        child.write_text("child content must not be loaded", encoding="utf-8")
        class Owner:
            async def run_instructions_loaded(self, **kwargs):
                raise AssertionError("Native instruction discovery has no InstructionsLoaded hook")
            def _track_async_task(self, *args):
                raise AssertionError("No task may be scheduled")
        bundle = load_project_guideline_bundle(workspace_dir, load_reason="compact",
            hook_manager=Owner(), include_user_instructions=False)
        assert bundle.rendered_markdown == "root\n@child.md"
        assert [block.path for block in bundle.blocks] == [root]


def test_legacy_rules_remain_excluded_even_when_a_touched_path_matches(tmp_path) -> None:
    with _workspace_tmp_dir(tmp_path) as workspace_dir:
        rules_dir = workspace_dir / ".minicode" / "rules"
        rules_dir.mkdir(parents=True)
        (rules_dir / "python.md").write_text(
            "---\npaths:\n  - src/**/*.py\n---\npython-only guidance",
            encoding="utf-8",
        )
        (rules_dir / "global.md").write_text("global guidance", encoding="utf-8")

        initial = load_project_guidelines(workspace_dir)
        matched = load_matching_project_rules(
            workspace_dir,
            [workspace_dir / "src" / "pkg" / "module.py"],
        )
        unmatched = load_matching_project_rules(
            workspace_dir,
            [workspace_dir / "frontend" / "main.ts"],
        )

        assert "global guidance" not in initial
        assert "python-only guidance" not in initial
        assert matched == unmatched == ""


def test_cached_guidelines_do_not_emit_a_non_native_instructions_loaded_hook(tmp_path, monkeypatch):
    root = tmp_path / "AGENTS.md"
    root.write_text("Keep the source contract", encoding="utf-8")
    (tmp_path / ".git").mkdir()

    class Owner:
        def __init__(self):
            self.tasks = []
            self.calls = []

        def _track_async_task(self, task, event):
            self.tasks.append(task)

        async def run_instructions_loaded(self, **kwargs):
            self.calls.append(kwargs)

    first, second = Owner(), Owner()
    instruction_discovery.clear_guideline_cache()
    # No running loop: there was no delivered event to reuse later.
    load_project_guideline_bundle(tmp_path, hook_manager=first)

    async def scenario():
        for owner in (first, second, second):
            load_project_guideline_bundle(tmp_path, hook_manager=owner)
            await asyncio.gather(*owner.tasks)

    asyncio.run(scenario())
    assert first.calls == second.calls == []
    assert first.tasks == second.tasks == []
    assert "Keep the source contract" in load_project_guidelines(tmp_path)


def test_legacy_conditional_import_graph_is_not_implicitly_loaded(tmp_path):
    workspace = tmp_path / "repo"
    rules = workspace / ".minicode" / "rules"
    rules.mkdir(parents=True)
    (workspace / ".git").mkdir()
    (rules / "python.md").write_text("---\npaths: src/**/*.py\n---\npython root\n@shared.txt\n@nested.md\n@../../../outside.txt", encoding="utf-8")
    (rules / "shared.txt").write_text("shared constraint\n@python.md", encoding="utf-8")
    (rules / "nested.md").write_text("---\npaths: frontend/**/*.ts\n---\nnot a Python constraint", encoding="utf-8")
    (tmp_path / "outside.txt").write_text("must not enter model context", encoding="utf-8")
    bundle = load_project_guideline_bundle(workspace, include_user_instructions=False)
    assert bundle.blocks == ()
    assert load_matching_project_rules(workspace, [workspace / "src" / "module.py"]) == ""
