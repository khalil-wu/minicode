#!/usr/bin/env python3
"""
Validate a MiniCode / Codex-compatible plugin directory (manifest, skills, hooks, MCP, marketplace).

Usage:
    validate_plugin.py <plugin_dir> [--marketplace <marketplace.json>]

Prints "Plugin validation passed: <resolved_path>" and exits 0 on success.
Exits non-zero with clear diagnostics on stderr if any check fails.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import stat
import sys
from pathlib import Path
from typing import Any

import yaml

PLUGIN_MANIFEST_DIRECTORIES = (
    ".minicode-plugin",
    ".codex-plugin",
    ".claude-plugin",
    ".cursor-plugin",
)
PLUGIN_MANIFEST_FILENAME = "plugin.json"
AGENT_PLUGIN_SCHEMA_URI = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
SUPPORTED_AGENT_PLUGIN_SCHEMA_URIS = (AGENT_PLUGIN_SCHEMA_URI,)
AGENT_PLUGIN_SCHEMA_PREFIX = "https://agent-plugins.org/schemas/"
AGENT_PLUGIN_NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$")
AGENT_PLUGIN_STRING_FIELDS = ("version", "description", "homepage", "repository", "license")
AGENT_PLUGIN_AUTHOR_FIELDS = frozenset({"name", "email", "url"})
PLUGIN_NAME_RE = re.compile(r"^(?!.*\.\.)[a-z0-9][a-z0-9._-]{0,63}$")
SKILL_NAME_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
SEMVER_RE = re.compile(r"^v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$")
VALID_MCP_TRANSPORTS = {"stdio", "http", "sse", "streamable_http", "streamable-http"}


def _lstat_safe(path: Path) -> tuple[os.stat_result | None, bool]:
    try:
        return os.lstat(path), False
    except FileNotFoundError:
        return None, True
    except OSError:
        return None, False


def _ensure_within_root(root: Path, candidate: Path, label: str, errors: list[str]) -> Path | None:
    resolved_root = root.resolve()
    try:
        resolved = candidate.resolve()
    except OSError as exc:
        errors.append(f"{label}: unable to resolve path '{candidate}': {exc}")
        return None
    try:
        resolved.relative_to(resolved_root)
    except ValueError:
        errors.append(f"{label}: path '{candidate}' escapes root '{resolved_root}'")
        return None
    return resolved


def _resolve_relative_path(
    root: Path,
    raw_value: str,
    label: str,
    errors: list[str],
) -> Path | None:
    value = raw_value.strip()
    if not value:
        errors.append(f"{label}: path must not be empty")
        return None
    if os.path.isabs(value) or value.startswith("~"):
        errors.append(f"{label}: path must be relative to plugin root, got '{value}'")
        return None
    normalized = os.path.normpath(value)
    if normalized == ".." or normalized.startswith(".." + os.sep):
        errors.append(f"{label}: path traversal ('..') is not allowed: '{value}'")
        return None
    target = root / value
    st, missing = _lstat_safe(target)
    if not missing and st is not None and stat.S_ISLNK(st.st_mode):
        errors.append(f"{label}: symlinked path is not allowed: '{value}'")
        return None
    return _ensure_within_root(root, target, label, errors)


def _agent_plugin_schema_status(raw: Any) -> str:
    """Classify root plugin.json $schema 1:1 with Rust `agent_plugin_schema_status`."""
    if not isinstance(raw, dict):
        return "unrelated"
    schema = raw.get("$schema")
    if not isinstance(schema, str):
        return "unrelated"
    if schema in SUPPORTED_AGENT_PLUGIN_SCHEMA_URIS:
        return "supported"
    if schema.startswith(AGENT_PLUGIN_SCHEMA_PREFIX):
        return "unsupported"
    return "unrelated"


def _is_valid_agent_plugin_name(name: Any) -> bool:
    """1:1 with Rust `agent_plugin_manifest.rs::is_valid_agent_plugin_name`."""
    if not isinstance(name, str) or not name:
        return False
    if len(name.encode("utf-8")) > 64:
        return False
    if "--" in name or ".." in name:
        return False
    return bool(AGENT_PLUGIN_NAME_RE.fullmatch(name))


def _find_manifest(plugin_root: Path, errors: list[str]) -> tuple[Path | None, str]:
    root_manifest = plugin_root / PLUGIN_MANIFEST_FILENAME
    root_st, root_missing = _lstat_safe(root_manifest)
    root_unrelated_schema = False
    if not root_missing:
        if root_st is None or stat.S_ISLNK(root_st.st_mode) or not stat.S_ISREG(root_st.st_mode):
            errors.append(f"Root manifest '{root_manifest}' must be a regular file (not a symlink or directory).")
            return None, ""
        try:
            raw = json.loads(root_manifest.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            raw = None
        schema_status = _agent_plugin_schema_status(raw)
        if schema_status != "unrelated":
            return root_manifest, "agent_plugin"
        if isinstance(raw, dict) and "$schema" in raw:
            root_unrelated_schema = True

    for directory in PLUGIN_MANIFEST_DIRECTORIES:
        parent = plugin_root / directory
        parent_st, parent_missing = _lstat_safe(parent)
        if parent_missing:
            continue
        if parent_st is None or stat.S_ISLNK(parent_st.st_mode) or not stat.S_ISDIR(parent_st.st_mode):
            errors.append(f"Manifest directory '{parent}' must be a real directory (not a symlink).")
            return None, ""
        manifest = parent / PLUGIN_MANIFEST_FILENAME
        manifest_st, manifest_missing = _lstat_safe(manifest)
        if manifest_missing:
            continue
        if manifest_st is None or stat.S_ISLNK(manifest_st.st_mode) or not stat.S_ISREG(manifest_st.st_mode):
            errors.append(f"Manifest file '{manifest}' must be a regular file (not a symlink).")
            return None, ""
        return manifest, "standard"

    if root_unrelated_schema:
        errors.append(
            f"Root '{PLUGIN_MANIFEST_FILENAME}' is not an Agent Plugins manifest; "
            f"expected '$schema' '{AGENT_PLUGIN_SCHEMA_URI}' or a legacy manifest directory."
        )
        return None, ""

    expected = ", ".join(f"{d}/{PLUGIN_MANIFEST_FILENAME}" for d in PLUGIN_MANIFEST_DIRECTORIES)
    errors.append(
        f"No plugin manifest found in '{plugin_root}' "
        f"(expected one of: {expected}, or root plugin.json with $schema '{AGENT_PLUGIN_SCHEMA_URI}')."
    )
    return None, ""


def _validate_no_escaping_symlinks(plugin_root: Path, errors: list[str]) -> None:
    resolved_root = plugin_root.resolve()
    for current_root, dirnames, filenames in os.walk(plugin_root):
        dirnames[:] = [d for d in dirnames if d not in {".git", "__pycache__", "node_modules"}]
        current = Path(current_root)
        for name in dirnames + filenames:
            entry = current / name
            if entry.is_symlink():
                try:
                    target = entry.resolve()
                    target.relative_to(resolved_root)
                except (OSError, ValueError):
                    errors.append(f"Symlink escapes plugin root: '{entry.relative_to(plugin_root)}'")


def _validate_skill_dir(skill_dir: Path, plugin_root: Path, errors: list[str]) -> None:
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file() or skill_md.is_symlink():
        errors.append(f"Skill directory '{skill_dir.relative_to(plugin_root)}' is missing a regular SKILL.md file.")
        return
    try:
        content = skill_md.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError) as exc:
        errors.append(f"Unable to read '{skill_md.relative_to(plugin_root)}': {exc}")
        return
    match = re.match(r"^---\r?\n(.*?)\r?\n---", content, re.DOTALL)
    if not match:
        errors.append(f"Skill '{skill_md.relative_to(plugin_root)}' is missing valid YAML frontmatter.")
        return
    try:
        frontmatter = yaml.safe_load(match.group(1))
    except yaml.YAMLError as exc:
        errors.append(f"Invalid YAML frontmatter in '{skill_md.relative_to(plugin_root)}': {exc}")
        return
    if not isinstance(frontmatter, dict):
        errors.append(f"Frontmatter in '{skill_md.relative_to(plugin_root)}' must be a YAML mapping.")
        return
    name = frontmatter.get("name")
    desc = frontmatter.get("description")
    if not isinstance(name, str) or not name.strip():
        errors.append(f"Skill '{skill_md.relative_to(plugin_root)}' is missing frontmatter 'name'.")
    elif not SKILL_NAME_RE.fullmatch(name.strip()) or len(name.strip()) > 64:
        errors.append(
            f"Skill '{skill_md.relative_to(plugin_root)}' has invalid name '{name.strip()}' "
            "(must be lowercase hyphen-case, <= 64 chars)."
        )
    if not isinstance(desc, str) or not desc.strip():
        errors.append(f"Skill '{skill_md.relative_to(plugin_root)}' is missing frontmatter 'description'.")

    openai_yaml = skill_dir / "agents" / "openai.yaml"
    if openai_yaml.exists():
        if openai_yaml.is_symlink() or not openai_yaml.is_file():
            errors.append(f"Skill metadata '{openai_yaml.relative_to(plugin_root)}' must be a regular file.")
            return
        try:
            meta = yaml.safe_load(openai_yaml.read_text(encoding="utf-8-sig"))
        except (OSError, UnicodeDecodeError, yaml.YAMLError) as exc:
            errors.append(f"Invalid YAML in '{openai_yaml.relative_to(plugin_root)}': {exc}")
            return
        if meta is not None and not isinstance(meta, dict):
            errors.append(f"'{openai_yaml.relative_to(plugin_root)}' must contain a YAML mapping.")
            return
        if isinstance(meta, dict) and isinstance(meta.get("interface"), dict):
            for key in ("icon_small", "icon_large"):
                raw_icon = meta["interface"].get(key)
                if isinstance(raw_icon, str) and raw_icon.strip():
                    icon_path = (skill_dir / raw_icon).resolve()
                    allowed_roots = (skill_dir.resolve(), (plugin_root / "assets").resolve())
                    in_bounds = False
                    for allowed_root in allowed_roots:
                        try:
                            icon_path.relative_to(allowed_root)
                            in_bounds = True
                            break
                        except ValueError:
                            continue
                    if not in_bounds:
                        errors.append(
                            f"Skill '{skill_dir.name}' agents/openai.yaml {key} escapes skill/plugin assets: '{raw_icon}'"
                        )
                    elif not icon_path.is_file():
                        errors.append(
                            f"Skill '{skill_dir.name}' agents/openai.yaml {key} target not found: '{raw_icon}'"
                        )


def _validate_skills(plugin_root: Path, manifest: dict[str, Any], errors: list[str]) -> None:
    raw_skills = manifest.get("skills")
    skill_roots: list[Path] = []
    if raw_skills is None:
        default_dir = plugin_root / "skills"
        if default_dir.is_dir() and not default_dir.is_symlink():
            skill_roots.append(default_dir)
    elif isinstance(raw_skills, str):
        resolved = _resolve_relative_path(plugin_root, raw_skills, "manifest.skills", errors)
        if resolved is not None:
            if not resolved.is_dir():
                errors.append(f"manifest.skills directory does not exist: '{raw_skills}'")
            else:
                skill_roots.append(resolved)
    elif isinstance(raw_skills, list):
        for idx, item in enumerate(raw_skills):
            if not isinstance(item, str):
                errors.append(f"manifest.skills[{idx}] must be a relative path string.")
                continue
            resolved = _resolve_relative_path(plugin_root, item, f"manifest.skills[{idx}]", errors)
            if resolved is not None:
                if not resolved.is_dir():
                    errors.append(f"manifest.skills[{idx}] directory does not exist: '{item}'")
                else:
                    skill_roots.append(resolved)
    else:
        errors.append("manifest.skills must be a relative path string or list of relative path strings.")

    for skills_root in skill_roots:
        if (skills_root / "SKILL.md").is_file():
            _validate_skill_dir(skills_root, plugin_root, errors)
            continue
        for child in sorted(skills_root.iterdir(), key=lambda p: p.name):
            if child.name.startswith(".") or not child.is_dir():
                continue
            if (child / "SKILL.md").exists():
                _validate_skill_dir(child, plugin_root, errors)


def _validate_hooks_payload(payload: Any, label: str, errors: list[str]) -> None:
    if not isinstance(payload, dict):
        errors.append(f"{label}: hooks definition must be a JSON object.")
        return
    hooks_map = payload.get("hooks", payload)
    if not isinstance(hooks_map, dict):
        errors.append(f"{label}: 'hooks' field must be a JSON object keyed by hook event.")
        return
    for event_name, entries in hooks_map.items():
        if not isinstance(event_name, str) or not event_name.strip():
            errors.append(f"{label}: hook event name must be a non-empty string.")
            continue
        if not isinstance(entries, list):
            errors.append(f"{label}: hooks['{event_name}'] must be a list.")
            continue
        for idx, entry in enumerate(entries):
            if not isinstance(entry, dict):
                errors.append(f"{label}: hooks['{event_name}'][{idx}] must be an object.")
                continue
            nested = entry.get("hooks")
            if nested is not None:
                if not isinstance(nested, list):
                    errors.append(f"{label}: hooks['{event_name}'][{idx}].hooks must be a list.")
                    continue
                for h_idx, hook_item in enumerate(nested):
                    if not isinstance(hook_item, dict):
                        errors.append(f"{label}: hooks['{event_name}'][{idx}].hooks[{h_idx}] must be an object.")
                        continue
                    hook_type = str(hook_item.get("type") or "command").strip().lower()
                    if hook_type == "command" and not str(hook_item.get("command") or "").strip():
                        errors.append(f"{label}: command hook at hooks['{event_name}'][{idx}].hooks[{h_idx}] is missing 'command'.")
                    elif hook_type == "http" and not str(hook_item.get("url") or "").strip():
                        errors.append(f"{label}: http hook at hooks['{event_name}'][{idx}].hooks[{h_idx}] is missing 'url'.")


def _validate_hooks(plugin_root: Path, manifest: dict[str, Any], errors: list[str]) -> None:
    raw_hooks = manifest.get("hooks")
    if raw_hooks is None:
        default_hooks = plugin_root / "hooks" / "hooks.json"
        if default_hooks.exists():
            if default_hooks.is_symlink() or not default_hooks.is_file():
                errors.append("hooks/hooks.json must be a regular file.")
                return
            try:
                payload = json.loads(default_hooks.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                errors.append(f"Invalid JSON in hooks/hooks.json: {exc}")
                return
            _validate_hooks_payload(payload, "hooks/hooks.json", errors)
        return
    if isinstance(raw_hooks, str):
        resolved = _resolve_relative_path(plugin_root, raw_hooks, "manifest.hooks", errors)
        if resolved is None:
            return
        if not resolved.is_file():
            errors.append(f"manifest.hooks file does not exist: '{raw_hooks}'")
            return
        try:
            payload = json.loads(resolved.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            errors.append(f"Invalid JSON in manifest.hooks '{raw_hooks}': {exc}")
            return
        _validate_hooks_payload(payload, raw_hooks, errors)
    elif isinstance(raw_hooks, dict):
        _validate_hooks_payload(raw_hooks, "manifest.hooks", errors)
    else:
        errors.append("manifest.hooks must be a relative JSON path string or an inline hooks object.")


def _validate_mcp_map(servers: Any, label: str, errors: list[str]) -> None:
    if not isinstance(servers, dict):
        errors.append(f"{label}: MCP servers config must be a JSON object.")
        return
    if "mcpServers" in servers and isinstance(servers["mcpServers"], dict):
        servers = servers["mcpServers"]
    for server_name, config in servers.items():
        if not isinstance(server_name, str) or not server_name.strip():
            errors.append(f"{label}: MCP server name must be a non-empty string.")
            continue
        if not isinstance(config, dict):
            errors.append(f"{label}: MCP server '{server_name}' must be an object.")
            continue
        transport = config.get("transport") or config.get("type")
        if transport is not None:
            if not isinstance(transport, str) or transport.strip().lower() not in VALID_MCP_TRANSPORTS:
                errors.append(
                    f"{label}: MCP server '{server_name}' has unsupported transport '{transport}' "
                    f"(allowed: {', '.join(sorted(VALID_MCP_TRANSPORTS))})."
                )
        has_command = isinstance(config.get("command"), str) and bool(config["command"].strip())
        has_url = isinstance(config.get("url"), str) and config["url"].strip().startswith(("http://", "https://"))
        if not has_command and not has_url:
            errors.append(
                f"{label}: MCP server '{server_name}' must define a non-empty 'command' or an http(s) 'url'."
            )
        if "args" in config and (
            not isinstance(config["args"], list) or not all(isinstance(a, str) for a in config["args"])
        ):
            errors.append(f"{label}: MCP server '{server_name}' field 'args' must be a list of strings.")
        if "env" in config and (
            not isinstance(config["env"], dict)
            or not all(isinstance(k, str) and isinstance(v, str) for k, v in config["env"].items())
        ):
            errors.append(f"{label}: MCP server '{server_name}' field 'env' must be a string-to-string object.")


def _validate_mcp(
    plugin_root: Path,
    manifest: dict[str, Any],
    errors: list[str],
    *,
    default_filename: str = ".mcp.json",
) -> None:
    raw_mcp = manifest.get("mcpServers") if "mcpServers" in manifest else manifest.get("mcp_servers")
    if raw_mcp is None:
        default_mcp = plugin_root / default_filename
        if default_mcp.exists():
            if default_mcp.is_symlink() or not default_mcp.is_file():
                errors.append(f"{default_filename} must be a regular file.")
                return
            try:
                payload = json.loads(default_mcp.read_text(encoding="utf-8"))
            except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                errors.append(f"Invalid JSON in {default_filename}: {exc}")
                return
            _validate_mcp_map(payload, default_filename, errors)
        return
    if isinstance(raw_mcp, str):
        resolved = _resolve_relative_path(plugin_root, raw_mcp, "manifest.mcpServers", errors)
        if resolved is None:
            return
        if not resolved.is_file():
            errors.append(f"manifest.mcpServers file does not exist: '{raw_mcp}'")
            return
        try:
            payload = json.loads(resolved.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            errors.append(f"Invalid JSON in manifest.mcpServers '{raw_mcp}': {exc}")
            return
        _validate_mcp_map(payload, raw_mcp, errors)
    elif isinstance(raw_mcp, dict):
        _validate_mcp_map(raw_mcp, "manifest.mcpServers", errors)
    else:
        errors.append("manifest.mcpServers must be a relative JSON path string or an inline server map.")


def _validate_interface_assets(
    resolved_root: Path,
    interface: Any,
    label: str,
    errors: list[str],
) -> None:
    if interface is None:
        return
    if not isinstance(interface, dict):
        errors.append(f"{label} must be a JSON object.")
        return
    for asset_key in ("logo", "logoDark", "composerIcon"):
        raw_asset = interface.get(asset_key)
        if raw_asset is None:
            continue
        if not isinstance(raw_asset, str):
            errors.append(f"{label}.{asset_key} must be a relative path string.")
            continue
        resolved_asset = _resolve_relative_path(
            resolved_root, raw_asset, f"{label}.{asset_key}", errors
        )
        if resolved_asset is not None and not resolved_asset.is_file():
            errors.append(f"{label}.{asset_key} file does not exist: '{raw_asset}'")


def _validate_relative_path_list(
    resolved_root: Path,
    raw_value: Any,
    label: str,
    errors: list[str],
) -> None:
    if raw_value is None:
        return
    if isinstance(raw_value, str):
        _resolve_relative_path(resolved_root, raw_value, label, errors)
    elif isinstance(raw_value, list):
        for idx, item in enumerate(raw_value):
            if not isinstance(item, str):
                errors.append(f"{label}[{idx}] must be a relative path string.")
            else:
                _resolve_relative_path(resolved_root, item, f"{label}[{idx}]", errors)
    else:
        errors.append(f"{label} must be a relative path string or list of relative path strings.")


def _validate_agent_plugin_manifest(
    resolved_root: Path,
    manifest: dict[str, Any],
    errors: list[str],
) -> str:
    raw_schema = manifest.get("$schema")
    if raw_schema not in SUPPORTED_AGENT_PLUGIN_SCHEMA_URIS:
        errors.append(
            f"unsupported Agent Plugins schema {raw_schema!r}; expected {AGENT_PLUGIN_SCHEMA_URI!r}."
        )

    raw_name = manifest.get("name")
    plugin_name = raw_name if isinstance(raw_name, str) else ""
    if not _is_valid_agent_plugin_name(raw_name):
        errors.append(
            f"invalid Agent Plugins name {raw_name!r}; use lowercase letters, numbers, dots, or hyphens "
            "(no underscores, '--', or '..', max 64 bytes)."
        )

    for field in AGENT_PLUGIN_STRING_FIELDS:
        if field in manifest and not isinstance(manifest[field], str):
            errors.append(f"Agent Plugins '{field}' must be a string when present.")

    if "keywords" in manifest:
        keywords = manifest["keywords"]
        if not isinstance(keywords, list) or not all(isinstance(k, str) for k in keywords):
            errors.append("Agent Plugins 'keywords' must be a list of strings when present.")

    if "author" in manifest:
        author = manifest["author"]
        if not isinstance(author, dict):
            errors.append("Agent Plugins 'author' must be a JSON object when present.")
        else:
            unknown_author = sorted(set(author) - AGENT_PLUGIN_AUTHOR_FIELDS)
            if unknown_author:
                errors.append(
                    f"Agent Plugins 'author' contains unsupported field(s): {', '.join(unknown_author)} "
                    "(allowed: name, email, url)."
                )
            for key, value in author.items():
                if key in AGENT_PLUGIN_AUTHOR_FIELDS and not isinstance(value, str):
                    errors.append(f"Agent Plugins 'author.{key}' must be a string when present.")

    com_openai: dict[str, Any] | None = None
    extensions = manifest.get("extensions")
    if isinstance(extensions, dict):
        raw_openai_ext = extensions.get("com.openai")
        if isinstance(raw_openai_ext, dict):
            com_openai = raw_openai_ext

    if com_openai is not None:
        _validate_interface_assets(
            resolved_root, com_openai.get("interface"), "manifest.extensions.com.openai.interface", errors
        )
        _validate_relative_path_list(
            resolved_root, com_openai.get("apps"), "manifest.extensions.com.openai.apps", errors
        )
        onboarding = com_openai.get("onboardingSkill") or com_openai.get("onboarding_skill")
        if onboarding is not None:
            if not isinstance(onboarding, str):
                errors.append("manifest.extensions.com.openai.onboardingSkill must be a relative path string.")
            else:
                _resolve_relative_path(
                    resolved_root, onboarding, "manifest.extensions.com.openai.onboardingSkill", errors
                )
        _validate_hooks(resolved_root, com_openai, errors)
    else:
        _validate_hooks(resolved_root, {}, errors)

    # Agent Plugins v1 fixes component locations to `./skills` and `./mcp.json`.
    _validate_skills(resolved_root, {}, errors)
    _validate_mcp(resolved_root, {}, errors, default_filename="mcp.json")
    return plugin_name


def _validate_marketplace(marketplace_path: Path, plugin_root: Path, plugin_name: str, errors: list[str]) -> None:
    if marketplace_path.is_symlink() or not marketplace_path.is_file():
        errors.append(f"Marketplace manifest '{marketplace_path}' must be a regular file.")
        return
    try:
        data = json.loads(marketplace_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        errors.append(f"Invalid JSON in marketplace manifest '{marketplace_path}': {exc}")
        return
    if not isinstance(data, dict):
        errors.append("Marketplace manifest must be a JSON object.")
        return
    if not isinstance(data.get("name"), str) or not PLUGIN_NAME_RE.fullmatch(data["name"].strip()):
        errors.append("Marketplace manifest requires a valid lowercase 'name'.")
    plugins = data.get("plugins")
    if not isinstance(plugins, list) or not plugins:
        errors.append("Marketplace manifest 'plugins' must be a non-empty list.")
        return
    marketplace_root = marketplace_path.parent
    if marketplace_root.name in PLUGIN_MANIFEST_DIRECTORIES or marketplace_root.name == "plugins":
        marketplace_root = marketplace_root.parent
        if marketplace_root.name == ".agents":
            marketplace_root = marketplace_root.parent
    matched = False
    for idx, entry in enumerate(plugins):
        if not isinstance(entry, dict):
            errors.append(f"marketplace.plugins[{idx}] must be an object.")
            continue
        entry_name = str(entry.get("name") or "").strip()
        if not PLUGIN_NAME_RE.fullmatch(entry_name):
            errors.append(f"marketplace.plugins[{idx}] has invalid 'name': '{entry_name}'.")
        source = entry.get("source")
        if not isinstance(source, dict):
            errors.append(f"marketplace.plugins[{idx}] requires a 'source' object.")
            continue
        if source.get("source") in {"local", "directory"}:
            raw_path = source.get("path")
            if not isinstance(raw_path, str):
                errors.append(f"marketplace.plugins[{idx}].source.path must be a string.")
            else:
                resolved = _resolve_relative_path(
                    marketplace_root, raw_path, f"marketplace.plugins[{idx}].source.path", errors
                )
                if resolved is not None and resolved == plugin_root.resolve() and entry_name == plugin_name:
                    matched = True
    if plugin_name and not matched:
        errors.append(
            f"Marketplace manifest '{marketplace_path}' does not list plugin '{plugin_name}' pointing to '{plugin_root.resolve()}'."
        )


def validate_plugin(plugin_dir: str | Path, *, marketplace: str | Path | None = None) -> tuple[bool, list[str], Path]:
    plugin_root = Path(plugin_dir).expanduser()
    errors: list[str] = []
    if not plugin_root.exists():
        return False, [f"Plugin directory does not exist: '{plugin_root}'"], plugin_root
    if plugin_root.is_symlink() or not plugin_root.is_dir():
        return False, [f"Plugin path must be a real directory (not a symlink): '{plugin_root}'"], plugin_root

    resolved_root = plugin_root.resolve()
    _validate_no_escaping_symlinks(resolved_root, errors)

    manifest_path, manifest_format = _find_manifest(resolved_root, errors)
    if manifest_path is None:
        return False, errors, resolved_root

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        errors.append(f"Invalid JSON in '{manifest_path.relative_to(resolved_root)}': {exc}")
        return False, errors, resolved_root

    if not isinstance(manifest, dict):
        errors.append(f"Manifest '{manifest_path.relative_to(resolved_root)}' must be a JSON object.")
        return False, errors, resolved_root

    if manifest_format == "agent_plugin":
        plugin_name = _validate_agent_plugin_manifest(resolved_root, manifest, errors)
    else:
        raw_name = manifest.get("name")
        plugin_name = raw_name.strip() if isinstance(raw_name, str) else ""
        if not plugin_name or not PLUGIN_NAME_RE.fullmatch(plugin_name):
            errors.append(
                f"Manifest 'name' must match {PLUGIN_NAME_RE.pattern!r}, got {raw_name!r}."
            )

        if "description" in manifest and manifest["description"] is not None:
            if not isinstance(manifest["description"], str):
                errors.append("Manifest 'description' must be a string when present.")

        version = manifest.get("version")
        if version is not None and (not isinstance(version, str) or not SEMVER_RE.fullmatch(version.strip())):
            errors.append(f"Manifest 'version' must be a valid version string (e.g. '0.1.0'), got {version!r}.")

        _validate_interface_assets(resolved_root, manifest.get("interface"), "manifest.interface", errors)
        _validate_skills(resolved_root, manifest, errors)
        _validate_hooks(resolved_root, manifest, errors)
        _validate_mcp(resolved_root, manifest, errors)

    if marketplace is not None:
        _validate_marketplace(Path(marketplace).expanduser(), resolved_root, plugin_name, errors)

    return len(errors) == 0, errors, resolved_root


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Validate a MiniCode / Codex-compatible plugin directory.",
    )
    parser.add_argument("plugin_dir", help="Path to the plugin directory to validate")
    parser.add_argument(
        "--marketplace",
        default=None,
        help="Optional path to a marketplace.json referencing this plugin",
    )
    args = parser.parse_args(argv)

    ok, errors, resolved_root = validate_plugin(args.plugin_dir, marketplace=args.marketplace)
    if ok:
        print(f"Plugin validation passed: {resolved_root}")
        return 0
    for err in errors:
        print(f"[ERROR] {err}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
