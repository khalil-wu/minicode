"""Read global instructions for discovery, settings and external imports."""

from __future__ import annotations

from pathlib import Path

# ECMAScript trim and Rust str::trim share these 24 characters. Python's
# default strip would also remove U+001C..U+001F, which both consumers keep.
_COMMON_TRIM = (
    "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)
_ECMASCRIPT_TRIM = _COMMON_TRIM + "\ufeff"
_RUST_WHITESPACE = _COMMON_TRIM + "\x85"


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
    return path.read_bytes().decode("utf-8", errors="replace").strip(_RUST_WHITESPACE)


def has_active_user_instructions_override(config_home: Path) -> bool:
    """Return the desktop warning flag for the selected home's AGENTS.override.md."""
    override_path = override_user_instructions_path(config_home)
    if not override_path.is_file():
        return False
    try:
        # Codex desktop lQ.read uses Response.text() followed by ECMAScript trim().
        text = override_path.read_bytes().decode("utf-8-sig", errors="replace")
        return bool(text.strip(_ECMASCRIPT_TRIM))
    except OSError:
        return False
