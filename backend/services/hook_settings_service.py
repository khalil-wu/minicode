"""Desktop hook controls backed by the same registry used for turn admission."""
from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

from backend.atomic_io import canonical_file_path_key
from backend import config as _backend_config
from backend.config import _update_settings_json
from backend.hooks.discovery import _project_root_for_path
from backend.hooks.manager import load_hook_manager_for_workspace
from backend.hooks.runtime import raise_if_config_change_blocked, run_config_change_hook


# Compatibility seam for tests that monkeypatch hook_settings_service.SETTINGS_FILE.
# Leave unset (None) so production and config-isolated callers always resolve the
# current backend.config.SETTINGS_FILE dynamically instead of freezing at import time.
SETTINGS_FILE: Path | None = None


def _settings_file() -> Path:
    """Resolve the active user settings file dynamically."""
    if SETTINGS_FILE is not None:
        return Path(SETTINGS_FILE)
    return Path(_backend_config.SETTINGS_FILE)


def _source_bucket_spec(
    *,
    source: str,
    is_managed: bool,
    plugin_id: str,
    cwd: str,
) -> tuple[str, str, str, str]:
    normalized = "admin" if is_managed else str(source or "unknown")
    if normalized == "plugin":
        pid = str(plugin_id or "").strip()
        return f"plugin:{pid}", "plugin", "", pid
    if normalized == "project":
        project_cwd = str(cwd or "").strip()
        cwd_key = canonical_file_path_key(Path(project_cwd)) if project_cwd else ""
        return f"project:{cwd_key}", "project", project_cwd, ""
    if normalized in {"user", "admin", "session_flags"}:
        return normalized, normalized, "", ""
    return "unknown", "unknown", "", ""


def _is_hidden_ui_plugin(source: str, plugin_id: str) -> bool:
    if source != "plugin" or not plugin_id:
        return False
    from backend.plugins.bundled_policy import is_plugin_excluded_for_surface
    from backend.plugins.identity import parse_plugin_id

    parsed = parse_plugin_id(plugin_id)
    if not parsed.name:
        return False
    return is_plugin_excluded_for_surface(parsed.name, parsed.marketplace, surface="ui")


def _collect_hook_settings(
    workspace_root: str = "",
    *,
    cwds: list[str] | None = None,
) -> tuple[dict[str, Any], dict[str, str]]:
    from backend.workspace.recent_projects import RecentProjectStore
    if cwds is not None and workspace_root:
        raise ValueError("Specify either cwds or workspace_root.")
    requested_roots = cwds if cwds is not None else ([workspace_root] if workspace_root else [
        "", *(root for project in RecentProjectStore().list() for root in project.workspace_roots),
    ])
    roots: list[str] = []
    seen_roots: set[str] = set()
    for root in requested_roots:
        if not isinstance(root, str) or (cwds is not None and not root.strip()):
            raise ValueError("cwds must contain non-empty path strings.")
        key = canonical_file_path_key(Path(root)) if root else ""
        if key not in seen_roots:
            roots.append(root)
            seen_roots.add(key)
    hooks_by_key: dict[str, dict[str, Any]] = {}
    plugin_roots_by_key: dict[str, str] = {}
    warnings: list[str] = []
    errors_by_key: dict[tuple[str, str], dict[str, str]] = {}
    buckets: dict[str, dict[str, Any]] = {}

    def _ensure_bucket(
        *,
        source: str,
        is_managed: bool,
        plugin_id: str,
        cwd: str,
    ) -> dict[str, Any]:
        key, bucket_source, bucket_cwd, bucket_plugin_id = _source_bucket_spec(
            source=source,
            is_managed=is_managed,
            plugin_id=plugin_id,
            cwd=cwd,
        )
        bucket = buckets.get(key)
        if bucket is None:
            bucket = {
                "source": bucket_source,
                "cwd": bucket_cwd or None,
                "plugin_id": bucket_plugin_id or None,
                "hooks": {},
                "warnings": [],
                "errors": {},
            }
            buckets[key] = bucket
        return bucket

    import inspect

    loader_params = inspect.signature(load_hook_manager_for_workspace).parameters
    loader_accepts_verify = "verify_plugin_content" in loader_params or any(
        param.kind == inspect.Parameter.VAR_KEYWORD for param in loader_params.values()
    )
    for root in roots:
        root_path = Path(root) if root else None
        manager = (
            load_hook_manager_for_workspace(root_path, verify_plugin_content=True)
            if loader_accepts_verify
            else load_hook_manager_for_workspace(root_path)
        )
        payload = manager.list_hooks()
        snapshot = manager.snapshot
        definitions = {entry.key: entry for entry in snapshot.entries}
        for entry in payload["hooks"]:
            entry_source = str(entry.get("source") or "unknown")
            entry_plugin_id = str(entry.get("plugin_id") or "")
            if _is_hidden_ui_plugin(entry_source, entry_plugin_id):
                continue
            defn = definitions[entry["key"]]
            if getattr(defn, "builtin", False):
                continue
            enriched = {
                **entry,
                "prompt": defn.prompt or None,
            }
            if defn.plugin_root:
                plugin_roots_by_key.setdefault(entry["key"], defn.plugin_root)
            hooks_by_key.setdefault(entry["key"], enriched)
            entry_cwd = (
                _project_root_for_path(str(entry.get("source_path") or ""), root_path)
                if entry_source == "project"
                else ""
            )
            bucket = _ensure_bucket(
                source=entry_source,
                is_managed=bool(entry.get("is_managed")),
                plugin_id=entry_plugin_id,
                cwd=entry_cwd,
            )
            bucket["hooks"].setdefault(entry["key"], enriched)
        for warning in snapshot.warning_records:
            if _is_hidden_ui_plugin(warning.source.value, warning.plugin_id):
                continue
            bucket = _ensure_bucket(
                source=warning.source.value,
                is_managed=warning.is_managed,
                plugin_id=warning.plugin_id,
                cwd=warning.cwd,
            )
            if warning.message not in bucket["warnings"]:
                bucket["warnings"].append(warning.message)
        for err in snapshot.errors:
            if _is_hidden_ui_plugin(err.source.value, err.plugin_id):
                continue
            err_payload = err.to_payload()
            err_key = (err.path, err.message)
            errors_by_key.setdefault(err_key, err_payload)
            bucket = _ensure_bucket(
                source=err.source.value,
                is_managed=err.is_managed,
                plugin_id=err.plugin_id,
                cwd=err.cwd,
            )
            bucket["errors"].setdefault(err_key, err_payload)
        warnings.extend(payload["warnings"])

    source_entries = [
        {
            "source": bucket["source"],
            "cwd": bucket["cwd"],
            "plugin_id": bucket["plugin_id"],
            "hooks": list(bucket["hooks"].values()),
            "warnings": list(bucket["warnings"]),
            "errors": list(bucket["errors"].values()),
        }
        for bucket in buckets.values()
        if bucket["hooks"] or bucket["warnings"] or bucket["errors"]
    ]
    return (
        {
            "hooks": list(hooks_by_key.values()),
            "warnings": list(dict.fromkeys(warnings)),
            "errors": list(errors_by_key.values()),
            "entries": source_entries,
        },
        plugin_roots_by_key,
    )


def hook_settings(workspace_root: str = "", *, cwds: list[str] | None = None) -> dict[str, Any]:
    payload, _ = _collect_hook_settings(workspace_root, cwds=cwds)
    return payload


async def update_hook_settings(
    updates: list[dict[str, Any]], workspace_root: str = "", *, cwds: list[str] | None = None,
) -> dict[str, Any]:
    before, plugin_roots_by_key = await asyncio.to_thread(_collect_hook_settings, workspace_root, cwds=cwds)
    by_key = {entry["key"]: entry for entry in before["hooks"]}
    patches: dict[str, dict[str, Any]] = {}
    for update in updates:
        key = update["key"]
        if key not in by_key:
            raise ValueError("Hook configuration changed; reload hooks before updating it.")
        entry = by_key[key]
        if entry["is_managed"]:
            raise ValueError("Managed hooks are always enabled.")
        patch: dict[str, Any] = {}
        if update.get("enabled") is not None:
            patch["enabled"] = update["enabled"]
        if update.get("trusted_hash") is not None:
            raw_trusted = str(update["trusted_hash"])
            requested_content_hash = str(update.get("trusted_content_hash") or "").strip()
            if "/" in raw_trusted:
                decl_hash, content_part = raw_trusted.split("/", 1)
                if not requested_content_hash and content_part:
                    requested_content_hash = content_part
            else:
                decl_hash = raw_trusted
            if decl_hash != entry["current_hash"]:
                raise ValueError("Hook changed since the trust request; reload hooks before trusting it.")
            patch["trusted_hash"] = decl_hash
            plugin_root = str(plugin_roots_by_key.get(key) or "").strip()
            if entry.get("source") == "plugin" and plugin_root:
                from backend.hooks.plugin_trust import plugin_content_hash

                try:
                    bundle_hash = await asyncio.to_thread(
                        plugin_content_hash,
                        Path(plugin_root).expanduser().resolve(),
                    )
                except OSError as exc:
                    raise ValueError(f"Failed to fingerprint plugin contents before trusting hook: {exc}") from exc
                if requested_content_hash and requested_content_hash != bundle_hash:
                    raise ValueError("Plugin contents changed since the trust request; reload hooks before trusting it.")
                patch["trusted_content_hash"] = bundle_hash
            elif requested_content_hash:
                patch["trusted_content_hash"] = requested_content_hash
        patches[key] = patch

    settings_file = _settings_file()
    result = await run_config_change_hook(source="user_settings", file_path=str(settings_file))
    raise_if_config_change_blocked(result, source="user_settings", file_path=str(settings_file))

    def apply(settings: dict[str, Any]) -> None:
        hooks = settings.setdefault("hooks", {})
        states = hooks.setdefault("state", {})
        for key, patch in patches.items():
            states[key] = {**states.get(key, {}), **patch}

    await asyncio.to_thread(_update_settings_json, apply)
    after = await asyncio.to_thread(hook_settings, workspace_root, cwds=cwds)
    for entry in after["hooks"]:
        if entry["key"] in patches and any(entry.get(k) != value for k, value in patches[entry["key"]].items()):
            raise ValueError("Another config layer overrides these hook settings.")
    return after
