"""Plugin manifest reading, validation, and inventory metadata helpers."""

from __future__ import annotations

import json
import hashlib
import os
import re
from dataclasses import dataclass, replace
from functools import cached_property
from pathlib import Path
from typing import Any
from collections.abc import Iterable, Mapping

from backend.plugins.identity import (
    is_valid_identifier,
    normalize_plugin_id,
    parse_plugin_id,
    parse_plugin_id_strict,
    plugin_id,
)
from backend.plugins.layout import (
    PLUGIN_MANIFEST_DIRECTORIES,
    find_plugin_manifest_path,
    is_safe_plugin_manifest_path,
    plugin_install_root,
    plugin_manifest_path,
)
from backend.plugins.source_agent_manifest import resolve_agent_manifest
from backend.plugins.store import PluginStore, StoredPlugin

def plugin_name_from_directory(plugin_dir: Path) -> str:
    plugin_dir = Path(plugin_dir)
    manifest = find_plugin_manifest_path(plugin_dir)
    if manifest is not None:
        name = plugin_name_from_manifest(manifest)
        if name:
            return name
    return plugin_dir.name

def plugin_name_from_manifest(manifest_path: Path) -> str:
    manifest_path = Path(manifest_path)
    if not is_safe_plugin_manifest_path(manifest_path):
        return ""
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError, UnicodeDecodeError):
        return ""
    plugin_dir = plugin_directory_for_manifest(manifest_path)
    if isinstance(raw, Mapping):
        name = str(raw.get("name") or "").strip()
        if name:
            return name
    return plugin_dir.name

def plugin_directory_for_manifest(manifest_path: Path) -> Path:
    manifest_path = Path(manifest_path)
    if manifest_path.parent.name in PLUGIN_MANIFEST_DIRECTORIES:
        return manifest_path.parent.parent
    return manifest_path.parent

@dataclass(frozen=True)
class LoadedPluginManifest:
    payload: Mapping[str, Any]
    format: str
    content_digest: str = ""


_UNSET = object()


def _resolve_plugin_manifest(payload: Mapping[str, Any], manifest_path: Path) -> LoadedPluginManifest:
    manifest_path = Path(manifest_path)
    plugin_root = plugin_directory_for_manifest(manifest_path)
    if manifest_path == plugin_root / "plugin.json":
        return LoadedPluginManifest(
            resolve_agent_manifest(payload, plugin_root),
            "agent_plugin",
        )
    if "mcpServers" in payload:
        payload = {**payload, "mcp_servers": payload["mcpServers"]}
        del payload["mcpServers"]
    return LoadedPluginManifest(payload, "legacy")


def _read_manifest_contents(manifest_path: Path) -> str | None:
    if not is_safe_plugin_manifest_path(manifest_path):
        return None
    try:
        return manifest_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None


def _load_plugin_manifest(
    manifest_path: Path, *, captured: Mapping[Path, str | None] | None = None,
) -> LoadedPluginManifest | None:
    manifest_path = Path(manifest_path)
    if captured is not None and manifest_path in captured:
        contents = captured[manifest_path]
    else:
        contents = _read_manifest_contents(manifest_path)
    if contents is None:
        return None
    try:
        payload = json.loads(contents)
    except json.JSONDecodeError:
        return None
    return replace(_resolve_plugin_manifest(payload, manifest_path),
                   content_digest=hashlib.sha256(contents.encode("utf-8")).hexdigest()) if isinstance(payload, Mapping) else None


def _read_plugin_manifest(manifest_path: Path) -> Mapping[str, Any] | None:
    loaded = _load_plugin_manifest(manifest_path)
    return loaded.payload if loaded is not None else None

def _primary_plugin_manifest(plugin_dir: Path) -> Path | None:
    """Return the canonical MiniCode plugin manifest without following symlinks."""

    return find_plugin_manifest_path(Path(plugin_dir))


class _BundledAssetLookup:
    """Read the marketplace lazily once per inventory, never across requests."""

    @cached_property
    def _marketplace(self) -> tuple[Path, Mapping[str, Any]]:
        from backend.plugins.manager import BUNDLED_MARKETPLACE_ROOT, _read_marketplace_manifest

        _, marketplace = _read_marketplace_manifest(BUNDLED_MARKETPLACE_ROOT)
        return BUNDLED_MARKETPLACE_ROOT, marketplace

    def find(self, entry: Mapping[str, Any]) -> tuple[Path, LoadedPluginManifest] | None:
        """Return the exact manifest revision checked against the installed plugin."""
        source = entry.get("source_descriptor") or {}
        if source.get("source") != "directory":
            return None
        if entry.get("store_valid") is False:
            return None
        root, marketplace = self._marketplace
        for item in marketplace["plugins"]:
            if plugin_id(item["name"], marketplace["name"]) != entry["id"]:
                continue
            manifest = plugin_manifest_path(root / item["source"]["path"])
            loaded = _load_plugin_manifest(manifest)
            if loaded is None or loaded.payload.get("version") != entry.get("version"):
                continue
            if _filesystem_path_key(source.get("path")) == _filesystem_path_key(root.resolve()):
                return manifest, loaded
            installed_path = _primary_plugin_manifest(Path(entry["path"]))
            installed = _read_plugin_manifest(installed_path) if installed_path is not None else None
            if installed is None:
                continue
            # A packaged app can move while its installed plugin remains in user
            # data. Require the same definition, allowing only the declared image
            # fields to differ; a matching name/version never substitutes code.
            def definition(value):
                interface = {key: item for key, item in value.get("interface", {}).items()
                    if key not in {"logo", "logoDark", "composerIcon"}}
                return {**value, "interface": interface}
            if definition(installed) == definition(loaded.payload):
                return manifest, loaded
        return None


def _bundled_plugin_asset_manifest(entry: Mapping[str, Any]) -> Path | None:
    match = _BundledAssetLookup().find(entry)
    return match[0] if match is not None else None


def _looks_like_versioned_store(resolved: Path) -> bool:
    """Recognize ``marketplace/name/version`` from the physical directory."""
    parts = [part for part in resolved.parts if part not in {"", "."}]
    if len(parts) < 3:
        return False
    candidate = parts[-1]
    return candidate == "local" or bool(
        re.fullmatch(r"v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?", candidate)
    )


@dataclass(frozen=True)
class _PluginLocation:
    directory: Path
    resolved: Path
    versioned: bool
    # Configured root, corresponding physical root, relative plugin directory.
    roots: tuple[tuple[Path, Path, Path], ...]


class _PluginStoreSnapshot:
    """Use one inventory's locked selection for validation and source policy.

    Selectors and metadata live below each plugin, so the store directory's
    mtime cannot invalidate an earlier selection made by another process.
    """

    def __init__(self) -> None:
        self.contents: dict[Path, str | None] = {}
        self._manifests: dict[Path, list[Path]] = {}
        self._store_roots: dict[Path, Path] = {}
        self._directories: dict[Path, os.stat_result] = {}
        self._selected: dict[Path, dict[Path, StoredPlugin]] = {}
        self._all: dict[Path, dict[Path, StoredPlugin]] = {}

    def active(self, store: PluginStore) -> Iterable[StoredPlugin]:
        if store.root not in self._selected:
            self._selected[store.root] = {
                item.path: item for item in store.list(active_only=True) if item.active
            }
        return self._selected[store.root].values()

    def manifests(self, root: Path) -> list[Path]:
        if root in self._store_roots:
            return self._manifests[self._store_roots[root]]
        store = PluginStore(root)
        if store.root not in self._manifests:
            # Read alongside the selected provenance. Parse outside the lock.
            with store.locked():
                paths = []
                for record in self.active(store):
                    manifest = find_plugin_manifest_path(record.path)
                    if manifest is not None:
                        self._directories[record.path] = record.path.lstat()
                        self.contents[manifest] = _read_manifest_contents(manifest)
                        paths.append(manifest)
                self._manifests[store.root] = paths
        self._store_roots[root] = store.root
        return self._manifests[store.root]

    def location(
        self, directory: Path, roots: Iterable[Path], *, allow_unresolved: bool = False,
    ) -> _PluginLocation:
        try:
            resolved = directory.resolve()
        except OSError:
            if not allow_unresolved:
                raise
            resolved = directory.absolute()
        matches = []
        for raw_root in roots:
            root = Path(raw_root).expanduser()
            try:
                # A moved symlink must not reclassify a selected plugin as @local.
                physical = self._store_roots.get(root) or root.resolve()
                relative = resolved.relative_to(physical)
            except (OSError, ValueError):
                continue
            matches.append((root, physical, relative))
        # A selected store record can name a commit, date or tag. Only
        # directories verified under the store lock bypass the legacy heuristic.
        versioned = directory in self._directories or _looks_like_versioned_store(resolved)
        return _PluginLocation(directory, resolved, versioned, tuple(matches))

    def unchanged(self, directory: Path) -> bool:
        # materialize(overwrite=True) swaps directories, even for the same version.
        expected = self._directories.get(directory)
        if expected is None:
            return True
        try:
            return os.path.samestat(expected, directory.lstat())
        except OSError:
            return False

    def record(self, root: Path, path: Path) -> StoredPlugin | None:
        selected = self._selected.get(root, {}).get(path)
        if selected is not None:
            return selected
        # Explicit paths and older layouts may not have been enumerated.
        # A full locked listing also distinguishes inactive from invalid.
        if root not in self._all:
            self._all[root] = {item.path: item for item in PluginStore(root).list()}
        return self._all[root].get(path)


def _validate_versioned_store_path(location: _PluginLocation, stores: _PluginStoreSnapshot) -> str:
    """Validate a store-backed plugin before exposing its manifest."""
    if not location.versioned:
        return ""
    for root, root_resolved, relative in location.roots:
        if len(relative.parts) < 3:
            continue
        if root.name.casefold() != "store" and not (location.directory / ".plugin-store.json").is_file():
            continue
        try:
            record = stores.record(root_resolved, location.resolved)
        except Exception as exc:
            return f"invalid plugin store record: {exc}"
        if record is None:
            return "plugin store record failed integrity validation"
        if not record.active:
            return "plugin store record is not the active version"
        return ""
    return ""


def _plugin_marketplace_for_manifest(
    location: _PluginLocation,
    raw_manifest: Mapping[str, Any] | None,
    stores: _PluginStoreSnapshot,
) -> str:
    # Marketplace identity comes from the registry/store path, never from
    # self-authored manifest metadata.
    # Versioned stores use <root>/<marketplace>/<plugin>/<version>; cache
    # layouts use <root>/cache/<owner>/<plugin>/<version>.
    for root, root_resolved, rel in location.roots:
        parts = rel.parts
        if len(parts) == 1 and "@" in parts[0]:
            projected = parse_plugin_id(parts[0])
            manifest_name = str((raw_manifest or {}).get("name") or "").strip()
            if (
                projected.name == manifest_name
                and is_valid_identifier(projected.name, projected.marketplace)
            ):
                return projected.marketplace
        if len(parts) == 1 and root_resolved == plugin_install_root().resolve():
            # Older imports replaced '@' with '-', losing the market identity.
            # Recover only a projection backed by the validated canonical store;
            # an arbitrary directory/manifest cannot claim a marketplace.
            manifest_name = str((raw_manifest or {}).get("name") or "").strip()
            for record in stores.active(PluginStore(root.parent / "store")):
                legacy_folder = f"{record.name}-{record.marketplace}".strip(".-")[:80]
                if record.active and record.name == manifest_name and parts[0] == legacy_folder:
                    return record.marketplace
        if len(parts) >= 3 and parts[-1] and location.versioned:
            return str(parts[-3])
        if len(parts) >= 4 and parts[0].casefold() == "cache":
            return str(parts[1])
    return "local"

def _manifest_source_descriptor(
    location: _PluginLocation,
    marketplace: str,
    stores: _PluginStoreSnapshot,
) -> dict[str, Any]:
    # A manifest is untrusted plugin content and cannot self-attest a trusted
    # Git/GitHub/NPM provenance.  A versioned store record is written by the
    # installer boundary and may carry the verified source descriptor.
    plugin_dir = location.directory
    if location.versioned:
        try:
            record = stores.record(plugin_dir.parents[2], plugin_dir.absolute())
            if record is not None and isinstance(record.source, Mapping) and record.source.get("source"):
                return dict(record.source)
        except Exception:
            # A malformed store must never make its self-authored metadata
            # authoritative.  Fall through to an untrusted directory source;
            # the caller will mark the record disabled via integrity checks.
            pass
    return {
        "source": "directory",
        "path": str(plugin_dir),
        "marketplace": marketplace,
    }

def _filesystem_path_key(value: Any) -> str:
    return os.path.normcase(os.path.normpath(str(value or "")))

def _prefer_active_store_entries(
    inventory: Mapping[str, dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    """Collapse flat compatibility projections to one active record per id."""
    selected: dict[str, tuple[int, str, dict[str, Any]]] = {}
    for entry in inventory.values():
        identity = normalize_plugin_id(str(entry.get("id") or entry.get("name") or ""))
        if not identity:
            identity = f"<invalid>:{_filesystem_path_key(entry.get('path'))}"
        provenance = entry.get("provenance") if isinstance(entry.get("provenance"), Mapping) else {}
        rank = 2 if str(provenance.get("store") or "") == "versioned" else 1
        path = str(entry.get("path") or "")
        previous = selected.get(identity)
        if previous is None or (rank, path.casefold()) > (previous[0], previous[1].casefold()):
            selected[identity] = (rank, path, entry)
    return {
        f"{identity}::{_filesystem_path_key(entry.get('path'))}": entry
        for identity, (_rank, _path, entry) in selected.items()
    }

def _iter_hook_maps(payload: Any) -> Iterable[Mapping[str, Any]]:
    if isinstance(payload, list):
        for item in payload:
            yield from _iter_hook_maps(item)
        return
    if not isinstance(payload, Mapping):
        return
    hooks = payload.get("hooks")
    yield hooks if isinstance(hooks, Mapping) else payload

def _merge_manifest_metadata(entry: dict[str, Any], manifest_path: Path, *, loaded: Any = _UNSET) -> None:
    if loaded is _UNSET:
        loaded = _load_plugin_manifest(manifest_path)
    if loaded is None:
        return
    raw = loaded.payload
    agent_plugin = loaded.format == "agent_plugin"
    entry["manifest_format"] = loaded.format
    entry["skill_discovery_mode"] = "direct_children" if agent_plugin else "recursive"
    if not entry.get("description"):
        entry["description"] = str(raw.get("description") or "").strip()
    if not entry.get("version"):
        entry["version"] = str(raw.get("version") or "").strip()
    if not entry.get("dependencies"):
        dependencies = raw.get("dependencies")
        if isinstance(dependencies, str):
            dependencies = [dependencies]
        if isinstance(dependencies, list):
            entry["dependencies"] = sorted({
                str(item).strip() for item in dependencies
                if isinstance(item, str) and item.strip()
            }, key=str.casefold)
    interface = raw.get("interface") if isinstance(raw.get("interface"), Mapping) else {}
    scalar_fields = {
        "displayName": "displayName",
        "shortDescription": "shortDescription",
        "longDescription": "longDescription",
        "developerName": "developerName",
        "category": "category",
        "brandColor": "brandColor",
    }
    for target, source in scalar_fields.items():
        if not entry.get(target):
            entry[target] = str(interface.get(source) or "").strip()
    for target in ("websiteUrl", "privacyPolicyUrl", "termsOfServiceUrl"):
        if not entry.get(target):
            url = str(interface.get(target) or interface.get(target[:-3] + "URL") or "").strip()
            if url.startswith(("https://", "http://")):
                entry[target] = url
    if not entry.get("capabilities"):
        capabilities = interface.get("capabilities")
        if isinstance(capabilities, list):
            entry["capabilities"] = [str(item).strip() for item in capabilities if str(item).strip()]
    if not entry.get("defaultPrompt"):
        default_prompt = interface.get("defaultPrompt")
        if isinstance(default_prompt, str) and default_prompt.strip():
            entry["defaultPrompt"] = [default_prompt.strip()]
        elif isinstance(default_prompt, list):
            entry["defaultPrompt"] = [str(item).strip() for item in default_prompt if str(item).strip()]
    variants = [variant for field, variant in (("logo", "logo"), ("composerIcon", "composer"), ("logoDark", "logo-dark"))
                if _resolve_manifest_asset(manifest_path, interface.get(field)) is not None]
    entry["iconVariants"] = variants
    if not entry.get("iconVariant") and variants:
        entry["iconVariant"] = variants[0]

def _resolved_component_path(plugin_dir: Path, value: str) -> Path | None:
    try:
        candidate = (plugin_dir / value).resolve()
        candidate.relative_to(plugin_dir.resolve())
    except (OSError, RuntimeError, ValueError):
        # Python 3.11/3.12 report symlink loops as RuntimeError.
        return None
    return candidate


def _resolve_manifest_asset(manifest_path: Path, value: Any) -> Path | None:
    if not isinstance(value, str) or not value.strip():
        return None
    candidate = _resolved_component_path(plugin_directory_for_manifest(manifest_path), value)
    return candidate if candidate is not None and candidate.is_file() else None

def plugin_skill_sources(plugin_dir: Path, manifest_paths: Iterable[Path] | None = None, *,
                         loaded_manifests: Mapping[Path, LoadedPluginManifest | None] | None = None) -> tuple[list[Path], bool]:
    """Resolve the same manifest roots and format for inventory and runtime discovery."""
    skills_dirs: list[Path] = []
    explicit_skills = False
    direct_children = False
    valid_manifest = False
    for manifest_path in manifest_paths if manifest_paths is not None else _plugin_manifest_paths(plugin_dir):
        manifest_path = Path(manifest_path)
        direct_children = direct_children or manifest_path == plugin_dir / "plugin.json"
        try:
            loaded = loaded_manifests.get(manifest_path.expanduser().absolute()) if loaded_manifests is not None else _load_plugin_manifest(manifest_path)
        except ValueError:
            return [], direct_children
        if loaded is None:
            continue
        raw = loaded.payload
        valid_manifest = True
        configured = raw.get("skills") if isinstance(raw, Mapping) else None
        configured_paths = [configured] if isinstance(configured, str) else configured if isinstance(configured, list) else []
        for configured_path in configured_paths:
            if not isinstance(configured_path, str) or not configured_path.strip():
                continue
            explicit_skills = True
            candidate = _resolved_component_path(plugin_dir, configured_path)
            if candidate is not None:
                skills_dirs.append(candidate)
    if not valid_manifest:
        return [], direct_children
    # A broken explicit path must not opt the plugin into a different directory.
    if not explicit_skills:
        skills_dirs.append(plugin_dir / "skills")
    if not direct_children:
        from backend.plugins.command_migration import (
            legacy_migrated_command_skills_root,
            migrated_command_skills_root,
        )

        resolved_root = plugin_dir.resolve()
        for migrated_root in (
            migrated_command_skills_root(plugin_dir),
            legacy_migrated_command_skills_root(plugin_dir),
        ):
            if migrated_root.is_symlink() or not migrated_root.is_dir():
                continue
            try:
                resolved_migrated = migrated_root.resolve()
                resolved_migrated.relative_to(resolved_root)
            except (OSError, ValueError):
                continue
            skills_dirs.append(resolved_migrated)
    return list(dict.fromkeys(skills_dirs)), direct_children


def _count_plugin_skills(plugin_dir: Path, manifest_paths: Iterable[Path] | None = None, *,
                         loaded_manifests: Mapping[Path, LoadedPluginManifest | None] | None = None) -> int:
    from backend.skills.loader import SkillLoader

    loader = SkillLoader()
    skills_dirs, direct_children = plugin_skill_sources(plugin_dir, manifest_paths, loaded_manifests=loaded_manifests)
    paths: set[str] = set()
    for skills_dir in skills_dirs:
        if not skills_dir.is_dir():
            continue
        for skill_file in loader.skill_files_for_root(skills_dir, direct_children=direct_children):
            meta = loader._parse_frontmatter(skill_file, "plugin")
            if meta is not None and (not meta.products or "codex" in meta.products):
                paths.add(loader._path_key(meta.source_path))
    return len(paths)

def _plugin_manifest_paths(plugin_dir: Path) -> list[Path]:
    manifest = find_plugin_manifest_path(Path(plugin_dir))
    return [manifest] if manifest is not None else []

def _plugin_metadata(plugin_dir: Path, manifest_paths: list[Path]) -> dict[str, str]:
    metadata = {
        "name": plugin_dir.name,
        "version": "",
        "description": "",
    }
    for manifest_path in manifest_paths:
        try:
            raw = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            continue
        if not isinstance(raw, Mapping):
            continue
        if not metadata["name"] or metadata["name"] == plugin_dir.name:
            name = str(raw.get("name") or "").strip()
            if name:
                metadata["name"] = name
        if not metadata["version"]:
            metadata["version"] = str(raw.get("version") or "").strip()
        if not metadata["description"]:
            metadata["description"] = str(raw.get("description") or "").strip()
    return metadata

def _validate_plugin_manifest(manifest_path: Path) -> dict[str, Any]:
    warnings: list[str] = []
    errors: list[str] = []
    rel_manifest = str(manifest_path)
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        return {
            "manifest": {"path": rel_manifest},
            "warnings": warnings,
            "errors": [f"{rel_manifest}: invalid JSON at line {exc.lineno} column {exc.colno}"],
        }
    except (OSError, UnicodeDecodeError) as exc:
        return {
            "manifest": {"path": rel_manifest},
            "warnings": warnings,
            "errors": [f"{rel_manifest}: could not be read: {exc}"],
        }

    if not isinstance(raw, Mapping):
        return {
            "manifest": {"path": rel_manifest},
            "warnings": warnings,
            "errors": [f"{rel_manifest}: manifest must be a JSON object."],
        }
    try:
        resolved_loaded = _resolve_plugin_manifest(raw, manifest_path)
        raw = resolved_loaded.payload
    except ValueError as exc:
        return {"manifest": {"path": rel_manifest}, "warnings": warnings, "errors": [str(exc)]}
    plugin_name = str(raw.get("name") or "").strip()
    if not plugin_name:
        errors.append(f"{rel_manifest}: manifest name is required.")
    elif not is_valid_identifier(
        plugin_name,
        str(raw.get("marketplace") or "local").strip() or "local",
    ):
        errors.append(
            f"{rel_manifest}: name/marketplace contains unsafe characters; use a canonical plugin id."
        )
    else:
        try:
            parse_plugin_id_strict(
                plugin_name,
                str(raw.get("marketplace") or "local").strip() or "local",
            )
        except ValueError as exc:
            errors.append(f"{rel_manifest}: invalid plugin identity: {exc}")
    unsupported = sorted(str(key) for key in raw.keys() if str(key) not in _PLUGIN_MANIFEST_FIELDS)
    if unsupported and manifest_path.parent.name == ".minicode-plugin":
        errors.append(
            f"{rel_manifest}: unsupported manifest fields: {', '.join(unsupported)}."
        )
    plugin_root = plugin_directory_for_manifest(manifest_path)
    skills = raw.get("skills")
    if skills is not None and not (
        isinstance(skills, str)
        or isinstance(skills, list) and all(isinstance(item, str) for item in skills)
    ):
        errors.append(f"{rel_manifest}: skills must be a relative path string or string array.")
    else:
        skill_items = [skills] if isinstance(skills, str) else (skills if isinstance(skills, list) else [])
        for skill_path in skill_items:
            if not str(skill_path).strip() or _declared_plugin_component_path(plugin_root, str(skill_path)) is None:
                errors.append(f"{rel_manifest}: skills path escapes the plugin root: {skill_path!r}.")
    hooks = raw.get("hooks")
    if hooks is not None and not (
        isinstance(hooks, (str, Mapping))
        or isinstance(hooks, list) and all(isinstance(item, (str, Mapping)) for item in hooks)
    ):
        errors.append(f"{rel_manifest}: hooks must be a path, path array, object, or object array.")
    else:
        hook_items = [hooks] if isinstance(hooks, str) else (hooks if isinstance(hooks, list) else [])
        for hook_item in hook_items:
            if isinstance(hook_item, str) and (
                not hook_item.strip() or _declared_plugin_component_path(plugin_root, hook_item) is None
            ):
                errors.append(f"{rel_manifest}: hooks path escapes the plugin root: {hook_item!r}.")
    extensions = raw.get("extensions")
    if extensions is not None and not (
        isinstance(extensions, str)
        or isinstance(extensions, list)
        and all(isinstance(item, str) and item.strip() for item in extensions)
    ):
        errors.append(
            f"{rel_manifest}: extensions must be a relative path string or string array."
        )
    if isinstance(extensions, str):
        extensions = [extensions]
    if isinstance(extensions, list):
        for extension_path in extensions:
            if not str(extension_path).strip() or _declared_plugin_component_path(
                plugin_root, str(extension_path)
            ) is None:
                errors.append(
                    f"{rel_manifest}: extension path escapes the plugin root: {extension_path!r}."
                )
    apps = raw.get("apps")
    if apps is not None and not isinstance(apps, str):
        errors.append(f"{rel_manifest}: apps must be a relative path string.")
    elif isinstance(apps, str) and (not apps.strip() or _declared_plugin_component_path(plugin_root, apps) is None):
        errors.append(f"{rel_manifest}: apps path escapes the plugin root: {apps!r}.")
    mcp_servers = raw.get("mcp_servers")
    if mcp_servers is not None and not isinstance(mcp_servers, (str, Mapping)):
        errors.append(f"{rel_manifest}: mcp_servers must be a relative path string or object.")
    elif isinstance(mcp_servers, str) and (
        not mcp_servers.strip() or _declared_plugin_component_path(plugin_root, mcp_servers) is None
    ):
        errors.append(f"{rel_manifest}: mcp_servers path escapes the plugin root: {mcp_servers!r}.")
    dependencies = raw.get("dependencies")
    if dependencies is not None and not (
        isinstance(dependencies, str)
        or isinstance(dependencies, list)
        and all(isinstance(item, str) and item.strip() for item in dependencies)
    ):
        errors.append(f"{rel_manifest}: dependencies must be a plugin id string or string array.")
    if isinstance(dependencies, str) and not dependencies.strip():
        errors.append(f"{rel_manifest}: dependencies must not contain an empty id.")
    marketplace = raw.get("marketplace")
    if marketplace is not None and (
        not isinstance(marketplace, str) or not marketplace.strip()
    ):
        errors.append(f"{rel_manifest}: marketplace must be a non-empty string.")
    source = raw.get("source")
    if source is not None and not isinstance(source, Mapping):
        errors.append(f"{rel_manifest}: source must be an object.")
    interface = raw.get("interface")
    if interface is not None and not isinstance(interface, Mapping):
        errors.append(f"{rel_manifest}: interface must be an object.")

    return {
        "manifest": {
            "path": rel_manifest,
            "plugin_name": plugin_name,
            **_manifest_component_counts(manifest_path, loaded=resolved_loaded),
        },
        "warnings": warnings,
        "errors": errors,
    }


def _manifest_hook_declarations(plugin_dir: Path, loaded: LoadedPluginManifest | None) -> Any:
    if loaded is not None and loaded.format == "agent_plugin":
        return []
    raw = loaded.payload if loaded is not None else {}
    return _declared_component_payload(plugin_dir, raw.get("hooks"), "hooks/hooks.json", "hooks")


def _manifest_component_counts(
    manifest_path: Path,
    *,
    plugin_id: str | None = None,
    loaded: Any = _UNSET,
    servers: Any = _UNSET,
    apps: list[dict[str, Any]] | None = None,
    hooks: Any = _UNSET,
) -> dict[str, int]:
    if loaded is _UNSET:
        loaded = _load_plugin_manifest(manifest_path)
    raw = loaded.payload if loaded is not None else {}
    plugin_dir = plugin_directory_for_manifest(Path(manifest_path))
    mcp_servers = _manifest_mcp_servers(manifest_path, loaded, plugin_id=plugin_id) if servers is _UNSET else servers
    app_declarations = _manifest_app_declarations(manifest_path, loaded=loaded) if apps is None else apps
    if hooks is _UNSET:
        hooks = _manifest_hook_declarations(plugin_dir, loaded)
    extensions = raw.get("extensions")
    extension_paths = (
        [extensions]
        if isinstance(extensions, str) and extensions.strip()
        else [
            item
            for item in extensions
            if isinstance(item, str) and item.strip()
        ]
        if isinstance(extensions, list)
        else []
    )
    return {
        "mcp_server_count": len(mcp_servers) if isinstance(mcp_servers, Mapping) else int(bool(mcp_servers)),
        "app_count": len(app_declarations),
        "hook_count": _count_hook_declarations(hooks),
        "extension_count": len(extension_paths),
    }

def _manifest_app_declarations(manifest_path: Path, *, loaded: Any = _UNSET) -> list[dict[str, Any]]:
    if loaded is _UNSET:
        loaded = _load_plugin_manifest(manifest_path)
    if loaded is None or loaded.format == "agent_plugin":
        return []
    from backend.plugins.app_connectors import load_plugin_app_declarations

    plugin_dir = plugin_directory_for_manifest(Path(manifest_path))
    declarations = load_plugin_app_declarations(plugin_dir, loaded.payload.get("apps"))
    return [decl.to_dict() for decl in declarations]


def _manifest_app_connector_ids(manifest_path: Path, *, loaded: Any = _UNSET) -> list[str]:
    ordered: list[str] = []
    seen: set[str] = set()
    for decl in _manifest_app_declarations(manifest_path, loaded=loaded):
        cid = str(decl.get("connector_id") or "").strip()
        if cid and cid not in seen:
            seen.add(cid)
            ordered.append(cid)
    return ordered


def _manifest_mcp_server_names(manifest_path: Path, *, plugin_id: str | None = None,
                               loaded: Any = _UNSET, servers: Any = _UNSET) -> list[str]:
    if loaded is _UNSET:
        loaded = _load_plugin_manifest(manifest_path)
    if servers is _UNSET:
        servers = _manifest_mcp_servers(manifest_path, loaded, plugin_id=plugin_id)
    if not isinstance(servers, Mapping):
        return []
    if loaded is not None and loaded.format == "agent_plugin":
        return sorted(servers)
    return sorted(
        {str(name).strip() for name in servers if str(name).strip()},
        key=str.casefold,
    )


def _manifest_mcp_servers(
    manifest_path: Path, loaded: LoadedPluginManifest | None, *, plugin_id: str | None,
) -> Any:
    if loaded is None:
        return {}
    plugin_dir = plugin_directory_for_manifest(manifest_path)
    if loaded.format == "agent_plugin":
        from backend.mcp.agent_plugin_config import load_agent_plugin_mcp_config
        from backend.plugins.layout import agent_plugin_data_root

        data_root = agent_plugin_data_root(plugin_id) if plugin_id is not None else plugin_dir / ".plugin-data"
        return load_agent_plugin_mcp_config(plugin_dir, data_root).servers
    return _declared_component_payload(plugin_dir, loaded.payload.get("mcp_servers"), ".mcp.json", "servers")

def _declared_component_payload(
    plugin_dir: Path,
    declaration: Any,
    default_path: str,
    container_key: str,
) -> Any:
    if isinstance(declaration, Mapping):
        return declaration.get(container_key, declaration.get("mcpServers", declaration)) if container_key == "servers" else declaration.get(container_key, declaration)
    inline_payloads: list[Any] = []
    if isinstance(declaration, list) and container_key == "hooks":
        paths = []
        for item in declaration:
            if isinstance(item, str) and item.strip():
                paths.append(item)
            elif isinstance(item, Mapping):
                inline_payloads.append(item.get(container_key, item))
    else:
        paths = [declaration] if isinstance(declaration, str) and declaration.strip() else [default_path]
    payloads: list[Any] = []
    for raw_path in paths:
        # Most plugins omit the optional default file or its top-level folder.
        # Probe only that entry without following links. Existing paths still
        # go through the full containment check on every request.
        if raw_path == default_path and not os.path.lexists(plugin_dir / default_path.partition("/")[0]):
            continue
        candidate = _resolved_component_path(plugin_dir, raw_path)
        if candidate is None or not candidate.is_file():
            continue
        try:
            payload = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError, UnicodeDecodeError):
            continue
        if isinstance(payload, Mapping):
            payloads.append(payload.get(container_key, payload.get("mcpServers", payload)) if container_key == "servers" else payload.get(container_key, payload))
    payloads = [*inline_payloads, *payloads]
    if len(payloads) == 1:
        return payloads[0]
    return payloads

def _count_hook_declarations(payload: Any) -> int:
    if isinstance(payload, list):
        return sum(_count_hook_declarations(item) for item in payload)
    if not isinstance(payload, Mapping):
        return 0
    hooks = payload.get("hooks") if isinstance(payload.get("hooks"), Mapping) else payload
    total = 0
    for entries in hooks.values():
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if not isinstance(entry, Mapping):
                continue
            handlers = entry.get("hooks")
            total += len(handlers) if isinstance(handlers, list) else int(bool(entry.get("command")))
    return total

def _declared_plugin_component_path(plugin_root: Path, declaration: str) -> Path | None:
    """Return a lexical in-root component path, preserving symlink evidence."""

    raw = str(declaration or "").strip()
    if (
        not raw
        or "\x00" in raw
        or raw.startswith(("/", "\\", "~"))
        or re.match(r"^[A-Za-z]:", raw)
    ):
        return None
    lexical = (plugin_root / raw).expanduser().absolute()
    try:
        lexical.resolve(strict=False).relative_to(plugin_root.resolve(strict=True))
    except (OSError, RuntimeError, ValueError):
        return None
    return lexical

_PLUGIN_MANIFEST_FIELDS = {
    "name", "version", "description", "keywords", "skills", "hooks",
    "mcp_servers", "apps", "interface", "dependencies", "marketplace",
    "source", "commands", "prompts", "extensions",
    # Descriptive metadata in the bundled Codex manifests.
    "author", "license", "homepage", "repository",
}
