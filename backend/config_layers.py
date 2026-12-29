from __future__ import annotations

import copy
import hashlib
import json
import os
import re
import sys
try:
    import tomllib
except ModuleNotFoundError:  # pragma: no cover - Python <3.11 fallback
    import tomli as tomllib  # type: ignore[no-redef]
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from backend.config_requirements import (
    ConfigRequirements,
    ConfigRequirementsError,
    RequirementsLayerEntry,
    load_config_requirements,
)
from backend.runtime_env import ShellEnvironmentPolicy, ShellEnvironmentPolicyError
from backend.workspace.path_filters import is_local_filename
from backend.feature_flags import (
    _FEATURE_KEY_ALIASES,
    DEFAULT_FEATURE_FLAGS,
    normalize_feature_config,
)
from backend.memory.settings import normalize_memory_config


MANAGED_CONFIG_SOURCE_KINDS = frozenset({
    "policy", "mdm", "enterprise_managed",
    "legacy_managed_config_file", "legacy_managed_config_mdm",
})
LEGACY_POLICY_SOURCE_KINDS = frozenset({
    "policy", "legacy_managed_config_file", "legacy_managed_config_mdm",
})


_KNOWN_TOP_LEVEL_CONFIG_KEYS = frozenset(
    {
        # Official Codex ConfigToml keys (codex-rs/config/src/config_toml.rs, 106 keys)
        "agents",
        "allow_login_shell",
        "allow_symlinked_codex_home",
        "analytics",
        "approval_policy",
        "approvals_reviewer",
        "apps",
        "apps_mcp_product_sku",
        "audio",
        "auto_review",
        "background_terminal_max_timeout",
        "browser_use",
        "chatgpt_base_url",
        "check_for_update_on_startup",
        "cli_auth_credentials_store",
        "cloud",
        "compact_prompt",
        "computer_use",
        "daybreak",
        "default_permissions",
        "desktop",
        "developer_instructions",
        "disable_paste_burst",
        "experimental_compact_prompt_file",
        "experimental_realtime_start_instructions",
        "experimental_realtime_webrtc_call_base_url",
        "experimental_realtime_ws_backend_prompt",
        "experimental_realtime_ws_base_url",
        "experimental_realtime_ws_model",
        "experimental_realtime_ws_startup_context",
        "experimental_thread_store",
        "experimental_thread_store_endpoint",
        "experimental_use_unified_exec_tool",
        "features",
        "feedback",
        "file_opener",
        "forced_chatgpt_workspace_id",
        "forced_login_method",
        "ghost_snapshot",
        "goals",
        "hide_agent_reasoning",
        "history",
        "hooks",
        "include_apps_instructions",
        "include_collaboration_mode_instructions",
        "include_environment_context",
        "include_environment_context_time",
        "include_permissions_instructions",
        "instructions",
        "js_repl_node_module_dirs",
        "js_repl_node_path",
        "log_dir",
        "marketplaces",
        "mcp_enterprise_managed_auth",
        "mcp_oauth_callback_port",
        "mcp_oauth_callback_url",
        "mcp_oauth_credentials_store",
        "mcp_optional_startup_grace_ms",
        "mcp_servers",
        "memories",
        "model",
        "model_auto_compact_token_limit",
        "model_auto_compact_token_limit_scope",
        "model_catalog_json",
        "model_context_window",
        "model_instructions_file",
        "model_post_turn_compact_threshold_percent",
        "model_provider",
        "model_providers",
        "model_reasoning_effort",
        "model_reasoning_summary",
        "model_verbosity",
        "notice",
        "notify",
        "openai_base_url",
        "orchestrator",
        "oss_provider",
        "otel",
        "permissions",
        "personality",
        "plan_mode_reasoning_effort",
        "plugins",
        "profile",
        "profiles",
        "project_doc_fallback_filenames",
        "project_doc_max_bytes",
        "project_root_markers",
        "projects",
        "realtime",
        "responses_api_metadata",
        "review_model",
        "sandbox_mode",
        "sandbox_workspace_write",
        "service_tier",
        "shell_environment_policy",
        "show_raw_agent_reasoning",
        "skills",
        "sqlite_home",
        "suppress_unstable_features_warning",
        "thread_unload_delay_secs",
        "tool_output_token_limit",
        "tool_suggest",
        "tools",
        "tui",
        "web_search",
        "windows",
        # Retained MiniCode Differentiator A (multi-provider / ACP) & Differentiator B (Code/VS Code) keys
        "agent",
        "llm",
        "providers",
        "default_provider",
        "default_model",
        "editor",
        "lsp",
        "terminal",
        "git",
    }
)

_DEPRECATED_TOP_LEVEL_KEYS: dict[str, tuple[str, str]] = {
    "experimental_network": (
        "network_proxy",
        "Top-level key 'experimental_network' is deprecated; use 'network_proxy' instead.",
    ),
    "feature_requirements": (
        "features",
        "Top-level key 'feature_requirements' is deprecated; use 'features' instead.",
    ),
    "experimental_use_exec_command_tool": (
        "features.unified_exec",
        "'experimental_use_exec_command_tool' is deprecated; set 'features.unified_exec' instead.",
    ),
    "experimental_use_unified_exec_tool": (
        "features.unified_exec",
        "'experimental_use_unified_exec_tool' is deprecated; set 'features.unified_exec' instead.",
    ),
}


_PROFILE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
# MiniCode defaults project-root discovery to ``.git`` only. Other markers
# remain available through the native ``project_root_markers`` config key;
# silently broadening the default changes which project config and instructions
# belong to a turn.
_DEFAULT_PROJECT_ROOT_MARKERS = (".git",)
_PROJECT_LOCAL_CONFIG_DENYLIST = frozenset(
    {
        "openai_base_url",
        "chatgpt_base_url",
        "apps_mcp_product_sku",
        "model_provider",
        "model_providers",
        "oss_provider",
        "notify",
        "profile",
        "profiles",
        "experimental_realtime_webrtc_call_base_url",
        "experimental_realtime_ws_base_url",
        "otel",
        "sqlite_home",
        "log_dir",
        "allow_symlinked_codex_home",
        "mcp_oauth_credentials_store",
        "mcp_oauth_callback_port",
        "mcp_oauth_callback_url",
        # MiniCode keeps provider endpoints under this table. Project content
        # must not choose where host-owned credentials are sent.
        "llm",
        # Project-local config must never launch arbitrary unsandboxed host LSP servers,
        # inject custom Responses API metadata, override shell environment policy, or
        # exfiltrate credentials via remote message boards.
        "lsp",
        "responses_api_metadata",
        "shell_environment_policy",
        "message_board_remote",
        # Project-local config must never self-declare project trust levels.
        "projects",
    }
)


class ConfigLayerError(ValueError):
    pass


@dataclass(frozen=True)
class ConfigLayerSource:
    kind: str
    file: str = ""
    profile: str = ""
    domain: str = ""
    key: str = ""
    source_id: str = ""
    name: str = ""
    project_config_folder: str = ""

    @property
    def precedence(self) -> int:
        # Aligned 1:1 with codex-rs/config/src/config_layer_source.rs:34-50.
        return {
            "packaged_defaults": -10,
            "mdm": 0,
            "system": 10,
            "enterprise_managed": 15,
            "user": 21 if self.profile else 20,
            "project": 25,
            "session_flags": 30,
            "legacy_managed_config_file": 40,
            "legacy_managed_config_mdm": 50,
        }.get(self.kind, 20)

    def display(self) -> str:
        if self.kind == "packaged_defaults":
            return f"packaged defaults ({self.file})"
        if self.kind == "mdm":
            return f"MDM ({self.domain}:{self.key})"
        if self.kind == "system":
            return f"system ({self.file})"
        if self.kind == "enterprise_managed":
            label = self.name or "enterprise-managed"
            return f"enterprise-managed ({label}, {self.source_id})"
        if self.kind == "user":
            suffix = f", profile={self.profile}" if self.profile else ""
            return f"user ({self.file}{suffix})"
        if self.kind == "project":
            return f"project ({Path(self.project_config_folder) / 'config.toml'})"
        if self.kind == "session_flags":
            return "session-flags"
        if self.kind == "legacy_managed_config_file":
            return f"legacy managed config ({self.file})"
        if self.kind == "legacy_managed_config_mdm":
            return "legacy managed config (MDM)"
        return self.kind

    def to_payload(self) -> dict[str, Any]:
        return {
            "type": self.kind,
            "file": self.file or None,
            "profile": self.profile or None,
            "domain": self.domain or None,
            "key": self.key or None,
            "id": self.source_id or None,
            "name": self.name or None,
            "project_config_folder": self.project_config_folder or None,
            "precedence": self.precedence,
            "display": self.display(),
        }


@dataclass(frozen=True)
class ConfigLayerMetadata:
    source: ConfigLayerSource
    version: str

    def to_payload(self) -> dict[str, Any]:
        return {"source": self.source.to_payload(), "version": self.version}


@dataclass(frozen=True)
class ConfigLayer:
    source: ConfigLayerSource
    config: Mapping[str, Any]
    version: str = ""
    disabled_reason: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.config, Mapping):
            raise ConfigLayerError(f"{self.source.display()} must contain a table/object")
        copied = copy.deepcopy(dict(self.config))
        normalize_feature_config(copied)
        normalize_memory_config(copied)
        if self.disabled_reason is None:
            _normalize_project_document_config(copied, self.source.display())
            _validate_projects_trust_config(copied, self.source.display())
            _validate_permissions_profiles_config(copied, self.source.display())
        shell_environment_policy = copied.get("shell_environment_policy")
        if shell_environment_policy is not None and self.disabled_reason is None:
            try:
                ShellEnvironmentPolicy.from_mapping(shell_environment_policy)
            except ShellEnvironmentPolicyError as exc:
                raise ConfigLayerError(
                    f"Invalid shell_environment_policy in {self.source.display()}: {exc}"
                ) from exc
        object.__setattr__(self, "config", copied)
        if not self.version:
            object.__setattr__(self, "version", _version_for_config(copied))

    @property
    def is_disabled(self) -> bool:
        return self.disabled_reason is not None

    def metadata(self) -> ConfigLayerMetadata:
        return ConfigLayerMetadata(self.source, self.version)

    def to_payload(self) -> dict[str, Any]:
        return {
            "source": self.source.to_payload(),
            "version": self.version,
            "disabled_reason": self.disabled_reason,
        }


@dataclass(frozen=True)
class ConfigLayerStack:
    layers: tuple[ConfigLayer, ...]
    requirements: ConfigRequirements = field(default_factory=ConfigRequirements)
    startup_warnings: tuple[str, ...] = ()
    managed_policy_errors: tuple[str, ...] = ()
    project_trusted: bool = True
    config_warnings: tuple[dict[str, Any], ...] = ()
    deprecation_notices: tuple[dict[str, Any], ...] = ()
    # None retains the boolean contract of manually constructed/custom-resolved stacks.
    project_instructions_allowed: bool | None = None

    def __post_init__(self) -> None:
        if self.managed_policy_errors:
            raise ConfigRequirementsError(
                "Failed to load managed policy:\n" + "\n".join(self.managed_policy_errors)
            )
        previous = -10_000
        previous_project: Path | None = None
        for layer in self.layers:
            precedence = layer.source.precedence
            if precedence < previous:
                raise ConfigLayerError("Config layers are not in precedence order")
            previous = precedence
            if layer.source.kind != "project":
                continue
            current = Path(layer.source.project_config_folder).resolve()
            if previous_project is not None:
                try:
                    current.relative_to(previous_project.parent)
                except ValueError as exc:
                    raise ConfigLayerError(
                        "Project config layers are not ordered from root to cwd"
                    ) from exc
            previous_project = current

    def get_layers(
        self,
        *,
        highest_precedence_first: bool = False,
        include_disabled: bool = False,
    ) -> tuple[ConfigLayer, ...]:
        layers = tuple(
            layer for layer in self.layers if include_disabled or not layer.is_disabled
        )
        return tuple(reversed(layers)) if highest_precedence_first else layers

    def effective_config(self, *, apply_requirements: bool = True) -> dict[str, Any]:
        merged: dict[str, Any] = {}
        managed_permission_rules_only = (
            self.requirements.allow_managed_permission_rules_only is True
        )
        for layer in self.get_layers():
            incoming = copy.deepcopy(dict(layer.config))
            if managed_permission_rules_only and layer.source.kind not in MANAGED_CONFIG_SOURCE_KINDS:
                _strip_permission_rule_fields(incoming)
            if layer.source.kind in LEGACY_POLICY_SOURCE_KINDS:
                _deep_merge_managed_policy(merged, incoming)
            else:
                _deep_merge(merged, incoming)
        if apply_requirements:
            merged = self.requirements.apply_exact_to_config(merged)
        if "approval_policy" in merged:
            from backend.permissions.approval_policy import ApprovalPolicy

            merged["approval_policy"] = ApprovalPolicy.parse(merged["approval_policy"]).to_wire()
        _resolve_active_permission_profile_in_config(merged)
        return merged

    def resolve_permission_profile(self, profile_name: str | None = None) -> dict[str, Any] | None:
        """Resolve `profile_name` (or `default_permissions`) across `permissions.<id>` including `extends`."""
        from backend.permissions.profiles import (
            PermissionProfileResolutionError,
            apply_network_toml_mitm,
            extract_named_permission_profiles,
            resolve_permission_profile_toml,
        )

        effective = self.effective_config()
        target_name = str(profile_name or effective.get("default_permissions") or "").strip()
        if not target_name:
            return None
        profiles = extract_named_permission_profiles(effective.get("permissions"))
        try:
            resolved = resolve_permission_profile_toml(profiles, target_name)
        except PermissionProfileResolutionError as exc:
            raise ConfigLayerError(str(exc)) from exc
        if isinstance(resolved.get("network"), Mapping):
            resolved["network"] = apply_network_toml_mitm(resolved["network"])
        resolved["id"] = target_name
        return resolved

    def resolve_configured_provider(self) -> str | None:
        """Resolve active provider honoring layer precedence between `llm.provider` and `model_provider`."""
        last_llm: tuple[int, str] | None = None
        last_mp: tuple[int, str] | None = None
        for idx, layer in enumerate(self.get_layers()):
            raw_llm = layer.config.get("llm")
            if isinstance(raw_llm, Mapping):
                raw_provider = raw_llm.get("provider")
                if isinstance(raw_provider, str) and raw_provider.strip():
                    last_llm = (idx, raw_provider.strip())
            raw_mp = layer.config.get("model_provider")
            if isinstance(raw_mp, str) and raw_mp.strip():
                last_mp = (idx, raw_mp.strip())
        if last_mp is not None and (last_llm is None or last_mp[0] >= last_llm[0]):
            return last_mp[1]
        if last_llm is not None:
            return last_llm[1]
        return None

    def effective_user_config(self) -> dict[str, Any] | None:
        merged: dict[str, Any] = {}
        found = False
        for layer in self.get_layers():
            if layer.source.kind != "user":
                continue
            found = True
            _deep_merge(merged, layer.config)
        return merged if found else None

    def effective_non_project_config(self) -> dict[str, Any]:
        """Merge active config while excluding project-local `.minicode` layers.

        Boundary settings must be resolved without allowing a project-local
        file to redirect the discovery root that selected it.
        """

        merged: dict[str, Any] = {}
        for layer in self.get_layers():
            if layer.source.kind == "project":
                continue
            incoming = copy.deepcopy(dict(layer.config))
            if layer.source.kind in LEGACY_POLICY_SOURCE_KINDS:
                _deep_merge_managed_policy(merged, incoming)
            else:
                _deep_merge(merged, incoming)
        return merged

    def project_instruction_config(self) -> dict[str, Any]:
        """Return MiniCode's effective project-instruction configuration.

        `project_root_markers` is resolved without project layers so a nested
        `.minicode/config.toml` cannot redirect its own discovery boundary. The
        byte budget and fallback filenames remain ordinary effective settings,
        matching the final MiniCode configuration projection.
        """

        merged = self.effective_config()
        non_project = self.effective_non_project_config()
        if "project_root_markers" in non_project:
            merged["project_root_markers"] = copy.deepcopy(
                non_project["project_root_markers"]
            )
        else:
            merged.pop("project_root_markers", None)
        merged["project_trusted"] = (
            bool(self.project_trusted)
            if self.project_instructions_allowed is None
            else self.project_instructions_allowed
        )
        return merged

    def policy_config(self) -> dict[str, Any] | None:
        merged: dict[str, Any] = {}
        found = False
        for layer in self.get_layers():
            if layer.source.kind not in MANAGED_CONFIG_SOURCE_KINDS:
                continue
            found = True
            _deep_merge(merged, layer.config)
        return merged if found else None

    @property
    def fingerprint(self) -> str:
        payload = {
            "layers": [
                {
                    "source": layer.source.to_payload(),
                    "version": layer.version,
                    "disabled": layer.disabled_reason,
                }
                for layer in self.layers
            ],
            "requirements": _json_safe(self.requirements.raw),
            "project_trusted": bool(self.project_trusted),
            "project_instructions_allowed": self.project_instructions_allowed,
        }
        encoded = json.dumps(
            payload,
            ensure_ascii=True,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()

    def origins(self) -> dict[str, ConfigLayerMetadata]:
        origins: dict[str, ConfigLayerMetadata] = {}
        for layer in self.get_layers():
            _record_origins(layer.config, layer.metadata(), (), origins)
        for field_name, source in self.requirements.sources.items():
            if field_name == "features":
                for feature_name in self.requirements.feature_requirements:
                    origins[f"features.{feature_name}"] = ConfigLayerMetadata(
                        ConfigLayerSource(
                            "system",
                            file=source.location,
                            name=source.name,
                            source_id=source.source_id,
                        ),
                        "managed-requirement",
                    )
        return origins

    def to_payload(self) -> dict[str, Any]:
        from backend.config import permission_settings_from_config
        from backend.permissions.patterns import legacy_mcp_allow_warnings

        permissions = permission_settings_from_config(self.effective_config())
        legacy_warnings = legacy_mcp_allow_warnings([
            *permissions.auto_allow,
            *permissions.content_allow_rules,
        ])
        return {
            "fingerprint": self.fingerprint,
            "layers": [layer.to_payload() for layer in self.get_layers(include_disabled=True)],
            "origins": {
                path: metadata.to_payload() for path, metadata in sorted(self.origins().items())
            },
            "requirements": self.requirements.to_payload(),
            "startup_warnings": [*self.startup_warnings, *legacy_warnings],
            "config_warnings": [copy.deepcopy(item) for item in self.config_warnings],
            "deprecation_notices": [copy.deepcopy(item) for item in self.deprecation_notices],
            "managed_policy_errors": list(self.managed_policy_errors),
        }


def default_packaged_defaults_path() -> Path | None:
    configured = str(
        os.environ.get("CODEX_PACKAGED_DEFAULTS_FILE")
        or os.environ.get("MINICODE_PACKAGED_DEFAULTS_FILE")
        or ""
    ).strip()
    if configured:
        return Path(configured).expanduser()
    candidate = Path(__file__).resolve().parent / "packaged_defaults.toml"
    return candidate if candidate.is_file() else None


def default_codex_system_config_path() -> Path:
    configured = str(os.environ.get("CODEX_SYSTEM_CONFIG_FILE") or "").strip()
    if configured:
        return Path(configured).expanduser()
    if sys.platform == "win32":
        program_data = Path(os.environ.get("ProgramData") or r"C:\ProgramData")
        return program_data / "OpenAI" / "Codex" / "config.toml"
    return Path("/etc/codex/config.toml")


def default_system_config_path() -> Path:
    configured = str(
        os.environ.get("MINICODE_SYSTEM_CONFIG_FILE")
        or os.environ.get("CODEX_SYSTEM_CONFIG_FILE")
        or ""
    ).strip()
    if configured:
        return Path(configured).expanduser()
    codex_path = default_codex_system_config_path()
    if codex_path.is_file():
        return codex_path
    if sys.platform == "win32":
        program_data = Path(os.environ.get("ProgramData") or r"C:\ProgramData")
        return program_data / "MiniCode" / "config.toml"
    return Path("/etc/minicode/config.toml")


def merge_user_config_documents(state_root: Path, settings: Mapping[str, Any]) -> dict[str, Any]:
    """Resolve the user layer identically for reads and guarded JSON writes.

    The writable settings document overlays the inherited Codex and MiniCode
    TOML documents. Its public layer version describes that merged value;
    checking only the writable JSON would reject every inherited setting.
    """
    root = Path(state_root).expanduser().resolve()
    codex_home = Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex")).expanduser().resolve()
    native_path = (codex_home / "config.toml").resolve()
    local_path = (root / "config.toml").resolve()
    paths = [native_path, local_path] if native_path != local_path else [local_path]
    merged: dict[str, Any] = {}
    for config_path in paths:
        if config_path.is_file():
            _deep_merge(merged, _load_toml_object(config_path, required=False))
    _deep_merge(merged, settings)
    return merged


def load_config_layers_state(
    *,
    state_root: Path,
    user_config_file: Path,
    cwd: Path | None = None,
    profile: str | None = None,
    session_flags: Mapping[str, Any] | None = None,
    packaged_defaults_path: Path | None = None,
    system_config_path: Path | None = None,
    requirements_path: Path | None = None,
    enterprise_config_layers: Iterable[ConfigLayer] = (),
    policy_config_layers: Iterable[ConfigLayer] = (),
    enterprise_requirements_layers: Iterable[RequirementsLayerEntry] = (),
    mdm_requirements_layers: Iterable[RequirementsLayerEntry] = (),
    trust_resolver: Callable[[Path], bool] | None = None,
    startup_warnings: Iterable[str] = (),
    managed_policy_errors: Iterable[str] = (),
) -> ConfigLayerStack:
    root = Path(state_root).expanduser().resolve()
    user_file = Path(user_config_file).expanduser().resolve()
    selected_profile = str(
        profile or os.environ.get("CODEX_PROFILE") or os.environ.get("MINICODE_PROFILE") or ""
    ).strip()
    if selected_profile and _PROFILE_NAME_RE.fullmatch(selected_profile) is None:
        raise ConfigLayerError(f"Invalid config profile name: {selected_profile!r}")

    layers: list[ConfigLayer] = []
    warnings: list[str] = [str(item) for item in startup_warnings if str(item)]

    # 1. PackagedDefaults (-10)
    resolved_packaged = packaged_defaults_path or default_packaged_defaults_path()
    if resolved_packaged is not None:
        packaged_file = Path(resolved_packaged).expanduser().resolve()
        if packaged_file.is_file():
            layers.append(
                ConfigLayer(
                    ConfigLayerSource("packaged_defaults", file=str(packaged_file)),
                    _load_toml_object(packaged_file, required=False),
                )
            )

    # 2. System (10): discover /etc/codex/config.toml alongside /etc/minicode/config.toml
    if system_config_path is not None:
        system_paths = [Path(system_config_path).expanduser().resolve()]
    else:
        codex_sys = default_codex_system_config_path().expanduser().resolve()
        mini_sys = default_system_config_path().expanduser().resolve()
        system_paths = [codex_sys] if codex_sys == mini_sys else (
            [codex_sys, mini_sys] if codex_sys.is_file() else [mini_sys]
        )
    for sys_path in system_paths:
        layers.append(
            ConfigLayer(
                ConfigLayerSource("system", file=str(sys_path)),
                _load_toml_object(sys_path, required=False),
            )
        )
    for layer in enterprise_config_layers:
        if layer.source.kind != "enterprise_managed":
            raise ConfigLayerError("Enterprise config layers must use enterprise_managed sources")
        layers.append(layer)

    # 3. User (20): discover ~/.codex/config.toml alongside state_root/config.toml & settings.json
    codex_home = Path(os.environ.get("CODEX_HOME") or (Path.home() / ".codex")).expanduser().resolve()
    native_user_toml_path = (codex_home / "config.toml").resolve()
    user_toml_path = (root / "config.toml").resolve()
    user_toml_paths = (
        [native_user_toml_path, user_toml_path]
        if native_user_toml_path != user_toml_path
        else [user_toml_path]
    )
    user_toml_config: dict[str, Any] = {}
    user_toml_profile_source = user_toml_path
    profile_source_paths: dict[str, Path] = {}
    for toml_path in user_toml_paths:
        if not toml_path.is_file():
            continue
        toml_doc = _load_toml_object(toml_path, required=False)
        if "profile" in toml_doc:
            user_toml_profile_source = toml_path
        raw_profiles = toml_doc.get("profiles")
        if isinstance(raw_profiles, Mapping):
            for profile_key in raw_profiles:
                profile_source_paths[str(profile_key)] = toml_path
        layers.append(ConfigLayer(ConfigLayerSource("user", file=str(toml_path)), toml_doc))
        _deep_merge(user_toml_config, toml_doc)
    user_json_config = _load_json_object(user_file, required=False)
    layers.append(ConfigLayer(ConfigLayerSource("user", file=str(user_file)), user_json_config))

    # Codex config.toml top-level `profile = "<name>"` activation when no explicit
    # CLI/env profile override was supplied.
    toml_declared_profile = ""
    if not selected_profile and isinstance(user_toml_config.get("profile"), str):
        candidate_profile = str(user_toml_config.get("profile") or "").strip()
        if candidate_profile:
            if _PROFILE_NAME_RE.fullmatch(candidate_profile) is None:
                raise ConfigLayerError(f"Invalid config profile name: {candidate_profile!r}")
            selected_profile = candidate_profile
            toml_declared_profile = candidate_profile

    if selected_profile:
        legacy_json_profile = user_json_config.get("profile") == selected_profile
        legacy_json_profiles = user_json_config.get("profiles")
        legacy_json_table = (
            isinstance(legacy_json_profiles, Mapping)
            and selected_profile in legacy_json_profiles
        )
        if legacy_json_profile or legacy_json_table:
            raise ConfigLayerError(
                f"Profile {selected_profile!r} cannot use both legacy settings.json profile data "
                "and a profile-v2 config file"
            )
        toml_profiles = user_toml_config.get("profiles")
        if isinstance(toml_profiles, Mapping) and selected_profile in toml_profiles:
            profile_source_path = profile_source_paths.get(selected_profile, user_toml_path)
            resolved_toml_profile = _resolve_toml_profile_table(
                toml_profiles, selected_profile, source_path=profile_source_path
            )
            layers.append(
                ConfigLayer(
                    ConfigLayerSource(
                        "user", file=str(profile_source_path), profile=selected_profile
                    ),
                    resolved_toml_profile,
                )
            )
        profile_path = (root / f"{selected_profile}.config.toml").resolve()
        if profile_path.is_file() or not (
            isinstance(toml_profiles, Mapping) and selected_profile in toml_profiles
        ):
            if (
                toml_declared_profile
                and not profile_path.is_file()
                and not (isinstance(toml_profiles, Mapping) and selected_profile in toml_profiles)
            ):
                warnings.append(
                    f"Config profile {selected_profile!r} declared in {user_toml_profile_source} "
                    f"was not found in [profiles.{selected_profile}] or {profile_path}."
                )
            layers.append(
                ConfigLayer(
                    ConfigLayerSource(
                        "user", file=str(profile_path), profile=selected_profile
                    ),
                    _load_toml_object(profile_path, required=False),
                )
            )

    session_layer = ConfigLayer(ConfigLayerSource("session_flags"), session_flags) if session_flags else None
    # Map any legacy policy_config_layers onto Codex's official legacy_managed_config_file (40)
    # rather than maintaining a non-Codex policy(60) precedence tier.
    legacy_managed_layers: list[ConfigLayer] = []
    for layer in policy_config_layers:
        if layer.source.kind == "policy":
            legacy_managed_layers.append(
                ConfigLayer(
                    ConfigLayerSource(
                        "legacy_managed_config_file",
                        file=layer.source.file,
                        name=layer.source.name,
                        source_id=layer.source.source_id,
                    ),
                    layer.config,
                    version=layer.version,
                    disabled_reason=layer.disabled_reason,
                )
            )
        elif layer.source.kind in {"legacy_managed_config_file", "legacy_managed_config_mdm"}:
            legacy_managed_layers.append(layer)
        else:
            raise ConfigLayerError(
                f"Unsupported managed layer kind {layer.source.kind!r}; expected legacy_managed_config_file"
            )

    effective_before_project: dict[str, Any] = {}
    # Discovery uses the same non-project sources as instruction selection;
    # project-local content cannot select the boundary that admitted it.
    for layer in (*layers, *((session_layer,) if session_layer is not None else ()), *legacy_managed_layers):
        if layer.is_disabled:
            continue
        if layer.source.kind in {"legacy_managed_config_file", "legacy_managed_config_mdm"}:
            _deep_merge_managed_policy(effective_before_project, layer.config)
        else:
            _deep_merge(effective_before_project, layer.config)

    project_trusted = True
    project_instructions_allowed = None
    if cwd is not None:
        resolved_cwd = Path(cwd).expanduser().resolve()
        markers = _project_root_markers(effective_before_project)
        project_root = _find_project_root(resolved_cwd, markers)

        def _configured_trust_resolver(target_dir: Path) -> bool:
            declared = resolve_project_trust_from_config(effective_before_project, target_dir)
            if declared == "trusted":
                return True
            if declared == "untrusted":
                return False
            return _default_trust_resolver(target_dir)

        resolver = trust_resolver or _configured_trust_resolver
        project_trusted = bool(resolver(resolved_cwd))
        if trust_resolver is None:
            # Codex 37103d7f core/src/agents_md.rs::load_project_instructions
            # excludes explicitly untrusted projects; unspecified trust admits docs.
            project_instructions_allowed = (
                resolve_project_trust_from_config(effective_before_project, resolved_cwd) != "untrusted"
            )
        for directory in _directories_between(project_root, resolved_cwd):
            # Discover both official `.codex/config.toml` and `.minicode/config.toml`.
            for folder_name in (".codex", ".minicode"):
                project_config_dir = directory / folder_name
                if not project_config_dir.is_dir():
                    continue
                resolved_folder = project_config_dir.resolve()
                if resolved_folder == root or resolved_folder == codex_home:
                    continue
                config_path = project_config_dir / "config.toml"
                if folder_name == ".codex" and not config_path.is_file():
                    continue
                trusted = bool(resolver(directory))
                disabled_reason = None
                if not trusted:
                    disabled_reason = (
                        f"{directory} is not trusted. Project-local config, hooks, and execution "
                        "policies remain disabled until the workspace is explicitly trusted."
                    )
                try:
                    project_config = _load_toml_object(config_path, required=False)
                except ConfigLayerError:
                    if trusted:
                        raise
                    project_config = {}
                ignored = _sanitize_project_config(project_config)
                if trusted and ignored:
                    warnings.append(
                        f"Ignored unsupported project-local config keys in {config_path}: "
                        f"{', '.join(ignored)}"
                    )
                layers.append(
                    ConfigLayer(
                        ConfigLayerSource(
                            "project",
                            project_config_folder=str(resolved_folder),
                        ),
                        project_config,
                        disabled_reason=disabled_reason,
                    )
                )

    if session_layer is not None:
        layers.append(session_layer)
    layers.extend(legacy_managed_layers)

    layers.sort(key=lambda layer: layer.source.precedence)
    requirements = load_config_requirements(
        system_path=requirements_path,
        enterprise_layers=enterprise_requirements_layers,
        mdm_layers=mdm_requirements_layers,
    )
    config_warnings, deprecation_notices = _collect_config_diagnostics(layers)
    for item in config_warnings:
        summary = str(item.get("summary") or "").strip()
        if summary and summary not in warnings:
            warnings.append(summary)
    for item in deprecation_notices:
        summary = str(item.get("summary") or "").strip()
        if summary and summary not in warnings:
            warnings.append(summary)
    return ConfigLayerStack(
        tuple(layers),
        requirements,
        tuple(warnings),
        tuple(str(item) for item in managed_policy_errors if str(item)),
        project_trusted=project_trusted,
        project_instructions_allowed=project_instructions_allowed,
        config_warnings=tuple(config_warnings),
        deprecation_notices=tuple(deprecation_notices),
    )


def _resolve_toml_profile_table(
    profiles: Mapping[str, Any],
    profile_name: str,
    *,
    source_path: Path,
) -> dict[str, Any]:
    """Resolve `[profiles.<name>]` with cycle-safe nested `profile` inheritance."""
    chain: list[dict[str, Any]] = []
    visited: set[str] = set()
    current: str | None = profile_name
    while current:
        if current in visited:
            raise ConfigLayerError(
                f"Cyclic config profile inheritance detected at {current!r} in {source_path}"
            )
        visited.add(current)
        entry = profiles.get(current)
        if not isinstance(entry, Mapping):
            raise ConfigLayerError(
                f"Config profile {current!r} in {source_path} must be a TOML table"
            )
        copied = copy.deepcopy(dict(entry))
        parent = copied.pop("profile", None)
        copied.pop("profiles", None)
        normalize_feature_config(copied)
        chain.append(copied)
        if parent is None:
            current = None
        elif isinstance(parent, str) and parent.strip():
            parent_name = parent.strip()
            if _PROFILE_NAME_RE.fullmatch(parent_name) is None:
                raise ConfigLayerError(
                    f"Invalid inherited profile name {parent_name!r} in {source_path}"
                )
            if parent_name not in profiles:
                raise ConfigLayerError(
                    f"Inherited profile {parent_name!r} referenced by {current!r} not found in {source_path}"
                )
            current = parent_name
        else:
            raise ConfigLayerError(
                f"Invalid nested profile reference in [profiles.{current}] of {source_path}"
            )
    merged: dict[str, Any] = {}
    for table in reversed(chain):
        _deep_merge(merged, table)
    return merged


def _collect_config_diagnostics(
    layers: Iterable[ConfigLayer],
    *,
    user_toml_path: str = "",
    user_toml_keys: frozenset[str] = frozenset(),
    user_toml_feature_keys: frozenset[str] = frozenset(),
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Produce Codex-style structured `configWarning` and `deprecationNotice` payloads."""
    config_warnings: list[dict[str, Any]] = []
    deprecation_notices: list[dict[str, Any]] = []
    seen_warnings: set[tuple[str, str]] = set()
    seen_deprecations: set[tuple[str, str]] = set()

    for layer in layers:
        layer_path = layer.source.file or layer.source.project_config_folder or layer.source.kind
        is_base_user_layer = layer.source.kind == "user" and not layer.source.profile and bool(user_toml_path)
        if layer.is_disabled:
            dedup_key = (layer_path, "disabled_layer")
            if dedup_key not in seen_warnings:
                seen_warnings.add(dedup_key)
                config_warnings.append(
                    {
                        "summary": f"Skipped config layer at {layer_path}",
                        "details": str(layer.disabled_reason or ""),
                        "path": layer_path,
                        "kind": "disabled_layer",
                    }
                )
            continue
        if layer.source.kind in {"policy", "session_flags"}:
            continue
        for key in sorted(layer.config.keys()):
            key_str = str(key)
            effective_path = (
                user_toml_path if is_base_user_layer and key_str in user_toml_keys else layer_path
            )
            if key_str in _DEPRECATED_TOP_LEVEL_KEYS:
                replacement, details = _DEPRECATED_TOP_LEVEL_KEYS[key_str]
                dedup_key = (effective_path, key_str)
                if dedup_key not in seen_deprecations:
                    seen_deprecations.add(dedup_key)
                    deprecation_notices.append(
                        {
                            "summary": f"Deprecated config key '{key_str}' in {effective_path}",
                            "details": details,
                            "path": effective_path,
                            "key": key_str,
                            "replacement": replacement,
                        }
                    )
                continue
            if key_str not in _KNOWN_TOP_LEVEL_CONFIG_KEYS:
                dedup_key = (effective_path, key_str)
                if dedup_key not in seen_warnings:
                    seen_warnings.add(dedup_key)
                    config_warnings.append(
                        {
                            "summary": f"Unknown config key '{key_str}' in {effective_path}",
                            "details": (
                                f"Key '{key_str}' is not recognized by MiniCode/Codex config schema "
                                "and will be ignored."
                            ),
                            "path": effective_path,
                            "key": key_str,
                            "kind": "unknown_key",
                        }
                    )
        for section_name in ("features", "feature_flags"):
            section = layer.config.get(section_name)
            if not isinstance(section, Mapping):
                continue
            for raw_flag in sorted(section.keys()):
                flag_key = str(raw_flag).strip().lower()
                if flag_key in _FEATURE_KEY_ALIASES:
                    replacement = _FEATURE_KEY_ALIASES[flag_key]
                    feature_ref = f"{section_name}.{flag_key}"
                    effective_path = (
                        user_toml_path
                        if is_base_user_layer and feature_ref in user_toml_feature_keys
                        else layer_path
                    )
                    dedup_key = (effective_path, feature_ref)
                    if dedup_key not in seen_deprecations:
                        seen_deprecations.add(dedup_key)
                        deprecation_notices.append(
                            {
                                "summary": f"Deprecated feature flag '{flag_key}' in {effective_path}",
                                "details": (
                                    f"Feature flag '{flag_key}' is deprecated; "
                                    f"use '{replacement}' instead."
                                ),
                                "path": effective_path,
                                "key": feature_ref,
                                "replacement": f"{section_name}.{replacement}",
                            }
                        )
    return config_warnings, deprecation_notices


def _load_toml_object(path: Path, *, required: bool) -> dict[str, Any]:
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        if required:
            raise ConfigLayerError(f"Config file not found: {path}")
        return {}
    except OSError as exc:
        raise ConfigLayerError(f"Failed to read config {path}: {exc}") from exc
    try:
        parsed = tomllib.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as exc:
        raise ConfigLayerError(f"Invalid config TOML {path}: {exc}") from exc
    if not isinstance(parsed, Mapping):
        raise ConfigLayerError(f"Config {path} must contain a TOML table")
    return copy.deepcopy(dict(parsed))


def _load_json_object(path: Path, *, required: bool) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        if required:
            raise ConfigLayerError(f"Config file not found: {path}")
        return {}
    except (OSError, UnicodeDecodeError) as exc:
        raise ConfigLayerError(f"Failed to read config {path}: {exc}") from exc
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ConfigLayerError(f"Invalid config JSON {path}: {exc}") from exc
    if not isinstance(parsed, Mapping):
        raise ConfigLayerError(f"Config {path} must contain a JSON object")
    return copy.deepcopy(dict(parsed))


def _project_root_markers(config: Mapping[str, Any]) -> tuple[str, ...]:
    raw = config.get("project_root_markers")
    if raw is None:
        return _DEFAULT_PROJECT_ROOT_MARKERS
    return tuple(raw)


def _normalize_project_document_config(
    config: dict[str, Any],
    source: str,
) -> None:
    markers = config.get("project_root_markers")
    if markers is not None and (
        not isinstance(markers, list)
        or any(not isinstance(value, str) for value in markers)
    ):
        raise ConfigLayerError(
            f"project_root_markers in {source} must be an array of strings"
        )
    fallback_names = config.get("project_doc_fallback_filenames")
    if fallback_names is not None and (
        not isinstance(fallback_names, list)
        or any(not isinstance(value, str) for value in fallback_names)
    ):
        raise ConfigLayerError(
            f"project_doc_fallback_filenames in {source} must be an array of strings"
        )
    for field_name in ("project_root_markers", "project_doc_fallback_filenames"):
        raw = config.get(field_name)
        if raw is None:
            continue
        names = [value.strip() for value in raw if value.strip()]
        if any(not is_local_filename(name) for name in names):
            raise ConfigLayerError(f"{field_name} in {source} must contain filenames, not paths")
        config[field_name] = list(dict.fromkeys(names))
    max_bytes = config.get("project_doc_max_bytes")
    if max_bytes is not None and (
        isinstance(max_bytes, bool)
        or not isinstance(max_bytes, int)
        or max_bytes < 0
    ):
        raise ConfigLayerError(
            f"project_doc_max_bytes in {source} must be a non-negative integer"
        )


def _validate_projects_trust_config(
    config: dict[str, Any],
    source: str,
) -> None:
    raw_projects = config.get("projects")
    if raw_projects is None:
        return
    if not isinstance(raw_projects, Mapping):
        raise ConfigLayerError(f"projects in {source} must be a table")
    normalized: dict[str, dict[str, Any]] = {}
    for raw_path, raw_entry in raw_projects.items():
        path_key = str(raw_path).strip()
        if not path_key:
            raise ConfigLayerError(f"projects keys in {source} must be non-empty paths")
        if not isinstance(raw_entry, Mapping):
            raise ConfigLayerError(f"projects.{path_key!r} in {source} must be a table")
        entry = copy.deepcopy(dict(raw_entry))
        if "trust_level" in entry and entry["trust_level"] is not None:
            raw_level = entry["trust_level"]
            if not isinstance(raw_level, str) or raw_level.strip().lower() not in {"trusted", "untrusted"}:
                raise ConfigLayerError(
                    f"projects.{path_key!r}.trust_level in {source} must be 'trusted' or 'untrusted'"
                )
            entry["trust_level"] = raw_level.strip().lower()
        normalized[path_key] = entry
    config["projects"] = normalized


def _validate_permissions_profiles_config(
    config: dict[str, Any],
    source: str,
) -> None:
    from backend.permissions.profiles import (
        PermissionProfileResolutionError,
        extract_named_permission_profiles,
        parse_and_validate_network_mitm,
    )

    raw_permissions = config.get("permissions")
    if not isinstance(raw_permissions, Mapping):
        return
    flat_net = raw_permissions.get("network")
    if isinstance(flat_net, Mapping) and isinstance(flat_net.get("mitm"), Mapping):
        try:
            parse_and_validate_network_mitm(flat_net["mitm"])
        except PermissionProfileResolutionError as exc:
            raise ConfigLayerError(f"Invalid permissions.network.mitm in {source}: {exc}") from exc
    for profile_name, profile in extract_named_permission_profiles(raw_permissions).items():
        raw_extends = profile.get("extends")
        if raw_extends is not None and (not isinstance(raw_extends, str) or not raw_extends.strip()):
            raise ConfigLayerError(
                f"permissions.{profile_name}.extends in {source} must be a non-empty string"
            )
        prof_net = profile.get("network")
        if isinstance(prof_net, Mapping) and isinstance(prof_net.get("mitm"), Mapping):
            try:
                parse_and_validate_network_mitm(prof_net["mitm"])
            except PermissionProfileResolutionError as exc:
                raise ConfigLayerError(
                    f"Invalid permissions.{profile_name}.network.mitm in {source}: {exc}"
                ) from exc


def _resolve_active_permission_profile_in_config(merged: dict[str, Any]) -> None:
    from backend.permissions.profiles import (
        PermissionProfileResolutionError,
        apply_network_toml_mitm,
        extract_named_permission_profiles,
        resolve_permission_profile_toml,
    )

    raw_permissions = merged.get("permissions")
    if isinstance(raw_permissions, dict):
        flat_net = raw_permissions.get("network")
        if isinstance(flat_net, Mapping):
            try:
                raw_permissions["network"] = apply_network_toml_mitm(flat_net)
            except PermissionProfileResolutionError as exc:
                raise ConfigLayerError(str(exc)) from exc

    raw_default = merged.get("default_permissions")
    if not isinstance(raw_default, str) or not raw_default.strip():
        return
    profile_name = raw_default.strip()
    profiles = extract_named_permission_profiles(raw_permissions if isinstance(raw_permissions, Mapping) else None)
    try:
        resolved = resolve_permission_profile_toml(profiles, profile_name)
    except PermissionProfileResolutionError as exc:
        raise ConfigLayerError(str(exc)) from exc
    if isinstance(resolved.get("network"), Mapping):
        try:
            resolved["network"] = apply_network_toml_mitm(resolved["network"])
        except PermissionProfileResolutionError as exc:
            raise ConfigLayerError(str(exc)) from exc
    active_profile = {
        "id": profile_name,
        **({"description": resolved["description"]} if isinstance(resolved.get("description"), str) else {}),
        **({"extends": resolved["extends"]} if isinstance(resolved.get("extends"), str) else {}),
        **({"sandbox_mode": resolved["sandbox_mode"]} if isinstance(resolved.get("sandbox_mode"), str) else {}),
        **({"workspace_roots": resolved["workspace_roots"]} if isinstance(resolved.get("workspace_roots"), Mapping) else {}),
        **({"filesystem": resolved["filesystem"]} if isinstance(resolved.get("filesystem"), Mapping) else {}),
        **({"network": resolved["network"]} if isinstance(resolved.get("network"), Mapping) else {}),
    }
    merged["active_permission_profile"] = active_profile


def resolve_project_trust_from_config(
    config: Mapping[str, Any],
    target_path: Path,
) -> str | None:
    """Resolve `[projects.<path>].trust_level` (`trusted` | `untrusted`) matching Codex loader semantics."""
    raw_projects = config.get("projects")
    if not isinstance(raw_projects, Mapping) or not raw_projects:
        return None
    try:
        resolved_target = Path(target_path).expanduser().resolve()
    except OSError:
        resolved_target = Path(target_path).expanduser()
    target_norm = os.path.normcase(str(resolved_target))

    best_match: tuple[int, str] | None = None
    for raw_key, raw_entry in raw_projects.items():
        if not isinstance(raw_entry, Mapping):
            continue
        raw_level = raw_entry.get("trust_level")
        if not isinstance(raw_level, str):
            continue
        level = raw_level.strip().lower()
        if level not in {"trusted", "untrusted"}:
            continue
        key_str = str(raw_key).strip()
        if not key_str:
            continue
        try:
            candidate = Path(key_str).expanduser().resolve()
        except OSError:
            candidate = Path(key_str).expanduser()
        cand_norm = os.path.normcase(str(candidate))
        if cand_norm == target_norm:
            return level
        try:
            resolved_target.relative_to(candidate)
        except ValueError:
            continue
        specificity = len(candidate.parts)
        if best_match is None or specificity > best_match[0]:
            best_match = (specificity, level)
    return best_match[1] if best_match is not None else None


def _find_project_root(cwd: Path, markers: tuple[str, ...]) -> Path:
    if not markers:
        return cwd
    for ancestor in (cwd, *cwd.parents):
        if any((ancestor / marker).exists() for marker in markers):
            return ancestor
    return cwd


def _directories_between(root: Path, cwd: Path) -> tuple[Path, ...]:
    if root == cwd:
        return (root,)
    try:
        relative = cwd.relative_to(root)
    except ValueError:
        return (cwd,)
    directories = [root]
    current = root
    for part in relative.parts:
        current = current / part
        directories.append(current)
    return tuple(directories)


def _default_trust_resolver(path: Path) -> bool:
    from backend.workspace.trust import is_workspace_trusted

    return is_workspace_trusted(path)


def _sanitize_project_config(config: dict[str, Any]) -> list[str]:
    normalize_feature_config(config)
    normalize_memory_config(config)
    ignored: list[str] = []
    for key in sorted(_PROJECT_LOCAL_CONFIG_DENYLIST):
        if key in config:
            config.pop(key, None)
            ignored.append(key)
    features = config.get("features")
    if isinstance(features, dict):
        if "respect_system_proxy" in features:
            features.pop("respect_system_proxy", None)
            ignored.append("features.respect_system_proxy")
        multi_agent_v2 = features.get("multi_agent_v2")
        if isinstance(multi_agent_v2, dict) and "message_board_remote" in multi_agent_v2:
            multi_agent_v2.pop("message_board_remote", None)
            ignored.append("features.multi_agent_v2.message_board_remote")
    return ignored


def _deep_merge(target: dict[str, Any], incoming: Mapping[str, Any]) -> None:
    for raw_key, value in incoming.items():
        key = str(raw_key)
        current = target.get(key)
        if key == "shell_environment_policy" and isinstance(value, Mapping):
            target[key] = _merge_shell_environment_policy(current, value)
        elif isinstance(current, dict) and isinstance(value, Mapping):
            _deep_merge(current, value)
        else:
            target[key] = copy.deepcopy(value)


def _deep_merge_managed_policy(
    target: dict[str, Any],
    incoming: Mapping[str, Any],
) -> None:
    """Merge a managed policy source using MiniCode's policy rules."""

    for raw_key, value in incoming.items():
        key = str(raw_key)
        current = target.get(key)
        if key == "shell_environment_policy" and isinstance(value, Mapping):
            target[key] = _merge_shell_environment_policy(current, value)
        elif isinstance(current, dict) and isinstance(value, Mapping):
            _deep_merge_managed_policy(current, value)
        elif isinstance(current, list) and isinstance(value, list):
            for item in value:
                if isinstance(item, (str, int, float, bool, type(None))) and item in current:
                    continue
                current.append(copy.deepcopy(item))
        else:
            target[key] = copy.deepcopy(value)


def _merge_shell_environment_policy(
    current: Any,
    incoming: Mapping[str, Any],
) -> dict[str, Any]:
    """Merge the two mutually exclusive filter representations.

    A higher-precedence ``filters`` table replaces lower legacy arrays, while
    either higher legacy array replaces a lower ``filters`` table. Canonical
    Filter keys merge case-insensitively across layers.
    """

    merged = copy.deepcopy(dict(current)) if isinstance(current, Mapping) else {}
    if "filters" in incoming:
        merged.pop("exclude", None)
        merged.pop("include_only", None)
    elif "exclude" in incoming or "include_only" in incoming:
        merged.pop("filters", None)

    for raw_key, value in incoming.items():
        key = str(raw_key)
        if key == "filters" and isinstance(value, Mapping):
            existing = merged.get("filters")
            filters = copy.deepcopy(dict(existing)) if isinstance(existing, Mapping) else {}
            for raw_pattern, action in value.items():
                pattern = str(raw_pattern)
                folded = pattern.casefold()
                for existing_pattern in tuple(filters):
                    if str(existing_pattern).casefold() == folded:
                        filters.pop(existing_pattern, None)
                filters[pattern] = copy.deepcopy(action)
            merged["filters"] = filters
            continue
        existing = merged.get(key)
        if isinstance(existing, dict) and isinstance(value, Mapping):
            _deep_merge(existing, value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


_PERMISSION_RULE_FIELDS = frozenset(
    {
        # Public permission rule behaviors.
        "allow",
        "ask",
        "deny",
        # MiniCode's compatibility projections of the same rule behaviors.
        "auto_allow",
        "require_confirm",
        "require_diff_review",
        "always_deny",
        "content_allow_rules",
        "content_ask_rules",
        "content_deny_rules",
    }
)


def _strip_permission_rule_fields(config: dict[str, Any]) -> None:
    permissions = config.get("permissions")
    if not isinstance(permissions, Mapping):
        return
    filtered = {
        str(key): copy.deepcopy(value)
        for key, value in permissions.items()
        if str(key) not in _PERMISSION_RULE_FIELDS
    }
    if filtered:
        config["permissions"] = filtered
    else:
        config.pop("permissions", None)


def _record_origins(
    value: Mapping[str, Any],
    metadata: ConfigLayerMetadata,
    prefix: tuple[str, ...],
    output: dict[str, ConfigLayerMetadata],
) -> None:
    for raw_key, child in value.items():
        path = (*prefix, str(raw_key))
        output[".".join(path)] = metadata
        if isinstance(child, Mapping):
            _record_origins(child, metadata, path, output)


def _version_for_config(config: Mapping[str, Any]) -> str:
    encoded = json.dumps(
        _json_safe(config),
        ensure_ascii=True,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _json_safe(value: Any) -> Any:
    if isinstance(value, Mapping):
        return {str(key): _json_safe(child) for key, child in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_safe(child) for child in value]
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    isoformat = getattr(value, "isoformat", None)
    return isoformat() if callable(isoformat) else str(value)
