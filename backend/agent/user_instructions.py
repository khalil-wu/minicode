"""Read global instructions for discovery, settings and external imports."""

from __future__ import annotations

from pathlib import Path


def canonical_user_instructions_path(config_home: Path) -> Path:
    return config_home / "AGENTS.md"


def override_user_instructions_path(config_home: Path) -> Path:
    return config_home / "AGENTS.override.md"


def resolve_user_instructions_path(canonical_path: Path) -> Path:
    """Read legacy content until a canonical file, including an empty one, exists."""
    if canonical_path.exists() or canonical_path.name != "AGENTS.md":
        return canonical_path
    legacy_path = canonical_path.with_name("INSTRUCTIONS.md")
    return legacy_path if legacy_path.is_file() else canonical_path


def read_global_instruction_text(path: Path) -> str:
    # codex-rs/codex-home/src/instructions/mod.rs:57-74 uses from_utf8_lossy
    # and trim. Both a BOM and a replacement character can mask AGENTS.md.
    return path.read_bytes().decode("utf-8", errors="replace").strip()


def has_active_user_instructions_override(config_home: Path) -> bool:
    """Return True when global AGENTS.override.md exists, is readable, and is non-empty."""
    override_path = override_user_instructions_path(config_home)
    if not override_path.is_file():
        return False
    try:
        return bool(read_global_instruction_text(override_path))
    except OSError:
        return False
