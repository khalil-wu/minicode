"""Unified MiniCode plugin manager used by all runtime consumers."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
import tempfile
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable, Mapping

import tomlkit
from filelock import FileLock, Timeout
from backend.async_cleanup import to_thread_cancel_safe
from backend.atomic_io import atomic_write_text, file_mutation_locks

from .identity import normalize_plugin_id, parse_plugin_id, plugin_id
from .layout import PLUGIN_MANIFEST_DIRECTORY, MARKETPLACE_MANIFEST_FILENAME, find_plugin_manifest_path, plugin_manifest_path
from .materializer import (
    MaterializationError,
    MaterializedSource,
    _git_head,
    git_remote_revision,
    is_safe_marketplace_name,
    materialize_source,
    parse_marketplace_source,
    recover_materialization_artifacts,
)

BUNDLED_MARKETPLACE_ROOT = Path(__file__).parent / "bundled"
PUBLIC_CATALOG_FILE = Path(__file__).parent / "api-public-catalog.json"
_INSTALLED_METADATA_FILENAME = ".minicode-installed-marketplace.json"


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _checkout_inputs_dict(
    *,
    configured_name: str,
    source_locator: str,
    ref_name: str | None,
    sparse_paths: Iterable[str],
    revision: str,
) -> dict[str, Any]:
    return {
        "configured_name": configured_name,
        "source_sha256": hashlib.sha256(source_locator.encode("utf-8")).hexdigest(),
        "ref_name": ref_name or None,
        "sparse_paths": [str(item) for item in sparse_paths],
        "revision": revision,
    }


def _read_installed_marketplace_metadata(root: Path) -> dict[str, Any] | None:
    meta_path = root / _INSTALLED_METADATA_FILENAME
    try:
        payload = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None
    return dict(payload) if isinstance(payload, Mapping) else None


def _write_installed_marketplace_metadata(root: Path, inputs: Mapping[str, Any]) -> None:
    atomic_write_text(
        root / _INSTALLED_METADATA_FILENAME,
        json.dumps(dict(inputs), ensure_ascii=False, indent=2) + "\n",
    )


def _has_symlinked_marketplace_manifest(root: Path) -> bool:
    for layout in _MARKETPLACE_MANIFEST_LAYOUTS:
        candidate = root.joinpath(*layout)
        if not candidate.exists() and not candidate.is_symlink():
            continue
        cursor = candidate
        while True:
            if cursor.is_symlink():
                return True
            if cursor == root or cursor.parent == cursor:
                break
            cursor = cursor.parent
    return False


def _config_entry_to_source_descriptor(config: Mapping[str, Any]) -> dict[str, Any]:
    source_type = str(config.get("source_type") or config.get("sourceType") or "").strip().lower()
    raw_source = str(config.get("source") or "").strip()
    ref = str(config.get("ref") or config.get("ref_name") or "").strip()
    sparse = [str(item) for item in (config.get("sparse_paths") or ()) if str(item).strip()]
    sha = str(config.get("sha") or "").strip()
    registry = str(config.get("registry") or "").strip()
    if source_type in {"local", "directory"}:
        return {"source": "directory", "path": str(Path(raw_source).expanduser())}
    if source_type == "git":
        desc: dict[str, Any] = {"source": "git", "url": raw_source}
        if ref:
            desc["ref"] = ref
        if sparse:
            desc["sparse_paths"] = sparse
        if sha:
            desc["sha"] = sha
        return desc
    if source_type == "npm":
        desc = {"source": "npm", "package": raw_source}
        if ref:
            desc["version"] = ref
        if registry:
            desc["registry"] = registry
        return desc
    if source_type in {"file", "url"}:
        key = "path" if source_type == "file" else "url"
        desc = {"source": source_type, key: raw_source}
        if ref:
            desc["ref"] = ref
        return desc
    return dict(config)


def _descriptor_to_toml_entry(
    descriptor: Mapping[str, Any],
    *,
    last_revision: str = "",
) -> dict[str, Any]:
    parsed = parse_marketplace_source(descriptor)
    entry: dict[str, Any] = {
        "source_type": "local" if parsed.kind == "directory" else parsed.kind,
        "source": parsed.locator,
        "last_updated": _utc_now_iso(),
    }
    if parsed.ref:
        entry["ref"] = parsed.ref
    if parsed.sparse_paths:
        entry["sparse_paths"] = list(parsed.sparse_paths)
    if parsed.registry:
        entry["registry"] = parsed.registry
    if last_revision:
        entry["last_revision"] = last_revision
    return entry


def _effective_marketplace_policy(policy: Any | None) -> Any:
    """Return one current policy snapshot; ``None`` never means unrestricted."""

    if policy is not None:
        return policy
    from backend.plugins.policy import _plugin_policy_from_stack

    return _plugin_policy_from_stack()


def _plugins_enabled(stack: Any) -> bool:
    from backend.feature_flags import load_feature_flags

    return load_feature_flags(stack.effective_config(), managed_requirements=stack.requirements.feature_requirements).enabled("plugins")


@dataclass(frozen=True)
class PluginSnapshot:
    payload: Mapping[str, Any]

    @property
    def plugins(self) -> tuple[Mapping[str, Any], ...]:
        values = self.payload.get("plugins", ())
        return tuple(item for item in values if isinstance(item, Mapping))

    @property
    def enabled_plugins(self) -> tuple[Mapping[str, Any], ...]:
        if self.payload.get("plugins_enabled") is False:
            return ()
        return tuple(item for item in self.plugins if bool(item.get("enabled")))

    @property
    def fingerprint(self) -> str:
        return str(self.payload.get("fingerprint") or "")

    def get(self, key: str, default: Any = None) -> Any:
        return self.payload.get(key, default)

    def to_dict(self) -> dict[str, Any]:
        return dict(self.payload)


class PluginManager:
    """Single runtime inventory and lifecycle entry point."""

    def __init__(
        self,
        *,
        plugin_roots: Iterable[Path] | None = None,
        config_stack: Any | None = None,
        workspace_root: Path | None = None,
    ) -> None:
        self.plugin_roots = tuple(Path(path) for path in plugin_roots) if plugin_roots is not None else None
        self.config_stack = config_stack
        self.workspace_root = workspace_root
        self._snapshot: PluginSnapshot | None = None

    def snapshot(self, *, force_refresh: bool = False) -> PluginSnapshot:
        if self._snapshot is None or force_refresh:
            # Import lazily: the compatibility service imports this manager's
            # identity/dependency primitives and must not form an import cycle.
            from backend.services.plugin_settings_service import get_plugin_snapshot

            payload = get_plugin_snapshot(
                self.plugin_roots,
                config_stack=self.config_stack,
            )
            self._snapshot = PluginSnapshot(payload)
        return self._snapshot

    def enabled(self) -> tuple[Mapping[str, Any], ...]:
        from backend.plugins.bundled_policy import is_plugin_excluded_for_surface

        return tuple(
            item
            for item in self.snapshot().enabled_plugins
            if not is_plugin_excluded_for_surface(
                str(item.get("name") or item.get("id") or ""),
                str(item.get("marketplace") or ""),
                surface="executor",
            )
        )

    def resolve(self, mention: str, *, require_enabled: bool = True) -> Mapping[str, Any] | None:
        if require_enabled and self.snapshot().get("plugins_enabled") is False:
            return None
        requested = parse_plugin_id(mention)
        requested_id = normalize_plugin_id(mention)
        candidates: list[Mapping[str, Any]] = []
        for item in self.snapshot().plugins:
            if require_enabled and not bool(item.get("enabled")):
                continue
            identity = plugin_id(
                str(item.get("id") or item.get("name") or ""),
                str(item.get("marketplace") or "local"),
            )
            if normalize_plugin_id(identity) == requested_id or (
                "@" not in str(mention)
                and str(item.get("name") or "").casefold() == requested.name.casefold()
            ):
                candidates.append(item)
        if len(candidates) != 1:
            return None
        return candidates[0]

    def enabled_roots(self) -> tuple[Path, ...]:
        roots: list[Path] = []
        seen: set[str] = set()
        for item in self.enabled():
            raw = str(item.get("path") or "").strip()
            if not raw:
                continue
            try:
                path = Path(raw).resolve()
            except OSError:
                path = Path(raw).absolute()
            key = os.path.normcase(str(path))
            if key not in seen and path.is_dir():
                seen.add(key)
                roots.append(path)
        return tuple(roots)

    def manifests(self) -> tuple[tuple[Mapping[str, Any], Path], ...]:
        result: list[tuple[Mapping[str, Any], Path]] = []
        for item in self.enabled():
            root = Path(str(item.get("path") or ""))
            for raw in item.get("manifest_paths", ()):
                path = Path(str(raw))
                try:
                    payload = json.loads(path.read_text(encoding="utf-8"))
                except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                    continue
                if isinstance(payload, Mapping):
                    result.append((payload, root))
        return tuple(result)

    def reconcile(self) -> dict[str, Any]:
        """Validate the materialized inventory without changing settings."""
        snapshot = self.snapshot(force_refresh=True)
        errors: list[dict[str, Any]] = []
        for item in snapshot.plugins:
            if item.get("load_errors"):
                errors.append({
                    "id": item.get("id", ""),
                    "errors": list(item.get("load_errors") or []),
                })
            path = Path(str(item.get("path") or ""))
            if not path.is_dir():
                errors.append({"id": item.get("id", ""), "errors": ["plugin path is missing"]})
        return {
            "ok": not errors,
            "plugins": len(snapshot.plugins),
            "enabled": len(snapshot.enabled_plugins),
            "errors": errors,
            "dependency_errors": list(snapshot.get("dependency_errors", ()) or ()),
        }

    async def install_local(
        self,
        source_path: str | Path,
        *,
        overwrite: bool = False,
        marketplace: str = "local",
        settings_file: Path | None = None,
        config_change_hook: Any | None = None,
    ) -> dict[str, Any]:
        from backend.config import SETTINGS_FILE
        from backend.hooks.runtime import run_config_change_hook
        from backend.plugins.policy import _plugin_policy_from_stack
        from backend.services.plugin_settings_service import import_plugin_from_path

        policy = await to_thread_cancel_safe(_plugin_policy_from_stack, self.config_stack)

        result = await import_plugin_from_path(
            source_path,
            overwrite=overwrite,
            marketplace=marketplace,
            settings_file=settings_file or SETTINGS_FILE,
            config_change_hook=config_change_hook or run_config_change_hook,
            _policy=policy,
        )
        self._snapshot = None
        return result

    async def install_marketplace_plugin(
        self,
        marketplace: str,
        plugin_name: str,
        *,
        overwrite: bool = False,
        settings_file: Path | None = None,
        config_change_hook: Any | None = None,
        refresh: bool = True,
    ) -> dict[str, Any]:
        """Install one plugin from a registered marketplace.

        Marketplace discovery/materialization is performed before the plugin
        import boundary.  This preserves MiniCode's declared-vs-materialized
        state model and ensures a remote source can never be treated as an
        enabled plugin merely because it appears in a catalog.
        """

        from backend.config import SETTINGS_FILE
        from backend.hooks.runtime import run_config_change_hook
        from backend.services.plugin_settings_service import import_plugin_from_path

        registry = MarketplaceRegistry(config_stack=self.config_stack, workspace_root=self.workspace_root, include_bundled=True)
        from backend.plugins.policy import _plugin_policy_from_stack
        if self.config_stack is not None and not _plugins_enabled(self.config_stack):
            from backend.plugins.policy import PluginSettingsError
            raise PluginSettingsError("Plugins feature is disabled", status_code=409)

        policy = await to_thread_cancel_safe(_plugin_policy_from_stack, self.config_stack)
        if refresh:
            await to_thread_cancel_safe(registry.refresh, marketplace, policy=policy)
        plugin, path = await to_thread_cancel_safe(
            registry.materialize_plugin,
            marketplace,
            plugin_name,
            policy=policy,
        )
        marketplace_record = await asyncio.to_thread(
            registry.get,
            marketplace,
            policy=policy,
        )
        if not isinstance(marketplace_record, Mapping):
            raise MaterializationError("marketplace disappeared during install")
        result = await import_plugin_from_path(
            path,
            overwrite=overwrite,
            marketplace=marketplace,
            settings_file=settings_file or SETTINGS_FILE,
            config_change_hook=config_change_hook or run_config_change_hook,
            _policy=policy,
            _trusted_marketplace=True,
            _expected_plugin_id=str(plugin["id"]),
            _marketplace_source_descriptor=(
                marketplace_record.get("source")
                if isinstance(marketplace_record.get("source"), Mapping)
                else None
            ),
        )
        imported = result.get("imported") if isinstance(result, Mapping) else None
        if isinstance(imported, Mapping):
            result = {
                **result,
                "imported": {
                    **dict(imported),
                    "marketplace_plugin": plugin,
                    "marketplace_source": registry.get(marketplace, policy=policy),
                },
            }
        self._snapshot = None
        try:
            from backend.plugins.bundled_policy import clear_dismissed_bundled_plugin
            clear_dismissed_bundled_plugin(str(plugin["id"]))
        except Exception:
            pass
        return result

    async def update_local(
        self,
        source_path: str | Path,
        *,
        marketplace: str = "local",
        settings_file: Path | None = None,
        config_change_hook: Any | None = None,
    ) -> dict[str, Any]:
        return await self.install_local(
            source_path,
            overwrite=True,
            marketplace=marketplace,
            settings_file=settings_file,
            config_change_hook=config_change_hook,
        )

    async def uninstall(
        self,
        identity: str,
        *,
        settings_file: Path | None = None,
        config_change_hook: Any | None = None,
    ) -> dict[str, Any]:
        from backend.config import SETTINGS_FILE
        from backend.hooks.runtime import run_config_change_hook
        from backend.services.plugin_settings_service import remove_plugin

        result = await remove_plugin(
            identity,
            settings_file=settings_file or SETTINGS_FILE,
            config_change_hook=config_change_hook or run_config_change_hook,
        )
        try:
            from backend.plugins.bundled_policy import record_dismissed_bundled_plugin
            record_dismissed_bundled_plugin(identity)
        except Exception:
            pass
        self._snapshot = None
        return result


def _registry_path() -> Path:
    explicit = os.environ.get("MINICODE_PLUGIN_REGISTRY", "").strip()
    if explicit:
        return Path(explicit).expanduser()
    from backend.config import STATE_ROOT
    return STATE_ROOT / "extensions" / "plugins" / "marketplaces.json"


def _source_fingerprint(source: Mapping[str, Any]) -> str:
    return json.dumps(dict(source), ensure_ascii=True, sort_keys=True, separators=(",", ":"))


def _read_marketplace_manifest(root: Path) -> tuple[Path, Mapping[str, Any]]:
    candidates = tuple(root.joinpath(*layout) for layout in _MARKETPLACE_MANIFEST_LAYOUTS)
    manifest_path = next((path for path in candidates if path.is_file()), None)
    if manifest_path is None:
        raise MaterializationError(f"marketplace manifest not found under {root}")
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise MaterializationError(f"invalid marketplace manifest: {manifest_path}") from exc
    if not isinstance(payload, Mapping):
        raise MaterializationError("marketplace manifest must be an object")
    declared_name = str(payload.get("name") or "").strip()
    if not declared_name or not is_safe_marketplace_name(declared_name):
        raise MaterializationError("marketplace manifest must declare a safe name")
    if not isinstance(payload.get("plugins"), list):
        raise MaterializationError("marketplace manifest plugins must be an array")
    interface = payload.get("interface")
    if interface is not None and (not isinstance(interface, Mapping)
        or ("displayName" in interface and not isinstance(interface["displayName"], str))):
        raise MaterializationError("marketplace interface.displayName must be a string")
    return manifest_path, payload


def _read_marketplace_plugins(root: Path, marketplace: str) -> list[dict[str, Any]]:
    """Read a marketplace manifest without executing plugins."""
    manifest_path, payload = _read_marketplace_manifest(root)
    declared_name = str(payload["name"]).strip()
    if declared_name.casefold() != str(marketplace or "").strip().casefold():
        raise MaterializationError(
            f"marketplace manifest name '{declared_name}' does not match registered marketplace '{marketplace}'"
        )
    raw_plugins = payload.get("plugins")
    # Local plugin paths are owned by the marketplace root rather than the
    # manifest metadata directory. Keep that root explicit through install.
    marketplace_root = _marketplace_root_for_manifest(manifest_path, root)

    result: list[dict[str, Any]] = []
    seen: set[str] = set()
    for raw in raw_plugins:
        if not isinstance(raw, Mapping):
            continue
        plugin_name = str(raw.get("name") or raw.get("id") or "").strip()
        if not plugin_name or not is_safe_marketplace_name(plugin_name):
            continue
        key = plugin_name.casefold()
        if key in seen:
            continue
        seen.add(key)
        item = dict(raw)
        item["name"] = plugin_name
        item["id"] = plugin_id(plugin_name, marketplace)

        # MiniCode deserializes policy enums as part of the root manifest.  An
        # unknown policy is therefore a root validation failure, not a plugin
        # that can coexist in a ready snapshot.
        item["policy"] = _normalize_marketplace_plugin_policy(raw.get("policy"))

        source = item.get("source")
        if isinstance(source, str):
            source = {"source": "directory", "path": source}
        if isinstance(source, Mapping):
            try:
                _validate_marketplace_plugin_source_path(source, marketplace_root, manifest_path)
                parsed_source = parse_marketplace_source(source, base_dir=marketplace_root)
                item["source"] = {**dict(source), **parsed_source.to_dict()}
            except MaterializationError as exc:
                item["load_error"] = str(exc)
        if "path" in item and isinstance(item["path"], str):
            try:
                path = _resolve_local_plugin_path(
                    item["path"], marketplace_root, manifest_path
                )
                item["path"] = str(path)
                item["resolved_path"] = str(path)
            except MaterializationError as exc:
                item["load_error"] = str(exc)
        # A local source object is the canonical catalog representation.  A
        # top-level path is retained only for old MiniCode catalogs; normalize it
        # into the same resolved field so the installer cannot reinterpret it.
        source_payload = item.get("source")
        if isinstance(source_payload, Mapping) and str(source_payload.get("source") or "").casefold() in {"local", "directory"}:
            raw_local_path = str(source_payload.get("path") or "")
            if raw_local_path:
                try:
                    resolved = _resolve_local_plugin_path(raw_local_path, marketplace_root, manifest_path)
                    item["resolved_path"] = str(resolved)
                    item["path"] = str(resolved)
                except MaterializationError as exc:
                    item["load_error"] = str(exc)
        if item.get("resolved_path") and not item.get("load_error"):
            from backend.plugins.manifest import (
                _load_plugin_manifest,
                _manifest_app_connector_ids,
                _manifest_mcp_server_names,
                _merge_manifest_metadata,
                plugin_skill_sources,
            )
            from backend.skills.loader import SkillLoader

            plugin_root = Path(item["resolved_path"])
            manifest_path = find_plugin_manifest_path(plugin_root)
            if manifest_path is not None:
                loaded = _load_plugin_manifest(manifest_path)
                if loaded is not None:
                    manifest = loaded.payload
                    metadata: dict[str, Any] = {}
                    _merge_manifest_metadata(metadata, manifest_path)
                    interface = {**dict(manifest.get("interface") or {}), **dict(raw.get("interface") or {})}
                    if raw.get("category"):
                        interface["category"] = raw["category"]
                    item.update({key: value for key, value in metadata.items() if key not in {"manifest_format", "skill_discovery_mode"}})
                    item["interface"] = interface
                    item["mcp_server_names"] = _manifest_mcp_server_names(manifest_path, plugin_id=item["id"])
                    item["app_connector_ids"] = _manifest_app_connector_ids(manifest_path, loaded=loaded)
                    skill_roots, direct_children = plugin_skill_sources(plugin_root, [manifest_path])
                    loader = SkillLoader()
                    skills = [loader._parse_frontmatter(path, "plugin") for skill_root in skill_roots if skill_root.is_dir()
                              for path in loader.skill_files_for_root(skill_root, direct_children=direct_children)]
                    item["skill_summaries"] = [{"name": skill.name, "displayName": skill.display_name,
                        "description": skill.short_description or skill.description}
                        for skill in skills if skill is not None and (not skill.products or "codex" in skill.products)]
                    for field, target in (("skills", "skills"), ("mcp_servers", "mcpServers"), ("apps", "apps"), ("hooks", "hooks")):
                        if field in manifest:
                            item[target] = manifest[field]
                else:
                    item["load_error"] = f"Plugin manifest is invalid: {manifest_path}"
            else:
                item["load_error"] = f"Plugin manifest not found: {manifest_path}"
        try:
            _assert_marketplace_plugin_installable(item, product=_current_product())
        except MaterializationError as exc:
            item["installation"] = {"available": False, "reason": str(exc)}
        result.append(item)
    return result


_MARKETPLACE_MANIFEST_LAYOUTS: tuple[tuple[str, ...], ...] = (
    (".agents", "plugins", "marketplace.json"),
    (".agents", "plugins", "api_marketplace.json"),
    (".claude-plugin", "marketplace.json"),
    (".cursor-plugin", "marketplace.json"),
    (PLUGIN_MANIFEST_DIRECTORY, MARKETPLACE_MANIFEST_FILENAME),
)


def _marketplace_root_for_manifest(manifest_path: Path, materialized_root: Path) -> Path:
    """Return the repository root represented by a marketplace manifest."""

    path = manifest_path.resolve()
    for layout in _MARKETPLACE_MANIFEST_LAYOUTS:
        if tuple(path.parts[-len(layout):]) == layout:
            root = path
            for _ in layout:
                root = root.parent
            return root.resolve()
    return materialized_root.resolve()


def _resolve_local_plugin_path(raw_path: str, marketplace_root: Path, manifest_path: Path) -> Path:
    value = str(raw_path or "").strip()
    if not value:
        raise MaterializationError("local plugin source path must not be empty")
    candidate_raw = Path(value).expanduser()
    if candidate_raw.is_absolute():
        candidate = candidate_raw.resolve()
    else:
        if any(part == ".." for part in candidate_raw.parts):
            raise MaterializationError("local plugin source path must stay within the marketplace root")
        if value not in {".", "./"} and not value.startswith("./"):
            raise MaterializationError("local plugin source path must start with './'")
        candidate = (marketplace_root / value.removeprefix("./")).resolve()
    try:
        candidate.relative_to(marketplace_root.resolve())
    except ValueError as exc:
        raise MaterializationError("local plugin source path must stay within the marketplace root") from exc
    return candidate


def _validate_marketplace_plugin_source_path(
    source: Mapping[str, Any], marketplace_root: Path, manifest_path: Path
) -> None:
    kind = str(source.get("source") or source.get("source_type") or "").strip().casefold()
    if kind in {"local", "directory", "file"}:
        raw_path = str(source.get("path") or "")
        if kind == "file":
            raise MaterializationError("local marketplace plugin source must be a directory")
        _resolve_local_plugin_path(raw_path, marketplace_root, manifest_path)
    elif kind == "git-subdir":
        subpath = str(source.get("path") or "").strip().removeprefix("./")
        if not subpath or any(part in {"..", ""} for part in Path(subpath).parts):
            raise MaterializationError("git plugin source path must stay within the repository root")


def _normalize_marketplace_plugin_policy(raw_policy: Any) -> dict[str, Any]:
    """Normalize MiniCode marketplace policy fields and fail closed."""

    policy = raw_policy if isinstance(raw_policy, Mapping) else {}
    installation = str(policy.get("installation") or "AVAILABLE").strip().upper()
    authentication = str(policy.get("authentication") or "ON_INSTALL").strip().upper()
    if installation not in {"NOT_AVAILABLE", "AVAILABLE", "INSTALLED_BY_DEFAULT"}:
        raise MaterializationError(f"unsupported marketplace installation policy: {installation}")
    if authentication not in {"ON_INSTALL", "ON_USE"}:
        raise MaterializationError(f"unsupported marketplace authentication policy: {authentication}")
    products_raw = policy.get("products")
    products: list[str] | None
    if products_raw is None:
        products = None
    elif isinstance(products_raw, list):
        products = []
        for value in products_raw:
            product = str(value or "").strip().upper()
            if product not in {"MINICODE", "CODEX", "CHATGPT", "ATLAS"}:
                raise MaterializationError(f"unsupported marketplace product: {product or '<empty>'}")
            if product not in products:
                products.append(product)
    else:
        raise MaterializationError("marketplace policy products must be an array")
    return {
        "installation": installation,
        "authentication": authentication,
        "products": products,
    }


def _marketplace_root_for_catalog(root: Path) -> Path:
    """Resolve the repository root for a materialized catalog directory."""

    for layout in _MARKETPLACE_MANIFEST_LAYOUTS:
        manifest = root.joinpath(*layout)
        if manifest.is_file():
            return _marketplace_root_for_manifest(manifest, root)
    return root.resolve()


def _current_product() -> str:
    """Return MiniCode's plugin host product identity."""

    return "MINICODE"


def _accepted_products(product: str) -> frozenset[str]:
    normalized = product.strip().upper()
    if normalized == "MINICODE":
        return frozenset({"MINICODE", "CODEX"})
    if not normalized:
        return frozenset()
    return frozenset({normalized})


def _assert_marketplace_plugin_installable(plugin: Mapping[str, Any], *, product: str) -> None:
    policy = plugin.get("policy") if isinstance(plugin.get("policy"), Mapping) else {}
    # Catalogs persisted before policy normalization are still handled through
    # the same fail-closed parser.
    normalized = _normalize_marketplace_plugin_policy(policy)
    if normalized["installation"] == "NOT_AVAILABLE":
        raise MaterializationError(
            f"plugin '{plugin.get('name') or plugin.get('id') or ''}' is not available for install"
        )
    products = normalized["products"]
    accepted = _accepted_products(product)
    if products is not None and (not products or not (set(products) & accepted)):
        raise MaterializationError(
            f"plugin '{plugin.get('name') or plugin.get('id') or ''}' is not available for product {product.upper()}"
        )
    if plugin.get("runtime_blocker"):
        raise MaterializationError(str(plugin["runtime_blocker"]))


def _is_verified_external_materialization(
    candidate: Path,
    *,
    cache_root: Path,
    declared_source: Any,
) -> bool:
    """Allow only our own provenance-bearing remote materializations."""

    try:
        candidate_resolved = candidate.resolve()
        cache_resolved = cache_root.resolve()
        candidate_resolved.relative_to(cache_resolved)
    except (OSError, ValueError):
        return False
    if not candidate_resolved.is_dir() or not isinstance(declared_source, Mapping):
        return False
    provenance_path = candidate_resolved / ".marketplace-source.json"
    try:
        payload = json.loads(provenance_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return False
    recorded = payload.get("source") if isinstance(payload, Mapping) else None
    if not isinstance(recorded, Mapping):
        return False
    try:
        declared = parse_marketplace_source(declared_source).to_dict()
        recorded_normalized = parse_marketplace_source(recorded).to_dict()
    except MaterializationError:
        return False
    return _source_fingerprint(declared) == _source_fingerprint(recorded_normalized)


def _is_relative_to(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (OSError, ValueError):
        return False


class MarketplaceRegistry:
    """Small durable marketplace registry modeled after MiniCode's store.

    Registry operations are metadata-only unless a caller explicitly asks to
    materialize a local directory/zip.  Remote URLs are recorded with source
    provenance and never executed implicitly during discovery.
    """

    def __init__(self, path: Path | None = None, *, config_stack: Any | None = None,
                 workspace_root: Path | None = None, include_bundled: bool = False,
                 user_config_path: Path | None = None) -> None:
        self.path = Path(path or _registry_path()).expanduser()
        self.config_stack = config_stack
        self.workspace_root = workspace_root
        self.include_bundled = include_bundled
        self._explicit_user_config_path = Path(user_config_path).expanduser() if user_config_path is not None else None
        self._removed_user_config_names: set[str] = set()
        self._read_error: str = ""
        # MiniCode serializes marketplace sync across processes.  Registry
        # instances are short-lived here, so the lock must be path-based.
        lock_path = (self.path.parent / ".marketplaces.sync.lock").absolute()
        self._mutation_lock = FileLock(str(lock_path), timeout=60)

    def _is_default_registry_path(self) -> bool:
        try:
            return self.path.resolve() == _registry_path().resolve()
        except OSError:
            return False

    def _user_config_toml_path(self) -> Path:
        if self._explicit_user_config_path is not None:
            return self._explicit_user_config_path
        if self._is_default_registry_path():
            from backend.config import STATE_ROOT
            return Path(STATE_ROOT).expanduser() / "config.toml"
        return self.path.parent / "config.toml"

    def _cache_root(self) -> Path:
        if self._is_default_registry_path():
            from backend.config import STATE_ROOT
            return Path(STATE_ROOT).expanduser() / "cache"
        return self.path.parent / ".cache"

    def _configured_install_root(self, name: str) -> Path:
        if self._is_default_registry_path():
            from backend.config import STATE_ROOT
            root = Path(STATE_ROOT).expanduser() / ".tmp" / "marketplaces" / name
            root.parent.mkdir(parents=True, exist_ok=True)
            return root
        return self._materialized_root(name)

    def _read_user_config_marketplaces(self) -> dict[str, dict[str, Any]]:
        toml_path = self._user_config_toml_path()
        if not toml_path.is_file():
            return {}
        try:
            doc = tomlkit.parse(toml_path.read_text(encoding="utf-8"))
        except Exception:
            return {}
        raw_table = doc.get("marketplaces")
        if not isinstance(raw_table, Mapping):
            return {}
        out: dict[str, dict[str, Any]] = {}
        for key, value in raw_table.items():
            if isinstance(key, str) and key.strip() and isinstance(value, Mapping):
                out[key.strip()] = {k: v.unwrap() if hasattr(v, "unwrap") else v for k, v in value.items()}
        return out

    def _record_user_marketplace_toml(
        self,
        name: str,
        descriptor: Mapping[str, Any],
        *,
        last_revision: str = "",
    ) -> None:
        toml_path = self._user_config_toml_path()
        toml_path.parent.mkdir(parents=True, exist_ok=True)
        entry = _descriptor_to_toml_entry(descriptor, last_revision=last_revision)
        with file_mutation_locks([toml_path]):
            doc = tomlkit.parse(toml_path.read_text(encoding="utf-8")) if toml_path.is_file() else tomlkit.document()
            table = doc.get("marketplaces")
            if not isinstance(table, Mapping):
                table = tomlkit.table()
                doc["marketplaces"] = table
            # Replace any case-equivalent key to keep canonical spelling.
            existing_key = next((k for k in list(table.keys()) if str(k).casefold() == name.casefold()), None)
            if existing_key is not None and existing_key != name:
                del table[existing_key]
            sub = tomlkit.table()
            for field_name, field_value in entry.items():
                sub[field_name] = tomlkit.item(field_value)
            table[name] = sub
            atomic_write_text(toml_path, tomlkit.dumps(doc))
        self._removed_user_config_names.discard(name.casefold())

    def _remove_user_marketplace_toml(self, name: str) -> tuple[str, str | None]:
        """Remove `[marketplaces.<name>]` from user config.toml (exact case check)."""
        toml_path = self._user_config_toml_path()
        if not toml_path.is_file():
            return "not_found", None
        with file_mutation_locks([toml_path]):
            if not toml_path.is_file():
                return "not_found", None
            doc = tomlkit.parse(toml_path.read_text(encoding="utf-8"))
            table = doc.get("marketplaces")
            if not isinstance(table, Mapping):
                return "not_found", None
            exact = name if name in table else None
            if exact is None:
                ci_match = next((str(k) for k in table.keys() if str(k).casefold() == name.casefold()), None)
                if ci_match is not None:
                    return "name_case_mismatch", ci_match
                return "not_found", None
            del table[exact]
            if not table:
                del doc["marketplaces"]
            atomic_write_text(toml_path, tomlkit.dumps(doc))
            self._removed_user_config_names.add(exact.casefold())
            return "removed", exact

    def _blocking_config_layer(self, name: str) -> str | None:
        """Return source description if any enabled non-user-toml config layer defines *name*."""
        if self.config_stack is None:
            return None
        key_cf = str(name or "").strip().casefold()
        if not key_cf:
            return None
        try:
            layers = self.config_stack.get_layers(include_disabled=False)
        except TypeError:
            layers = [
                layer
                for layer in self.config_stack.get_layers()
                if not getattr(layer, "disabled", False)
            ]
        for layer in reversed(layers):
            source = getattr(layer, "source", None)
            kind = getattr(source, "kind", "")
            profile = getattr(source, "profile", None)
            raw_markets = layer.config.get("marketplaces") if isinstance(layer.config, Mapping) else None
            if not isinstance(raw_markets, Mapping):
                continue
            matched = any(str(k).strip().casefold() == key_cf for k in raw_markets.keys())
            if not matched:
                continue
            if kind == "user" and not profile:
                # The user layer merges user `config.toml` + `settings.json`.
                # Only block if `settings.json` itself explicitly pins this marketplace.
                settings_file = getattr(source, "file", "")
                if settings_file and Path(settings_file).suffix.lower() == ".json":
                    try:
                        raw_json = json.loads(Path(settings_file).read_text(encoding="utf-8"))
                    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                        raw_json = {}
                    json_markets = raw_json.get("marketplaces") if isinstance(raw_json, Mapping) else None
                    if isinstance(json_markets, Mapping) and any(
                        str(k).strip().casefold() == key_cf for k in json_markets.keys()
                    ):
                        return f"user settings ({settings_file})"
                continue
            desc_fn = getattr(source, "describe", None)
            return str(desc_fn()) if callable(desc_fn) else str(kind or "configuration layer")
        return None

    def _all_configured_marketplaces(self) -> dict[str, dict[str, Any]]:
        merged: dict[str, dict[str, Any]] = {}
        user_toml_markets = self._read_user_config_marketplaces()
        for name, cfg in user_toml_markets.items():
            merged[name] = dict(cfg)
        if self.config_stack is not None:
            stack_markets = self.config_stack.effective_config().get("marketplaces")
            if isinstance(stack_markets, Mapping):
                for name, cfg in stack_markets.items():
                    if not isinstance(name, str) or not name.strip() or not isinstance(cfg, Mapping):
                        continue
                    clean = name.strip()
                    # Skip entries removed from user config.toml during this registry
                    # instance's lifetime unless another layer still configures them.
                    if (
                        clean.casefold() in self._removed_user_config_names
                        and not any(k.casefold() == clean.casefold() for k in user_toml_markets)
                        and self._blocking_config_layer(clean) is None
                    ):
                        continue
                    merged[clean] = dict(cfg)
        return merged

    def _find_configured_marketplace(self, name: str) -> tuple[str, dict[str, Any]] | None:
        key_cf = str(name or "").strip().casefold()
        for cfg_name, cfg in self._all_configured_marketplaces().items():
            if cfg_name.casefold() == key_cf:
                return cfg_name, cfg
        return None

    def _is_managed_cache_path(self, candidate: Path) -> bool:
        resolved = candidate.expanduser().absolute()
        managed_roots = [(self.path.parent / ".marketplaces").expanduser().absolute()]
        if self._is_default_registry_path():
            from backend.config import STATE_ROOT
            managed_roots.append((Path(STATE_ROOT).expanduser() / ".tmp" / "marketplaces").absolute())
        for root in managed_roots:
            try:
                rel = resolved.relative_to(root)
            except ValueError:
                continue
            if rel.parts and rel != Path("."):
                return True
        return False

    def _delete_managed_materialized_roots(
        self,
        name: str,
        *,
        target_record: Mapping[str, Any] | None,
        remaining_records: Iterable[Mapping[str, Any]],
    ) -> list[str]:
        """Recursively delete MiniCode-owned cache roots for *name* if unreferenced."""
        referenced: set[Path] = set()
        for item in remaining_records:
            raw_mp = str(item.get("materialized_path") or "").strip()
            if raw_mp:
                referenced.add(Path(raw_mp).expanduser().absolute())
        for cfg_name, cfg in self._all_configured_marketplaces().items():
            if cfg_name.casefold() == name.casefold():
                continue
            st = str(cfg.get("source_type") or "").strip().lower()
            if st != "local":
                referenced.add(self._configured_install_root(cfg_name).expanduser().absolute())

        candidates: list[Path] = []
        if isinstance(target_record, Mapping):
            raw_target_mp = str(target_record.get("materialized_path") or "").strip()
            if raw_target_mp:
                candidates.append(Path(raw_target_mp).expanduser().absolute())
        try:
            candidates.append(self._materialized_root(name).expanduser().absolute())
        except MaterializationError:
            pass
        try:
            candidates.append(self._configured_install_root(name).expanduser().absolute())
        except MaterializationError:
            pass

        removed_paths: list[str] = []
        seen: set[Path] = set()
        for candidate in candidates:
            if candidate in seen or candidate in referenced:
                continue
            seen.add(candidate)
            if not self._is_managed_cache_path(candidate):
                continue
            if not candidate.exists() and not candidate.is_symlink():
                continue
            mat_lock = FileLock(str(candidate.parent / f".{candidate.name}.materialization.lock"), timeout=0)
            try:
                mat_lock.acquire()
            except Timeout:
                # An active refresh/materialization currently owns this destination;
                # never delete the directory out from under an in-flight transaction.
                continue
            try:
                if not candidate.exists() and not candidate.is_symlink():
                    continue
                if candidate.is_symlink() or candidate.is_file():
                    candidate.unlink(missing_ok=True)
                else:
                    shutil.rmtree(candidate)
                removed_paths.append(str(candidate))
            finally:
                mat_lock.release()
        return removed_paths

    @contextmanager
    def _registry_scope(self):
        try:
            self._mutation_lock.acquire()
        except Timeout as exc:
            raise MaterializationError("Timed out waiting for the marketplace registry") from exc
        try:
            yield
        finally:
            self._mutation_lock.release()

    @contextmanager
    def _materialization_scope(self, destination: Path):
        destination.parent.mkdir(parents=True, exist_ok=True)
        lock = FileLock(str(destination.parent / f".{destination.name}.materialization.lock"), timeout=60)
        try:
            lock.acquire()
        except Timeout as exc:
            raise MaterializationError(f"Timed out waiting for marketplace materialization: {destination.name}") from exc
        try:
            yield
        finally:
            lock.release()

    def list(self, *, policy: Any | None = None, surface: str = "executor") -> list[dict[str, Any]]:
        effective_policy = _effective_marketplace_policy(policy)
        effective_policy.assert_policy_valid()
        if self.include_bundled and self.config_stack is not None and not _plugins_enabled(self.config_stack):
            return []
        from backend.plugins.bundled_policy import filter_plugins_for_surface
        from backend.plugins.policy import PluginSettingsError

        effective_surface = "ui" if surface == "ui" else "executor"
        payload = self._catalog_records()
        result: list[dict[str, Any]] = []
        names: set[str] = set()
        for item in payload:
            source = item.get("source") if isinstance(item.get("source"), Mapping) else {}
            try:
                effective_policy.assert_source_allowed(source)
            except PluginSettingsError:
                # MiniCode's list projection hides ordinary marketplaces that are
                # blocked by the current managed policy.  Policy compilation
                # errors were checked above and therefore cannot be swallowed.
                continue
            name = item["name"].casefold()
            if name in names:
                continue
            names.add(name)
            entry = dict(item)
            raw_plugins = entry.get("plugins")
            if isinstance(raw_plugins, list):
                entry["plugins"] = filter_plugins_for_surface(
                    raw_plugins,
                    surface=effective_surface,
                    default_marketplace=str(entry.get("name") or ""),
                )
            result.append(entry)
        return result

    def _catalog_records(self) -> list[dict[str, Any]]:
        records = self._raw_records()
        if self._read_error:
            raise MaterializationError(f"Marketplace registry is corrupt: {self._read_error}")
        user_toml_markets = self._read_user_config_marketplaces()
        configured_markets = self._all_configured_marketplaces()
        if not self.include_bundled:
            seen_names = {str(item.get("name") or "").casefold() for item in records}
            extra_configured: list[dict[str, Any]] = []
            for cfg_name, cfg in configured_markets.items():
                if cfg_name.casefold() in seen_names:
                    continue
                descriptor = _config_entry_to_source_descriptor(cfg)
                source_type = str(cfg.get("source_type") or "").strip().lower()
                root = (
                    Path(str(cfg.get("source") or "")).expanduser()
                    if source_type in {"local", "directory"}
                    else self._configured_install_root(cfg_name)
                )
                in_user_toml = any(k.casefold() == cfg_name.casefold() for k in user_toml_markets)
                can_manage = in_user_toml and self._blocking_config_layer(cfg_name) is None
                entry: dict[str, Any] = {
                    "name": cfg_name,
                    "interface": {},
                    "source": descriptor,
                    "materialized_path": str(root.resolve()) if root.exists() else str(root),
                    "plugins": [],
                    "status": "registered",
                    "error": "",
                    "directory": "personal",
                    "isBuiltIn": False,
                    "isConfigured": True,
                    "canManage": can_manage,
                }
                if root.is_dir():
                    try:
                        _, payload = _read_marketplace_manifest(root)
                        entry["interface"] = dict(payload.get("interface") or {})
                        entry["plugins"] = _read_marketplace_plugins(root, cfg_name)
                        entry["status"] = "ready"
                    except ValueError as exc:
                        entry["status"] = "error"
                        entry["error"] = str(exc)
                extra_configured.append(entry)
                seen_names.add(cfg_name.casefold())
            return [*records, *extra_configured]

        discovered: list[dict[str, Any]] = []
        public = json.loads(PUBLIC_CATALOG_FILE.read_text(encoding="utf8"))
        public["materialized_path"] = str(PUBLIC_CATALOG_FILE.parent)
        public["isConfigured"] = False
        public["canManage"] = False
        for plugin in public["plugins"]:
            try:
                _assert_marketplace_plugin_installable(plugin, product=_current_product())
            except MaterializationError as exc:
                plugin["installation"] = {"available": False, "reason": str(exc)}
        discovered.append(public)
        roots: list[tuple[Path, dict[str, Any], bool, bool, str | None, bool]] = []
        bundled = BUNDLED_MARKETPLACE_ROOT
        roots.append((bundled, {"source": "directory", "path": str(bundled.resolve())}, True, False, None, False))
        home = Path.home()
        roots.append((home, {"source": "directory", "path": str(home)}, False, False, None, False))
        if self.workspace_root is not None:
            workspace = self.workspace_root.resolve()
            repo = next((path for path in (workspace, *workspace.parents) if (path / ".git").exists()), workspace)
            roots.append((workspace, {"source": "directory", "path": str(workspace)}, False, False, None, False))
            if repo != workspace:
                roots.append((repo, {"source": "directory", "path": str(repo)}, False, False, None, False))
        for cfg_name, config in configured_markets.items():
            source_type, source = config.get("source_type"), config.get("source")
            descriptor = _config_entry_to_source_descriptor(config)
            in_user_toml = any(k.casefold() == cfg_name.casefold() for k in user_toml_markets)
            can_manage = in_user_toml and self._blocking_config_layer(cfg_name) is None
            if source_type in {"local", "directory"}:
                root = Path(str(source or "")).expanduser()
            else:
                # Prefer legacy materialized_path if already registered under same name,
                # else canonical configured install root.
                legacy = next((r for r in records if str(r.get("name") or "").casefold() == cfg_name.casefold()), None)
                legacy_mp = str(legacy.get("materialized_path") or "").strip() if isinstance(legacy, Mapping) else ""
                root = Path(legacy_mp) if legacy_mp and Path(legacy_mp).is_dir() else self._configured_install_root(cfg_name)
            roots.append((root, descriptor, False, True, cfg_name, can_manage))
        seen_paths: set[Path] = set()
        for root, source, built_in, configured, configured_name, can_manage in roots:
            manifest = next((root.joinpath(*layout) for layout in _MARKETPLACE_MANIFEST_LAYOUTS if root.joinpath(*layout).is_file()), None)
            if manifest is None or manifest.resolve() in seen_paths:
                continue
            seen_paths.add(manifest.resolve())
            try:
                _, payload = _read_marketplace_manifest(root)
                name = str(payload["name"]).strip()
                discovered.append({"name": name, "interface": dict(payload.get("interface") or {}),
                    "source": source, "materialized_path": str(root.resolve()), "plugins": _read_marketplace_plugins(root, name),
                    "status": "ready", "error": "", "directory": "public" if built_in else "personal",
                    "isBuiltIn": built_in, "isConfigured": configured, "canManage": can_manage})
            except ValueError as exc:
                discovered.append({"name": configured_name or root.name, "source": source, "materialized_path": str(root.resolve()),
                    "plugins": [], "status": "error", "error": str(exc), "directory": "public" if built_in else "personal",
                    "isBuiltIn": built_in, "isConfigured": configured, "canManage": can_manage})

        # Registered materializations can outlive the process that created them;
        # read their active manifests instead of presenting the old snapshot.
        for record in records:
            if record.get("status") == "ready":
                root = Path(record["materialized_path"])
                try:
                    record["plugins"] = _read_marketplace_plugins(root, record["name"])
                except ValueError as exc:
                    record.update(status="error", error=str(exc), plugins=[])
        return [*discovered, *records]

    def _raw_records(self) -> list[dict[str, Any]]:
        payload = self._read()
        return [dict(item) for item in payload if isinstance(item, Mapping)]

    def _get_raw(self, name: str) -> dict[str, Any] | None:
        key = str(name or "").strip().casefold()
        return next((item for item in self._raw_records() if str(item.get("name") or "").casefold() == key), None)

    def get(self, name: str, *, policy: Any | None = None) -> dict[str, Any] | None:
        key = str(name or "").strip().casefold()
        return next(
            (
                item
                for item in self.list(policy=policy)
                if str(item.get("name") or "").casefold() == key
            ),
            None,
        )

    def add(self, name: str, source: Mapping[str, Any], *, policy: Any | None = None) -> dict[str, Any]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._registry_scope():
            return self._add_locked(name, source, policy=policy)

    def add_source(
        self, source: str, *, ref_name: str | None = None,
        sparse_paths: Iterable[str] = (), policy: Any | None = None,
    ) -> tuple[dict[str, Any], bool]:
        """Add a desktop marketplace using its manifest's declared identity."""
        parsed = parse_marketplace_source(source.strip())
        ref = (ref_name or parsed.ref or "").strip()
        paths = tuple(sparse_paths)
        if parsed.kind not in {"directory", "git"}:
            raise ValueError("expected a GitHub repo, Git URL, or local marketplace folder")
        if parsed.kind == "directory" and (ref or paths):
            raise ValueError("Git ref and sparse paths are only supported for git marketplace sources")
        parsed = replace(parsed, ref=ref, sparse_paths=paths)
        descriptor = parsed.to_dict()
        effective_policy = _effective_marketplace_policy(policy)
        effective_policy.assert_policy_valid()
        effective_policy.assert_source_allowed(descriptor)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        descriptor_key = _source_fingerprint(descriptor)
        cache_id = hashlib.sha256(descriptor_key.encode()).hexdigest()[:24]
        destination = self.path.parent / ".marketplaces" / f"source-{cache_id}"
        with self._materialization_scope(destination):
            with self._registry_scope():
                records = self._raw_records()
                if self._read_error:
                    raise ValueError(f"Marketplace registry is corrupt: {self._read_error}")
                previous = next((record for record in records
                    if _source_fingerprint(parse_marketplace_source(record["source"]).to_dict()) == descriptor_key), None)
                if previous is not None and previous.get("status") == "ready" and Path(previous["materialized_path"]).is_dir():
                    return previous, True
                expected_previous = _source_fingerprint(previous) if previous is not None else None
            identity: dict[str, Any] = {}
            result: dict[str, Any] = {}

            def validate(root: Path) -> None:
                _, manifest = _read_marketplace_manifest(root)
                name = str(manifest["name"]).strip()
                _read_marketplace_plugins(root, name)
                identity["name"] = name
                identity["interface"] = dict(manifest.get("interface") or {})

            def current_records() -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
                current_records = self._raw_records()
                if self._read_error:
                    raise ValueError(f"Marketplace registry is corrupt: {self._read_error}")
                current = next((item for item in current_records
                    if _source_fingerprint(parse_marketplace_source(item["source"]).to_dict()) == descriptor_key), None)
                if expected_previous is not None and (current is None or _source_fingerprint(current) != expected_previous):
                    raise MaterializationError("Marketplace source changed while materialization was in flight")
                name = identity.get("name")
                if name and any(item is not current and item["name"].casefold() == name.casefold() for item in current_records):
                    raise MaterializationError(f"Marketplace '{name}' is already registered with a different source")
                if previous is None and current is not None and name and current["name"].casefold() != name.casefold():
                    raise MaterializationError("Marketplace source was registered under another name while materialization was in flight")
                return current_records, current

            @contextmanager
            def activation_scope():
                with self._registry_scope():
                    current_records()
                    yield

            def commit(materialized: MaterializedSource) -> None:
                records, current = current_records()
                name = identity["name"]
                if parsed.kind == "git" and materialized.resolved_sha:
                    _write_installed_marketplace_metadata(
                        materialized.path,
                        _checkout_inputs_dict(
                            configured_name=name,
                            source_locator=parsed.locator,
                            ref_name=parsed.ref or None,
                            sparse_paths=parsed.sparse_paths,
                            revision=materialized.resolved_sha,
                        ),
                    )
                self._record_user_marketplace_toml(
                    name,
                    descriptor,
                    last_revision=materialized.resolved_sha,
                )
                record = {
                    "name": name, "interface": identity["interface"], "source": descriptor, "declared_source": descriptor,
                    "materialized_path": str(materialized.path),
                    "plugins": _read_marketplace_plugins(materialized.path, name),
                    "status": "ready", "error": "",
                    "provenance": {"registered_at": __import__("time").time(), "materialized": materialized.to_dict()},
                }
                self._write([*(item for item in records if item is not current), record])
                result.update(record)

            materialize_source(parsed, destination, validate=validate, after_activate=commit,
                               activation_scope=activation_scope)
            return result, False

    def _add_locked(
        self,
        name: str,
        source: Mapping[str, Any],
        *,
        policy: Any | None = None,
    ) -> dict[str, Any]:
        clean_name = str(name or "").strip()
        if not clean_name or not is_safe_marketplace_name(clean_name):
            raise ValueError("marketplace name is required")
        effective_policy = _effective_marketplace_policy(policy)
        effective_policy.assert_policy_valid()
        descriptor = dict(source)
        if not descriptor.get("source"):
            raise ValueError("marketplace source is required")
        try:
            parsed_source = parse_marketplace_source(descriptor)
        except MaterializationError as exc:
            raise ValueError(str(exc)) from exc
        effective_policy.assert_source_allowed(parsed_source.to_dict())
        existing = self._get_raw(clean_name)
        if self._read_error:
            raise ValueError(f"Marketplace registry is corrupt: {self._read_error}")
        if existing is not None:
            old_source = existing.get("source") if isinstance(existing.get("source"), Mapping) else {}
            try:
                old_canonical = parse_marketplace_source(old_source).to_dict()
            except MaterializationError:
                old_canonical = dict(old_source)
            if _source_fingerprint(old_canonical) != _source_fingerprint(parsed_source.to_dict()):
                raise ValueError(
                    f"Marketplace '{clean_name}' is already registered with a different source"
                )
            return existing
        record = {
            "name": clean_name,
            # Keep the caller's fields for UI round-tripping, but persist the
            # parser-normalized descriptor as the trusted runtime source.
            "source": {**descriptor, **parsed_source.to_dict()},
            "declared_source": descriptor,
            "provenance": {
                "registered_at": __import__("time").time(),
                "parser": "minicode-native-source-parser",
            },
            "status": "registered",
            "plugins": [],
        }
        records = [item for item in self._raw_records() if str(item.get("name") or "").casefold() != clean_name.casefold()]
        records.append(record)
        self._record_user_marketplace_toml(clean_name, parsed_source.to_dict())
        self._write(records)
        return record

    def remove(
        self,
        name: str,
        *,
        policy: Any | None = None,
    ) -> dict[str, Any] | None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._registry_scope():
            return self._remove_locked(name, policy=policy)

    def _remove_locked(
        self,
        name: str,
        *,
        policy: Any | None = None,
    ) -> dict[str, Any] | None:
        clean_name = str(name or "").strip()
        if not clean_name or not is_safe_marketplace_name(clean_name):
            raise ValueError("marketplace name is required")
        effective_policy = _effective_marketplace_policy(policy)
        effective_policy.assert_policy_valid()
        # Scan all enabled config layers before removing user entry or disk root
        # (1:1 with codex-rs/core-plugins/src/marketplace_remove.rs:58-79).
        blocking_layer = self._blocking_config_layer(clean_name)
        if blocking_layer is not None:
            raise ValueError(
                f"marketplace `{clean_name}` is configured in {blocking_layer}; "
                "remove it from that configuration source instead"
            )
        target = self._get_raw(clean_name)
        if self._read_error:
            raise ValueError(f"Marketplace registry is corrupt: {self._read_error}")

        toml_outcome, toml_matched = self._remove_user_marketplace_toml(clean_name)
        if toml_outcome == "name_case_mismatch" and target is None:
            raise ValueError(
                f"marketplace `{clean_name}` does not match configured marketplace `{toml_matched}` exactly"
            )
        removed_toml = toml_outcome == "removed"
        if toml_outcome == "name_case_mismatch" and target is not None and toml_matched is not None:
            # Legacy case-insensitive record also existed in config.toml under exact spelling.
            self._remove_user_marketplace_toml(toml_matched)
            removed_toml = True

        records_before = self._raw_records()
        target_name = str(target.get("name") or clean_name) if target is not None else clean_name
        remaining_records = [
            item
            for item in records_before
            if str(item.get("name") or "").casefold() != target_name.casefold()
        ]
        if target is not None:
            self._write(remaining_records)

        removed_roots = self._delete_managed_materialized_roots(
            target_name,
            target_record=target,
            remaining_records=remaining_records,
        )
        if target is None and not removed_toml and not removed_roots:
            return None
        removed_payload = dict(target) if target is not None else {"name": target_name}
        if removed_roots:
            removed_payload["removed_installed_roots"] = removed_roots
        return removed_payload

    def _mismatch_cache_path(self, marketplace_name: str) -> Path:
        safe = "".join(c if c.isalnum() or c in "._-" else "_" for c in marketplace_name).strip(".") or "marketplace"
        return self._cache_root() / "marketplaces" / f"{safe}.json"

    def _check_cached_name_mismatch(self, marketplace_name: str, inputs: Mapping[str, Any]) -> str | None:
        cache_path = self._mismatch_cache_path(marketplace_name)
        if not cache_path.is_file():
            return None
        try:
            cached = json.loads(cache_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return None
        if not isinstance(cached, Mapping):
            return None
        if cached.get("inputs") == dict(inputs) and isinstance(cached.get("found_name"), str):
            return cached["found_name"]
        return None

    def _record_cached_name_mismatch(self, marketplace_name: str, inputs: Mapping[str, Any], found_name: str) -> None:
        cache_path = self._mismatch_cache_path(marketplace_name)
        try:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            atomic_write_text(
                cache_path,
                json.dumps({"inputs": dict(inputs), "found_name": found_name}, ensure_ascii=False, indent=2) + "\n",
            )
        except OSError:
            pass

    def _git_reference_for_existing(
        self,
        destination: Path,
        *,
        source_locator: str,
    ) -> tuple[Path | None, str]:
        git_dir = destination / ".git"
        if not git_dir.is_dir():
            return None, ""
        meta = _read_installed_marketplace_metadata(destination)
        expected_sha256 = hashlib.sha256(source_locator.encode("utf-8")).hexdigest()
        if isinstance(meta, Mapping) and meta.get("source_sha256") == expected_sha256:
            rev = str(meta.get("revision") or "").strip()
            if rev:
                return git_dir, rev
        try:
            head = _git_head(destination)
        except Exception:
            head = ""
        return (git_dir, head) if head else (None, "")

    def refresh(
        self,
        name: str,
        *,
        policy: Any | None = None,
        automatic: bool = False,
        command_runner: Any | None = None,
    ) -> dict[str, Any]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        effective_policy = _effective_marketplace_policy(policy)
        effective_policy.assert_policy_valid()
        configured_target: tuple[str, dict[str, Any]] | None = None
        with self._registry_scope():
            target = self._get_raw(name)
            if self._read_error:
                raise ValueError(f"Marketplace registry is corrupt: {self._read_error}")
            if target is not None:
                marketplace_name = str(target.get("name") or name)
                materialized_root = self._materialized_root(marketplace_name)
                expected_record = _source_fingerprint(target)
            else:
                configured = self._find_configured_marketplace(name)
                if configured is not None:
                    configured_target = configured
                else:
                    fallback = self.get(name, policy=effective_policy)
                    if fallback is None:
                        raise KeyError(name)
                    return fallback
        if configured_target is not None:
            cfg_name, cfg_entry = configured_target
            return self._refresh_configured(
                cfg_name,
                cfg_entry,
                policy=effective_policy,
                automatic=automatic,
                command_runner=command_runner,
            )
        with self._materialization_scope(materialized_root):
            return self._refresh_materialized(
                name,
                marketplace_name,
                materialized_root,
                expected_record=expected_record,
                policy=effective_policy,
                automatic=automatic,
                command_runner=command_runner,
            )

    def _refresh_configured(
        self,
        marketplace_name: str,
        cfg_entry: Mapping[str, Any],
        *,
        policy: Any,
        automatic: bool = False,
        command_runner: Any | None = None,
    ) -> dict[str, Any]:
        """Upgrade a config-layer `[marketplaces.<name>]` source (never a NO-OP for Git)."""
        if not is_safe_marketplace_name(marketplace_name):
            raise ValueError(f"invalid configured marketplace name: {marketplace_name}")
        descriptor = _config_entry_to_source_descriptor(cfg_entry)
        parsed = parse_marketplace_source(descriptor)
        policy.assert_source_allowed(parsed.to_dict())

        if parsed.kind == "directory":
            root = Path(parsed.locator).expanduser().resolve()
            if not root.is_dir():
                raise MaterializationError(f"configured local marketplace directory does not exist: {root}")
            _, manifest = _read_marketplace_manifest(root)
            declared = str(manifest["name"]).strip()
            if declared.casefold() != marketplace_name.casefold():
                raise MaterializationError(
                    f"marketplace manifest name '{declared}' does not match configured '{marketplace_name}'"
                )
            plugins = _read_marketplace_plugins(root, marketplace_name)
            return {
                "name": marketplace_name,
                "interface": dict(manifest.get("interface") or {}),
                "source": descriptor,
                "materialized_path": str(root),
                "plugins": plugins,
                "status": "ready",
                "error": "",
                "isConfigured": True,
                "refreshed_at": __import__("time").time(),
            }

        destination = self._configured_install_root(marketplace_name)
        with self._materialization_scope(destination):
            remote_revision = ""
            inputs: dict[str, Any] | None = None
            ref_git_dir: Path | None = None
            ref_revision = ""
            if parsed.kind == "git":
                remote_revision = git_remote_revision(parsed, command_runner=command_runner)
                inputs = _checkout_inputs_dict(
                    configured_name=marketplace_name,
                    source_locator=parsed.locator,
                    ref_name=parsed.ref or None,
                    sparse_paths=parsed.sparse_paths,
                    revision=remote_revision,
                )
                prev_meta = _read_installed_marketplace_metadata(destination)
                if destination.is_dir() and prev_meta == inputs:
                    try:
                        _, manifest = _read_marketplace_manifest(destination)
                        if str(manifest["name"]).strip() == marketplace_name:
                            plugins = _read_marketplace_plugins(destination, marketplace_name)
                            return {
                                "name": marketplace_name,
                                "interface": dict(manifest.get("interface") or {}),
                                "source": {**descriptor, "materialized_path": str(destination)},
                                "materialized_path": str(destination),
                                "plugins": plugins,
                                "status": "ready",
                                "error": "",
                                "isConfigured": True,
                                "resolved_sha": remote_revision,
                                "skipped": True,
                                "refreshed_at": __import__("time").time(),
                            }
                    except ValueError:
                        pass
                if automatic:
                    cached_found = self._check_cached_name_mismatch(marketplace_name, inputs)
                    if cached_found is not None:
                        raise MaterializationError(
                            f"upgraded marketplace name `{cached_found}` does not match configured marketplace `{marketplace_name}`"
                        )
                ref_git_dir, ref_revision = self._git_reference_for_existing(
                    destination,
                    source_locator=parsed.locator,
                )

            committed: dict[str, dict[str, Any]] = {}
            expected_cfg_fp = _source_fingerprint(dict(cfg_entry))

            @contextmanager
            def activation_scope():
                with self._registry_scope():
                    current = self._find_configured_marketplace(marketplace_name)
                    if current is None or _source_fingerprint(current[1]) != expected_cfg_fp:
                        raise MaterializationError(
                            f"configured marketplace '{marketplace_name}' changed while upgrade was in flight"
                        )
                    yield

            def validate_staged(staged_root: Path) -> None:
                if _has_symlinked_marketplace_manifest(staged_root):
                    raise MaterializationError("marketplace manifest must not be a symbolic link")
                _, manifest = _read_marketplace_manifest(staged_root)
                found_name = str(manifest["name"]).strip()
                if found_name != marketplace_name:
                    if automatic and inputs is not None:
                        staged_sha = _git_head(staged_root) if (staged_root / ".git").is_dir() else ""
                        if staged_sha == remote_revision:
                            self._record_cached_name_mismatch(marketplace_name, inputs, found_name)
                    raise MaterializationError(
                        f"upgraded marketplace name `{found_name}` does not match configured marketplace `{marketplace_name}`"
                    )
                _read_marketplace_plugins(staged_root, marketplace_name)

            def after_activate(materialized: MaterializedSource) -> None:
                activated_sha = materialized.resolved_sha or remote_revision
                if parsed.kind == "git":
                    _write_installed_marketplace_metadata(
                        materialized.path,
                        _checkout_inputs_dict(
                            configured_name=marketplace_name,
                            source_locator=parsed.locator,
                            ref_name=parsed.ref or None,
                            sparse_paths=parsed.sparse_paths,
                            revision=activated_sha,
                        ),
                    )
                if any(k.casefold() == marketplace_name.casefold() for k in self._read_user_config_marketplaces()):
                    self._record_user_marketplace_toml(
                        marketplace_name,
                        descriptor,
                        last_revision=activated_sha,
                    )
                _, manifest = _read_marketplace_manifest(materialized.path)
                plugins = _read_marketplace_plugins(materialized.path, marketplace_name)
                committed["record"] = {
                    "name": marketplace_name,
                    "interface": dict(manifest.get("interface") or {}),
                    "source": {**descriptor, "materialized_path": str(materialized.path)},
                    "materialized_path": str(materialized.path),
                    "plugins": plugins,
                    "status": "ready",
                    "error": "",
                    "isConfigured": True,
                    "resolved_sha": activated_sha,
                    "skipped": False,
                    "refreshed_at": __import__("time").time(),
                }

            materialize_source(
                parsed,
                destination,
                command_runner=command_runner,
                validate=validate_staged,
                after_activate=after_activate,
                activation_scope=activation_scope,
                reference_git_dir=ref_git_dir,
                reference_revision=ref_revision,
            )
            if "record" not in committed:
                raise MaterializationError("configured marketplace activation did not commit metadata")
            return committed["record"]

    def _refresh_materialized(
        self,
        name: str,
        marketplace_name: str,
        materialized_root: Path,
        *,
        expected_record: str,
        policy: Any,
        automatic: bool = False,
        command_runner: Any | None = None,
    ) -> dict[str, Any]:
        effective_policy = policy
        effective_policy.assert_policy_valid()
        with self._registry_scope():
            target = self._get_raw(name)
            if self._read_error:
                raise ValueError(f"Marketplace registry is corrupt: {self._read_error}")
            if (target is None or str(target.get("name") or "").casefold() != marketplace_name.casefold()
                    or _source_fingerprint(target) != expected_record):
                raise MaterializationError(f"marketplace '{marketplace_name}' changed while refresh was in flight")
            source = target.get("source") if isinstance(target.get("source"), Mapping) else {}
            parsed = parse_marketplace_source(source)
            effective_policy.assert_source_allowed(parsed.to_dict())

        remote_revision = ""
        inputs: dict[str, Any] | None = None
        ref_git_dir: Path | None = None
        ref_revision = ""
        if parsed.kind == "git":
            try:
                remote_revision = git_remote_revision(parsed, command_runner=command_runner)
            except MaterializationError:
                remote_revision = ""
            if remote_revision:
                inputs = _checkout_inputs_dict(
                    configured_name=marketplace_name,
                    source_locator=parsed.locator,
                    ref_name=parsed.ref or None,
                    sparse_paths=parsed.sparse_paths,
                    revision=remote_revision,
                )
                prev_meta = _read_installed_marketplace_metadata(materialized_root)
                if materialized_root.is_dir() and prev_meta == inputs:
                    try:
                        _, manifest = _read_marketplace_manifest(materialized_root)
                        if str(manifest["name"]).strip().casefold() == marketplace_name.casefold():
                            plugins = _read_marketplace_plugins(materialized_root, marketplace_name)
                            return {
                                **dict(target),
                                "interface": dict(manifest.get("interface") or {}),
                                "materialized_path": str(materialized_root),
                                "plugins": plugins,
                                "status": "ready",
                                "error": "",
                                "resolved_sha": remote_revision,
                                "skipped": True,
                                "refreshed_at": __import__("time").time(),
                            }
                    except ValueError:
                        pass
                if automatic:
                    cached_found = self._check_cached_name_mismatch(marketplace_name, inputs)
                    if cached_found is not None:
                        raise MaterializationError(
                            f"marketplace manifest name '{cached_found}' does not match registered '{marketplace_name}'"
                        )
                ref_git_dir, ref_revision = self._git_reference_for_existing(
                    materialized_root,
                    source_locator=parsed.locator,
                )

        committed: dict[str, dict[str, Any]] = {}

        @contextmanager
        def activation_scope():
            with self._registry_scope():
                current = self._get_raw(marketplace_name)
                if self._read_error:
                    raise ValueError(f"Marketplace registry is corrupt: {self._read_error}")
                if current is None or _source_fingerprint(current) != expected_record:
                    raise MaterializationError(f"marketplace '{marketplace_name}' changed while refresh was in flight")
                yield

        def validate_staged(root: Path) -> None:
            # Root-level validation must finish before the active cache moves.
            # The returned plugin paths point into staging and are deliberately
            # discarded; they are rebased by re-reading the activated root.
            if _has_symlinked_marketplace_manifest(root):
                raise MaterializationError("marketplace manifest must not be a symbolic link")
            _, manifest = _read_marketplace_manifest(root)
            found_name = str(manifest["name"]).strip()
            if found_name.casefold() != marketplace_name.casefold():
                if automatic and inputs is not None:
                    staged_sha = _git_head(root) if (root / ".git").is_dir() else ""
                    if staged_sha == remote_revision:
                        self._record_cached_name_mismatch(marketplace_name, inputs, found_name)
                raise MaterializationError(
                    f"marketplace manifest name '{found_name}' does not match registered '{marketplace_name}'"
                )
            _read_marketplace_plugins(root, marketplace_name)

        def persist_activated(materialized: MaterializedSource) -> None:
            records = self._raw_records()
            if self._read_error:
                raise ValueError(f"Marketplace registry is corrupt: {self._read_error}")
            current = next(
                (
                    item
                    for item in records
                    if str(item.get("name") or "").casefold() == marketplace_name.casefold()
                ),
                None,
            )
            if current is None or _source_fingerprint(current) != expected_record:
                raise MaterializationError(
                    f"marketplace '{marketplace_name}' changed while refresh was in flight"
                )

            if parsed.kind == "git":
                activated_sha = materialized.resolved_sha or remote_revision
                _write_installed_marketplace_metadata(
                    materialized.path,
                    _checkout_inputs_dict(
                        configured_name=marketplace_name,
                        source_locator=parsed.locator,
                        ref_name=parsed.ref or None,
                        sparse_paths=parsed.sparse_paths,
                        revision=activated_sha,
                    ),
                )
                self._record_user_marketplace_toml(
                    marketplace_name,
                    parsed.to_dict(),
                    last_revision=activated_sha,
                )

            # Re-read after activation so every resolved local path is rooted
            # at the durable destination rather than the temporary stage.
            plugins = _read_marketplace_plugins(materialized.path, marketplace_name)
            _, manifest = _read_marketplace_manifest(materialized.path)
            refreshed = {
                **current,
                "interface": dict(manifest.get("interface") or {}),
                "source": {
                    **dict(source),
                    "materialized_path": str(materialized.path),
                },
                "materialized_path": str(materialized.path),
                "provenance": {
                    **dict(current.get("provenance") or {}),
                    "materialized": materialized.to_dict(),
                },
                "plugins": plugins,
                "status": "ready",
                "error": "",
                "refreshed_at": __import__("time").time(),
            }
            next_records = [
                refreshed
                if str(item.get("name") or "").casefold() == marketplace_name.casefold()
                else item
                for item in records
            ]
            self._write(next_records)
            committed["record"] = refreshed

        materialize_source(
            parsed,
            materialized_root,
            command_runner=command_runner,
            validate=validate_staged,
            after_activate=persist_activated,
            activation_scope=activation_scope,
            reference_git_dir=ref_git_dir,
            reference_revision=ref_revision,
        )
        if "record" not in committed:  # pragma: no cover - callback contract guard
            raise MaterializationError("marketplace activation did not commit registry metadata")
        return committed["record"]

    def resolve_plugin(
        self,
        marketplace: str,
        plugin_name: str,
        *,
        policy: Any | None = None,
    ) -> dict[str, Any] | None:
        """Resolve one catalog entry by stable name, rejecting ambiguity."""

        target = self.get(marketplace, policy=policy)
        if target is None:
            return None
        requested = str(plugin_name or "").strip().casefold()
        matches = [
            dict(item)
            for item in target.get("plugins", [])
            if isinstance(item, Mapping)
            and str(item.get("name") or item.get("id") or "").strip().casefold() == requested
        ]
        return matches[0] if len(matches) == 1 else None

    def materialize_plugin(
        self,
        marketplace: str,
        plugin_name: str,
        *,
        policy: Any | None = None,
    ) -> tuple[dict[str, Any], Path]:
        """Return a validated plugin root from a refreshed marketplace."""

        self.path.parent.mkdir(parents=True, exist_ok=True)
        effective_policy = _effective_marketplace_policy(policy)
        effective_policy.assert_policy_valid()
        with self._registry_scope():
            plugin = self.resolve_plugin(marketplace, plugin_name, policy=effective_policy)
            if plugin is None:
                raise KeyError(f"plugin {plugin_name!r} was not found in marketplace {marketplace!r}")
            target = self.get(marketplace, policy=effective_policy)
            assert target is not None
            root = Path(str(target.get("materialized_path") or ""))
            if not root.is_dir():
                raise MaterializationError("marketplace is not materialized; refresh it first")
            if plugin.get("load_error"):
                raise MaterializationError(str(plugin["load_error"]))
            _assert_marketplace_plugin_installable(plugin, product=_current_product())
            raw_path = str(plugin.get("path") or "").strip()
            if not raw_path:
                source = plugin.get("source") if isinstance(plugin.get("source"), Mapping) else {}
                parsed = parse_marketplace_source(source, base_dir=_marketplace_root_for_catalog(root))
                candidate_root = self._plugin_materialized_root(marketplace, plugin_name)
                expected_target = _source_fingerprint(target)
                expected_plugin = _source_fingerprint(plugin)
        if raw_path:
            # Catalog paths are normalized during refresh.  Resolve again here
            # because the registry is durable and may have been edited between
            # refresh and install.
            candidate = Path(raw_path).expanduser().resolve()
        else:
            @contextmanager
            def activation_scope():
                with self._registry_scope():
                    current_target = self.get(marketplace, policy=effective_policy)
                    current_plugin = self.resolve_plugin(marketplace, plugin_name, policy=effective_policy)
                    if (current_target is None or current_plugin is None
                            or _source_fingerprint(current_target) != expected_target
                            or _source_fingerprint(current_plugin) != expected_plugin):
                        raise MaterializationError(f"plugin '{plugin_name}' changed while materialization was in flight")
                    yield

            with self._materialization_scope(candidate_root):
                candidate = materialize_source(parsed, candidate_root, activation_scope=activation_scope).path
        try:
            candidate.relative_to(root.resolve())
        except ValueError:
            # A separately materialized remote plugin is allowed only when its
            # destination is inside our own cache and its provenance records
            # the exact catalog source.  An arbitrary absolute catalog path is
            # never trusted merely because it happens to be a directory.
            if not _is_verified_external_materialization(
                candidate,
                cache_root=self.path.parent / ".marketplaces",
                declared_source=plugin.get("source"),
            ):
                raise MaterializationError("plugin source path escapes marketplace root")
        if not candidate.is_dir():
            raise MaterializationError(f"plugin source directory does not exist: {candidate}")
        return plugin, candidate

    def reconcile(self, *, policy: Any | None = None) -> dict[str, Any]:
        """Validate declared marketplace state without executing plugin code."""

        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._registry_scope():
            return self._reconcile_locked(policy=policy)

    def _reconcile_locked(self, *, policy: Any | None = None) -> dict[str, Any]:

        effective_policy = _effective_marketplace_policy(policy)
        effective_policy.assert_policy_valid()
        errors: list[dict[str, Any]] = []
        records = self.list(policy=effective_policy)
        for record in records:
            name = str(record.get("name") or "")
            source = record.get("source") if isinstance(record.get("source"), Mapping) else {}
            try:
                parse_marketplace_source(source)
            except MaterializationError as exc:
                errors.append({"marketplace": name, "errors": [str(exc)]})
                continue
            materialized = str(record.get("materialized_path") or "")
            materialized_path = Path(materialized) if materialized else None
            if materialized_path is not None:
                try:
                    recover_materialization_artifacts(materialized_path)
                except OSError as exc:
                    errors.append({
                        "marketplace": name,
                        "errors": [f"materialized cache recovery failed: {exc}"],
                    })
            if materialized and not Path(materialized).is_dir():
                errors.append({"marketplace": name, "errors": ["materialized path is missing"]})
            elif materialized_path is not None:
                try:
                    manifest_candidates = [
                        materialized_path.joinpath(*layout)
                        for layout in _MARKETPLACE_MANIFEST_LAYOUTS
                    ]
                    manifest = next((path for path in manifest_candidates if path.is_file()), None)
                    if manifest is not None:
                        payload = json.loads(manifest.read_text(encoding="utf-8"))
                        declared = str(payload.get("name") or "").strip() if isinstance(payload, Mapping) else ""
                        if declared.casefold() != name.casefold():
                            errors.append({
                                "marketplace": name,
                                "errors": ["marketplace manifest name does not match registry name"],
                            })
                except (OSError, UnicodeDecodeError, json.JSONDecodeError):
                    errors.append({"marketplace": name, "errors": ["marketplace manifest is unreadable"]})
            for plugin in record.get("plugins", ()):
                if not isinstance(plugin, Mapping):
                    errors.append({"marketplace": name, "errors": ["invalid plugin catalog entry"]})
                    continue
                if plugin.get("load_error"):
                    errors.append({
                        "marketplace": name,
                        "plugin": plugin.get("name", ""),
                        "errors": [str(plugin["load_error"])],
                    })
                try:
                    _normalize_marketplace_plugin_policy(plugin.get("policy"))
                except MaterializationError as exc:
                    errors.append({
                        "marketplace": name,
                        "plugin": plugin.get("name", ""),
                        "errors": [str(exc)],
                    })
                raw_plugin_path = str(plugin.get("path") or "").strip()
                if raw_plugin_path and materialized_path is not None and materialized_path.is_dir():
                    candidate = Path(raw_plugin_path)
                    if not candidate.is_absolute():
                        candidate = (materialized_path / candidate).resolve()
                    if not _is_relative_to(candidate, materialized_path) and not _is_verified_external_materialization(
                        candidate,
                        cache_root=self.path.parent / ".marketplaces",
                        declared_source=plugin.get("source"),
                    ):
                        errors.append({
                            "marketplace": name,
                            "plugin": plugin.get("name", ""),
                            "errors": ["plugin source path escapes marketplace root"],
                        })
        return {
            "ok": not errors,
            "marketplaces": len(records),
            "errors": errors,
        }

    def _materialized_root(self, name: str) -> Path:
        safe_name = "".join(char if char.isalnum() or char in "._-" else "_" for char in str(name or "")).strip(".")
        if not safe_name or safe_name in {".", ".."}:
            raise MaterializationError("unsafe marketplace materialization name")
        root = self.path.parent / ".marketplaces" / safe_name
        root.parent.mkdir(parents=True, exist_ok=True)
        return root

    def _plugin_materialized_root(self, marketplace: str, plugin_name: str) -> Path:
        if not is_safe_marketplace_name(marketplace) or not is_safe_marketplace_name(plugin_name):
            raise MaterializationError("unsafe marketplace plugin cache identity")
        root = self.path.parent / ".marketplaces" / ".plugins" / marketplace / plugin_name
        root.parent.mkdir(parents=True, exist_ok=True)
        return root

    def _read(self) -> list[Any]:
        self._read_error = ""
        try:
            payload = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            if self.path.exists():
                self._read_error = "invalid JSON"
            return []
        if not isinstance(payload, list):
            self._read_error = "registry root must be an array"
            return []
        valid: list[Any] = []
        for item in payload:
            if not isinstance(item, Mapping) or not str(item.get("name") or "").strip() or not isinstance(item.get("source"), Mapping):
                self._read_error = "registry contains an invalid marketplace record"
                continue
            valid.append(item)
        return valid

    def _write(self, records: list[Mapping[str, Any]]) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp_name = tempfile.mkstemp(prefix=f".{self.path.name}.", suffix=".tmp", dir=str(self.path.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
                json.dump(records, handle, ensure_ascii=False, indent=2)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_name, self.path)
        finally:
            try:
                Path(temp_name).unlink(missing_ok=True)
            except OSError:
                pass
