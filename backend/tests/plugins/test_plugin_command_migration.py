from __future__ import annotations

import json
import shutil

from backend.plugins.command_migration import (
    CLAUDE_PLUGIN_REWRITE_PROFILE,
    MAX_MIGRATED_COMMAND_SKILL_BYTES,
    CommandMigrationProfile,
    migrate_plugin_commands,
    migrated_command_skills_root,
)
from backend.plugins.manifest import plugin_skill_sources
from backend.plugins.store import PluginStore


def test_w11crt02_plugin_command_migration_pipeline_and_store_materialize(tmp_path):
    plugin_src = tmp_path / "src_plugin"
    (plugin_src / ".claude-plugin").mkdir(parents=True)
    (plugin_src / ".claude-plugin" / "plugin.json").write_text(
        json.dumps({"name": "helper-plugin", "description": "Compat plugin"}),
        encoding="utf-8",
    )
    commands_dir = plugin_src / "commands"
    commands_dir.mkdir(parents=True)
    (commands_dir / "deploy.md").write_text(
        "---\ndescription: Deploy with Claude Code rules from CLAUDE.md\n---\n"
        "Always check CLAUDE.md before asking Claude Code to ship.\n",
        encoding="utf-8",
    )
    (commands_dir / "too_big.md").write_text(
        "---\ndescription: Huge command\n---\n" + ("x" * (MAX_MIGRATED_COMMAND_SKILL_BYTES + 200)),
        encoding="utf-8",
    )
    (commands_dir / "unsupported.md").write_text(
        "---\ndescription: Bad placeholder\n---\nRun !`git status` right now.\n",
        encoding="utf-8",
    )

    profile = CommandMigrationProfile(rewrite_profile=CLAUDE_PLUGIN_REWRITE_PROFILE)
    migrated_slugs = migrate_plugin_commands(plugin_src, profile=profile)
    assert len(migrated_slugs) == 1
    skill_md = migrated_command_skills_root(plugin_src) / migrated_slugs[0] / "SKILL.md"
    assert skill_md.is_file()
    content = skill_md.read_text(encoding="utf-8")
    assert len(content.encode("utf-8")) <= MAX_MIGRATED_COMMAND_SKILL_BYTES
    assert "AGENTS.md" in content
    assert "CLAUDE.md" not in content
    assert "Claude Code" not in content

    # Verify PluginStore.materialize automatically migrates commands and plugin_skill_sources discovers them.
    fresh_src = tmp_path / "fresh_plugin"
    shutil.copytree(plugin_src, fresh_src, ignore=shutil.ignore_patterns(".minicode-migrated"))
    store = PluginStore(tmp_path / "plugin_cache")
    stored = store.materialize(fresh_src, name="helper-plugin", marketplace="demo-mp")
    discovered_roots, _warnings = plugin_skill_sources(stored.path)
    assert any(".minicode-migrated/skills" in p.as_posix() for p in discovered_roots)
