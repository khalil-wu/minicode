"""Resolve the global instructions shared by settings and prompt discovery."""

from __future__ import annotations

import logging
from pathlib import Path

logger = logging.getLogger(__name__)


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


def has_active_user_instructions_override(config_home: Path) -> bool:
    """Return True when global AGENTS.override.md exists, is readable, and is non-empty."""
    override_path = override_user_instructions_path(config_home)
    if not override_path.is_file():
        return False
    try:
        return bool(override_path.read_text(encoding="utf-8-sig").strip())
    except (OSError, UnicodeDecodeError):
        return False


def resolve_effective_user_instructions_path(
    config_home: Path,
    *,
    warnings_out: list[str] | None = None,
) -> Path:
    """Resolve effective global user instructions with Codex precedence:
    AGENTS.override.md -> AGENTS.md (or legacy INSTRUCTIONS.md if AGENTS.md is absent).

    Empty or unreadable higher-priority candidates fall back to the next candidate
    while recording warnings (codex-rs/codex-home/src/instructions/mod.rs:12-84).
    """
    canonical_path = canonical_user_instructions_path(config_home)
    override_path = override_user_instructions_path(config_home)
    candidates: list[Path] = [override_path]
    if canonical_path.exists():
        candidates.append(canonical_path)
    else:
        legacy_path = canonical_path.with_name("INSTRUCTIONS.md")
        if legacy_path.is_file():
            candidates.append(legacy_path)
        else:
            candidates.append(canonical_path)

    first_unreadable: Path | None = None
    for candidate in candidates:
        if not candidate.exists():
            continue
        if not candidate.is_file():
            continue
        try:
            text = candidate.read_text(encoding="utf-8-sig")
        except (OSError, UnicodeDecodeError) as exc:
            msg = f"Global instructions file {candidate} could not be read: {exc}"
            logger.warning(msg)
            if warnings_out is not None:
                warnings_out.append(msg)
            if first_unreadable is None:
                first_unreadable = candidate
            continue
        if text.strip():
            return candidate
    return first_unreadable or resolve_user_instructions_path(canonical_path)
