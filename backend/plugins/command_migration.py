"""Automatic plugin `commands/*.md` -> `.minicode-migrated/skills/<slug>/SKILL.md` migration.

1:1 port of:
- `codex-rs/core-plugins/src/command_migration.rs`
- `codex-rs/core-plugins/src/command_migration/plugin.rs`
- `codex-rs/core-plugins/src/command_migration/render.rs`
"""

from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import shutil
from typing import Any, Literal

import yaml

from backend.plugins.layout import find_plugin_manifest_path
from backend.plugins.source_agent_manifest import is_agent_plugin_schema

PLUGIN_COMMANDS_DIR = "commands"
MIGRATED_COMMAND_SKILLS_DIRNAME = ".minicode-migrated"
LEGACY_MIGRATED_COMMAND_SKILLS_DIRNAME = ".codex-migrated"
MAX_MIGRATED_COMMAND_SKILL_BYTES = 4_000
COMMAND_SKILL_PREFIX = "source-command"
MAX_SKILL_NAME_LEN = 64

CommandDescriptionMode = Literal["require_frontmatter", "use_source_name_fallback"]


@dataclass(frozen=True)
class RewriteProfile:
    """Source-specific terms rewritten at word boundaries in migrated command skills."""

    doc_file_name: str = "AGENTS.md"
    term_variants: tuple[str, ...] = ()
    case_sensitive_term_variants: tuple[str, ...] = ()

    def with_case_sensitive_term_variants(
        self,
        term_variants: tuple[str, ...],
    ) -> RewriteProfile:
        return RewriteProfile(
            doc_file_name=self.doc_file_name,
            term_variants=self.term_variants,
            case_sensitive_term_variants=tuple(term_variants),
        )


@dataclass(frozen=True)
class CommandMigrationProfile:
    rewrite_profile: RewriteProfile
    description_mode: CommandDescriptionMode = "require_frontmatter"


PLUGIN_REWRITE_PROFILE = RewriteProfile(doc_file_name="AGENTS.md", term_variants=())
CLAUDE_PLUGIN_REWRITE_PROFILE = RewriteProfile(
    doc_file_name="CLAUDE.md",
    term_variants=("claude code",),
)
CURSOR_PLUGIN_REWRITE_PROFILE = RewriteProfile(
    doc_file_name=".cursorrules",
    term_variants=("cursor",),
)
PLUGIN_MIGRATION_PROFILE = CommandMigrationProfile(
    rewrite_profile=PLUGIN_REWRITE_PROFILE,
    description_mode="require_frontmatter",
)


@dataclass(frozen=True)
class ParsedCommand:
    description: str | None
    body: str


@dataclass(frozen=True)
class CommandSource:
    source_file: Path
    name: str
    source_name: str


def migrated_command_skills_root(plugin_root: Path) -> Path:
    return Path(plugin_root) / MIGRATED_COMMAND_SKILLS_DIRNAME / "skills"


def legacy_migrated_command_skills_root(plugin_root: Path) -> Path:
    return Path(plugin_root) / LEGACY_MIGRATED_COMMAND_SKILLS_DIRNAME / "skills"


def _is_word_char(ch: str) -> bool:
    return (ch.isascii() and ch.isalnum()) or ch == "_"


def _replace_with_boundaries_impl(
    text: str,
    needle: str,
    replacement: str,
    searchable: str,
) -> str:
    if not needle:
        return text
    out: list[str] = []
    last_emitted = 0
    search_start = 0
    n_len = len(needle)
    t_len = len(text)
    while True:
        pos = searchable.find(needle, search_start)
        if pos < 0:
            break
        end = pos + n_len
        boundary_before = pos == 0 or not _is_word_char(text[pos - 1])
        boundary_after = end == t_len or not _is_word_char(text[end])
        if boundary_before and boundary_after:
            out.append(text[last_emitted:pos])
            out.append(replacement)
            last_emitted = end
        search_start = pos + 1
    if last_emitted == 0:
        return text
    out.append(text[last_emitted:])
    return "".join(out)


def _replace_with_boundaries(text: str, needle: str, replacement: str) -> str:
    return _replace_with_boundaries_impl(text, needle, replacement, text)


def _replace_case_insensitive_with_boundaries(
    text: str,
    needle: str,
    replacement: str,
) -> str:
    needle_lower = needle.lower()
    if not needle_lower:
        return text
    return _replace_with_boundaries_impl(text, needle_lower, replacement, text.lower())


def rewrite_terms(content: str, profile: RewriteProfile) -> str:
    """Apply word-boundary-safe `RewriteProfile` substitutions."""
    rewritten = _replace_case_insensitive_with_boundaries(
        content,
        profile.doc_file_name,
        "AGENTS.md",
    )
    for variant in profile.term_variants:
        rewritten = _replace_case_insensitive_with_boundaries(rewritten, variant, "Codex")
    for variant in profile.case_sensitive_term_variants:
        rewritten = _replace_with_boundaries(rewritten, variant, "Codex")
    return rewritten


def yaml_string(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r")
    return f'"{escaped}"'


def slugify_name(value: str) -> str:
    parts: list[str] = []
    last_was_dash = False
    for ch in value:
        if ch.isascii() and ch.isalnum():
            parts.append(ch.lower())
            last_was_dash = False
        elif not last_was_dash:
            parts.append("-")
            last_was_dash = True
    slug = "".join(parts).strip("-")
    return slug or "migrated"


def _frontmatter_end(rest: str) -> tuple[int, int] | None:
    best: tuple[int, int] | None = None
    for delimiter in (
        "\r\n---\r\n",
        "\r\n---\n",
        "\n---\r\n",
        "\n---\n",
        "\r\n---",
        "\n---",
    ):
        pos = rest.find(delimiter)
        if pos >= 0:
            candidate = (pos, pos + len(delimiter))
            if best is None or candidate[0] < best[0]:
                best = candidate
    return best


def _yaml_scalar(value: Any) -> str | None:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    return None


def _parse_command_description(raw_frontmatter: str) -> str | None:
    try:
        parsed = yaml.safe_load(raw_frontmatter)
    except yaml.YAMLError:
        return None
    if not isinstance(parsed, dict):
        return None
    for key, value in parsed.items():
        if isinstance(key, str) and key.strip() == "description":
            return _yaml_scalar(value)
    return None


def parse_command_content(content: str) -> ParsedCommand:
    if content.startswith("---\n"):
        rest = content[4:]
    elif content.startswith("---\r\n"):
        rest = content[5:]
    else:
        return ParsedCommand(description=None, body=content)
    bounds = _frontmatter_end(rest)
    if bounds is None:
        return ParsedCommand(description=None, body=content)
    end, body_start = bounds
    return ParsedCommand(
        description=_parse_command_description(rest[:end]),
        body=rest[body_start:],
    )


def has_unsupported_command_template_features(template: str) -> bool:
    if "$ARGUMENTS" in template:
        return True
    for idx in range(len(template) - 1):
        if template[idx] == "$" and template[idx + 1].isascii() and template[idx + 1].isdigit():
            return True
    if "{{" in template and "}}" in template:
        return True
    if "!`" in template or "! `" in template:
        return True
    for token in template.split():
        if token.startswith("@") and len(token) > 1:
            return True
    return False


def command_skill_name(source_name: str) -> str:
    return slugify_name(f"{COMMAND_SKILL_PREFIX}-{source_name}")


def _command_skill_description(
    document: ParsedCommand,
    source_name: str,
    description_mode: CommandDescriptionMode,
) -> str | None:
    if document.description and document.description.strip():
        return document.description.strip()
    if description_mode == "use_source_name_fallback":
        return f"Migrated source command `{source_name}`"
    return None


def _command_skill_name_if_supported(
    source_name: str,
    source_file: Path,
    document: ParsedCommand,
    description_mode: CommandDescriptionMode,
) -> str | None:
    if source_file.stem == "README":
        return None
    if _command_skill_description(document, source_name, description_mode) is None:
        return None
    name = command_skill_name(source_name)
    if len(name) > MAX_SKILL_NAME_LEN or has_unsupported_command_template_features(document.body):
        return None
    return name


def _command_source_name(source_commands: Path, source_file: Path) -> str:
    if source_commands.is_file():
        return source_file.stem
    try:
        rel = source_file.relative_to(source_commands)
    except ValueError:
        rel = Path(source_file.name)
    parts = list(rel.with_suffix("").parts)
    return "-".join(parts)


def _command_source_files(source_commands: Path) -> list[Path]:
    if source_commands.is_symlink():
        return []
    if source_commands.is_file():
        return [source_commands] if source_commands.suffix.lower() == ".md" else []
    if not source_commands.is_dir():
        return []
    files: list[Path] = []
    stack = [source_commands]
    while stack:
        current = stack.pop()
        try:
            entries = sorted(current.iterdir(), key=lambda p: p.name)
        except OSError:
            continue
        for entry in entries:
            if entry.is_symlink():
                continue
            if entry.is_dir():
                stack.append(entry)
            elif entry.is_file() and entry.suffix.lower() == ".md":
                files.append(entry)
    files.sort()
    return files


def _supported_command_sources(
    source_commands: Path,
    description_mode: CommandDescriptionMode,
) -> list[CommandSource]:
    sources: list[CommandSource] = []
    for source_file in _command_source_files(source_commands):
        try:
            content = source_file.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        document = parse_command_content(content)
        source_name = _command_source_name(source_commands, source_file)
        name = _command_skill_name_if_supported(
            source_name,
            source_file,
            document,
            description_mode,
        )
        if name is None:
            continue
        sources.append(CommandSource(source_file=source_file, name=name, source_name=source_name))
    return sources


def _unique_command_sources(command_sources: list[CommandSource]) -> list[CommandSource]:
    by_name: dict[str, dict[Path, str]] = {}
    for src in command_sources:
        by_name.setdefault(src.name, {})[src.source_file] = src.source_name
    unique: list[CommandSource] = []
    for name in sorted(by_name):
        files = by_name[name]
        if len(files) != 1:
            continue
        source_file, source_name = next(iter(files.items()))
        unique.append(CommandSource(source_file=source_file, name=name, source_name=source_name))
    return unique


def render_command_skill(
    *,
    body: str,
    name: str,
    description: str,
    source_name: str,
    rewrite_profile: RewriteProfile,
) -> str:
    rewritten_body = rewrite_terms(body.strip(), rewrite_profile)
    template_body = rewritten_body if rewritten_body else "No command template body was found."
    rewritten_desc = rewrite_terms(description, rewrite_profile)
    return (
        f"---\n"
        f"name: {yaml_string(name)}\n"
        f"description: {yaml_string(rewritten_desc)}\n"
        f"---\n\n"
        f"# {name}\n\n"
        f"Use this skill when the user asks to run the migrated source command `{source_name}`.\n\n"
        f"## Command Template\n\n"
        f"{template_body}\n"
    )


def _import_command_sources(
    command_sources: list[CommandSource],
    target_skills: Path,
    profile: CommandMigrationProfile,
    *,
    max_bytes: int | None = MAX_MIGRATED_COMMAND_SKILL_BYTES,
) -> list[str]:
    if not command_sources:
        return []
    imported: list[str] = []
    for src in command_sources:
        try:
            document = parse_command_content(src.source_file.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError):
            continue
        target_dir = target_skills / src.name
        if target_dir.exists():
            continue
        description = _command_skill_description(document, src.source_name, profile.description_mode)
        if description is None:
            continue
        rendered = render_command_skill(
            body=document.body,
            name=src.name,
            description=description,
            source_name=src.source_name,
            rewrite_profile=profile.rewrite_profile,
        )
        if max_bytes is not None and len(rendered.encode("utf-8")) > max_bytes:
            continue
        target_dir.mkdir(parents=True, exist_ok=True)
        (target_dir / "SKILL.md").write_text(rendered, encoding="utf-8")
        imported.append(src.name)
    return imported


def import_commands_with_profile(
    source_commands: Path,
    target_skills: Path,
    profile: CommandMigrationProfile,
    *,
    max_bytes: int | None = None,
) -> list[str]:
    source_commands = Path(source_commands)
    if not source_commands.is_dir():
        return []
    target_skills = Path(target_skills)
    target_skills.mkdir(parents=True, exist_ok=True)
    sources = _unique_command_sources(
        _supported_command_sources(source_commands, profile.description_mode)
    )
    return _import_command_sources(sources, target_skills, profile, max_bytes=max_bytes)


def _resolve_declared_command_path(plugin_root: Path, raw_path: str) -> Path | None:
    cleaned = str(raw_path or "").strip()
    if not cleaned or not cleaned.startswith("./"):
        return None
    try:
        resolved_root = plugin_root.resolve(strict=True)
        candidate = (resolved_root / cleaned).resolve(strict=False)
        candidate.relative_to(resolved_root)
    except (OSError, ValueError):
        return None
    if candidate.is_symlink():
        return None
    return candidate


def _infer_plugin_migration_profile(plugin_root: Path, manifest_path: Path | None) -> CommandMigrationProfile:
    if manifest_path is not None:
        parent_name = manifest_path.parent.name
        if parent_name == ".claude-plugin":
            return CommandMigrationProfile(
                rewrite_profile=CLAUDE_PLUGIN_REWRITE_PROFILE,
                description_mode="require_frontmatter",
            )
        if parent_name == ".cursor-plugin":
            return CommandMigrationProfile(
                rewrite_profile=CURSOR_PLUGIN_REWRITE_PROFILE,
                description_mode="require_frontmatter",
            )
    return PLUGIN_MIGRATION_PROFILE


def load_plugin_command_paths(plugin_root: Path) -> tuple[list[Path], bool, Path | None]:
    """Return `(command_paths, is_agent_plugin, manifest_path)` for `plugin_root`."""
    plugin_root = Path(plugin_root)
    manifest_path = find_plugin_manifest_path(plugin_root)
    if manifest_path is None:
        return [plugin_root / PLUGIN_COMMANDS_DIR], False, None
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return [plugin_root / PLUGIN_COMMANDS_DIR], False, manifest_path
    if not isinstance(raw, dict):
        return [plugin_root / PLUGIN_COMMANDS_DIR], False, manifest_path
    if manifest_path == plugin_root / "plugin.json" and is_agent_plugin_schema(raw):
        return [], True, manifest_path
    declared = raw.get("commands")
    if declared is None:
        return [plugin_root / PLUGIN_COMMANDS_DIR], False, manifest_path
    raw_items = [declared] if isinstance(declared, str) else declared if isinstance(declared, list) else []
    paths: list[Path] = []
    for item in raw_items:
        if isinstance(item, str):
            resolved = _resolve_declared_command_path(plugin_root, item)
            if resolved is not None:
                paths.append(resolved)
    return paths, False, manifest_path


def migrate_plugin_commands(
    plugin_root: Path,
    *,
    profile: CommandMigrationProfile | None = None,
    max_bytes: int = MAX_MIGRATED_COMMAND_SKILL_BYTES,
) -> list[str]:
    """Migrate non-agent plugin `commands/*.md` into `.minicode-migrated/skills/<slug>/SKILL.md`."""
    plugin_root = Path(plugin_root).resolve()
    command_paths, is_agent_plugin, manifest_path = load_plugin_command_paths(plugin_root)
    target_skills = migrated_command_skills_root(plugin_root)
    if target_skills.is_symlink():
        target_skills.unlink()
    elif target_skills.is_dir():
        shutil.rmtree(target_skills)
    elif target_skills.exists():
        target_skills.unlink()
    if is_agent_plugin:
        return []
    effective_profile = (
        profile
        if profile is not None
        else _infer_plugin_migration_profile(plugin_root, manifest_path)
    )
    sources: list[CommandSource] = []
    for command_path in command_paths:
        sources.extend(_supported_command_sources(command_path, effective_profile.description_mode))
    unique_sources = _unique_command_sources(sources)
    return _import_command_sources(
        unique_sources,
        target_skills,
        effective_profile,
        max_bytes=max_bytes,
    )
