"""Codex agent-role TOML layers and bounded child configuration.

The reference is codex-rs/agent-roles and core/src/agent/{role,child_config}.
Markdown Agent definitions remain addressable as legacy user configuration.
"""

from __future__ import annotations

import logging
import os
import re
import tomllib
from copy import deepcopy
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any

from backend.config_layers import (
    _KNOWN_TOP_LEVEL_CONFIG_KEYS,
    ConfigLayer,
    ConfigLayerSource,
    ConfigLayerStack,
)
from backend.feature_flags import FeatureFlags
from backend.llm.model_request_policy import source_model_request_capabilities
from backend.agent.agent_registry import DEFAULT_AGENT_NICKNAMES

logger = logging.getLogger(__name__)
SOURCE_ROLE_NAMES = frozenset({"default", "explorer", "worker"})
BOUNDED_ROLE_FEATURES = frozenset({"shell_tool", "apps", "plugins", "memories", "request_permissions_tool"})
_ROLE_FEATURE_ALIASES = {"memory_tool": "memories", "connectors": "apps"}
_AGENTS_SETTINGS = frozenset({"enabled", "interrupt_message", "max_threads", "max_depth", "max_concurrent_threads_per_session", "job_max_runtime_seconds", "default_subagent_model", "default_subagent_reasoning_effort"})
_ALLOWED_ROLE_DECLARATION_KEYS = frozenset({"description", "nickname_candidates", "config_file"})
_ALLOWED_ROLE_FILE_KEYS = frozenset({"name", "description", "nickname_candidates"}) | _KNOWN_TOP_LEVEL_CONFIG_KEYS


@dataclass(frozen=True)
class SourceAgentRole:
    name: str
    description: str
    config_file: Path | None = None
    nickname_candidates: tuple[str, ...] | None = None
    overrides: dict[str, Any] = field(default_factory=dict)

    @property
    def model(self) -> str:
        return self.overrides.get("model", "")

    @property
    def effort(self) -> str:
        return self.overrides.get("model_reasoning_effort", "")

    @property
    def prompt(self) -> str:
        # Role instructions are developer messages, never part of the user's task.
        return ""


def source_agent_nickname_candidates(roles: dict[str, SourceAgentRole], role_name: str | None) -> tuple[str, ...]:
    role = roles.get(role_name or "default")
    return role.nickname_candidates if role is not None and role.nickname_candidates is not None else DEFAULT_AGENT_NICKNAMES


def _description(raw: Any, label: str) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(f"{label} cannot be blank")
    return raw.strip()


def _nicknames(raw: Any, label: str) -> tuple[str, ...] | None:
    if raw is None:
        return None
    if not isinstance(raw, list) or not raw or any(not isinstance(value, str) for value in raw):
        raise ValueError(f"{label} must contain at least one name")
    names = tuple(value.strip() for value in raw)
    if any(not name or re.fullmatch(r"[A-Za-z0-9 _-]+", name) is None for name in names) or len(set(names)) != len(names):
        raise ValueError(f"{label} requires unique, non-blank ASCII names")
    return names


def _bounded_overrides(raw: dict[str, Any], base: Path) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for name in ("developer_instructions", "model", "model_reasoning_effort", "model_reasoning_summary", "model_verbosity", "personality", "service_tier"):
        if name in raw:
            value = raw[name]
            if not isinstance(value, str):
                raise ValueError(f"{name} must be a string")
            if name == "developer_instructions" and not value.strip():
                raise ValueError("developer_instructions cannot be blank")
            values = {"model_reasoning_summary": {"auto", "concise", "detailed", "none"},
                "model_verbosity": {"low", "medium", "high"}, "personality": {"none", "friendly", "pragmatic"}}
            if name in values and value not in values[name]:
                raise ValueError(f"invalid {name}: {value!r}")
            result[name] = value
    raw_features = raw.get("features", {})
    if not isinstance(raw_features, dict):
        raise ValueError("features must be a TOML table")
    features = {}
    for raw_name, enabled in raw_features.items():
        name = _ROLE_FEATURE_ALIASES.get(raw_name, raw_name)
        if name in BOUNDED_ROLE_FEATURES and not isinstance(enabled, bool):
            raise ValueError(f"features.{raw_name} must be a boolean")
        if name in BOUNDED_ROLE_FEATURES and enabled is False:
            features[name] = False
    if features:
        result["features"] = features
    skills = raw.get("skills", {})
    if not isinstance(skills, dict) or not isinstance(skills.get("config", []), list):
        raise ValueError("skills must be a TOML table with a config array")
    if not isinstance(skills.get("bundled", {}), dict) or not isinstance(skills.get("bundled", {}).get("enabled", True), bool):
        raise ValueError("skills.bundled requires an enabled boolean")
    if "include_instructions" in skills and not isinstance(skills["include_instructions"], bool):
        raise ValueError("skills.include_instructions must be a boolean")
    disabled = []
    for entry in skills.get("config", []):
        if not isinstance(entry, dict) or not isinstance(entry.get("enabled"), bool):
            raise ValueError("skills.config entries require an enabled boolean")
        if any(entry.get(key) is not None and not isinstance(entry[key], str) for key in ("path", "name")):
            raise ValueError("skills.config path and name must be strings")
        if entry["enabled"] is not False:
            continue
        selector: dict[str, Any] = {"enabled": False}
        if entry.get("path") is not None:
            selector["path"] = str((base / entry["path"]).resolve())
        if entry.get("name") is not None:
            selector["name"] = entry["name"]
        disabled.append(selector)
    projected_skills: dict[str, Any] = {}
    if disabled:
        projected_skills["config"] = disabled
    if skills.get("bundled", {}).get("enabled") is False:
        projected_skills["bundled"] = {"enabled": False}
    if skills.get("include_instructions") is False:
        projected_skills["include_instructions"] = False
    if projected_skills:
        result["skills"] = projected_skills
    return result


def _assert_no_symlink_components(path: Path, *, root: Path | None = None) -> None:
    """Reject symlinks on the target file and any intermediate path within `root`."""
    if path.is_symlink():
        raise ValueError(f"agent role file cannot be a symlink: {path}")
    if root is not None:
        resolved_root = root.resolve()
        try:
            rel = path.relative_to(root)
        except ValueError:
            rel = None
        if rel is not None:
            cursor = root
            for part in rel.parts:
                cursor = cursor / part
                if cursor.is_symlink():
                    raise ValueError(f"agent role path contains symlink component: {cursor}")
        resolved_target = path.resolve()
        try:
            resolved_target.relative_to(resolved_root)
        except ValueError as exc:
            raise ValueError(
                f"agent role file {path} escapes allowed directory {resolved_root}"
            ) from exc


def _read_role_file_text(
    path: Path,
    *,
    allowed_root: Path | None = None,
    filesystem: Any = None,
) -> str:
    """Read a role TOML file via ExecutorFileSystem when provided or O_NOFOLLOW locally."""
    if filesystem is not None:
        for attr in ("read_file_text", "read_text"):
            reader = getattr(filesystem, attr, None)
            if callable(reader):
                return str(reader(str(path)))
        read_bytes = getattr(filesystem, "read_file", None)
        if callable(read_bytes):
            raw_bytes = read_bytes(str(path))
            return raw_bytes.decode("utf-8") if isinstance(raw_bytes, (bytes, bytearray)) else str(raw_bytes)
    _assert_no_symlink_components(path, root=allowed_root)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(str(path), flags)
    try:
        fh = os.fdopen(fd, "rb")
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise
    with fh:
        return fh.read().decode("utf-8")


def read_role_file(
    path: Path,
    *,
    name_hint: str | None = None,
    allowed_root: Path | None = None,
    filesystem: Any = None,
) -> SourceAgentRole:
    raw = tomllib.loads(_read_role_file_text(path, allowed_root=allowed_root, filesystem=filesystem))
    unknown_keys = sorted(str(key) for key in raw.keys() if str(key) not in _ALLOWED_ROLE_FILE_KEYS)
    if unknown_keys:
        raise ValueError(
            f"agent role file at {path} contains unknown field(s): {', '.join(unknown_keys)}"
        )
    name = raw.get("name", "")
    if not isinstance(name, str):
        raise ValueError(f"{path}.name must be a string")
    name = name.strip() or name_hint
    if name is None:
        raise ValueError(f"agent role file at {path} must define a non-empty name")
    if name_hint is None and "developer_instructions" not in raw:
        raise ValueError(f"agent role file at {path} must define developer_instructions")
    resolved_path = path if filesystem is not None else path.resolve()
    return SourceAgentRole(name, _description(raw.get("description"), f"{path}.description") or "", resolved_path,
        _nicknames(raw.get("nickname_candidates"), f"{path}.nickname_candidates"), _bounded_overrides(raw, resolved_path.parent))


def _layer_folder(layer: ConfigLayer) -> Path | None:
    source = layer.source
    if source.project_config_folder:
        return Path(source.project_config_folder)
    return Path(source.file).parent if source.file else None


def _discover_role_toml_paths(agents_dir: Path, *, filesystem: Any = None) -> list[Path]:
    if filesystem is not None:
        list_fn = getattr(filesystem, "list_files", None) or getattr(filesystem, "glob", None)
        if callable(list_fn):
            try:
                entries = list_fn(str(agents_dir), "*.toml")
                return sorted(Path(str(entry)) for entry in entries if str(entry).endswith(".toml"))
            except Exception as exc:
                logger.warning("Failed to list remote agent roles in %s: %s", agents_dir, exc)
                return []
    if not agents_dir.is_dir() or agents_dir.is_symlink():
        return []
    discovered: list[Path] = []
    for root_str, dirnames, filenames in os.walk(agents_dir, followlinks=False):
        root_path = Path(root_str)
        # Prune symlinked directories so traversal cannot escape agents_dir.
        dirnames[:] = sorted(d for d in dirnames if not (root_path / d).is_symlink())
        for filename in sorted(filenames):
            if not filename.endswith(".toml"):
                continue
            discovered.append(root_path / filename)
    return discovered


def load_source_agent_roles(
    stack: ConfigLayerStack | None,
    *,
    filesystem: Any = None,
) -> dict[str, SourceAgentRole]:
    if stack is None:
        return {}
    roles: dict[str, SourceAgentRole] = {}
    for layer in stack.get_layers():
        folder = _layer_folder(layer)
        layer_roles: dict[str, SourceAgentRole] = {}
        declared_files: set[Path] = set()
        raw_agents = layer.config.get("agents")
        if raw_agents is None:
            agents_table: dict[str, Any] = {}
        elif not isinstance(raw_agents, dict):
            logger.warning(
                "Ignoring malformed agent role definition: agents table in %s must be a TOML table, got %s",
                layer.source.display(),
                type(raw_agents).__name__,
            )
            agents_table = {}
        else:
            agents_table = raw_agents
        for declared_name, declaration in agents_table.items():
            if declared_name in _AGENTS_SETTINGS:
                continue
            try:
                if not isinstance(declaration, dict):
                    raise ValueError(f"agents.{declared_name} must be a TOML table")
                unknown_decl = sorted(
                    str(key) for key in declaration.keys() if str(key) not in _ALLOWED_ROLE_DECLARATION_KEYS
                )
                if unknown_decl:
                    raise ValueError(
                        f"agents.{declared_name} contains unknown field(s): {', '.join(unknown_decl)}"
                    )
                description = _description(declaration.get("description"), f"agents.{declared_name}.description")
                nicknames = _nicknames(declaration.get("nickname_candidates"), f"agents.{declared_name}.nickname_candidates")
                config_file = declaration.get("config_file")
                if config_file is not None:
                    if not isinstance(config_file, str) or not config_file.strip():
                        raise ValueError(f"agents.{declared_name}.config_file must be a non-empty string")
                    path = Path(config_file)
                    if not path.is_absolute():
                        if folder is None:
                            raise ValueError("relative agent config_file requires a config folder")
                        path = folder / path
                    role = read_role_file(path, name_hint=declared_name, filesystem=filesystem)
                    role = replace(role, description=role.description or description or "", nickname_candidates=role.nickname_candidates or nicknames)
                    declared_files.add(role.config_file or path)
                else:
                    role = SourceAgentRole(declared_name, description or "", nickname_candidates=nicknames)
                if role.name in layer_roles:
                    raise ValueError(f"duplicate agent role name {role.name!r} declared in the same config layer")
                layer_roles[role.name] = role
            except (OSError, TypeError, ValueError, tomllib.TOMLDecodeError) as error:
                logger.warning("Ignoring malformed agent role definition: %s", error)
        agents_dir = folder / "agents" if folder is not None else None
        if agents_dir is not None:
            for path in _discover_role_toml_paths(agents_dir, filesystem=filesystem):
                resolved_candidate = path if filesystem is not None else path.resolve()
                if resolved_candidate in declared_files:
                    continue
                try:
                    role = read_role_file(path, allowed_root=agents_dir, filesystem=filesystem)
                    if role.name in layer_roles:
                        raise ValueError(f"duplicate agent role name {role.name!r} discovered in {agents_dir}")
                    layer_roles[role.name] = role
                except (OSError, TypeError, ValueError, tomllib.TOMLDecodeError) as error:
                    logger.warning("Ignoring malformed agent role definition: %s", error)
        for name, role in layer_roles.items():
            previous = roles.get(name)
            if previous is not None:
                role = replace(role, description=role.description or previous.description,
                    config_file=role.config_file or previous.config_file,
                    nickname_candidates=role.nickname_candidates or previous.nickname_candidates,
                    overrides=role.overrides if role.config_file is not None else previous.overrides)
            if not role.description:
                logger.warning("Ignoring malformed agent role definition: agent role %r must define a description", name)
                continue
            roles[name] = role
    return roles


def discover_execution_agents(workspace_root: str | Path | None = None, *, config: Any = None) -> dict[str, Any]:
    from backend.agents.loader import discover_agents
    from backend.config import load_config

    config = config if config is not None else load_config(cwd=workspace_root, resolve_credentials=False)
    legacy = discover_agents(workspace_root, config_stack=config.config_layer_stack)
    names = {name: definition for name, definition in legacy.items() if name not in SOURCE_ROLE_NAMES}
    names.update({f"legacy:{name}": definition for name, definition in legacy.items() if name in SOURCE_ROLE_NAMES})
    return {**names, **load_source_agent_roles(config.config_layer_stack)}


def get_execution_agent(name: str, workspace_root: str | Path | None = None, *, config: Any = None) -> Any:
    return discover_execution_agents(workspace_root, config=config).get(name)


def source_multi_agent_version_override(
    config: Any, *, effective_agents: dict[str, Any] | None = None,
) -> str | None:
    if config.feature_flags.enabled("multi_agent_v2"):
        return "v2"
    if effective_agents is None:
        effective = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
        effective_agents = effective.get("agents", {})
    if not effective_agents.get("enabled", True):
        return "disabled"
    return None


def _model_multi_agent_version(config: Any, *, model: str, definition: Any) -> str:
    model_version = source_model_request_capabilities(model or config.llm.model, definition).get("multi_agent_version")
    return model_version or ("v1" if config.feature_flags.enabled("multi_agent") else "disabled")


def source_spawn_version(config: Any, *, model: str = "", definition: Any = None) -> str:
    return source_multi_agent_version_override(config) or _model_multi_agent_version(
        config, model=model, definition=definition,
    )


def source_agent_options(config: Any, *, model: str = "", definition: Any = None, version: str = "") -> dict[str, Any]:
    """Resolve the Source agent settings at the captured configuration boundary."""
    effective = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    agents = effective.get("agents", {})
    declared = effective.get("features", {}).get("multi_agent_v2")
    options = declared if isinstance(declared, dict) else {}
    version = (
        source_multi_agent_version_override(config, effective_agents=agents)
        or version
        or _model_multi_agent_version(config, model=model, definition=definition)
    )
    enabled = version != "disabled"
    if version == "v2" and "max_concurrent_threads_per_session" in agents and (
            type(agents["max_concurrent_threads_per_session"]) is not int or agents["max_concurrent_threads_per_session"] < 1):
        raise ValueError("agents.max_concurrent_threads_per_session must be a positive integer")
    total = (options.get("max_concurrent_threads_per_session",
        agents["max_concurrent_threads_per_session"] + 1 if "max_concurrent_threads_per_session" in agents else 4)
        if version == "v2" else agents.get("max_concurrent_threads_per_session", agents.get("max_threads", 6)))
    if isinstance(total, bool) or not isinstance(total, int) or total < 1:
        raise ValueError("agents.max_concurrent_threads_per_session must be a positive integer")
    limits = {name: options.get(name, default) for name, default in (
        ("min_wait_timeout_ms", 10_000), ("max_wait_timeout_ms", 3_600_000), ("default_wait_timeout_ms", 30_000))}
    if any(isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 3_600_000 for value in limits.values()):
        raise ValueError("multi_agent_v2 wait timeouts must be integers between 0 and 3600000")
    if not limits["min_wait_timeout_ms"] <= limits["default_wait_timeout_ms"] <= limits["max_wait_timeout_ms"]:
        raise ValueError("multi_agent_v2 wait timeouts require min <= default <= max")
    presentation = {name: options.get(name, default) for name, default in (
        ("hide_spawn_agent_metadata", True), ("expose_spawn_agent_model_overrides", True),
        ("wait_agent_enabled", True), ("disable_direct_message", False), ("non_code_mode_only", True),
        ("message_board_in_memory", False))}
    if any(not isinstance(value, bool) for value in presentation.values()):
        raise ValueError("multi_agent_v2 presentation settings must be booleans")
    text_options = {name: options.get(name, default) for name, default in (
        ("tool_namespace", "collaboration"), ("usage_hint_text", None),
        ("root_agent_usage_hint_text", None), ("subagent_usage_hint_text", None),
        ("subagent_developer_instructions", None), ("multi_agent_mode_hint_text", None))}
    if any(value is not None and not isinstance(value, str) for value in text_options.values()):
        raise ValueError("multi_agent_v2 namespace and usage hint must be strings")
    if text_options["tool_namespace"] is None:
        text_options["tool_namespace"] = "collaboration"
    namespace = text_options["tool_namespace"]
    if not namespace:
        raise ValueError("features.multi_agent_v2.tool_namespace must not be empty")
    if namespace.strip() != namespace:
        raise ValueError("features.multi_agent_v2.tool_namespace must not have leading or trailing whitespace")
    if re.fullmatch(r"[a-zA-Z0-9_-]+", namespace) is None:
        raise ValueError("features.multi_agent_v2.tool_namespace must match ^[a-zA-Z0-9_-]+$")
    if len(namespace) > 64:
        raise ValueError("features.multi_agent_v2.tool_namespace must be at most 64 characters")
    if namespace == "mcp" or namespace.startswith("mcp__") or namespace in {
            "api_tool", "browser", "computer", "container", "file_search", "functions", "image_gen", "multi_tool_use",
            "python", "python_user_visible", "submodel_delegator", "terminal", "tool_search", "web"}:
        raise ValueError(f"features.multi_agent_v2.tool_namespace uses a reserved namespace: {namespace}")
    return {"version": version, "enabled": enabled, "max_children": total - 1 if version == "v2" else total,
        "max_depth": agents.get("max_depth", 1), "interrupt_message": agents.get("interrupt_message", True),
        "expose_agent_type": version == "v2" and bool(load_source_agent_roles(config.config_layer_stack)),
        "message_board_backend": "remote" if options.get("message_board_remote") is not None
            else "in_memory" if presentation["message_board_in_memory"] else "local",
        "message_board_enabled": version == "v2" and enabled
            and config.feature_flags.enabled("multi_agent_v2") and config.feature_flags.enabled("agent_message_board"),
        "omit_update_plan_instructions": not effective.get("tools", {}).get("update_plan", {}).get("enabled", False)
            and effective.get("model_catalog") is None,
        **limits, **presentation, **text_options}


def is_legacy_read_only_role(name: str, workspace_root: str | Path | None = None, *, config: Any = None) -> bool:
    return name in {"explore", "plan"} and not isinstance(get_execution_agent(name, workspace_root, config=config), SourceAgentRole)


def source_child_role(config: Any, *, role_name: str, role_requested: bool, fork_turns: str, version: str | None = None) -> dict[str, Any]:
    full_history = fork_turns == "all"
    version = version or source_spawn_version(config)
    if version == "v1" and full_history and role_requested:
        raise ValueError("Full-history forked agents inherit the parent agent type; omit agent_type, or spawn without a full-history fork.")
    if full_history and not (version == "v2" and role_requested):
        return {}
    role = load_source_agent_roles(config.config_layer_stack).get(role_name)
    return deepcopy(role.overrides) if role is not None else {}


def project_role_config(config: Any, overrides: dict[str, Any]) -> Any:
    """Apply one session layer without replacing parent-owned permissions."""
    if not overrides:
        return config
    stack = config.config_layer_stack
    if stack is None:
        stack = ConfigLayerStack(())
    role_layer = ConfigLayer(ConfigLayerSource("session_flags"), overrides)
    layers = list(stack.layers)
    index = next((index for index, layer in enumerate(layers) if layer.source.precedence > role_layer.source.precedence), len(layers))
    layers.insert(index, role_layer)
    flags = {**config.feature_flags.flags, **overrides.get("features", {})}
    return replace(config, config_layer_stack=replace(stack, layers=tuple(layers)), feature_flags=FeatureFlags(flags))


def inherit_role_restrictions(config: Any, overrides: dict[str, Any]) -> dict[str, Any]:
    """Retain all parent role restrictions through fresh spawn and cold resume."""
    parent = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    inherited = {key: deepcopy(parent[key]) for key in ("developer_instructions", "model_reasoning_summary", "model_verbosity", "personality", "service_tier") if key in parent}
    features = {name: False for name, enabled in config.feature_flags.flags.items() if name in BOUNDED_ROLE_FEATURES and enabled is False}
    features.update(overrides.get("features", {}))
    if features:
        inherited["features"] = features
    parent_skills = parent.get("skills", {})
    child_skills = overrides.get("skills", {})
    skills: dict[str, Any] = {}
    disabled = {(entry.get("path"), entry.get("name")): deepcopy(entry) for entry in [*parent_skills.get("config", []), *child_skills.get("config", [])] if entry["enabled"] is False}
    if disabled:
        skills["config"] = list(disabled.values())
    if parent_skills.get("bundled", {}).get("enabled") is False or child_skills.get("bundled", {}).get("enabled") is False:
        skills["bundled"] = {"enabled": False}
    if parent_skills.get("include_instructions") is False or child_skills.get("include_instructions") is False:
        skills["include_instructions"] = False
    inherited.update({key: deepcopy(value) for key, value in overrides.items() if key not in {"features", "skills"}})
    if skills:
        inherited["skills"] = skills
    return inherited


def role_tool_denials(overrides: dict[str, Any], registry: Any) -> list[str]:
    disabled = overrides.get("features", {})
    denied: list[str] = []
    for name in registry.list_tools():
        spec = registry.get_tool_spec(name)
        owner = registry.get_tool_owner(name) or ""
        if ((disabled.get("shell_tool") is False and (spec.capability.startswith("shell.") or name == "monitor"))
            or (disabled.get("memories") is False and (spec.toolset == "memory" or spec.namespace == "memories" or spec.capability.startswith("memory.") or name.startswith(("memory_", "memories."))))
            or (disabled.get("request_permissions_tool") is False and name == "request_permissions")
            or (disabled.get("plugins") is False and (owner.startswith("plugin:") or owner.startswith("mcp:plugin:")))
            or (disabled.get("apps") is False and (spec.toolset == "apps" or owner.startswith("app:") or owner.startswith("mcp:codex_apps")))):
            denied.append(name)
    return denied
