from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import os
from typing import Any, Awaitable, Callable
from pathlib import Path

from backend.atomic_io import canonical_file_path_key
from backend.async_cleanup import to_thread_cancel_safe
from backend import config as _backend_config
from backend.config import _update_settings_json
from backend.hooks.runtime import raise_if_config_change_blocked, run_config_change_hook
from backend.skills.loader import SkillDiscoveryCache

from backend.skills.marketplace import (
    bundled_skills_marketplace,
    import_local_skill,
    install_marketplace_skill,
    remove_user_skill,
    user_skill_uninstall_name,
)

MarketplaceLoader = Callable[..., Awaitable[dict[str, Any]]]

# Compatibility seam for tests that monkeypatch skills_api_service.SETTINGS_FILE.
# Leave unset (None) so production and config-isolated callers always resolve the
# current backend.config.SETTINGS_FILE dynamically instead of freezing at import time.
SETTINGS_FILE: Path | None = None


def _settings_file() -> Path:
    """Resolve the active user settings file dynamically."""
    if SETTINGS_FILE is not None:
        return Path(SETTINGS_FILE)
    return Path(_backend_config.SETTINGS_FILE)


def skills_settings_payload(*, skill_manager: Any, workspace_root: str = "", include_projects: bool = False) -> dict[str, Any]:
    discovery_cache = SkillDiscoveryCache()
    snapshot = skill_manager.snapshot(workspace_root or None, discovery_cache=discovery_cache)
    inventory = snapshot.list_settings()
    skills = [{**skill, "uninstall_name": user_skill_uninstall_name(skill["path"])}
        for skill in inventory if skill["source_level"] != "plugin"]
    errors: list[dict[str, str]] = [dict(item) for item in snapshot.discovery_errors()]
    seen_errors: set[tuple[str, str]] = {
        (str(item.get("path") or ""), str(item.get("message") or "")) for item in errors
    }
    if include_projects:
        from backend.workspace.recent_projects import RecentProjectStore

        roots: dict[str, tuple[str, str, str]] = {}
        for project in RecentProjectStore().list():
            for root in project.workspace_roots:
                roots.setdefault(canonical_file_path_key(root), (root, project.path, project.name))
        current_key = canonical_file_path_key(workspace_root) if workspace_root else ""
        if workspace_root and current_key not in roots:
            roots[current_key] = (workspace_root, workspace_root, Path(workspace_root).name)

        def scoped(skill: dict[str, Any], root: str, group_id: str, group_name: str) -> dict[str, Any]:
            return {**skill, "catalog_scope": {"workspace_root": root, "group_id": group_id, "group_name": group_name}}

        if current_key:
            root, group_id, group_name = roots[current_key]
            skills = [scoped(skill, root, group_id, group_name) if skill["source_level"] == "workspace" else skill for skill in skills]
        seen = {canonical_file_path_key(skill["path"]) for skill in skills}
        other_roots = [value for key, value in roots.items() if key != current_key]

        def project_skills(item: tuple[str, str, str]) -> tuple[list[dict[str, Any]], list[dict[str, str]]]:
            root, group_id, group_name = item
            project = snapshot.snapshot(root, force_reload=True, discovery_cache=discovery_cache)
            return (
                [scoped(skill, root, group_id, group_name) for skill in project.list_settings(source_level="workspace")],
                [dict(err) for err in project.discovery_errors()],
            )

        if other_roots:
            with ThreadPoolExecutor(max_workers=5) as pool:
                for entries, proj_errors in pool.map(project_skills, other_roots):
                    for skill in entries:
                        key = canonical_file_path_key(skill["path"])
                        if key not in seen:
                            seen.add(key)
                            skills.append(skill)
                    for err in proj_errors:
                        ekey = (str(err.get("path") or ""), str(err.get("message") or ""))
                        if ekey not in seen_errors:
                            seen_errors.add(ekey)
                            errors.append(err)
    return {
        "skills": skills,
        "available_skills": snapshot.list_all(),
        "plugin_skills": [skill for skill in inventory if skill["source_level"] == "plugin"],
        "workspace_root": workspace_root,
        "errors": errors,
    }


def skill_detail_payload(path: str, *, skill_manager: Any, workspace_root: str = "") -> dict[str, Any]:
    detail = skill_manager.snapshot(workspace_root or None).read_skill_detail(path)
    if detail is None:
        raise ValueError("Skill is not registered or its contents cannot be read.")
    return detail


async def update_skill_enabled(path: str, enabled: bool, *, skill_manager: Any, workspace_root: str = "") -> dict[str, Any]:
    requested = Path(path).expanduser().resolve()
    inventory = await to_thread_cancel_safe(skills_settings_payload, skill_manager=skill_manager, workspace_root=workspace_root)
    target = next((skill for skill in [*inventory["skills"], *inventory["plugin_skills"]]
        if Path(skill["path"]).resolve() == requested), None)
    if target is None:
        raise ValueError("Only a registered skill can be enabled or disabled here.")
    settings_file = _settings_file()
    hook = await run_config_change_hook(source="user_settings", file_path=str(settings_file))
    raise_if_config_change_blocked(hook, source="user_settings", file_path=str(settings_file))

    def apply(settings: dict[str, Any]) -> None:
        skills = settings.setdefault("skills", {})
        rules = [entry for entry in skills.get("config", [])
            if entry.get("path") is None or (settings_file.parent / Path(entry["path"]).expanduser()).resolve() != requested]
        rules.append({"path": str(requested), "enabled": enabled})
        skills["config"] = rules

    await to_thread_cancel_safe(_update_settings_json, apply)
    return await to_thread_cancel_safe(skills_settings_payload, skill_manager=skill_manager, workspace_root=workspace_root)


def installed_skill_names(skill_manager: Any | None) -> set[str]:
    if skill_manager is None:
        return set()
    return {
        str(skill.get("name"))
        for skill in skill_manager.snapshot().list_settings()
        if isinstance(skill, dict)
    }


async def skills_marketplace_payload(
    *,
    skill_manager: Any | None,
) -> dict[str, Any]:
    return await to_thread_cancel_safe(lambda: bundled_skills_marketplace(installed_skill_names(skill_manager)))


async def extensions_marketplace_payload(
    *,
    skill_manager: Any | None,
    mcp_manager: Any | None = None,
    list_marketplace: MarketplaceLoader,
    force_refresh: bool = False,
) -> dict[str, Any]:
    from backend.services.mcp_service import installed_connector_names

    return await list_marketplace(
        installed_names=await to_thread_cancel_safe(installed_skill_names, skill_manager),
        installed_mcp_names=installed_connector_names(mcp_manager),
        force_refresh=force_refresh,
    )


async def install_skill_from_marketplace(skill_name: str, *, skill_manager: Any | None) -> dict[str, Any]:
    result = await install_marketplace_skill(skill_name)
    return {**result, "skills": refresh_skill_list(skill_manager)}


def remove_skill(skill_name: str, *, skill_manager: Any | None) -> dict[str, Any]:
    result = remove_user_skill(skill_name)
    return {**result, "skills": refresh_skill_list(skill_manager)}


def import_skill(source_path: str, *, skill_manager: Any | None, expected_revision: str | None = None) -> dict[str, Any]:
    result = import_local_skill(source_path, expected_revision=expected_revision)
    return {**result, "skills": refresh_skill_list(skill_manager)}


def refresh_skill_list(skill_manager: Any | None) -> list[dict[str, Any]]:
    if skill_manager is None:
        return []
    skill_manager.discover()
    return skill_manager.list_all()


def _normalize_included_files(raw_files: Any) -> list[dict[str, str]]:
    if not isinstance(raw_files, list):
        return []
    items: list[dict[str, str]] = []
    seen: set[str] = set()
    for entry in raw_files:
        rel_path = ""
        if isinstance(entry, str):
            rel_path = entry.strip()
        elif isinstance(entry, dict):
            rel_path = str(entry.get("relative_path") or entry.get("relativePath") or entry.get("path") or "").strip()
        if not rel_path or rel_path in seen:
            continue
        seen.add(rel_path)
        items.append({"relative_path": rel_path})
    return items


def _read_materialized_plugin_skill(plugin: dict[str, Any], skill_name: str) -> dict[str, Any] | None:
    from backend.plugins.manifest import plugin_skill_sources
    from backend.skills.loader import SkillLoader

    resolved = str(plugin.get("resolved_path") or plugin.get("path") or "").strip()
    if not resolved:
        return None
    plugin_root = Path(resolved)
    if not plugin_root.is_dir():
        return None
    skill_roots, direct_children = plugin_skill_sources(plugin_root)
    if not skill_roots and (plugin_root / "skills").is_dir():
        skill_roots = [plugin_root / "skills"]
    loader = SkillLoader()
    plugin_prefix = f"{plugin.get('name') or ''}:"
    candidates: list[Path] = []
    for skill_root in skill_roots:
        if skill_root.is_dir():
            candidates.extend(loader.skill_files_for_root(skill_root, direct_children=direct_children))
    matched_path: Path | None = None
    matched_skill = None
    for candidate in candidates:
        parsed = loader._parse_frontmatter(candidate, "plugin")
        if parsed is None:
            continue
        parsed_short = parsed.name.removeprefix(plugin_prefix)
        if parsed.name == skill_name or parsed_short == skill_name or candidate.parent.name == skill_name:
            matched_path = candidate
            matched_skill = parsed
            break
    if matched_path is None or matched_skill is None:
        return None
    raw_content = matched_path.read_text(encoding="utf-8-sig")
    skill_dir = matched_path.parent.resolve()
    included_files: list[dict[str, str]] = []
    for item in sorted(skill_dir.rglob("*"), key=lambda path: path.as_posix()):
        if item.is_symlink() or not item.is_file():
            continue
        try:
            resolved_item = item.resolve()
            rel = resolved_item.relative_to(skill_dir)
        except (OSError, ValueError):
            continue
        if rel.as_posix() == matched_path.name:
            continue
        included_files.append({"relative_path": rel.as_posix()})
    return {
        "name": skill_name,
        "display_name": matched_skill.display_name or skill_name,
        "description": matched_skill.short_description or matched_skill.description or "",
        "content": SkillLoader._extract_body(raw_content),
        "raw_content": raw_content,
        "included_files": included_files,
    }


def _github_raw_skill_url(source: dict[str, Any], plugin_name: str, skill_name: str) -> str | None:
    url = str(source.get("url") or "").strip().removesuffix(".git").rstrip("/")
    sha = str(source.get("sha") or source.get("ref") or "main").strip()
    subpath = str(source.get("path") or f"plugins/{plugin_name}").strip().strip("/")
    prefix = "https://github.com/"
    if not url.startswith(prefix) or not sha or not subpath:
        return None
    repo_slug = url.removeprefix(prefix).strip("/")
    if repo_slug.count("/") != 1:
        return None
    from urllib.parse import quote

    return f"https://raw.githubusercontent.com/{repo_slug}/{quote(sha, safe='')}/{subpath}/skills/{quote(skill_name, safe='')}/SKILL.md"


async def catalog_plugin_skill_detail_payload(
    *,
    marketplace: str,
    plugin_name: str,
    skill_name: str,
    config_stack: Any,
    workspace_root: Path | None,
) -> dict[str, Any]:
    from urllib.parse import quote
    import httpx
    from fastapi import HTTPException
    from backend.app_server.protocol import JsonRpcError
    from backend.app_server.service import _REMOTE_PLUGIN_ID_RE, _load_remote_plugin_auth
    from backend.plugins.manager import MarketplaceRegistry, _current_product
    from backend.plugins.materializer import MaterializationError
    from backend.plugins.policy import _plugin_policy_from_stack
    from backend.skills.loader import SkillLoader

    clean_skill = str(skill_name or "").strip()
    if not clean_skill or "/" in clean_skill or "\\" in clean_skill or clean_skill in {".", ".."}:
        raise HTTPException(status_code=400, detail="Invalid skill name.")

    policy = _plugin_policy_from_stack(config_stack)
    registry = MarketplaceRegistry(config_stack=config_stack, workspace_root=workspace_root, include_bundled=True)
    plugin = await to_thread_cancel_safe(registry.resolve_plugin, marketplace, plugin_name, policy=policy)
    if plugin is None:
        raise HTTPException(status_code=404, detail="Plugin not found in marketplace catalog.")

    installation = plugin.get("installation") if isinstance(plugin.get("installation"), dict) else {}
    plugin_policy = plugin.get("policy") if isinstance(plugin.get("policy"), dict) else {}
    if installation.get("available") is False or plugin_policy.get("installation") == "NOT_AVAILABLE":
        reason = str(installation.get("reason") or "Plugin is unavailable under current policy.")
        raise HTTPException(status_code=403, detail=reason)

    summaries = plugin.get("skill_summaries") if isinstance(plugin.get("skill_summaries"), list) else []
    summary = next((item for item in summaries if isinstance(item, dict) and item.get("name") == clean_skill), None)
    fallback_display = str((summary or {}).get("displayName") or clean_skill)
    fallback_desc = str((summary or {}).get("description") or plugin.get("description") or "")

    local_detail = await to_thread_cancel_safe(_read_materialized_plugin_skill, plugin, clean_skill)
    if local_detail is not None:
        return {
            **local_detail,
            "display_name": local_detail.get("display_name") or fallback_display,
            "description": local_detail.get("description") or fallback_desc,
        }

    source = plugin.get("source") if isinstance(plugin.get("source"), dict) else {}
    source_kind = str(source.get("source") or source.get("type") or "").strip().casefold()
    remote_plugin_id = str(
        plugin.get("remote_plugin_id")
        or plugin.get("remotePluginId")
        or source.get("plugin_id")
        or source.get("remote_plugin_id")
        or ""
    ).strip()
    if source_kind == "remote" and not remote_plugin_id:
        candidate_id = str(plugin.get("id") or "").split("@", 1)[0].strip()
        if _REMOTE_PLUGIN_ID_RE.match(candidate_id):
            remote_plugin_id = candidate_id

    effective = config_stack.effective_config() if config_stack is not None else {}
    base_url = str(
        effective.get("chatgpt_base_url")
        or os.environ.get("CODEX_CHATGPT_BASE_URL")
        or os.environ.get("MINICODE_CHATGPT_BASE_URL")
        or ""
    ).strip().rstrip("/")

    if source_kind == "remote" or (remote_plugin_id and base_url):
        if not remote_plugin_id or not _REMOTE_PLUGIN_ID_RE.match(remote_plugin_id):
            raise HTTPException(status_code=400, detail="Invalid remote plugin id.")
        if not base_url:
            raise HTTPException(status_code=503, detail="Hosted plugin service base URL is not configured.")
        try:
            access_token, account_id = _load_remote_plugin_auth()
        except JsonRpcError as exc:
            raise HTTPException(status_code=401, detail=exc.message) from exc
        url = f"{base_url}/ps/plugins/{quote(remote_plugin_id, safe='~_-')}/skills/{quote(clean_skill, safe='~_-')}"
        headers = {"Authorization": f"Bearer {access_token}", "OAI-Product-Sku": _current_product() or "codex"}
        if account_id:
            headers["chatgpt-account-id"] = account_id
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.get(url, params={"includeDownloadUrls": "false"}, headers=headers)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"Hosted skill preview request failed: {exc}") from exc
        if resp.status_code in {401, 403, 404}:
            raise HTTPException(status_code=resp.status_code, detail=f"Hosted skill preview failed ({resp.status_code}).")
        if resp.status_code >= 400:
            raise HTTPException(status_code=502, detail=f"Hosted skill preview returned HTTP {resp.status_code}.")
        try:
            data = resp.json()
        except ValueError as exc:
            raise HTTPException(status_code=502, detail=f"Hosted skill preview returned invalid JSON: {exc}") from exc
        if not isinstance(data, dict):
            raise HTTPException(status_code=502, detail="Hosted skill preview returned invalid payload.")
        raw_content = str(
            data.get("skill_md_contents")
            if data.get("skill_md_contents") is not None
            else data.get("contents") or data.get("markdown") or ""
        )
        return {
            "name": clean_skill,
            "display_name": fallback_display,
            "description": fallback_desc,
            "content": SkillLoader._extract_body(raw_content),
            "raw_content": raw_content,
            "included_files": _normalize_included_files(data.get("included_files")),
        }

    raw_url = _github_raw_skill_url(source, plugin_name, clean_skill) if source_kind == "git" else None
    if raw_url:
        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                resp = await client.get(raw_url)
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail=f"Catalog skill preview request failed: {exc}") from exc
        if resp.status_code == 404:
            raise HTTPException(status_code=404, detail="Skill preview not found.")
        if resp.status_code >= 400:
            raise HTTPException(status_code=502, detail=f"Catalog skill preview returned HTTP {resp.status_code}.")
        raw_content = resp.text
        return {
            "name": clean_skill,
            "display_name": fallback_display,
            "description": fallback_desc,
            "content": SkillLoader._extract_body(raw_content),
            "raw_content": raw_content,
            "included_files": [],
        }

    raise HTTPException(status_code=404, detail="Skill preview is unavailable for this catalog plugin.")
