"""Executable-extension capability discovery outside the harness kernel."""

from __future__ import annotations

import hashlib
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from backend.agent.instruction_discovery import _get_managed_minicode_dir
from backend.agent.markdown_scopes import get_minicode_config_home_dir
from backend.config import load_config_layer_stack
from backend.llm.model_registry import ModelRegistry, ModelRuntime
from backend.services.plugin_settings_service import (
    get_plugin_snapshot,
    load_enabled_plugin_extension_sources,
)

from .loader import ExtensionLoader, discover_extensions_in_dir, resolve_extension_entries
from .types import LoadExtensionsResult


@dataclass(frozen=True, slots=True)
class LoadedLifecycleCapability:
    """One unpublished extension candidate and its private resources."""

    runtime: Any | None
    result: LoadExtensionsResult
    loader: ExtensionLoader
    model_runtime: ModelRuntime
    model_registry: ModelRegistry
    fingerprint: str
    workspace_key: str
    project_trusted: bool

    def discard(self, reason: str) -> None:
        if self.runtime is not None:
            self.runtime.invalidate(reason)
        self.loader.clear_cache()
        self.model_runtime.retire()


class ExtensionCapabilitySource:
    """Load extension capabilities without owning session lifecycle.

    This source understands MiniCode plugin declarations and extension loading.
    Publication, rollback, retirement, and shutdown remain owned by MiniCode's
    conversation-scoped generation state.
    """

    def __init__(
        self,
        *,
        session_owner: str,
        owner_id: str,
        workspace_root: Path | None,
        project_trusted: bool,
        on_model_change: Callable[[Any, str, str], None],
    ) -> None:
        self.session_owner = str(session_owner or "")
        self.owner_id = str(owner_id or "")
        self.workspace_root = workspace_root
        self.project_trusted = bool(project_trusted)
        self.on_model_change = on_model_change
        self._config_stack: Any | None = None
        self._plugin_snapshot: dict[str, Any] | None = None

    @staticmethod
    def _workspace_key(workspace_root: Path | None) -> str:
        if workspace_root is None:
            return ""
        try:
            return str(Path(workspace_root).expanduser().resolve())
        except OSError:
            return ""

    @staticmethod
    def _non_plugin_extension_digest(workspace_root: Path | None, plugin_snapshot: Any) -> str:
        user_dir = get_minicode_config_home_dir() / "extensions"
        candidates: list[Path] = []
        if workspace_root is not None:
            try:
                resolved_ws = Path(workspace_root).expanduser().resolve()
                candidates.extend(discover_extensions_in_dir(resolved_ws / ".minicode" / "extensions"))
            except OSError:
                pass
        candidates.extend(discover_extensions_in_dir(user_dir))
        if not candidates:
            return ""
        hasher = hashlib.sha256()
        for path in sorted(candidates, key=lambda p: os.path.normcase(str(p))):
            try:
                st = path.stat()
                hasher.update(f"{os.path.normcase(str(path))}:{st.st_mtime_ns}:{st.st_size}\n".encode("utf-8"))
            except OSError:
                hasher.update(f"{os.path.normcase(str(path))}:missing\n".encode("utf-8"))
        return hasher.hexdigest()[:16]

    @staticmethod
    def _config_effective_digest(config_stack: Any) -> str:
        eff_fn = getattr(config_stack, "effective_config", None)
        if not callable(eff_fn):
            return ""
        try:
            eff = eff_fn()
            payload = json.dumps(eff, sort_keys=True, ensure_ascii=False, default=str)
            return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
        except Exception:
            return ""

    def _compute_fingerprint(self, *, config_stack: Any, plugin_snapshot: Any) -> str:
        workspace_key = self._workspace_key(self.workspace_root)
        plugin_fp = str(
            plugin_snapshot.get("fingerprint") or ""
            if isinstance(plugin_snapshot, dict)
            else ""
        )
        local_digest = self._non_plugin_extension_digest(self.workspace_root, plugin_snapshot)
        config_digest = self._config_effective_digest(config_stack)
        # Keep trailing segment as `plugin_fp` when neither local extensions nor config digest
        # are present so existing unit tests checking `.endswith("|<plugin_fp>")` remain intact.
        parts = [
            workspace_key,
            "trusted" if self.project_trusted else "untrusted",
        ]
        if local_digest or config_digest:
            parts.append(f"ext={local_digest}:cfg={config_digest}")
        parts.append(plugin_fp)
        return "|".join(parts)

    def fingerprint(self, *, config_stack: Any | None = None) -> str:
        if config_stack is None:
            config_stack = load_config_layer_stack(cwd=self.workspace_root)
        snapshot = get_plugin_snapshot(config_stack=config_stack)
        self._config_stack = config_stack
        self._plugin_snapshot = snapshot
        return self._compute_fingerprint(config_stack=config_stack, plugin_snapshot=snapshot)

    async def load(self, *, clear_cache: bool = False) -> LoadedLifecycleCapability:
        workspace_key = self._workspace_key(self.workspace_root)
        if clear_cache:
            self._config_stack = None
            self._plugin_snapshot = None
        config_stack = self._config_stack
        plugin_snapshot = self._plugin_snapshot
        if config_stack is None or plugin_snapshot is None:
            config_stack = load_config_layer_stack(cwd=self.workspace_root)
            plugin_snapshot = get_plugin_snapshot(config_stack=config_stack)
            self._config_stack = config_stack
            self._plugin_snapshot = plugin_snapshot
        plugin_fingerprint = str(plugin_snapshot.get("fingerprint") or "")
        fingerprint = self._compute_fingerprint(config_stack=config_stack, plugin_snapshot=plugin_snapshot)
        # Projectless sessions must not bind CWD or project discovery to the backend process CWD.
        loader_cwd = self.workspace_root or (_get_managed_minicode_dir() / "projectless")
        if self.workspace_root is None:
            try:
                loader_cwd.mkdir(parents=True, exist_ok=True)
            except OSError:
                loader_cwd = get_minicode_config_home_dir()

        user_roots: list[Path] = []
        managed_roots: list[Path] = []
        plugin_paths: list[Path] = []
        source_scopes: dict[str | Path, Any] = {}
        source_metadata: dict[str | Path, dict[str, Any]] = {}
        source_errors: list[dict[str, str]] = []
        for source in load_enabled_plugin_extension_sources(config_stack=config_stack, snapshot=plugin_snapshot):
            raw_root = str(source.get("plugin_root") or "").strip()
            if raw_root:
                roots = managed_roots if bool(source.get("managed")) else user_roots
                root = Path(raw_root).expanduser().absolute()
                root_key = os.path.normcase(str(root))
                if all(os.path.normcase(str(existing)) != root_key for existing in roots):
                    roots.append(root)
            error = str(source.get("error") or "").strip()
            raw_path = str(source.get("path") or "").strip()
            if error:
                source_errors.append(
                    {
                        "path": raw_path or str(source.get("source_path") or "<plugin>"),
                        "error": error,
                    }
                )
                continue
            if not raw_path:
                continue
            entries = resolve_extension_entries(Path(raw_path))
            if not entries:
                source_errors.append(
                    {
                        "path": raw_path,
                        "error": "declared extension directory has no loadable entry",
                    }
                )
                continue
            for entry in entries:
                plugin_paths.append(entry)
                scope = str(source.get("scope") or "user")
                metadata = {
                    "origin": "plugin",
                    "plugin_id": str(source.get("plugin_id") or ""),
                    "marketplace": str(source.get("marketplace") or ""),
                    "plugin_root": raw_root,
                    "manifest_path": str(source.get("source_path") or ""),
                    "declaration": str(source.get("declaration") or ""),
                    "plugin_fingerprint": str(
                        source.get("plugin_fingerprint") or plugin_fingerprint
                    ),
                }
                source_scopes[str(entry)] = scope
                source_scopes[entry] = scope
                source_metadata[str(entry)] = metadata
                source_metadata[entry] = metadata

        loader = ExtensionLoader(
            cwd=loader_cwd,
            cache_namespace=(
                f"conversation:{self.session_owner}:{self.owner_id}"
            ),
            additional_user_roots=user_roots,
            additional_managed_roots=managed_roots,
        )
        if clear_cache:
            # A fresh generation stops reusing factories immediately. The
            # previous loader releases its modules after its callbacks finish.
            loader.clear_cache(preserve_modules=True)
        standard_paths = loader.discover(
            project_root=self.workspace_root,
            include_project=self.workspace_root is not None,
        )
        paths: list[Path] = []
        seen_paths: set[str] = set()
        for path in [*standard_paths, *plugin_paths]:
            try:
                key = os.path.normcase(str(path.resolve(strict=False)))
            except OSError:
                key = os.path.normcase(str(path.absolute()))
            if key in seen_paths:
                continue
            seen_paths.add(key)
            paths.append(path)

        model_runtime = ModelRuntime(
            on_change=self.on_model_change,
            settings_snapshot=config_stack.effective_config(),
            cwd=self.workspace_root,
        )
        model_registry = ModelRegistry(model_runtime)
        try:
            result = await loader.load(
                paths,
                source_scopes=source_scopes,
                source_metadata=source_metadata,
                project_trusted=self.project_trusted,
                mode="rpc",
                bind_provider_sink=model_registry,
            )
        except BaseException:
            loader.clear_cache()
            model_runtime.retire()
            raise
        result.errors.extend(source_errors)
        return LoadedLifecycleCapability(
            runtime=result.runner,
            result=result,
            loader=loader,
            model_runtime=model_runtime,
            model_registry=model_registry,
            fingerprint=fingerprint,
            workspace_key=workspace_key,
            project_trusted=self.project_trusted,
        )


__all__ = ["ExtensionCapabilitySource", "LoadedLifecycleCapability"]
