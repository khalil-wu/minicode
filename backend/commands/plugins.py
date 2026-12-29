from __future__ import annotations

import os
import json
import re
from collections.abc import Iterable
from pathlib import Path

from backend.atomic_io import canonical_file_path_key
from backend import config as _backend_config
from backend.plugins.layout import (
    PLUGIN_MANIFEST_DIRECTORIES,
    find_plugin_manifest_path,
    is_safe_plugin_manifest_path,
    plugin_manifest_path,
)
from backend.plugins.manifest import _PluginStoreSnapshot, plugin_directory_for_manifest

# Compatibility seam for tests that monkeypatch backend.commands.plugins.STATE_ROOT.
# Leave unset (None) so production and config-isolated callers always resolve
# backend.config.STATE_ROOT dynamically instead of freezing at import time.
STATE_ROOT: Path | None = None


def _state_root() -> Path:
    if STATE_ROOT is not None:
        return Path(STATE_ROOT)
    return Path(_backend_config.STATE_ROOT)


def default_plugin_roots() -> list[Path]:
    """Return only MiniCode-owned plugin roots."""
    roots: list[Path] = []
    explicit = os.environ.get("MINICODE_PLUGINS_DIR", "").strip()
    if explicit:
        roots.extend(Path(part).expanduser() for part in explicit.split(os.pathsep) if part.strip())

    state_root = _state_root()
    roots.append(state_root / "extensions" / "plugins" / "installed")
    roots.append(state_root / "extensions" / "plugins" / "store")
    roots.append(state_root / "extensions" / "plugins")
    seen: set[str] = set()
    unique: list[Path] = []
    for root in roots:
        key = canonical_file_path_key(root)
        if key in seen:
            continue
        seen.add(key)
        unique.append(root)
    return unique


def _iter_plugin_manifests(
    plugin_roots: Iterable[Path], *, stores: _PluginStoreSnapshot | None = None,
) -> list[Path]:
    """Discover active MiniCode plugin manifests deterministically.

    Marketplace materializations use ``<marketplace>/<plugin>/<version>`` with
    an ``active.json`` selector.
    Historical versions must never become simultaneously executable, so this
    function selects the explicit active version (or the highest valid version
    only for stores migrating without a selector).
    """
    manifests: list[Path] = []
    seen: set[str] = set()
    for raw_root in plugin_roots:
        root = Path(raw_root).expanduser()
        candidates: list[Path] = []
        if is_safe_plugin_manifest_path(root) and root.name == "plugin.json" and (
            root.parent.name in PLUGIN_MANIFEST_DIRECTORIES or find_plugin_manifest_path(root.parent) == root
        ):
            candidates.append(root)
        elif root.is_dir():
            if root.name in PLUGIN_MANIFEST_DIRECTORIES:
                parent_manifest = find_plugin_manifest_path(root.parent)
                if parent_manifest is not None:
                    candidates.append(parent_manifest)
            else:
                for child in root.iterdir():
                    if child.is_dir():
                        found = find_plugin_manifest_path(child)
                        if found is not None:
                            candidates.append(found)
                root_found = find_plugin_manifest_path(root)
                if root_found is not None:
                    candidates.append(root_found)
                candidates.extend(_active_versioned_manifests(root, stores=stores))
                cache_dir = root / "cache"
                if cache_dir.is_dir() and not cache_dir.is_symlink():
                    candidates.extend(_active_versioned_manifests(cache_dir, stores=stores))
        for candidate in candidates:
            resolved_manifest = find_plugin_manifest_path(plugin_directory_for_manifest(candidate))
            if resolved_manifest is None:
                continue
            if stores is not None and candidate in stores.contents and candidate != resolved_manifest:
                # A concurrent replacement changed the manifest layout after the locked read.
                continue
            key = canonical_file_path_key(resolved_manifest)
            if key in seen:
                continue
            seen.add(key)
            manifests.append(resolved_manifest)
    return sorted(manifests, key=lambda path: str(path).casefold())


def _active_versioned_manifests(root: Path, *, stores: _PluginStoreSnapshot | None = None) -> list[Path]:
    # The canonical store validates metadata, selectors and path provenance
    # before exposing an active record.  Do not bypass that boundary by
    # globbing a forged ``<market>/<plugin>/<version>`` directory directly.
    if root.name.casefold() == "store" or any(
        path.is_file() for path in root.glob("*/*/*/.plugin-store.json")
    ):
        try:
            from backend.plugins.store import PluginStore

            store = PluginStore(root)
            if stores is not None:
                return stores.manifests(store)
            records = store.list(active_only=True)
        except Exception:
            return []
        result: list[Path] = []
        for record in records:
            if not record.active:
                continue
            manifest = find_plugin_manifest_path(record.path)
            if manifest is not None:
                result.append(manifest)
        return result
    result: list[Path] = []
    # root/marketplace/plugin/version/.minicode-plugin/plugin.json
    for marketplace in root.iterdir() if root.is_dir() else ():
        if not marketplace.is_dir() or marketplace.name.startswith(".") or marketplace.name == "cache":
            continue
        for plugin in marketplace.iterdir():
            if not plugin.is_dir() or plugin.name.startswith("."):
                continue
            versions = [item for item in plugin.iterdir() if item.is_dir() and not item.is_symlink() and _is_version_segment(item.name)]
            if not versions:
                continue
            active_file = plugin / "active.json"
            if active_file.exists():
                selected_name = _read_active_version(plugin)
                if selected_name is None:
                    continue
                selected = plugin / selected_name
            else:
                selected = max(versions, key=lambda path: _version_key(path.name))
            manifest = find_plugin_manifest_path(selected)
            if manifest is not None:
                result.append(manifest)
    return result


def _read_active_version(plugin_dir: Path) -> str | None:
    try:
        payload = json.loads((plugin_dir / "active.json").read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    version = payload.get("version") if isinstance(payload, dict) else None
    selected = version.strip() if isinstance(version, str) else ""
    return selected if _is_version_segment(selected) else None


def _is_version_segment(value: str) -> bool:
    return (
        value == "local"
        or bool(re.fullmatch(r"v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?", value))
        or bool(re.fullmatch(r"[0-9a-fA-F]{7,64}", value))
    )


def _version_key(value: str) -> tuple[object, ...]:
    if value == "local":
        return (1, 2**31, 0, 0, 0, 1, "")
    match = re.fullmatch(
        r"v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?",
        value,
    )
    if not match:
        return (0, 0, 0, 0, 0, 0, value.casefold())
    numeric = tuple(int(part or 0) for part in match.groups()[:4])
    prerelease = str(match.group(5) or "")
    return (1, *numeric, 1 if not prerelease else 0, prerelease.casefold())
