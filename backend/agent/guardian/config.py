"""Source reviewer catalog choice and read-only configuration, kept off the parent."""
from __future__ import annotations

from dataclasses import dataclass, replace
from typing import Any, Literal, Mapping

from backend.agent.guardian.contract import GUARDIAN_OUTPUT_SCHEMA, GUARDIAN_REVIEW_TIMEOUT
from backend.agent.guardian.elastic import ElasticBudgetConfig, TranscriptFormat
from backend.config import AppConfig, PermissionSettings
from backend.agent.context_window import ContextWindowConfig
from backend.feature_flags import FeatureFlags
from backend.llm.model_request_policy import resolve_model_request_policy
from backend.llm.model_selection import model_thinking_levels
from backend.llm.provider_contracts import ModelOrigin
from backend.sandbox.policy import (
    FileSystemAccessMode, FileSystemPath, FileSystemSandboxEntry, FileSystemSandboxPolicy,
    FileSystemSandboxKind, FileSystemSpecialPath, NetworkSandboxPolicy, PermissionProfile,
    SandboxEnforcement, SandboxPolicy,
)


DEFAULT_CONVERSATION_HISTORY_MAX_OUTPUT_TOKENS = 4_000
VALID_CIRCUIT_BREAK_ACTIONS = frozenset({"default", "strict"})


@dataclass(frozen=True)
class AutoReviewConfig:
    """1:1 Codex `AutoReviewToml` (codex-rs/config/src/config_toml.rs:583-614)."""

    timeout_ms: int | None = None
    circuit_break_action: Literal["default", "strict"] = "default"
    policy: str | None = None
    extra_policy: str | None = None
    experimental_policy_template: str | None = None
    experimental_conversation_history_prompt: str | None = None
    conversation_history_max_output_tokens: int = DEFAULT_CONVERSATION_HISTORY_MAX_OUTPUT_TOKENS
    transcript_mode: Literal["line", "json"] | None = None
    elastic_budget: ElasticBudgetConfig | None = None

    @classmethod
    def from_mapping(cls, raw: Any) -> "AutoReviewConfig":
        if raw is None:
            return cls()
        if not isinstance(raw, Mapping):
            raise ValueError("auto_review must be a table/object")
        timeout_ms = raw.get("timeout_ms")
        if timeout_ms is not None:
            if isinstance(timeout_ms, bool) or not isinstance(timeout_ms, int) or timeout_ms < 0:
                raise ValueError("auto_review.timeout_ms must be a non-negative integer")
        raw_action = raw.get("circuit_break_action", "default")
        if raw_action is None:
            action: Literal["default", "strict"] = "default"
        elif isinstance(raw_action, str) and raw_action.strip().lower() in VALID_CIRCUIT_BREAK_ACTIONS:
            action = raw_action.strip().lower()  # type: ignore[assignment]
        else:
            raise ValueError("auto_review.circuit_break_action must be 'default' or 'strict'")

        def _opt_str(key: str) -> str | None:
            val = raw.get(key)
            if val is None:
                return None
            if not isinstance(val, str):
                raise ValueError(f"auto_review.{key} must be a string")
            cleaned = val.strip()
            return cleaned or None

        max_tokens = raw.get("conversation_history_max_output_tokens")
        if max_tokens is None:
            resolved_max_tokens = DEFAULT_CONVERSATION_HISTORY_MAX_OUTPUT_TOKENS
        elif isinstance(max_tokens, bool) or not isinstance(max_tokens, int) or max_tokens < 1:
            raise ValueError("auto_review.conversation_history_max_output_tokens must be a positive integer")
        else:
            resolved_max_tokens = max_tokens

        raw_transcript_mode = raw.get("transcript_mode")
        transcript_mode: Literal["line", "json"] | None = None
        if raw_transcript_mode is not None:
            parsed_mode = TranscriptFormat.parse(raw_transcript_mode)
            transcript_mode = parsed_mode.value  # type: ignore[assignment]

        raw_elastic = raw.get("elastic_budget")
        elastic_budget: ElasticBudgetConfig | None = None
        if raw_elastic is not None:
            elastic_budget = ElasticBudgetConfig.from_mapping(raw_elastic)
            elastic_budget.validate()

        return cls(
            timeout_ms=timeout_ms,
            circuit_break_action=action,
            policy=_opt_str("policy"),
            extra_policy=_opt_str("extra_policy"),
            experimental_policy_template=_opt_str("experimental_policy_template"),
            experimental_conversation_history_prompt=_opt_str("experimental_conversation_history_prompt"),
            conversation_history_max_output_tokens=resolved_max_tokens,
            transcript_mode=transcript_mode,
            elastic_budget=elastic_budget,
        )

    def review_timeout_seconds(self) -> float | None:
        """1:1 Codex `guardian_review_timeout` (`core/src/config/mod.rs:4758-4764`).

        Omitted defaults to 90s (`GUARDIAN_REVIEW_TIMEOUT`); 0 disables the
        overall review deadline (`None`); positive integers convert from ms to s.
        """
        if self.timeout_ms is None:
            return GUARDIAN_REVIEW_TIMEOUT
        if self.timeout_ms == 0:
            return None
        return self.timeout_ms / 1000.0


def resolve_auto_review_config(settings_or_config: Any) -> AutoReviewConfig:
    """Resolve `AutoReviewConfig` from AppConfig, ConfigLayerStack, or settings dict."""
    if isinstance(settings_or_config, AutoReviewConfig):
        return settings_or_config
    direct = getattr(settings_or_config, "auto_review", None)
    if isinstance(direct, AutoReviewConfig):
        if direct != AutoReviewConfig():
            return direct
        stack = getattr(settings_or_config, "config_layer_stack", None)
        if stack is not None and callable(getattr(stack, "effective_config", None)):
            effective = stack.effective_config()
            if isinstance(effective, Mapping) and effective.get("auto_review") is not None:
                return AutoReviewConfig.from_mapping(effective.get("auto_review"))
        return direct
    if isinstance(settings_or_config, Mapping):
        raw = settings_or_config.get("auto_review")
        return AutoReviewConfig.from_mapping(raw)
    stack = getattr(settings_or_config, "config_layer_stack", None)
    if stack is not None and callable(getattr(stack, "effective_config", None)):
        effective = stack.effective_config()
        if isinstance(effective, Mapping):
            return AutoReviewConfig.from_mapping(effective.get("auto_review"))
    return AutoReviewConfig()


def format_circuit_break_interruption(
    reason: str,
    *,
    config: AutoReviewConfig | None = None,
) -> dict[str, Any]:
    """Build circuit-breaker interruption payload honoring `auto_review.circuit_break_action`."""
    resolved = config or AutoReviewConfig()
    payload: dict[str, Any] = {
        "warning": reason,
        "interrupted": True,
        "circuit_break_action": resolved.circuit_break_action,
    }
    if resolved.circuit_break_action == "strict":
        payload["structured_error"] = {
            "code": "guardian_circuit_break",
            "message": reason,
            "recoverable": False,
        }
    return payload


@dataclass(frozen=True)
class ReviewModel:
    model: str
    reasoning_effort: str
    model_info: Any | None
    default_review_model_id: str
    catalog_contains_auto_review: bool
    model_overridden: bool

    @property
    def compaction_hash(self) -> str | None:
        info = self.model_info
        return info.comp_hash if info is not None and info.id == self.model else None


def _model_supported_in_api(model: Any) -> bool:
    if getattr(model, "supported_in_api", None) is False:
        return False
    extra = getattr(model, "extra", None)
    if isinstance(extra, dict) and extra.get("supported_in_api") is False:
        return False
    return True


def _model_origin_allowed(model: Any) -> bool:
    origin = getattr(model, "origin", None)
    return isinstance(origin, ModelOrigin) and origin in {ModelOrigin.PROVIDER, ModelOrigin.EXPLICIT_CONFIG}


def _model_priority(model: Any) -> int:
    prio = getattr(model, "priority", None)
    if prio is None:
        extra = getattr(model, "extra", None)
        if isinstance(extra, dict):
            prio = extra.get("priority")
    return int(prio) if isinstance(prio, (int, float)) and not isinstance(prio, bool) else 1_000_000


def _resolve_override_model_info(parent: Any, model_id: str) -> Any | None:
    runtime = getattr(parent, "model_runtime", None)
    if runtime is not None:
        for method_name in ("get_model_info", "get_model"):
            getter = getattr(runtime, method_name, None)
            if callable(getter):
                try:
                    found = getter(parent.provider, model_id)
                except TypeError:
                    try:
                        found = getter(model_id)
                    except Exception:
                        found = None
                except Exception:
                    found = None
                if found is not None:
                    return found
    from backend.llm.model_catalog import responses_model_catalog_entry
    from backend.llm.provider_contracts import ModelDefinition

    entry = responses_model_catalog_entry(model_id)
    if entry is not None:
        return ModelDefinition(
            provider=getattr(parent, "provider", "openai"),
            id=model_id,
            name=model_id,
            api="openai-responses",
            base_url=getattr(getattr(getattr(parent, "config", None), "llm", None), "base_url", "") or "",
            reasoning=bool(entry.reasoning_effort_levels),
            context_window=entry.context_window,
            max_context_window=entry.max_context_window,
            reasoning_effort_levels=entry.reasoning_effort_levels,
            default_reasoning_effort=entry.default_reasoning_effort,
            default_reasoning_summary=entry.default_reasoning_summary,
        )
    return None


def select_review_model(parent, available_models: tuple[Any, ...], *, default_review_model_id: str = "codex-auto-review") -> ReviewModel:
    info = parent.model_info
    extra = info.extra if info is not None else {}
    raw_override = extra.get("auto_review_model_override")
    override = raw_override.strip() if isinstance(raw_override, str) and raw_override.strip() else None
    preferred = override if override is not None else default_review_model_id
    runtime = getattr(parent, "model_runtime", None)
    auth_gate = getattr(runtime, "current_auth_uses_codex_backend", None)
    uses_codex_backend = bool(auth_gate(parent.provider)) if callable(auth_gate) else False
    # core/src/guardian/reviewer_config.rs:195-203 (37103d7f): retain
    # supported API entries or real backend auth; explicit overrides may
    # resolve bundled/synthetic metadata, otherwise require catalog authority.
    eligible_models = tuple(
        model for model in available_models if (uses_codex_backend or _model_supported_in_api(model))
        and (override is not None or _model_origin_allowed(model))
    )
    matching = [model for model in eligible_models if model.id == preferred]
    selected = min(matching, key=_model_priority) if matching else None
    contains = any(model.id == default_review_model_id for model in eligible_models)
    if selected is not None:
        levels = model_thinking_levels(selected)
        effort = "low" if "low" in levels else selected.default_reasoning_effort
        return ReviewModel(preferred, effort, selected, default_review_model_id, contains, override is not None)
    if override is not None:
        override_info = _resolve_override_model_info(parent, override)
        levels = model_thinking_levels(override_info) if override_info is not None else ()
        effort = (
            "low"
            if "low" in levels
            else (override_info.default_reasoning_effort if override_info is not None and override_info.default_reasoning_effort else "low")
        )
        return ReviewModel(override, effort, override_info, default_review_model_id, contains, True)
    levels = model_thinking_levels(info, parent.llm)
    effort = "low" if "low" in levels else parent.thinking_level or (info.default_reasoning_effort if info is not None else "")
    return ReviewModel(parent.model, effort, info, default_review_model_id, contains, False)


def review_model_for_execution(parent) -> ReviewModel:
    """One actual selector shared by reviewer startup and parent provenance."""
    models = (parent.model_runtime.get_models(parent.provider) if parent.model_runtime is not None else
        (() if parent.model_info is None else (parent.model_info,)))
    oauth = parent.model_runtime.is_using_oauth(parent.provider) if parent.model_runtime is not None else False
    preferred = "gpt-5.6-luna" if parent.provider == "openai" and parent.config.llm.api_key and not oauth else "codex-auto-review"
    if parent.provider == "gcp":
        preferred = "gpt-6-luna"
    return select_review_model(parent, tuple(models), default_review_model_id=preferred)


def reviewer_permission_profile(profile: PermissionProfile) -> PermissionProfile:
    if profile.enforcement is SandboxEnforcement.EXTERNAL:
        # Match Codex `guardian-reviewer/src/settings.rs:58-65`: degrade
        # external sandboxes to External { network: Restricted } rather than crashing.
        return PermissionProfile.external(network=NetworkSandboxPolicy.RESTRICTED)
    if profile.file_system.kind is FileSystemSandboxKind.UNRESTRICTED:
        entries = (FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),)
    else:
        entries = tuple(replace(entry, access=FileSystemAccessMode.READ if entry.access.can_read else FileSystemAccessMode.DENY) for entry in profile.file_system.entries)
    return PermissionProfile.managed(FileSystemSandboxPolicy.restricted(entries,
        glob_scan_max_depth=profile.file_system.glob_scan_max_depth), network=NetworkSandboxPolicy.RESTRICTED)


def reviewer_sandbox_policy(parent: SandboxPolicy) -> SandboxPolicy:
    return replace(parent, permission_profile=reviewer_permission_profile(parent.permission_profile), allow_unsandboxed_commands=False,
        auto_allow_commands_if_sandboxed=True, fail_if_unavailable=True, preflight_required=True, excluded_commands=())


def parent_permission_profile(context, *, environment_id=None):
    from backend.permissions.environment_scope import permission_scope_for_context

    scope = permission_scope_for_context(context, environment_id=environment_id)
    if scope is not None:
        return scope.permission_profile
    if context.run_context is not None and context.run_context.turn_environments is not None:
        return None
    return context.sandbox_policy.permission_profile if context.sandbox_policy is not None else None


def parent_environment_identity(context):
    run = context.run_context
    snapshot = run.turn_environments if run is not None else None
    if snapshot is None:
        return context.environment_id, str(context.workspace_root)
    from backend.agent.environment_selection import TurnEnvironment, StartingTurnEnvironment

    return tuple((environment.selection.environment_id, environment.selection.cwd,
        environment.selection.workspace_roots, str(environment.selection.config),
        id(environment.environment) if isinstance(environment, (TurnEnvironment, StartingTurnEnvironment)) else None)
        for environment in snapshot.environments)


def parent_has_full_access(context):
    if context.permission.approval_policy != "never":
        return False
    run = context.run_context
    snapshot = run.turn_environments if run is not None else None
    if snapshot is not None:
        return bool(snapshot.environments) and all(
            environment.config.permission_profile.enforcement is SandboxEnforcement.DISABLED
            for environment in snapshot.turn_environments()) and len(snapshot.turn_environments()) == len(snapshot.environments)
    profile = parent_permission_profile(context)
    return profile is not None and profile.enforcement is SandboxEnforcement.DISABLED


def build_reviewer_config(parent: AppConfig, review_model: ReviewModel) -> AppConfig:
    flags = dict(parent.feature_flags.flags)
    stack = parent.config_layer_stack
    requirements = getattr(stack, "requirements", None) if stack is not None else None
    feature_reqs = getattr(requirements, "feature_requirements", None) or {}
    keep_apps = parent.feature_flags.enabled("guardian_conversation_history_tools", False)
    features_to_disable = [
        "collab",
        "multi_agent_v2",
        "guardianv2",
        "token_budget",
        "context_management",
        "codex_hooks",
        "plugins",
        "memories",
        "web_search_request",
        "web_search_cached",
        "request_permissions_tool",
    ]
    if not keep_apps:
        features_to_disable.append("apps")
    for feature in features_to_disable:
        if feature_reqs.get(feature) is True:
            continue
        flags[feature] = False
    request_policy = resolve_model_request_policy(parent, model=review_model.model, definition=review_model.model_info)
    request_policy = replace(request_policy, final_output_json_schema=GUARDIAN_OUTPUT_SCHEMA, final_output_json_schema_strict=False)
    auto_review_cfg = resolve_auto_review_config(parent)
    review_timeout = auto_review_cfg.review_timeout_seconds()
    reviewer_max_turn_seconds = 0 if review_timeout is None else review_timeout
    settings = replace(
        parent.agent,
        max_turn_seconds=reviewer_max_turn_seconds,
        turn_error_budget=1,
        stream_max_attempts=1,
        stream_connection_retries_enabled=False,
    )
    parent_window = parent.context_window_config or ContextWindowConfig()
    same_model = review_model.model == parent.llm.model
    reviewer_window = ContextWindowConfig(
        model_context_window=parent_window.model_context_window if same_model else None,
        model_auto_compact_token_limit=parent_window.model_auto_compact_token_limit if same_model else None,
        model_auto_compact_token_limit_scope=parent_window.model_auto_compact_token_limit_scope,
    )
    isolated_memories = replace(
        parent.memories,
        generate_memories=False,
        use_memories=False,
        dedicated_tools=False,
    )
    return replace(parent, llm=replace(parent.llm, model=review_model.model, reasoning_effort=review_model.reasoning_effort,
        comp_hash=review_model.compaction_hash),
        agent=settings, feature_flags=FeatureFlags(flags), model_request_policy=request_policy,
        token_budget_startup_config=None, context_window_config=reviewer_window,
        memories=isolated_memories, developer_instructions=None, notify=(),
        permissions=PermissionSettings(auto_allow=[], require_confirm=[], require_diff_review=[], always_deny=[], path_allowlist=[], path_denylist=[]))
