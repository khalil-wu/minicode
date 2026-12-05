"""Subagent orchestration helpers shared by TaskTool and control-plane tools.

Extracted from ``backend/tools/agent_tools.py`` so the pure helper layer
(subagent LLM resolution, scope narrowing, metadata normalization, hooks) is
independent of the tool class that consumes it.
"""

from __future__ import annotations

import logging
from collections.abc import Mapping

from backend.agent.context import ContextBuilder
from backend.agent.run_context import RunContext
from backend.agent.model_execution import ModelExecutionSnapshot
from backend.agent.prompt_cache import prompt_cache_fork_diagnostic
from backend.async_cleanup import to_thread_cancel_safe
from backend.agents.source_roles import (
    SourceAgentRole,
    discover_execution_agents as discover_agents,
    get_execution_agent as get_custom_agent,
    inherit_role_restrictions,
    load_source_agent_roles,
    project_role_config,
    source_child_role,
    source_agent_options,
    source_spawn_version,
    source_agent_nickname_candidates,
)
from backend.agent.agent_registry import DEFAULT_AGENT_NICKNAMES
from backend.artifact.store import ArtifactStore
from backend.config import (
    AppConfig,
    load_config,
    resolve_context_window,
)
from backend.config_requirements import normalize_string_array
from backend.llm.model_selection import (
    REASONING_LEVEL_ORDER,
    apply_model_thinking_level,
    config_with_model_budget,
    default_model_thinking_level,
    model_thinking_levels,
)
from backend.llm.base import LLMAdapter
from backend.llm.openai_adapter import OpenAIAdapter
from backend.llm.model_request_policy import ModelRequestPolicy, resolve_model_request_policy, source_model_request_capabilities
from backend.tools.agent_control_plane import (
    normalize_agent_fork_turns,
    normalize_agent_task_name,
)
from backend.tools.base import MAX_TOOL_RESULT_BYTES
from backend.tools.subagent_catalog import (
    BUILTIN_AGENT_TYPES,
    available_agent_types,
)
from backend.tools.subagent_result import compact_subagent_result
from backend.tools.toolset_runtime import restore_toolset_policy
from backend.tools.toolsets import (
    ACTIVE_TOOLSET_POLICY_METADATA_KEY,
    SESSION_TOOLSET_POLICY_METADATA_KEY,
)
from contextlib import suppress
from dataclasses import (
    dataclass,
    field,
    replace,
)
from pathlib import (
    Path,
    PurePosixPath,
)
from typing import Any, Literal
import asyncio
import inspect
import os
import re


logger = logging.getLogger(__name__)


_SUBAGENT_CAPACITY_MESSAGE = "Maximum concurrent subagents reached. Wait for a running task to finish."
# Keep request and execution limits separate so a single call can queue work
# instead of silently dropping tasks.
MAX_PARALLEL_TASKS = 8
MAX_PARALLEL_CONCURRENCY = 4
_MODEL_FAMILY_ALIASES = frozenset({"opus", "sonnet", "haiku", "fable"})
# Keep the subagent transport on the same inline contract as every other tool.
# The result pipeline owns persistence/truncation; this helper only provides a
# recoverable artifact for direct TaskTool callers that bypass that pipeline.
_SUBAGENT_RESULT_ARTIFACT_THRESHOLD_BYTES = MAX_TOOL_RESULT_BYTES

_PUBLIC_PERMISSION_MODE_TO_INTERNAL = {
    "confirm": "confirm",
    "auto": "auto",
    "bypass": "bypass",
    "plan": "plan",
}


def _sanitize_teammate_name(name: str) -> str:
    """Keep the public teammate identity unambiguous in mailbox keys."""

    return str(name or "").replace("@", "-").strip()


def _xml_attribute(value: Any) -> str:
    return (
        str(value or "")
        .replace("&", "&amp;")
        .replace('"', "&quot;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
    )


def _format_teammate_message(
    sender: str,
    content: str,
    *,
    summary: str = "",
) -> str:
    """Build the stable in-process teammate prompt envelope."""

    summary_attr = (
        f' summary="{_xml_attribute(summary)}"' if str(summary or "").strip() else ""
    )
    return (
        f'<teammate-message teammate_id="{_xml_attribute(sender)}"{summary_attr}>\n'
        f"{str(content or '')}\n"
        "</teammate-message>"
    )

def _externalize_large_subagent_result(
    artifact_store: ArtifactStore,
    *,
    subagent_id: str,
    content: str,
    conversation_id: str,
    workspace_root: str,
) -> tuple[str, str]:
    """Keep large delegated reports out of the parent model context."""

    text = str(content or "")
    if len(text.encode("utf-8")) <= _SUBAGENT_RESULT_ARTIFACT_THRESHOLD_BYTES:
        return text, ""
    artifact_id = artifact_store.save(
        content=text,
        source=f"subagent:{subagent_id}",
        type="subagent_result",
        conversation_id=conversation_id,
        workspace_root=workspace_root,
    )
    compact, _ = compact_subagent_result(text)
    return (
        "\n".join(
            (
                compact,
                "",
                "Full delegated result stored as artifact.",
                f"artifact_id: {artifact_id}",
                f"original_chars: {len(text)}",
                "Use read_artifact with this artifact_id only if the retained summary is insufficient.",
            )
        ).strip(),
        artifact_id,
    )


def _custom_agent_deny_rules(
    agent_type: str,
    tool_registry: Any | None,
    workspace_root: str | Path | None = None,
) -> list[str]:
    """Enforce a custom agent's tool restrictions as deny rules.

    A custom AgentDefinition may declare a ``tools`` whitelist and/or
    ``disallowed_tools``. Without this they were loaded and saved but never
    applied — so a user who set ``disallowed_tools: [write_file]`` would still
    see the subagent write. Returns [] for built-in agent types or unrestricted
    custom agents.
    """
    try:
        custom = get_custom_agent(agent_type, workspace_root)
    except Exception as exc:
        raise RuntimeError(
            f"Custom agent definition '{agent_type}' could not be loaded; "
            "the child was not started."
        ) from exc
    if custom is None:
        return []
    if isinstance(custom, SourceAgentRole):
        return []
    deny: list[str] = []
    deny.extend(str(t).strip() for t in (custom.disallowed_tools or []) if str(t).strip())
    whitelist = [str(t).strip() for t in (custom.tools or []) if str(t).strip()]
    # "*" means all tools; it is not a literal tool name.
    if "*" in whitelist:
        whitelist = []
    if whitelist:
        allowed = set(whitelist)
        try:
            if tool_registry is None:
                raise RuntimeError("tool registry is unavailable")
            all_names = tool_registry.list_tools()
        except Exception as exc:
            raise RuntimeError(
                f"Custom agent '{agent_type}' tool surface could not be inspected; "
                "the child was not started."
            ) from exc
        deny.extend(t for t in all_names if t not in allowed)
    seen: set[str] = set()
    unique: list[str] = []
    for name in deny:
        if name and name not in seen:
            seen.add(name)
            unique.append(name)
    return unique


def _user_visible_progress_text(value: Any) -> str:
    return str(value or "").strip()


def _subagent_display_summary(value: Any) -> str:
    """Extract one plain, stable summary line from a child result."""
    for raw_line in str(value or "").splitlines():
        line = raw_line.strip()
        if not line or re.match(r"^#{1,6}\s+", line):
            continue
        line = re.sub(r"^[-*+]\s+", "", line)
        line = re.sub(r"^\d+[.)]\s+", "", line)
        line = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", line)
        line = re.sub(r"(?:\*\*|__|`)", "", line).strip()
        if not line or re.match(r"^Subagent\s+subagent-[\w-]+.*completed", line, re.IGNORECASE):
            continue
        return line[:500]
    return ""


def _prompt_scope_summary(prompt: str) -> str:
    """Compact user-facing scope label derived from the task prompt."""
    text = " ".join(str(prompt or "").split())
    return text if len(text) <= 120 else f"{text[:80]} … {text[-39:]}"


def _canonical_write_scope(scope: str, workspace_root: str | Path | None = None) -> Path:
    return (Path(workspace_root or Path.cwd()) / str(scope).replace("\\", "/")).resolve()


def _admit_subagent_workspace(raw: dict[str, Any], workspace_root: str | Path | None) -> dict[str, Any]:
    result = dict(raw)
    isolation = str(raw.get("isolation") or "").strip().lower()
    cwd = str(raw.get("cwd") or "").strip()
    if isolation and isolation != "worktree":
        raise ValueError(f"Unsupported isolation mode: {isolation!r}. Only 'worktree' is supported.")
    if cwd and isolation:
        raise ValueError('cwd is mutually exclusive with isolation: "worktree"')
    if cwd:
        candidate = Path(cwd).expanduser()
        if not candidate.is_absolute():
            raise ValueError("cwd must be an absolute path")
        candidate = candidate.resolve()
        if workspace_root is None:
            raise ValueError("cwd requires an active workspace")
        if not candidate.is_relative_to(Path(workspace_root).resolve()):
            raise ValueError("cwd must be inside the active workspace")
        if not candidate.is_dir():
            raise ValueError("cwd must reference an existing directory")
        result["cwd"] = str(candidate)
    result["isolation"] = isolation
    return result


def _exclusive_parallel_task_scopes(tasks: list[dict[str, Any]], workspace_root: str | Path | None = None) -> list[str]:
    """Return explicit scope labels after checking structured write ownership.

    Natural-language similarity is deliberately irrelevant here: two workers
    may independently review the same problem.  Only overlapping write_scope
    paths are mechanically unsafe to schedule in parallel.
    """
    # Enforce write_scope exclusivity between sibling workers. Two parallel
    # workers whose write_scope shares a path would race on that file
    # (last-writer-wins) with no mutual exclusion, so reject the batch — the
    # caller surfaces this as "non-overlapping assignment" guidance.
    seen_write_paths: list[Path] = []
    for task in tasks:
        # Read-only/exploration workers do not mutate the workspace and should
        # not create artificial overlap conflicts with write-capable workers.
        if bool(task.get("read_only")) or str(task.get("agent_type") or "").lower() in {"explore", "plan"} or task.get("isolation") == "worktree":
            continue
        raw_scope = task.get("write_scope")
        paths = raw_scope if isinstance(raw_scope, list) else []
        for path in paths:
            if not str(path or "").strip():
                continue
            norm = _canonical_write_scope(path, task.get("cwd") or workspace_root)
            if any(
                norm.is_relative_to(existing) or existing.is_relative_to(norm)
                for existing in seen_write_paths
            ):
                return []
            seen_write_paths.append(norm)

    scopes: list[str] = []
    for index, task in enumerate(tasks, 1):
        scope = str(
            task.get("description")
            or task.get("objective")
            or _prompt_scope_summary(str(task.get("prompt") or ""))
            or f"parallel task {index}"
        ).strip()
        scopes.append(scope)
    return scopes


def _clear_inherited_context_window_overrides(
    child_config: AppConfig,
    *,
    model_changed: bool,
    role_overrides: Mapping[str, Any] | None = None,
) -> AppConfig:
    """Clear inherited explicit context-window overrides when switching or under V2 default limits."""
    flags = getattr(child_config, "feature_flags", None)
    default_limits_enabled = bool(flags is not None and flags.enabled("subagent_default_context_limits", False))
    clear_on_model_change = bool(getattr(child_config, "subagent_clear_inherited_context_window", False))
    if not clear_on_model_change and flags is not None:
        clear_on_model_change = bool(flags.enabled("subagent_clear_inherited_context_window", False))
    if not default_limits_enabled and not (clear_on_model_change and model_changed):
        return child_config

    overrides = role_overrides if isinstance(role_overrides, Mapping) else {}
    clear_window = "model_context_window" not in overrides
    clear_compact = "model_auto_compact_token_limit" not in overrides
    if not clear_window and not clear_compact:
        return child_config

    def _strip(cw_cfg: Any) -> Any:
        if cw_cfg is None:
            return None
        updates: dict[str, Any] = {}
        if clear_window and getattr(cw_cfg, "model_context_window", None) is not None:
            updates["model_context_window"] = None
        if clear_compact and getattr(cw_cfg, "model_auto_compact_token_limit", None) is not None:
            updates["model_auto_compact_token_limit"] = None
        return replace(cw_cfg, **updates) if updates else cw_cfg

    orig_cw = getattr(child_config, "context_window_config", None)
    orig_override_window = getattr(orig_cw, "model_context_window", None)
    next_cw = _strip(orig_cw)
    startup = getattr(child_config, "token_budget_startup_config", None)
    next_startup = (
        replace(startup, token_budget=_strip(startup.token_budget))
        if startup is not None and getattr(startup, "token_budget", None) is not None
        else startup
    )
    next_token_budget = getattr(child_config, "token_budget", None)
    if (
        clear_window
        and orig_override_window is not None
        and next_token_budget is not None
        and getattr(next_token_budget, "total", None) == orig_override_window
    ):
        model_slug = str(getattr(getattr(child_config, "llm", None), "model", "") or "")
        next_token_budget = replace(next_token_budget, total=resolve_context_window(model_slug))
    if (
        next_cw is orig_cw
        and next_startup is startup
        and next_token_budget is getattr(child_config, "token_budget", None)
    ):
        return child_config
    return replace(
        child_config,
        context_window_config=next_cw,
        token_budget_startup_config=next_startup,
        token_budget=next_token_budget,
    )


def _available_agent_types() -> list[str]:
    """Return built-in plus discovered custom subagent types for model schema."""
    return available_agent_types(discover_agents)


@dataclass(frozen=True)
class _SubagentLLMResolution:
    """Concrete child model config copied from the live parent turn."""

    llm: Any
    config: AppConfig
    provider: str
    model: str
    effort: str
    owns_llm: bool = False
    effort_explicit: bool = False
    role_overrides: dict[str, Any] = field(default_factory=dict)
    source_role_name: str | None = None
    nickname_candidates: tuple[str, ...] = DEFAULT_AGENT_NICKNAMES


async def _close_subagent_llm(adapter: Any) -> None:
    """Close one child-owned adapter without ever touching the parent adapter."""

    close = getattr(adapter, "aclose", None)
    if not callable(close):
        return
    result = close()
    if inspect.isawaitable(result):
        await result


async def _close_subagent_llm_resolution(
    resolution: _SubagentLLMResolution | None,
) -> None:
    if resolution is None or not resolution.owns_llm:
        return
    await _close_subagent_llm(resolution.llm)


def _primary_llm_adapter(adapter: Any) -> Any:
    return adapter


def _adapter_provider_model(adapter: Any) -> tuple[str, str]:
    primary = _primary_llm_adapter(adapter)
    settings = getattr(primary, "_settings", None)
    provider = str(
        getattr(settings, "provider", "")
        or getattr(primary, "_provider", "")
        or getattr(primary, "_provider_id", "")
        or ""
    ).strip()
    model = str(
        getattr(settings, "model", "")
        or getattr(getattr(primary, "_model", None), "id", "")
        or getattr(primary, "_model", "")
        or ""
    ).strip()
    return provider, model


def _configured_subagent_overrides(
    *,
    agent_type: str,
    model_override: str,
    effort_override: str,
    workspace_root: str | Path | None,
) -> tuple[str, str, bool, bool]:
    """Resolve canonical precedence: task arguments override agent defaults."""

    custom = get_custom_agent(agent_type, workspace_root) if agent_type else None
    explicit_model = bool(str(model_override or "").strip())
    explicit_effort = bool(str(effort_override or "").strip())
    model = str(model_override or "").strip()
    effort = str(effort_override or "").strip()
    if (not explicit_model or isinstance(custom, SourceAgentRole)) and custom is not None:
        model = str(getattr(custom, "model", "") or "").strip()
    if (not explicit_effort or isinstance(custom, SourceAgentRole)) and custom is not None:
        effort = str(getattr(custom, "effort", "") or "").strip()
    return model, effort, explicit_model, explicit_effort


async def _resolve_subagent_llm(
    inherited_llm: Any,
    *,
    parent_metadata: dict[str, Any] | None,
    run_context: RunContext | None = None,
    model_execution: ModelExecutionSnapshot | None = None,
    agent_type: str,
    model_override: str = "",
    provider_override: str = "",
    effort_override: str = "",
    inherited_effort_fallback: str = "",
    workspace_root: str | Path | None = None,
    build_adapter: bool = True,
    fork_turns: str = "none",
    role_requested: bool = True,
    resume_source_role: bool = False,
    resumed_role_name: str | None = None,
    multi_agent_version: str = "",
    _apply_source_role: bool = True,
) -> _SubagentLLMResolution:
    """Resolve one child using the live parent config and ModelRuntime.

    Resolve the child from the live turn config. Explicit task overrides take
    precedence, while omitted model/thinking values inherit the parent.
    """

    snapshot = model_execution or (run_context.model_execution if run_context is not None else None)
    inherited_llm = snapshot.llm if snapshot is not None else inherited_llm
    if inherited_llm is None:
        raise ValueError("Subagent runtime has no parent LLM to inherit.")

    parent_config = snapshot.config if snapshot is not None else load_config(cwd=workspace_root)
    captured_parent_config = parent_config

    inherited_tier_provider = inherited_llm.root_service_tier_provider() if isinstance(inherited_llm, LLMAdapter) else None
    def root_service_tier() -> str | None:
        current = (run_context.active_model_execution or run_context.model_execution) if run_context is not None else snapshot
        config = current.config if current is not None else captured_parent_config
        if inherited_tier_provider is not None:
            tier = inherited_tier_provider()
        elif config.model_request_policy is not None:
            tier = config.model_request_policy.service_tier
        else:
            effective = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
            tier = effective.get("service_tier")
        enabled = tier == "flex" or config.feature_flags.enabled("ultrafast_mode" if tier == "ultrafast" else "fast_mode", True)
        return tier if enabled else None

    inferred_provider, inferred_model = _adapter_provider_model(inherited_llm)
    parent_provider = snapshot.provider if snapshot is not None else inferred_provider
    parent_model = snapshot.model if snapshot is not None else inferred_model
    model_runtime = snapshot.model_runtime if snapshot is not None else None
    parent_effort = snapshot.thinking_level if snapshot is not None else ""
    if not parent_effort:
        primary = _primary_llm_adapter(inherited_llm)
        current_effort = getattr(primary, "current_reasoning_effort", None)
        parent_effort = str(
            (current_effort() if callable(current_effort) else "")
            or getattr(getattr(primary, "_settings", None), "reasoning_effort", "")
            or getattr(getattr(parent_config, "llm", None), "reasoning_effort", "")
            or "off"
        ).strip().lower()

    spawn_version = multi_agent_version or (run_context.multi_agent_version if run_context is not None else "") or source_spawn_version(parent_config, model=parent_model, definition=snapshot.model_info if snapshot is not None else None)
    roles = load_source_agent_roles(parent_config.config_layer_stack)
    source_role_name = resumed_role_name if resume_source_role else (agent_type if role_requested else (
        "default" if spawn_version == "v2" and fork_turns != "all" and "default" in roles and roles["default"].config_file is not None else None))
    if resume_source_role:
        if resumed_role_name is not None and resumed_role_name not in roles and resumed_role_name not in {"default", "explorer", "worker"}:
            raise ValueError(f"unknown agent_type '{resumed_role_name}'")
        source_overrides = source_child_role(parent_config, role_name=resumed_role_name, role_requested=True, fork_turns="none", version=spawn_version) if resumed_role_name is not None else {}
    else:
        source_overrides = source_child_role(parent_config, role_name=agent_type, role_requested=role_requested, fork_turns=fork_turns, version=spawn_version) if _apply_source_role else {}
    requested_model, requested_effort, _explicit_model, _explicit_effort = (
        _configured_subagent_overrides(
            agent_type=agent_type,
            model_override=model_override,
            effort_override=effort_override,
            workspace_root=workspace_root,
        )
    )
    definition = roles.get(agent_type)
    source_policy_active = _apply_source_role and (agent_type in {"default", "explorer", "worker"} or isinstance(definition, SourceAgentRole))
    if not source_policy_active:
        source_role_name = None
    nickname_candidates = source_agent_nickname_candidates(roles, source_role_name)
    if isinstance(definition, SourceAgentRole) or not _apply_source_role:
        requested_model = model_override
        requested_effort = effort_override
    if _apply_source_role:
        agents_config = parent_config.config_layer_stack.effective_config().get("agents", {}) if parent_config.config_layer_stack is not None else {}
        requested_model = model_override or agents_config.get("default_subagent_model", "") or requested_model
        requested_effort = effort_override or agents_config.get("default_subagent_reasoning_effort", "") or requested_effort
        if not resume_source_role and ("model" in source_overrides or "model_reasoning_effort" in source_overrides):
            # Source first prepares the requested model, then applies the role.
            # A role changing only the model preserves that prepared effort,
            # except internal "off" fallbacks which are not explicit overrides.
            prepared = await _resolve_subagent_llm(inherited_llm, parent_metadata=parent_metadata, run_context=run_context,
                model_execution=snapshot, agent_type="default", model_override=requested_model,
                provider_override=provider_override, effort_override=requested_effort, workspace_root=workspace_root,
                build_adapter=False, multi_agent_version=spawn_version, _apply_source_role=False)
            if prepared.effort_explicit or (prepared.effort and prepared.effort != "off"):
                requested_effort = prepared.effort
        requested_model = source_overrides.get("model", requested_model) if (not resume_source_role or not str(model_override or "").strip() or str(model_override or "").strip().lower() == "inherit") else requested_model
        requested_effort = source_overrides.get("model_reasoning_effort", requested_effort) if (not resume_source_role or not str(effort_override or "").strip() or str(effort_override or "").strip().lower() == "inherit") else requested_effort
    if spawn_version == "v2":
        child_instructions = source_agent_options(parent_config, version=spawn_version)["subagent_developer_instructions"]
        if child_instructions is not None:
            source_overrides = {"developer_instructions": child_instructions.strip(), **source_overrides}
    has_role_layer = bool(source_overrides)
    source_overrides = inherit_role_restrictions(parent_config, source_overrides)
    if has_role_layer:
        parent_config = project_role_config(parent_config, source_overrides)
    # An explicitly selected model owns its own default reasoning level, even
    # when it happens to equal the parent's current model.  Only an omitted
    # (or explicit ``inherit``) model inherits the parent's effort.  This is
    # Comparing only the final model IDs would silently leak the parent's
    # effort, so explicit selection stays distinct from inheritance.
    model_inherits = requested_model.lower() in {"", "inherit"}
    effort_inherits = requested_effort.lower() in {"", "inherit"}
    model_was_selected = not model_inherits
    available_snapshot = snapshot.available_models if snapshot is not None else ()

    requested_provider = str(provider_override or "").strip()
    target_provider = parent_provider if requested_provider.lower() in {"", "inherit"} else requested_provider
    target_model = parent_model
    inherited_policy = inherited_llm.model_request_policy() if isinstance(inherited_llm, LLMAdapter) else ModelRequestPolicy()
    request_policy = resolve_model_request_policy(parent_config, model=parent_model, definition=snapshot.model_info if snapshot is not None else None,
        root_service_tier=root_service_tier()) if source_policy_active else parent_config.model_request_policy
    request_policy_changed = request_policy is not None and request_policy.request_signature() != inherited_policy.request_signature()
    source_owned_transport = source_policy_active and isinstance(inherited_llm, OpenAIAdapter)
    if snapshot is not None and model_inherits and effort_inherits and target_provider == parent_provider and not request_policy_changed and not source_owned_transport:
        # Inheritance uses the captured parent choice even if its catalog has
        # since changed. No new selection or adapter resolution is involved.
        child_config = replace(parent_config, model_request_policy=request_policy) if source_policy_active else parent_config
        return _SubagentLLMResolution(llm=inherited_llm, config=child_config,
            provider=parent_provider, model=parent_model, effort=parent_effort, owns_llm=False,
            effort_explicit=False, role_overrides=source_overrides,
            source_role_name=source_role_name, nickname_candidates=nickname_candidates)
    if not model_inherits:
        target_model = requested_model
        alias = requested_model.strip().lower()
        if alias in _MODEL_FAMILY_ALIASES and agent_type not in {"default", "explorer", "worker"} and not isinstance(definition, SourceAgentRole):
            # Keep the parent's exact model when a bare family alias already
            # matches; otherwise resolve it within the current provider before
            # applying provider-qualified model selection.
            if target_provider == parent_provider and alias in parent_model.lower():
                target_model = parent_model
            elif model_runtime is not None:
                alias_match = next(
                    (
                        candidate
                        for candidate in model_runtime.get_models(target_provider)
                        if alias in candidate.id.lower()
                        or alias in str(getattr(candidate, "name", "") or "").lower()
                    ),
                    None,
                )
                if alias_match is not None:
                    target_model = alias_match.id
            else:
                alias_match = next(
                    (
                        str(candidate).strip()
                        for candidate in available_snapshot
                        if alias in str(candidate).lower()
                    ),
                    "",
                )
                if alias_match:
                    target_model = alias_match
        parent_exact_model = (
            model_runtime.get_model(target_provider, target_model)
            if model_runtime is not None and target_provider
            else None
        )
        if "/" in target_model and model_runtime is not None and parent_exact_model is None:
            provider_prefix, qualified_model = target_model.split("/", 1)
            resolved_prefix = provider_prefix
            provider_definition = model_runtime.get_provider(resolved_prefix)
            if provider_definition is None and provider_prefix.lower() in {
                "openai",
                "anthropic",
                "custom",
            }:
                resolved_prefix = provider_prefix.lower()
                provider_definition = model_runtime.get_provider(resolved_prefix)
            if provider_definition is not None and qualified_model:
                if requested_provider and requested_provider != "inherit" and resolved_prefix != target_provider:
                    raise ValueError("Task provider conflicts with the provider-qualified model")
                target_provider = resolved_prefix
                target_model = qualified_model

    if not target_provider or not target_model:
        if model_inherits and effort_inherits:
            return _SubagentLLMResolution(
                llm=inherited_llm,
                config=parent_config,
                provider=parent_provider,
                model=parent_model,
                effort=parent_effort,
                owns_llm=False,
                effort_explicit=False,
                role_overrides=source_overrides,
                source_role_name=source_role_name,
                nickname_candidates=nickname_candidates,
            )
        raise ValueError("Unable to resolve the child provider/model from the parent turn.")

    runtime_model = None
    captured_model_inheritance = snapshot is not None and model_inherits and target_provider == parent_provider
    if captured_model_inheritance:
        runtime_model = snapshot.model_info
    elif model_runtime is not None:
        runtime_model = model_runtime.get_model(target_provider, target_model)
        if runtime_model is None:
            available = [model.id for model in model_runtime.get_models(target_provider)]
            suffix = f" Available models: {', '.join(available[:20])}." if available else ""
            raise ValueError(
                f"Unknown model '{target_provider}/{target_model}' for subagent.{suffix}"
            )
    else:
        available = available_snapshot
        if (
            not model_inherits
            and target_provider == parent_provider
            and available
            and target_model not in available
        ):
            raise ValueError(
                f"Unknown model '{target_model}' for subagent. "
                f"Available models: {', '.join(str(item) for item in available[:20])}."
            )

    # Source filters explicit/default model requests before applying a role.
    # A configured role's model is resolved separately above, after that check.
    if model_was_selected and spawn_version == "v2" and not (_apply_source_role and "model" in source_overrides):
        if source_model_request_capabilities(target_model, runtime_model).get("multi_agent_version") == "disabled":
            from backend.agents.model_catalog import eligible_spawn_models

            available = [model.id for model in eligible_spawn_models(model_runtime.get_models(target_provider), spawn_version)] if model_runtime is not None else []
            raise ValueError(f"Unknown model '{target_model}' for spawn_agent. Available models: {', '.join(available[:5])}")

    model_changed = target_provider != parent_provider or target_model != parent_model
    available_efforts = model_thinking_levels(
        runtime_model,
        inherited_llm if not model_changed else None,
    )
    if (
        not available_efforts
        and runtime_model is not None
        and bool(getattr(runtime_model, "reasoning", False))
        and model_runtime is not None
        and model_runtime.get_registered_provider_config(target_provider) is not None
    ):
        available_efforts = REASONING_LEVEL_ORDER

    fallback_effort = str(inherited_effort_fallback or "").strip().lower()

    def _default_inherited_effort(efforts: tuple[str, ...]) -> str:
        # Preserve an inherited "off" level only for reasoning models that
        # explicitly support "off" as a selectable level alongside higher modes.
        if fallback_effort and fallback_effort in efforts and efforts != ("off",):
            return fallback_effort
        return default_model_thinking_level(runtime_model, efforts)

    if not effort_inherits:
        effective_effort = requested_effort.strip().lower()
        if effective_effort not in available_efforts:
            supported = ", ".join(available_efforts) or "none"
            raise ValueError(
                f"Reasoning effort '{effective_effort}' is not supported for model "
                f"'{target_provider}/{target_model}'. Supported reasoning efforts: {supported}."
            )
    elif model_changed or model_was_selected:
        effective_effort = _default_inherited_effort(available_efforts)
    else:
        effective_effort = parent_effort

    child_config = config_with_model_budget(
        parent_config,
        model_runtime=model_runtime,
        provider=target_provider,
        model=target_model,
    )
    child_config = _clear_inherited_context_window_overrides(
        child_config,
        model_changed=model_changed,
        role_overrides=source_overrides,
    )
    if source_policy_active:
        request_policy = resolve_model_request_policy(parent_config, model=target_model, definition=runtime_model, root_service_tier=root_service_tier())
        child_config = replace(child_config, model_request_policy=request_policy)
        request_policy_changed = request_policy.request_signature() != inherited_policy.request_signature()
    child_llm_settings = getattr(child_config, "llm", None)
    if child_llm_settings is not None and (
        str(getattr(child_llm_settings, "provider", "") or "") != target_provider
        or str(getattr(child_llm_settings, "model", "") or "") != target_model
        or str(getattr(child_llm_settings, "reasoning_effort", "") or "").strip().lower()
        != effective_effort
    ):
        with suppress(TypeError, ValueError):
            child_config = replace(
                child_config,
                llm=replace(
                    child_llm_settings,
                    provider=target_provider,
                    model=target_model,
                    reasoning_effort=effective_effort,
                ),
            )
    inherited_off_equivalent = (
        effort_inherits
        and not model_changed
        and effective_effort in {"", "off"}
        and parent_effort in {"", "off"}
        and (not available_efforts or available_efforts == ("off",))
    )
    requires_fresh_adapter = (
        model_changed
        or (effective_effort != parent_effort and not inherited_off_equivalent)
        or request_policy_changed
        or source_owned_transport
    )
    if not requires_fresh_adapter or not build_adapter:
        return _SubagentLLMResolution(
            llm=inherited_llm,
            config=child_config,
            provider=target_provider,
            model=target_model,
            effort=effective_effort,
            owns_llm=False,
            effort_explicit=not effort_inherits,
            role_overrides=source_overrides,
            source_role_name=source_role_name,
            nickname_candidates=nickname_candidates,
        )

    from backend.llm.model_registry import create_session_llm
    source_capture_transport = source_owned_transport and not model_changed and model_inherits
    if source_capture_transport:
        # A Source child owns its client/turn state. Preserve the invoked
        # step's exact provider settings even after the live catalog refreshes.
        child_config = replace(child_config, llm=replace(inherited_llm._settings, reasoning_effort=effective_effort))

    adapter = None
    def create_owned_adapter() -> Any:
        nonlocal adapter
        adapter = create_session_llm(
            child_config,
            model_override=target_model,
            provider_override=target_provider,
            model_runtime=None if source_capture_transport else model_runtime,
        )
        return adapter

    try:
        # Provider/model resolution may execute configured command-backed
        # values and construct a native adapter. Keep that synchronous work
        # off the shared asyncio loop before publishing the child turn.
        adapter = await to_thread_cancel_safe(create_owned_adapter)
        if adapter is None:
            raise RuntimeError(
                f"Unable to create subagent adapter for '{target_provider}/{target_model}'."
            )
        built_efforts = model_thinking_levels(runtime_model, adapter)
        if not effort_inherits and effective_effort not in built_efforts:
            supported = ", ".join(built_efforts) or "none"
            raise ValueError(
                f"Reasoning effort '{effective_effort}' is not supported for model "
                f"'{target_provider}/{target_model}'. Supported reasoning efforts: {supported}."
            )
        if effort_inherits and (model_changed or model_was_selected):
            effective_effort = _default_inherited_effort(built_efforts)
        apply_model_thinking_level(
            adapter,
            runtime_model,
            effective_effort or "off",
        )
        if isinstance(adapter, LLMAdapter) and request_policy is not None:
            adapter.apply_model_request_policy(request_policy, service_tier_provider=root_service_tier)
        # Keep the child config snapshot and concrete adapter in lock step. A
        # model switch must not leave extensions or resume metadata observing
        # the parent's provider/model settings.
        primary_adapter = _primary_llm_adapter(adapter)
        adapter_settings = getattr(primary_adapter, "_settings", None)
        if adapter_settings is not None:
            with suppress(TypeError, ValueError):
                child_config = replace(child_config, llm=adapter_settings)
        elif getattr(child_config, "llm", None) is not None:
            with suppress(TypeError, ValueError):
                child_config = replace(
                    child_config,
                    llm=replace(
                        child_config.llm,
                        api_key=str(
                            getattr(primary_adapter, "_api_key", "")
                            or getattr(child_config.llm, "api_key", "")
                        ),
                        provider=str(
                            getattr(primary_adapter, "_provider_id", "")
                            or target_provider
                        ),
                        base_url=str(
                            getattr(primary_adapter, "_base_url", "")
                            or getattr(child_config.llm, "base_url", "")
                        ),
                        model=str(
                            getattr(primary_adapter, "_model", "")
                            or target_model
                        ),
                        reasoning_effort=effective_effort,
                        wire_api=str(
                            getattr(
                                getattr(primary_adapter, "capabilities", None),
                                "wire_api",
                                "",
                            )
                            or getattr(child_config.llm, "wire_api", "chat")
                        ),
                    ),
                )
    except BaseException:
        if adapter is not None and adapter is not inherited_llm:
            with suppress(Exception):
                await _close_subagent_llm(adapter)
        raise
    return _SubagentLLMResolution(
        llm=adapter,
        config=child_config,
        provider=target_provider,
        model=target_model,
        effort=effective_effort,
        owns_llm=adapter is not inherited_llm,
        effort_explicit=not effort_inherits,
        role_overrides=source_overrides,
        source_role_name=source_role_name,
        nickname_candidates=nickname_candidates,
    )


def _string_list(raw: Any) -> list[str]:
    return normalize_string_array(
        raw,
        field_name="write_scope",
        source="task input",
        reject_empty=False,
    )


def _bool_field(raw: Any, default: bool = False) -> bool:
    if isinstance(raw, bool):
        return raw
    if raw is None:
        return default
    if isinstance(raw, str):
        text = raw.strip().lower()
        if text in {"1", "true", "yes", "on"}:
            return True
        if text in {"0", "false", "no", "off"}:
            return False
    return bool(raw)


def _subagent_metadata(raw: dict[str, Any] | None) -> dict[str, Any]:
    raw = raw or {}
    raw_effort = (
        raw.get("reasoning_effort")
        if "reasoning_effort" in raw
        else raw.get("effort")
    )
    has_detach = "detach_from_parent" in raw
    has_cancel = "cancel_with_parent" in raw
    if has_detach:
        detach_from_parent = _bool_field(raw.get("detach_from_parent"), False)
        cancel_with_parent = (
            _bool_field(raw.get("cancel_with_parent"), not detach_from_parent)
            if has_cancel
            else (not detach_from_parent)
        )
    elif has_cancel:
        cancel_with_parent = _bool_field(raw.get("cancel_with_parent"), True)
        detach_from_parent = not cancel_with_parent
    else:
        cancel_with_parent = True
        detach_from_parent = False
    if detach_from_parent:
        cancel_with_parent = False
    teammate_name = str(
        raw.get("name")
        or raw.get("teammate_name")
        or ""
    ).strip()
    team_name = str(raw.get("team_name") or "").strip()
    public_mode = str(raw.get("mode") or raw.get("_agent_permission_mode") or "").strip()
    internal_mode = _PUBLIC_PERMISSION_MODE_TO_INTERNAL.get(
        public_mode,
        public_mode if public_mode in _PUBLIC_PERMISSION_MODE_TO_INTERNAL.values() else "",
    )
    team_mode = bool(team_name and teammate_name)
    if not team_mode and _bool_field(raw.get("team_mode") or raw.get("is_teammate"), False):
        # Durable transcripts from an already-running teammate retain the
        # derived runtime bit, but new model calls cannot set it directly.
        team_mode = True
    plan_mode_required = team_mode and (
        internal_mode == "plan" or _bool_field(raw.get("plan_mode_required"), False)
    )
    return {
        "cancel_with_parent": cancel_with_parent,
        "detach_from_parent": detach_from_parent,
        "read_only": _bool_field(raw.get("read_only"), False),
        "write_scope": _string_list(raw.get("write_scope")),
        # LLM overrides let a caller pin a model/reasoning effort instead of
        # inheriting the session.
        "provider": str(raw.get("provider") or "").strip(),
        "model": str(raw.get("model") or "").strip(),
        "effort": str(raw_effort or "").strip(),
        # Worktree isolation runs the subagent inside a temporary git worktree
        # instead of the shared workspace.
        "isolation": str(raw.get("isolation") or "").strip().lower(),
        "cwd": str(raw.get("cwd") or "").strip(),
        # Public teammate fields are {name, team_name, mode}; the booleans
        # below are derived runtime ownership metadata.
        "team_mode": team_mode,
        "plan_mode_required": plan_mode_required,
        "mode": "plan" if plan_mode_required else internal_mode,
        "team_name": team_name,
        "team_id": str(raw.get("team_id") or "").strip(),
        "teammate_name": teammate_name,
        "teammate_id": str(raw.get("teammate_id") or "").strip(),
        "plan_slug": str(raw.get("plan_slug") or "").strip(),
        **{key: raw[key] for key in ("task_name", "fork_turns") if key in raw},
    }


def _nonempty_subagent_metadata(raw: dict[str, Any] | None) -> dict[str, Any]:
    metadata = _subagent_metadata(raw)
    result = {
        key: value
        for key, value in metadata.items()
        if key != "effort" and value not in ("", [], None)
    }
    if metadata.get("effort") not in ("", None):
        result["reasoning_effort"] = metadata["effort"]
    return result


def _scope_is_within_any(scope: str, ceiling: list[str], workspace_root: str | Path | None = None) -> bool:
    """True when one workspace-relative scope sits inside any ceiling scope."""
    candidate = _canonical_write_scope(scope, workspace_root)
    return any(candidate.is_relative_to(_canonical_write_scope(allowed, workspace_root)) for allowed in ceiling)


def _narrowed_subagent_scope_metadata(
    inherited: dict[str, Any],
    requested: dict[str, Any],
    *,
    workspace_root: str | Path | None = None,
    child_workspace_root: str | Path | None = None,
    isolated: bool = False,
) -> dict[str, Any]:
    """Merge a child's requested fence into the inherited one by narrowing.

    ``read_only`` and ``write_scope`` are the keys ``subagent_scope_guard_reason``
    enforces, and both are model-facing on the ``task`` tool. Spreading the
    child's request last let it widen the parent's fence — and because the
    filter keeps ``False``, an unset ``read_only`` always cleared an inherited
    ``read_only: True``. Delegation may narrow authority, never widen it.
    """
    narrowed = dict(requested)
    narrowed["read_only"] = bool(inherited.get("read_only")) or bool(
        requested.get("read_only")
    )
    parent_scope = [
        str(scope) for scope in (inherited.get("write_scope") or []) if str(scope).strip()
    ]
    child_scope = [
        str(scope) for scope in (requested.get("write_scope") or []) if str(scope).strip()
    ]
    base = _canonical_write_scope(".", workspace_root)
    child_base = base if isolated else _canonical_write_scope(".", child_workspace_root or base)
    parents = [_canonical_write_scope(scope, base) for scope in parent_scope]
    children = [_canonical_write_scope(scope, child_base) for scope in child_scope]
    if parents:
        candidates = children or [
            child_base if child_base.is_relative_to(parent) else parent
            for parent in parents
        ]
        kept = {
            candidate if candidate.is_relative_to(parent) else parent
            for candidate in candidates for parent in parents
            if candidate.is_relative_to(parent) or parent.is_relative_to(candidate)
        }
        if not kept:
            raise ValueError("Requested child write_scope does not intersect the parent's write_scope")
        narrowed["write_scope"] = [os.path.relpath(scope, child_base).replace("\\", "/") for scope in sorted(kept)]
    elif children:
        narrowed["write_scope"] = [os.path.relpath(scope, child_base).replace("\\", "/") for scope in children]
    else:
        narrowed.pop("write_scope", None)
    return narrowed


def _persisted_session_toolset_policy(
    metadata: dict[str, Any],
) -> dict[str, Any] | None:
    """Project the parent-owned capability ceiling into durable child config."""

    if SESSION_TOOLSET_POLICY_METADATA_KEY in metadata:
        raw = metadata[SESSION_TOOLSET_POLICY_METADATA_KEY]
    elif ACTIVE_TOOLSET_POLICY_METADATA_KEY in metadata:
        # Older sessions had only the effective policy.  It is a safe, narrower
        # fallback for their first resume; new sessions always write the
        # dedicated session key and therefore do not freeze per-turn state.
        raw = metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY]
    else:
        return None
    try:
        return restore_toolset_policy(
            raw,
            label="parent session tool capability policy",
        ).to_mapping()
    except ValueError as exc:
        raise RuntimeError("parent session tool capability policy is invalid") from exc


def _normalize_child_task_name(raw: Any) -> str:
    return normalize_agent_task_name(raw, required=False)


def _normalize_fork_turns(raw: Any) -> str:
    return normalize_agent_fork_turns(raw, default="none")


def _fork_snapshot_for_child(
    parent_metadata: dict[str, Any],
    fork_turns: str,
    *, parent_builder: Any = None,
) -> dict[str, Any] | None:
    mode = _normalize_fork_turns(fork_turns)
    if mode == "none":
        return None
    parent_builder = parent_builder if parent_builder is not None else parent_metadata.get("_context_builder")
    export_snapshot = getattr(parent_builder, "export_snapshot", None)
    if not callable(export_snapshot):
        raise ValueError(
            "fork_turns requires an active parent ContextBuilder"
        )
    snapshot = export_snapshot()
    snapshot.get("extension_state", {}).pop("pending_messages", None)
    snapshot.get("extension_state", {}).pop("followups", None)
    history = snapshot.get("history") if isinstance(snapshot, dict) else None
    if not isinstance(history, list):
        raise ValueError("parent context snapshot history is unavailable")

    # Keep the current user input but drop the assistant message that contains
    # the in-flight spawn call and any later tool protocol items. This avoids
    # forking a dangling tool-call/result pair into the child.
    user_indices = [
        index
        for index, item in enumerate(history)
        if isinstance(item, dict) and str(item.get("role") or "") == "user"
    ]
    if not user_indices:
        start = end = 0
        selected_history: list[dict[str, Any]] = []
    else:
        end = user_indices[-1] + 1
        start = 0
        if mode != "all":
            count = int(mode)
            start = user_indices[max(0, len(user_indices) - count)]
        selected_history = [
            dict(item)
            for item in history[start:end]
            if isinstance(item, dict)
        ]
    from backend.agent.extension_history import REWIND_KEY, rebase_extension_history
    from backend.conversations.context_delta import rebase_turn_admissions
    rebase_extension_history(snapshot.get("extension_state", {}), removed_prefix=start, inserted_prefix=0)
    timeline = snapshot.get("extension_state", {}).get(REWIND_KEY)
    if timeline is not None:
        timeline["floor"] = min(timeline["floor"], len(selected_history))
        for item in timeline["changes"]:
            item["history_end"] = min(item["history_end"], len(selected_history))
    snapshot["turn_admissions"] = {
        key: boundary for key, boundary in rebase_turn_admissions(
            snapshot.get("turn_admissions", {}), removed_prefix=start, inserted_prefix=0,
        ).items() if boundary["history_end"] <= len(selected_history)
    }
    snapshot["history_frozen_count"] = max(0, min(len(selected_history), snapshot.get("history_frozen_count", 0) - start))
    snapshot.pop("extension_cursor", None)
    return {**snapshot, "history": selected_history}


def _subagent_prompt_cache_fork_diagnostic(
    parent_summary: Any,
    child_summary: Any,
) -> dict[str, Any]:
    return prompt_cache_fork_diagnostic(parent_summary, child_summary)


def _hook_veto(result: Any) -> tuple[bool, str]:
    """Return whether a lifecycle hook vetoed the next state transition."""

    if result is None:
        return False, ""
    blocked = bool(getattr(result, "blocked", False))
    if not blocked:
        return False, ""
    message = str(
        getattr(result, "message", "")
        or getattr(result, "feedback", "")
        or "Hook blocked the lifecycle transition"
    ).strip()
    return True, message


def _is_team_subagent(metadata: dict[str, Any] | None) -> bool:
    """Return whether the child carries teammate ownership metadata."""
    raw = metadata if isinstance(metadata, dict) else {}
    return bool(
        str(raw.get("team_name") or "").strip()
        and str(raw.get("name") or raw.get("teammate_name") or "").strip()
    ) or any(
        str(raw.get(key) or "").strip()
        for key in ("team_name", "team_id", "teammate_name", "teammate_id")
    ) or bool(raw.get("team_mode") or raw.get("is_teammate"))


async def _run_task_created_hook(
    hook_manager: Any | None,
    *,
    task_id: str,
    subject: str,
    description: str,
    teammate_name: str = "",
    team_name: str = "",
) -> Any | None:
    if hook_manager is None:
        return None
    return await hook_manager.run_task_created(
        task_id=task_id,
        subject=subject,
        description=description,
        teammate_name=teammate_name,
        team_name=team_name,
    )


async def _run_task_completed_hook(
    hook_manager: Any | None,
    *,
    task_id: str,
    subject: str,
    description: str,
    teammate_name: str = "",
    team_name: str = "",
) -> Any | None:
    if hook_manager is None:
        return None
    return await hook_manager.run_task_completed(
        task_id=task_id,
        subject=subject,
        description=description,
        teammate_name=teammate_name,
        team_name=team_name,
    )


async def _run_teammate_idle_hook(
    hook_manager: Any | None,
    *,
    teammate_name: str = "",
    team_name: str = "",
) -> Any | None:
    if hook_manager is None:
        return None
    return await hook_manager.run_teammate_idle(
        teammate_name=teammate_name,
        team_name=team_name,
    )


_SubagentLifecycleAction = Literal["continue", "idle", "terminal"]


@dataclass(frozen=True, slots=True)
class _SubagentLifecycleDecision:
    """One post-SubagentStop transition owned by the child lifecycle."""

    action: _SubagentLifecycleAction
    gate: str
    prompt: str = ""
    task_id: str = ""


@dataclass(slots=True)
class _SubagentLifecycleOwner:
    """Own the child turn-exit gates without committing durable terminal state.

    ``QueryEngine`` owns the SubagentStop gate before it commits the child turn.
    Once that gate passes, this owner checks only the teammate-specific gates.
    The caller may seal the durable subagent record only after ``terminal``;
    ``continue`` must become the next model prompt and ``idle`` remains live.
    """

    subagent_id: str
    agent_type: str
    runtime: Any
    hook_manager: Any | None = None
    team_mode: bool = False
    teammate_name: str = ""
    team_name: str = ""
    conversation_id: str = ""
    subject: str = ""

    def __post_init__(self) -> None:
        self.subagent_id = str(self.subagent_id or "").strip()
        self.agent_type = str(self.agent_type or "").strip()
        self.teammate_name = str(self.teammate_name or "").strip()
        self.team_name = str(self.team_name or "").strip()
        self.conversation_id = str(self.conversation_id or "").strip()
        self.subject = str(self.subject or "").strip()
        if not self.subagent_id or not self.agent_type:
            raise ValueError("Subagent lifecycle owner requires an id and agent type")
        if self.team_mode and (not self.teammate_name or not self.team_name):
            raise ValueError("Teammate lifecycle owner requires teammate and team names")

    def bind_turn_state(self, state: Any) -> None:
        """Mark one AgentState so answer acceptance dispatches SubagentStop."""

        state.prompt_context["subagent"] = self.agent_type
        state.prompt_context["subagent_id"] = self.subagent_id
        state.prompt_context.pop("subagent_stop_prevented_continuation", None)

    def _owned_in_progress_tasks(self) -> tuple[Any, ...]:
        records = self.runtime.list_swarm_tasks(
            assignee=self.teammate_name,
            status="in_progress",
            team_name=self.team_name,
            conversation_id=self.conversation_id,
            limit=100,
        )
        owned = (
            record
            for record in records
            if str(getattr(record, "assignee", "") or "") == self.teammate_name
            and str(getattr(record, "status", "") or "") == "in_progress"
            and str(getattr(record, "team_name", "") or "") == self.team_name
            and str(getattr(record, "conversation_id", "") or "")
            == self.conversation_id
        )
        return tuple(
            sorted(
                owned,
                key=lambda record: (
                    int(getattr(record, "created_at", 0) or 0),
                    str(getattr(record, "task_id", "") or ""),
                ),
            )
        )

    def _current_owned_task(self, task_id: str) -> Any | None:
        task = self.runtime.get_swarm_task(
            task_id,
            conversation_id=self.conversation_id,
        )
        if task is None:
            return None
        if (
            str(getattr(task, "assignee", "") or "") != self.teammate_name
            or str(getattr(task, "status", "") or "") != "in_progress"
            or str(getattr(task, "team_name", "") or "") != self.team_name
            or str(getattr(task, "conversation_id", "") or "")
            != self.conversation_id
        ):
            return None
        return task

    @staticmethod
    def _gate_decision(result: Any, *, gate: str, task_id: str = "") -> _SubagentLifecycleDecision | None:
        if result is None:
            return None
        if bool(getattr(result, "prevent_continuation", False)):
            return _SubagentLifecycleDecision(
                "terminal",
                gate,
                str(
                    getattr(result, "stop_reason", "")
                    or getattr(result, "message", "")
                    or f"{gate} hook prevented continuation"
                ).strip(),
                task_id,
            )
        blocked, prompt = _hook_veto(result)
        if blocked:
            return _SubagentLifecycleDecision("continue", gate, prompt, task_id)
        return None

    async def after_subagent_stop(self, state: Any) -> _SubagentLifecycleDecision:
        """Advance task/idle gates after QueryEngine accepted SubagentStop."""

        if bool(state.prompt_context.get("subagent_stop_prevented_continuation")):
            return _SubagentLifecycleDecision("terminal", "subagent_stop")
        if not self.team_mode:
            return _SubagentLifecycleDecision("terminal", "subagent_stop")

        for snapshot in self._owned_in_progress_tasks():
            task_id = str(getattr(snapshot, "task_id", "") or "")
            task = self._current_owned_task(task_id)
            if task is None:
                continue
            result = await _run_task_completed_hook(
                self.hook_manager,
                task_id=task.task_id,
                subject=task.title,
                description=task.description,
                teammate_name=self.teammate_name,
                team_name=self.team_name,
            )
            decision = self._gate_decision(
                result,
                gate="task_completed",
                task_id=task.task_id,
            )
            if decision is not None:
                return decision

        result = await _run_teammate_idle_hook(
            self.hook_manager,
            teammate_name=self.teammate_name,
            team_name=self.team_name,
        )
        decision = self._gate_decision(result, gate="teammate_idle")
        if decision is not None:
            return decision
        return _SubagentLifecycleDecision("idle", "teammate_idle")

