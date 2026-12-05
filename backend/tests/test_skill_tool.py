import asyncio
from pathlib import Path

from backend.artifact.store import ArtifactStore
from backend.config import PermissionSettings
from backend.permissions.checker import PermissionChecker
from backend.permissions.context import PermissionContext, ToolExecutionContext
from backend.services.tool_registry_factory import build_tool_registry
from backend.skills.loader import SkillFull, SkillMeta
from backend.skills.manager import SkillManager
from backend.tools.list_files import ListFilesTool
from backend.tools.read_file import ReadFileTool
from backend.tools.search_tools import GlobFilesTool
from backend.tools.write_file import WriteFileTool


class _Loader:
    def __init__(self, skills: list[SkillFull]) -> None:
        self.skills = list(skills)

    def discover(self):
        return [skill.meta for skill in self.skills]

    def list_skill_names(self):
        return list(dict.fromkeys(skill.meta.name for skill in self.skills))

    def get_metas(self, name: str):
        return [skill.meta for skill in self.skills if skill.meta.name == name]

    def get_unambiguous_meta(self, name: str):
        matches = self.get_metas(name)
        return matches[0] if len(matches) == 1 else None

    def get_meta_by_path(self, path):
        if not path:
            return None
        target = Path(path).resolve()
        return next((skill.meta for skill in self.skills if skill.meta.source_path.resolve() == target), None)

    def load_full(self, name: str, path=None):
        meta = self.get_meta_by_path(path) if path else self.get_unambiguous_meta(name)
        return next((skill for skill in self.skills if skill.meta is meta), None)

    def get_all_layer1(self):
        return "\n".join(skill.meta.to_layer1_summary() for skill in self.skills)

    def list_metas(self):
        return [skill.meta for skill in self.skills]

    def get_invocation_meta(self, name: str):
        matches = self.get_metas(name)
        return matches[0] if len(matches) == 1 else None


def test_model_tool_registry_has_no_private_skill_lifecycle_tools(tmp_path) -> None:
    registry = build_tool_registry(ArtifactStore(storage_dir=tmp_path / "artifacts"))

    names = {schema["function"]["name"] for schema in registry.get_schemas()}
    all_names = set(registry.list_tools())

    assert {"load_skill", "unload_skill", "list_skills", "skill_search", "skill"}.isdisjoint(names)
    assert {"load_skill", "unload_skill", "list_skills", "skill_search", "skill"}.isdisjoint(all_names)


def test_skill_manager_requires_an_exact_path_when_names_are_ambiguous(tmp_path) -> None:
    first_path = tmp_path / "project" / "review" / "SKILL.md"
    second_path = tmp_path / "user" / "review" / "SKILL.md"
    first = SkillFull(
        SkillMeta(name="review", description="Project review", source_path=first_path),
        "Project instructions",
        "---\nname: review\ndescription: Project review\n---\nProject instructions",
    )
    second = SkillFull(
        SkillMeta(name="review", description="User review", source_path=second_path),
        "User instructions",
        "---\nname: review\ndescription: User review\n---\nUser instructions",
    )
    manager = SkillManager(_Loader([first, second]))

    assert manager.load_skill_payload("review") is None
    payload = manager.load_skill_payload("review", source_path=second_path)

    assert payload is not None
    assert payload["path"] == str(second_path)
    assert payload["content"].endswith("User instructions")


def test_discovered_skill_directory_is_read_only_outside_workspace(tmp_path) -> None:
    workspace = tmp_path / "workspace"
    skill_root = tmp_path / "user-skills" / "review"
    workspace.mkdir()
    skill_root.mkdir(parents=True)
    skill_file = skill_root / "SKILL.md"
    reference_file = skill_root / "references" / "rules.md"
    reference_file.parent.mkdir()
    skill_file.write_text("---\nname: review\ndescription: Review code.\n---\nRead references/rules.md", encoding="utf-8")
    reference_file.write_text("Use typed lifecycle events.", encoding="utf-8")

    skill = SkillFull(
        SkillMeta(name="review", description="Review code.", source_path=skill_file),
        "Read references/rules.md",
        skill_file.read_text(encoding="utf-8"),
    )
    manager = SkillManager(_Loader([skill]))
    manager.discover()
    readable_roots = [str(path) for path in manager.readable_roots()]
    permission = PermissionContext(filesystem_constraints={
        "allowlist": [".", *readable_roots],
        "readable_roots": readable_roots,
    })
    checker = PermissionChecker(PermissionSettings(), workspace)
    context = ToolExecutionContext(
        permission=permission,
        workspace_root=workspace,
        permission_checker=checker,
    )
    artifact_store = ArtifactStore(storage_dir=tmp_path / "artifacts")
    read_tool = ReadFileTool(artifact_store)

    decision = checker.evaluate(
        "read_file",
        {"file_path": str(reference_file)},
        context=permission,
        tool=read_tool,
    )
    read_result = asyncio.run(read_tool.execute({"file_path": str(reference_file)}, context=context))
    list_result = asyncio.run(ListFilesTool().execute({"directory": str(skill_root)}, context=context))
    glob_result = asyncio.run(GlobFilesTool().execute(
        {"directory": str(skill_root), "pattern": "**/*.md"},
        context=context,
    ))
    write_result = asyncio.run(WriteFileTool().execute(
        {"file_path": str(skill_root / "new.md"), "content": "must not write"},
        context=context,
    ))

    assert decision.capability_allowed is True
    assert read_result.is_error is False
    assert "typed lifecycle" in read_result.content
    assert list_result.is_error is False
    assert "references/" in list_result.content
    assert glob_result.is_error is False
    assert "references/rules.md" in glob_result.content.replace("\\", "/")
    assert write_result.is_error is True
    assert "workspace boundary" in write_result.content.lower()


def test_w6be2_15_implicit_skill_detection_handles_compounds_wrappers_and_shlex_fallback(tmp_path, monkeypatch):
    from backend.agent.context import ContextBuilder
    from backend.agent.run_context import RunContext
    from backend.skills.implicit import admit_implicit_skill_invocation, detect_implicit_skill_invocation
    from backend.skills.loader import SkillLoader

    home = tmp_path / "minicode-home"
    skill_dir = home / "skills" / "demo-skill"
    script_file = skill_dir / "scripts" / "run.py"
    script_file.parent.mkdir(parents=True)
    skill_md = skill_dir / "SKILL.md"
    skill_md.write_text("---\nname: demo-skill\ndescription: Demo skill\n---\nRun scripts/run.py\n", encoding="utf-8")
    script_file.write_text("print('ok')\n", encoding="utf-8")

    monkeypatch.setenv("MINICODE_CONFIG_DIR", str(home))
    loader = SkillLoader(tmp_path)
    monkeypatch.setattr(loader, "_search_dirs", lambda: [("user", home / "skills")])
    manager = SkillManager(loader)
    manager.discover()

    rel_script = f"minicode-home/skills/demo-skill/scripts/run.py"
    commands = [
        f"python {rel_script} && echo done",
        f"echo start && python3 {rel_script} --flag && echo end",
        f"env FOO=1 BAR=2 python {rel_script}",
        f"sudo -u root python3 {rel_script}",
        f"command python {rel_script}",
        f"nohup python {rel_script} --bg",
        f"time python {rel_script}",
        f'bash -c "python {rel_script} --arg"',
        # Syntax error forces tree-sitter parse_shell -> None and triggers shlex/split fallback.
        f'python {rel_script} && echo "unclosed quote',
    ]

    for idx, command in enumerate(commands):
        builder = ContextBuilder(workspace_root=tmp_path)
        context = ToolExecutionContext(
            PermissionContext(mode="bypass"),
            workspace_root=tmp_path,
            run_context=RunContext(skill_manager=manager),
            turn_id=f"turn-{idx}",
        )
        inv = admit_implicit_skill_invocation(
            tool_name="run_command",
            args={"command": command},
            tool_context=context,
            context_builder=builder,
        )
        assert inv is not None, f"Failed to detect implicit skill for: {command}"
        assert inv.name == "demo-skill"
        assert builder.guardian_evidence.skills_for_turn(f"turn-{idx}") == (str(skill_md.resolve()),)

    # Explicit parse_shell=None fallback also works for compound + wrapper commands.
    import backend.permissions.shell_ast as shell_ast

    monkeypatch.setattr(shell_ast, "parse_literal_commands", lambda _cmd: None)
    fallback_inv = detect_implicit_skill_invocation(
        manager,
        f'env FOO=1 python "{script_file}" && echo ok',
        tmp_path.resolve().as_uri(),
        environment_id="local",
        platform_os="linux",
    )
    assert fallback_inv is not None and fallback_inv.name == "demo-skill"

    # Inline python -c mentioning a script path must NOT false-positive as script execution.
    no_false_pos = detect_implicit_skill_invocation(
        manager,
        f'python -c "print(\'{rel_script}\')"',
        tmp_path.resolve().as_uri(),
        environment_id="local",
        platform_os="linux",
    )
    assert no_false_pos is None
