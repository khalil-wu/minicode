"""Canonical filesystem layout for MiniCode plugin packages."""

from __future__ import annotations

import errno
import hashlib
import json
import os
import stat
from pathlib import Path


PLUGIN_MANIFEST_DIRECTORY = ".minicode-plugin"
PLUGIN_MANIFEST_DIRECTORIES = (PLUGIN_MANIFEST_DIRECTORY, ".codex-plugin", ".claude-plugin", ".cursor-plugin")
PLUGIN_MANIFEST_FILENAME = "plugin.json"
MARKETPLACE_MANIFEST_FILENAME = "marketplace.json"


def _lstat_or_none(path: Path) -> tuple[os.stat_result | None, bool]:
    """Return `(stat_result, missing)` without following symlinks.

    - `(st, False)` when `path` exists (regular file, dir, symlink, etc.)
    - `(None, True)` when `path` does not exist (`ENOENT` / `ENOTDIR`)
    - `(None, False)` on unexpected OS/permission error (fail-closed)
    """
    try:
        return os.lstat(path), False
    except FileNotFoundError:
        return None, True
    except OSError as exc:
        if exc.errno in (errno.ENOENT, errno.ENOTDIR):
            return None, True
        return None, False


def is_safe_plugin_manifest_path(manifest_path: Path) -> bool:
    """Verify via `lstat` that `manifest_path` (and its manifest subdir, if any) is not a symlink."""
    manifest_path = Path(manifest_path)
    if manifest_path.parent.name in PLUGIN_MANIFEST_DIRECTORIES:
        parent_st, parent_missing = _lstat_or_none(manifest_path.parent)
        if parent_missing or parent_st is None:
            return False
        if stat.S_ISLNK(parent_st.st_mode) or not stat.S_ISDIR(parent_st.st_mode):
            return False
    manifest_st, manifest_missing = _lstat_or_none(manifest_path)
    if manifest_missing or manifest_st is None:
        return False
    return stat.S_ISREG(manifest_st.st_mode) and not stat.S_ISLNK(manifest_st.st_mode)


def find_plugin_manifest_path(plugin_root: Path) -> Path | None:
    """Discover a plugin manifest fail-closed without following symlinks.

    1:1 with `codex-rs/utils/plugins/src/plugin_namespace.rs::find_plugin_manifest_path`:
    - Root `plugin.json`: if present as a symlink or non-regular file (e.g. dir),
      immediately return `None` without falling through. If regular file with an
      Agent Plugins `$schema` prefix, return it.
    - Manifest directories (`.minicode-plugin`, `.codex-plugin`, `.claude-plugin`,
      `.cursor-plugin`) in priority order: if a directory exists as a symlink or
      non-dir, or its `plugin.json` exists as a symlink or non-regular file,
      immediately fail-closed (`None`) instead of falling through to a lower-priority
      manifest directory.
    """
    from backend.plugins.source_agent_manifest import is_agent_plugin_schema

    plugin_root = Path(plugin_root)
    root_manifest = plugin_root / PLUGIN_MANIFEST_FILENAME
    root_st, root_missing = _lstat_or_none(root_manifest)
    if not root_missing:
        if root_st is None or stat.S_ISLNK(root_st.st_mode) or not stat.S_ISREG(root_st.st_mode):
            return None
        try:
            raw = json.loads(root_manifest.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            raw = None
        if isinstance(raw, dict) and is_agent_plugin_schema(raw):
            return root_manifest

    for directory in PLUGIN_MANIFEST_DIRECTORIES:
        manifest_parent = plugin_root / directory
        parent_st, parent_missing = _lstat_or_none(manifest_parent)
        if parent_missing:
            continue
        if parent_st is None or stat.S_ISLNK(parent_st.st_mode) or not stat.S_ISDIR(parent_st.st_mode):
            return None

        manifest = manifest_parent / PLUGIN_MANIFEST_FILENAME
        manifest_st, manifest_missing = _lstat_or_none(manifest)
        if manifest_missing:
            continue
        if manifest_st is None or stat.S_ISLNK(manifest_st.st_mode) or not stat.S_ISREG(manifest_st.st_mode):
            return None
        return manifest
    return None


def plugin_manifest_path(plugin_root: Path) -> Path:
    plugin_root = Path(plugin_root)
    found = find_plugin_manifest_path(plugin_root)
    if found is not None:
        return found
    default_manifest = plugin_root / PLUGIN_MANIFEST_DIRECTORY / PLUGIN_MANIFEST_FILENAME
    # If fail-closed rejected a symlink/directory at the default manifest location,
    # never return the symlinked path where a caller's `.is_file()` could dereference it.
    parent_st, parent_missing = _lstat_or_none(default_manifest.parent)
    manifest_st, manifest_missing = _lstat_or_none(default_manifest)
    if (
        (not parent_missing and (parent_st is None or stat.S_ISLNK(parent_st.st_mode) or not stat.S_ISDIR(parent_st.st_mode)))
        or (not manifest_missing and (manifest_st is None or stat.S_ISLNK(manifest_st.st_mode) or not stat.S_ISREG(manifest_st.st_mode)))
    ):
        return plugin_root / PLUGIN_MANIFEST_DIRECTORY / ".blocked-invalid-plugin-manifest"
    return default_manifest


def plugin_install_root() -> Path:
    from backend.config import STATE_ROOT

    return STATE_ROOT / "extensions" / "plugins" / "installed"


def _safe_plugin_data_segment(plugin_identity: str) -> str:
    from backend.plugins.identity import parse_plugin_id

    parsed = parse_plugin_id(plugin_identity)
    name = parsed.name or "plugin"
    marketplace = parsed.marketplace or "local"
    return "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in f"{name}-{marketplace}")


def plugin_data_root(plugin_identity: str) -> Path:
    return plugin_install_root().parent / "data" / _safe_plugin_data_segment(plugin_identity)


def agent_plugin_data_root(plugin_identity: str) -> Path:
    from backend.plugins.identity import parse_plugin_id_strict

    parsed = parse_plugin_id_strict(plugin_identity)
    digest = hashlib.sha256(parsed.marketplace.encode("utf-8") + b"\0" + parsed.name.encode("utf-8")).hexdigest()
    return plugin_install_root().parent / "data" / "agent-plugins" / digest
