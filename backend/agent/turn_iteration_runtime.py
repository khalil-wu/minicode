"""Prepare one model iteration before context budgeting and provider I/O."""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass, field
from dataclasses import replace
from typing import Any

from backend.agent.message import AgentEvent
from backend.agent.provider_protocol import update_responses_client_metadata
from backend.agent.agent_identity import AgentPath
from backend.agent.skill_activation import activate_turn_skills
from backend.agent.tool_schema_derivation import (
    TurnToolSchemaDerivation,
    derive_turn_tool_schema_state,
    effective_toolset_policy,
    requested_tool_mode,
)
from backend.llm.capabilities import (
    capabilities_for_adapter,
    is_gpt_image_model,
    require_tool_calling,
)
from backend.tools.toolsets import ACTIVE_TOOLSET_POLICY_METADATA_KEY, ToolsetPolicy
from backend.tools.registry import ToolRegistry
from backend.tools.realtime_tools import active_realtime_service
from backend.services.context_budget import build_context_compacted_event, context_ledger_snapshot

logger = logging.getLogger(__name__)


@dataclass(slots=True)
class TurnIterationPreparation:
    tool_schemas: list[dict[str, Any]]
    tool_schema_state: TurnToolSchemaDerivation
    events: list[AgentEvent] = field(default_factory=list)
    terminal: bool = False
    started_ms: float = 0.0


class ModelToolSchemas:
    """One permission-aware schema projection for startup and model iterations."""

    def __init__(self) -> None:
        self._base_schema_key: tuple[Any, ...] | None = None
        self._base_schema_permission: Any = None
        self._base_schemas: list[dict[str, Any]] = []

    def derive(self, *, tool_context, tool_registry, state, permission_checker, workspace_root, llm,
            code_mode_only, base_policy, mcp_version, mcp_instructions,
            previous_tool_schema_state=None) -> TurnToolSchemaDerivation:
        run_context = tool_context.run_context
        snapshot = run_context.model_execution
        active_policy = effective_toolset_policy(
            realtime_service=active_realtime_service(tool_context),
            model_execution=snapshot,
            multi_agent_version=run_context.multi_agent_version,
            base_policy=base_policy,
            tool_registry=tool_registry,
            disabled_tools=state.disabled_tools,
            requires_explicit_workspace=bool(
                tool_context.run_context
                and tool_context.run_context.requires_explicit_workspace
            ),
            workspace_root=workspace_root,
            permission_mode=str(tool_context.permission.mode or ""),
            is_subagent=run_context.is_subagent or run_context.session_source == "subagent",
            hosted_web_search=(
                callable(getattr(llm, "supports_hosted_web_search", None))
                and llm.supports_hosted_web_search()
            ),
            hosted_cached_search=(callable(getattr(llm, "hosted_web_search_supports_cached", None))
                and llm.hosted_web_search_supports_cached()),
            supports_search_tool=(snapshot.model_info.supports_search_tool if snapshot is not None and snapshot.model_info is not None
                else snapshot.config.llm.supports_search_tool if snapshot is not None
                else getattr(getattr(llm, "_settings", None), "supports_search_tool", False)),
            tool_mode=requested_tool_mode(
                default_code_mode_only=code_mode_only,
                model_execution=run_context.model_execution,
                llm=llm,
            ),
        )
        loaded_deferred_tools = frozenset(
            str(name).strip()
            for name in getattr(state, "loaded_deferred_tools", set())
            if str(name).strip()
        )
        if active_policy is not None and loaded_deferred_tools:
            get_tool_spec = getattr(tool_registry, "get_tool_spec", None)
            if callable(get_tool_spec):
                loaded_deferred_tools = frozenset(
                    name
                    for name in loaded_deferred_tools
                    if active_policy.is_available(get_tool_spec(name))
                )
        if loaded_deferred_tools:
            base_policy = active_policy or ToolsetPolicy.default()
            active_policy = replace(
                base_policy,
                enabled_tools=frozenset(base_policy.enabled_tools) | frozenset(
                    tool_registry.get_tool_spec(name).policy_identity or name
                    for name in loaded_deferred_tools
                ),
            )
        from backend.tools.environment_policy import policy_for_environment_snapshot

        features = run_context.model_execution.config.feature_flags if run_context.model_execution is not None else None
        active_policy = policy_for_environment_snapshot(active_policy, run_context.turn_environments,
            stable_environment_tools=features.enabled("stable_environment_tools", default=False) if features is not None else False)
        active_policy = replace(active_policy, model_messages=(snapshot.model_info.model_messages
            if snapshot is not None and snapshot.model_info is not None else None))
        mcp_manager = run_context.mcp_manager
        if not active_policy.code_mode_only and (mcp_manager is None or not mcp_manager.has_enabled_servers()):
            active_policy = active_policy.with_disabled_tools({"list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"})
        permission_decisions: dict[str, Any] = {}
        # The execution boundary reads the policy from metadata as well as
        # the schema builder.  Publish the *final* policy after deferred tools
        # have been activated; writing the pre-activation value here would let
        # a valid tool_search result render in the next schema while a direct
        # model tool call is still rejected by the runtime guard.
        tool_context.metadata[ACTIVE_TOOLSET_POLICY_METADATA_KEY] = active_policy
        run_context.toolset_policy = active_policy
        schema_key = (
            tool_registry.schema_source,
            tool_registry.version,
            mcp_version,
            active_policy.cache_key(),
            id(permission_checker),
        )
        # Both projections describe one synchronous preparation boundary.
        # Reuse its permission decisions without retaining them across steps.
        if (schema_key != self._base_schema_key
                or tool_context.permission is not self._base_schema_permission):
            self._base_schemas = tool_registry.get_schemas(
                permission_checker=permission_checker,
                permission_context=tool_context.permission,
                toolset_policy=active_policy,
                mcp_registry_version=mcp_version,
                permission_decisions=permission_decisions,
            )
            self._base_schema_key = schema_key
            self._base_schema_permission = tool_context.permission
        base_schemas = self._base_schemas
        schema_state = derive_turn_tool_schema_state(
            base_tool_schemas=base_schemas,
            mcp_instructions=mcp_instructions,
            tool_registry=tool_registry,
            permission_checker=permission_checker,
            permission_context=tool_context.permission,
            toolset_policy=active_policy,
            mcp_registry_version=mcp_version,
            previous=previous_tool_schema_state,
            permission_decisions=permission_decisions,
        )
        return schema_state


class TurnIterationRuntime:
    """Own the mutable capability boundary at the start of every iteration.

    Permissions, visible tools, queued steering, and provider capabilities can
    all change between provider calls. Keeping them together prevents the loop
    from building context with one tool set and sending a different one.
    """

    def __init__(
        self,
        *,
        context: Any,
        state: Any,
        llm: Any,
        tool_registry: ToolRegistry,
        permission_checker: Any,
        tool_context: Any,
        turn_kernel: Any,
        metadata: dict[str, Any],
        workspace_root: Any,
        mcp_catalog: Any,
        active_toolset_policy_factory: Any,
        populate_prompt_context: Any,
        run_record: Any,
        skill_manager: Any | None = None,
        agent_session: Any | None = None,
        code_mode_only: bool | None = False,
        llm_request_metadata: dict[str, Any] | None = None,
    ) -> None:
        self.context = context
        self.state = state
        self.llm = llm
        self.tool_registry = tool_registry
        self.base_tool_registry = tool_registry
        self.permission_checker = permission_checker
        self.tool_context = tool_context
        self.turn_kernel = turn_kernel
        self.metadata = metadata
        self.workspace_root = workspace_root
        self.mcp_catalog = mcp_catalog
        self.active_toolset_policy_factory = active_toolset_policy_factory
        self.populate_prompt_context = populate_prompt_context
        self.run_record = run_record
        self.skill_manager = skill_manager
        self.agent_session = agent_session
        self.code_mode_only = code_mode_only
        self.llm_request_metadata = dict(llm_request_metadata) if llm_request_metadata is not None else None
        self._model_schemas = ModelToolSchemas()

    def sync_active_session_model(self, snapshot: Any) -> Any:
        """Capture the selection before context preparation and provider I/O."""

        owner = self.agent_session
        self.tool_context.run_context.active_model_execution = snapshot
        self.tool_context.model_execution = snapshot
        active_llm = snapshot.llm if snapshot is not None else getattr(owner, "llm", None)
        if snapshot is not None and owner is not None:
            owner.llm = snapshot.llm
            owner.token_budget = snapshot.config.token_budget
        if active_llm is not None:
            self.llm = active_llm
            self.tool_context.llm = active_llm
            self.context.bind_llm(active_llm)
        active_budget = snapshot.config.token_budget if snapshot is not None else getattr(owner, "token_budget", None)
        if active_budget is not None:
            self.context.bind_budget(active_budget)
        active_registry = (
            getattr(owner, "tool_registry", None) if owner is not None else None
        ) or self.base_tool_registry
        self.base_tool_registry = active_registry
        context_tool = active_registry.get_tool("new_context")
        if snapshot is not None and self.context._context_window_source_config is not None:
            from backend.agent.token_budget_activation import register_context_window_tools
            self.context.bind_context_window_model(snapshot)
            register_context_window_tools(
                active_registry,
                self.context._context_window_config,
                model_messages=getattr(getattr(snapshot.config, "llm", None), "model_messages", None),
            )
        else:
            self.context.configure_context_window(context_tool.config if context_tool is not None else None)
        self.context.bind_history_notes(
            active_registry, snapshot,
            session_id=self.tool_context.run_context.responses_session_id,
            agent_name=AgentPath.parse(self.turn_kernel.run_record.agent_path).logical_name,
        )
        if self.tool_context.run_context.guardian_async_service is not None:
            self.tool_context.run_context.guardian_async_service.schedule_prewarm(self.tool_context)
        return self.llm

    async def prepare_step(
        self,
        *,
        previous_tool_schema_state: TurnToolSchemaDerivation | None,
        initial_turn_pending: bool,
    ) -> TurnIterationPreparation:
        """Capture the model, tools and permissions before claiming any input."""
        run_context = self.tool_context.run_context
        from backend.agent.turn_trace import turn_trace_shared

        trace = turn_trace_shared(f"turn[{getattr(self.tool_context, 'conversation_id', '') or ''}]")
        prepare_started_ms = max(0.0, (time.monotonic() - trace.started) * 1000.0)
        trace.mark("iteration.prepare.start")
        if callable(getattr(run_context, "apply_pending_turn_settings", None)):
            await run_context.apply_pending_turn_settings()
        if run_context.refresh_model_auth is not None:
            while (snapshot := run_context.model_execution) is not None:
                refreshed = await run_context.refresh_model_auth(snapshot, False, run_context.model_owner_task)
                if run_context.model_execution is snapshot:
                    run_context.model_execution = refreshed
                    break
                # A host selection published during the await owns the next
                # step. Refresh that choice under the same admission deadline.
        trace.mark("refresh_model_auth")
        snapshot = run_context.model_execution
        target_plugin_revision = int(getattr(run_context, "plugin_capabilities_revision", 0) or 0)
        applied_plugin_revision = int(getattr(run_context, "plugin_capabilities_applied_revision", 0) or 0)
        plugin_dirty = bool(
            run_context.plugin_capabilities_changed
            or target_plugin_revision != applied_plugin_revision
        )
        effective_config_stack = (
            run_context.plugin_capability_config
            if plugin_dirty and run_context.plugin_capability_config is not None
            else (snapshot.config.config_layer_stack if snapshot is not None else None)
        )
        if plugin_dirty and run_context.plugin_capability_config is not None:
            from backend.feature_flags import load_feature_flags

            effective_feature_flags = load_feature_flags(
                effective_config_stack.effective_config(),
                managed_requirements=effective_config_stack.requirements.feature_requirements,
            )
        elif snapshot is not None:
            effective_feature_flags = snapshot.config.feature_flags
        else:
            effective_feature_flags = None
        if effective_feature_flags is not None:
            self.context._feature_flags = effective_feature_flags
            if (
                isinstance(self.llm_request_metadata, dict)
                and not isinstance(self.metadata.get("interrupt_on_cancel"), bool)
            ):
                self.llm_request_metadata["interrupt_on_cancel"] = bool(
                    effective_feature_flags.enabled("interrupt_on_cancel", False)
                )
        if plugin_dirty:
            from backend.async_cleanup import to_thread_cancel_safe
            from backend.hooks.manager import load_hook_manager_for_workspace

            previous_hooks = run_context.hook_manager
            if previous_hooks is not None:
                hooks = await to_thread_cancel_safe(load_hook_manager_for_workspace, self.workspace_root,
                    config_layer_stack=run_context.plugin_capability_config,
                    session_id=previous_hooks.scope_id, owner_session_id=previous_hooks.owner_session_id)
                hooks.adopt_session_runtime(previous_hooks)
                hooks.bind_runtime(llm=self.llm, tool_registry=self.base_tool_registry, tool_context=self.tool_context)
                run_context.hook_manager = hooks
                self.context.bind_hook_manager(hooks)
            if run_context.environment_manager is None and self.context.skill_manager is not None:
                skills = await to_thread_cancel_safe(self.context.skill_manager.snapshot, self.workspace_root,
                    config_stack=run_context.plugin_capability_config, force_reload=True)
                self.context.bind_skill_manager(skills, self.workspace_root, config_stack=run_context.plugin_capability_config)
                run_context.skill_manager = self.context.skill_manager
                self.skill_manager = self.context.skill_manager
        if run_context.environment_manager is not None:
            from backend.agent.environment_runtime import refresh_run_environment_capabilities
            from backend.workspace.executor_local_policy import local_sandbox_policy

            permission_refreshed = self.turn_kernel.refresh_live_permission_context()
            # The turn bootstrap already prepared this turn's environment
            # capabilities, network step and companions. Rebuilding them here
            # repeated the same discovery and companion registration on every
            # iteration; reuse the prepared surface while the turn is the same.
            prepared = run_context.environment_capabilities
            prepared_turn = str(self.metadata.get("turn_id") or "")
            thread_environments = run_context.thread_environments
            if thread_environments is None and run_context.environment_thread_runtime is not None:
                thread_environments = run_context.environment_thread_runtime.thread_environments
            environment_readiness_changed = (
                run_context.turn_environments is None
                or (
                    thread_environments is not None
                    and not thread_environments.closed
                    and thread_environments.readiness_signature() != run_context.turn_environments.readiness_signature()
                )
            )
            reuse_prepared = (
                prepared is not None
                and run_context.network_step is not None
                and prepared_turn != ""
                and getattr(run_context, "environment_prepared_turn_id", "") == prepared_turn
                and not plugin_dirty
                and not environment_readiness_changed
                and not permission_refreshed
            )
            if not reuse_prepared:
                prepared = await refresh_run_environment_capabilities(run_context,
                    agent_session=self.agent_session, permission_context=self.tool_context.permission,
                    config_stack=effective_config_stack,
                    feature_flags=effective_feature_flags, registry=self.base_tool_registry,
                    artifact_store=self.tool_context.artifact_store, workspace_root=self.workspace_root,
                    conversation_id=self.tool_context.conversation_id, turn_id=self.tool_context.turn_id,
                    mcp_optional_startup_grace_ms=snapshot.config.mcp_optional_startup_grace_ms)
                trace.mark("refresh_environment_capabilities")
                if getattr(prepared, "executor_hook_sources", ()) and run_context.hook_manager is not None:
                    from backend.hooks.environment import with_executor_plugin_hooks

                    updated_hooks = with_executor_plugin_hooks(
                        self.tool_context,
                        prepared.executor_hook_sources,
                        parent=run_context.hook_manager,
                    )
                    if updated_hooks is not None:
                        run_context.hook_manager = updated_hooks
                        self.context.bind_hook_manager(updated_hooks)
                from backend.agent.environment_runtime import prepare_environment_companions

                await prepare_environment_companions(run_context, self.base_tool_registry, self.agent_session,
                    config_stack=effective_config_stack, trace=trace)
                trace.mark("register_cua_companion")
                run_context.environment_prepared_turn_id = prepared_turn
            else:
                trace.mark("reuse_environment_capabilities")
            # bind_skill_manager is reuse-specific; the per-turn sandbox,
            # environment and instruction binding that follows runs for both
            # branches and previously appeared twice on the reuse path.
            self.context.bind_skill_manager(prepared.skill_manager, self.workspace_root)
            run_context.skill_manager = self.context.skill_manager
            self.skill_manager = self.context.skill_manager
            primary = run_context.turn_environments.primary()
            policy = local_sandbox_policy(primary.permission_scope.sandbox_context()) if primary is not None and not primary.is_remote else None
            self.tool_context.sandbox_policy = policy
            self.tool_context.allow_network = policy.allow_network if policy is not None else False
            self.tool_context.environment_id = primary.selection.environment_id if primary is not None else ""
            if effective_config_stack is not None:
                self.context.configure_project_instructions(effective_config_stack.project_instruction_config())
        model_events: list[AgentEvent] = []
        if snapshot is not None and not self.context.auto_compaction_disabled and self.context.history_length > 0:
            from backend.agent.context import CompactionNoopError, comp_hash_changed
            from backend.agent.token_budget_activation import resolve_model_context_window_config
            from backend.llm.base import LLMAdapter

            prev_settings = self.context.previous_turn_settings() or {}
            in_turn_switch = self.context._llm is not None and self.context._llm is not snapshot.llm
            prev_model = str(
                prev_settings.get("model")
                or (
                    self.context._llm.model_id()
                    if in_turn_switch and isinstance(self.context._llm, LLMAdapter)
                    else ""
                )
            ).strip()
            prev_provider = str(
                prev_settings.get("provider")
                or (
                    getattr(getattr(self.context._llm, "_settings", None), "provider", "")
                    if in_turn_switch
                    else ""
                )
                or snapshot.provider
            ).strip()
            prev_comp_hash = prev_settings.get("comp_hash")
            if prev_comp_hash is None and in_turn_switch:
                prev_info = getattr(self.context, "_context_window_model_info", None)
                prev_comp_hash = getattr(prev_info, "comp_hash", None) if prev_info is not None else None
            current_comp_hash = (
                getattr(snapshot.model_info, "comp_hash", None)
                if snapshot.model_info is not None
                else getattr(getattr(snapshot.llm, "_settings", None), "comp_hash", None)
            )
            current_model = str(snapshot.model or "").strip()

            should_compact_for_comp_hash = comp_hash_changed(prev_comp_hash, current_comp_hash)
            should_compact_for_downshift = False
            if not should_compact_for_comp_hash and (
                (prev_model and current_model and prev_model != current_model) or in_turn_switch
            ):
                new_window_cfg = resolve_model_context_window_config(snapshot.config, snapshot.model_info)
                new_context_window = (
                    new_window_cfg.model_context_window
                    or (snapshot.config.token_budget.total if snapshot.config.token_budget else 0)
                )
                old_context_window = prev_settings.get("context_window")
                if old_context_window is None and in_turn_switch and self.context._budget is not None:
                    old_context_window = self.context._budget.total
                if old_context_window and new_context_window and int(old_context_window) > int(new_context_window):
                    active_tokens = self.context.token_usage
                    scope = str(new_window_cfg.model_auto_compact_token_limit_scope or "total").strip().lower()
                    if scope == "body_after_prefix":
                        limit_reached = active_tokens >= int(new_context_window)
                    else:
                        auto_limit = new_window_cfg.model_auto_compact_token_limit
                        if auto_limit is None:
                            target_budget = snapshot.config.token_budget
                            auto_limit = target_budget.total - target_budget.reserved_response_tokens
                        limit_reached = active_tokens > int(auto_limit) or active_tokens >= int(new_context_window)
                    should_compact_for_downshift = bool(limit_reached)

            if should_compact_for_comp_hash or should_compact_for_downshift:
                target_budget = snapshot.config.token_budget
                previous_llm = self.context._llm if in_turn_switch else None
                owned_previous_llm = None
                if previous_llm is None and prev_model and prev_model != current_model:
                    try:
                        from backend.llm.model_registry import create_session_llm

                        owned_previous_llm = create_session_llm(
                            snapshot.config,
                            provider_override=prev_provider or snapshot.provider,
                            model_override=prev_model,
                            model_runtime=snapshot.model_runtime,
                        )
                        previous_llm = owned_previous_llm
                    except Exception as exc:
                        logger.warning(
                            "Unable to instantiate previous model %s/%s for pre-sampling compaction (%s); using current model",
                            prev_provider,
                            prev_model,
                            exc,
                        )
                        previous_llm = snapshot.llm
                try:
                    if previous_llm is not None and previous_llm is not self.context._llm:
                        self.context.bind_llm(previous_llm)
                    before = context_ledger_snapshot(self.context)
                    replacement_for_compact = (
                        snapshot.llm if self.context._llm is not snapshot.llm else None
                    )
                    summary = await self.context.compact(
                        restore_state=self.state,
                        replacement_budget=target_budget,
                        replacement_llm=replacement_for_compact,
                        request_metadata=self.llm_request_metadata,
                        reason="comp_hash_changed" if should_compact_for_comp_hash else "model_downshift",
                        phase="pre_turn",
                    )
                    model_events.append(
                        build_context_compacted_event(summary, before, context_ledger_snapshot(self.context))
                    )
                except CompactionNoopError:
                    pass
                finally:
                    if owned_previous_llm is not None:
                        close_fn = getattr(owned_previous_llm, "aclose", None)
                        if callable(close_fn):
                            try:
                                await close_fn()
                            except Exception:
                                pass
                    # Always restore active session model binding so self.context._llm
                    # never dangles on a closed owned_previous_llm if compact() raises.
                    self.sync_active_session_model(snapshot)
        self.sync_active_session_model(snapshot)
        from backend.agent.shell_version import shell_version_for_environment
        run_context.shell_version = await shell_version_for_environment(run_context.turn_environments,
            enabled=snapshot is not None and snapshot.config.feature_flags.enabled("powershell_shell_version"))
        if plugin_dirty:
            run_context.plugin_install_tools = None
            if int(getattr(run_context, "plugin_capabilities_revision", 0) or 0) == target_plugin_revision:
                run_context.plugin_capabilities_changed = False
                run_context.plugin_mcp_dirty = False
                run_context.plugin_capabilities_applied_revision = target_plugin_revision
        mcp_version, mcp_instructions = await self.mcp_catalog(self.base_tool_registry)
        self.tool_registry = self.base_tool_registry.fork()
        from backend.tools.plugin_install import bind_plugin_install_tools
        await bind_plugin_install_tools(self.tool_registry, self.tool_context)
        self.tool_context.tool_registry = self.tool_registry
        self.tool_context.run_context.active_tool_registry = self.tool_registry
        self.state.loaded_deferred_tools.intersection_update(self.tool_registry.list_tools())
        trace.mark("tool_registry_fork")
        self.turn_kernel.refresh_live_permission_context()
        base_policy = self.active_toolset_policy_factory(
            permission_context=self.tool_context.permission,
        )
        schema_state = self._model_schemas.derive(
            tool_context=self.tool_context, tool_registry=self.tool_registry, state=self.state,
            permission_checker=self.permission_checker, workspace_root=self.workspace_root, llm=self.llm,
            code_mode_only=self.code_mode_only, base_policy=base_policy, mcp_version=mcp_version,
            mcp_instructions=mcp_instructions, previous_tool_schema_state=previous_tool_schema_state,
        )
        active_policy = run_context.toolset_policy
        trace.mark("derive_tool_schemas")
        active_capabilities = capabilities_for_adapter(self.llm)
        dedicated_image_model = is_gpt_image_model(active_capabilities.model) or (
            active_capabilities.image_generation is True
            and active_capabilities.tool_calling is False
        )
        if dedicated_image_model:
            # Dedicated Images API models are valid main-turn models, but they
            # never receive local function schemas or tool runtime guidance.
            # Keeping tool_calling=False accurately describes the provider;
            # the empty schema is what makes this image-only turn admissible.
            schema_state = replace(
                schema_state,
                tool_schemas=[],
                tool_names=[],
                model_catalog=None,
            )
        self.populate_prompt_context(
            state=self.state,
            metadata=self.metadata,
            workspace_root=self.workspace_root,
            permission_context=self.tool_context.permission,
            run_context=self.tool_context.run_context,
        )
        trace.mark("populate_prompt_context")

        tool_schemas = schema_state.tool_schemas
        self.context._async_compaction_execution = snapshot
        self.state.prompt_context["model_catalog"] = (
            schema_state.model_catalog.fragment() if schema_state.model_catalog is not None else None)
        self.state.prompt_context["model_catalog_namespace"] = (
            active_policy.spawn_model_catalog.namespace if active_policy.spawn_model_catalog is not None else None)
        if self.tool_context.run_context.extension_actions is not None:
            self.tool_context.run_context.extension_actions.tool_schemas = tool_schemas
        self.state.prompt_context["tool_names"] = schema_state.tool_names
        events: list[AgentEvent] = model_events
        if self.context.token_budget_enabled and self.context.needs_compaction(self.state, tool_schemas=tool_schemas):
            # A new user steer is admitted after the previous window rolls
            # over. Its original text must belong to the new active window.
            from backend.agent.token_budget_runtime import run_context_window_compaction
            async for event in run_context_window_compaction(self.context, self.state):
                events.append(event)
            if self.state.stopped_reason:
                return TurnIterationPreparation(tool_schemas, schema_state, events)
        await self.context.prepare_history_notes_thread_context(
            state=self.state, session_id=self.tool_context.run_context.responses_session_id,
            agent_name=AgentPath.parse(self.turn_kernel.run_record.agent_path).logical_name,
        )
        if initial_turn_pending and self.llm.supports_session_prewarm:
            from backend.async_cleanup import retain_cleanup_task
            from backend.agent.provider_protocol import build_llm_request_metadata, build_provider_attempt_metadata

            request_metadata = build_llm_request_metadata(metadata=self.metadata,
                session_id=self.tool_context.session_id, task_id=self.tool_context.task_id,
                workspace_root=self.workspace_root, run_id=self.run_record.run_id,
                conversation_id=self.run_record.conversation_id, provider_lifecycle_runtime=run_context.lifecycle_runtime)
            request_metadata = build_provider_attempt_metadata(request_metadata, context_builder=self.context,
                run_context=run_context, run_record=self.run_record)
            if self.llm.session_prewarm_needed(request_metadata):
                parts = await self.context._build_prompt_parts_async(self.state, self.workspace_root)
                prompt = self.context._render_prompt_messages(self.state, self.workspace_root, parts)
                warmup = self.llm.schedule_session_prewarm(prompt, tool_schemas, request_metadata)
                if warmup is not None:
                    retain_cleanup_task(warmup, run_context.lifecycle_cleanup_tasks)
        return TurnIterationPreparation(tool_schemas, schema_state, events, started_ms=prepare_started_ms)

    async def prepare(
        self,
        *,
        previous_tool_schema_state: TurnToolSchemaDerivation | None,
        initial_turn_pending: bool,
        pending_turn_context: list[str],
        step: TurnIterationPreparation | None = None,
        preserve_only: bool = False,
    ) -> TurnIterationPreparation:
        from backend.agent.turn_trace import turn_trace_shared

        if step is None:
            step = await self.prepare_step(previous_tool_schema_state=previous_tool_schema_state,
                                           initial_turn_pending=initial_turn_pending)
        if self.context.token_budget_enabled and self.state.stopped_reason:
            return step
        run_context = self.tool_context.run_context
        trace = turn_trace_shared(f"turn[{getattr(self.tool_context, 'conversation_id', '') or ''}]")
        tool_schemas, schema_state, events = step.tool_schemas, step.tool_schema_state, step.events
        boundary_input = await self.turn_kernel.take_boundary_input(
            initial_turn_pending=initial_turn_pending,
        )
        if boundary_input.consumed_steer is not None:
            for item in boundary_input.consumed_steer.preceding_response_items:
                self.context.append_injected_response(item)
        if (boundary_input.consumed_steer is not None and boundary_input.has_new_input
                and boundary_input.consumed_steer.input_origin == "user"):
            # A steer admitted mid-run is user input like the initial prompt.
            # Source runs UserPromptSubmit on every drained pending UserInput
            # before recording it (session/turn.rs run_hooks_and_record_inputs,
            # hook_runtime.rs inspect_pending_input); the same hook decides
            # this message too.
            from backend.hooks.manager import HookEvent

            hook_manager = run_context.hook_manager
            if hook_manager is not None and hook_manager.has_hooks(HookEvent.USER_PROMPT_SUBMIT):
                from backend.agent.loop_hook_projection import apply_hook_results
                from backend.agent.loop_preflight import PhaseDeadlineExceeded, await_preflight
                from backend.agent.turn_kernel import _set_terminal_reason

                try:
                    prompt_hook_result = await await_preflight(
                        hook_manager.run_user_prompt_submit(boundary_input.content),
                        deadline=self.tool_context.deadline_monotonic,
                        cancel_event=self.tool_context.cancel_event,
                        run_context=run_context,
                        llm=self.llm,
                    )
                except PhaseDeadlineExceeded:
                    # The initial preflight admits the message on deadline too;
                    # the expired turn ends through its own deadline terminal.
                    logger.warning("Turn deadline reached while running prompt hooks for a steer")
                    prompt_hook_result = None
                if prompt_hook_result is not None:
                    events.extend(apply_hook_results(context=self.context,
                        user_message=boundary_input.content, hook_results=(prompt_hook_result,)))
                    if prompt_hook_result.blocked:
                        await self.turn_kernel.acknowledge_boundary_input(boundary_input)
                        message = (prompt_hook_result.message or prompt_hook_result.feedback
                            or "User prompt blocked by hook")
                        _set_terminal_reason(self.state, "blocked", status=run_context.prompt_rejection_status)
                        if run_context.prompt_rejection_status == "failed":
                            events.append(AgentEvent.error(message, recoverable=True,
                                error_type="hook", error_code="user_prompt_blocked"))
                        return TurnIterationPreparation(tool_schemas, schema_state, events)
                    if prompt_hook_result.has_updated_input:
                        boundary_input = replace(boundary_input, content=prompt_hook_result.updated_input)

        if boundary_input.has_new_input:
            history_start = self.context.history_length
            admission_snapshot = (run_context.capture_context_snapshot or self.context.export_snapshot)()
            admission_history_revision = self.context._history_store.revision

            def capture_admitted_snapshot() -> dict[str, Any]:
                from backend.conversations.context_delta import apply_context_snapshot_delta

                changes, _ = self.context.export_snapshot_delta(
                    admission_snapshot, since_revision=admission_history_revision,
                )
                return apply_context_snapshot_delta(admission_snapshot, changes)

            try:
                active_skill_manager = (
                    self.context.skill_manager
                    or run_context.skill_manager
                    or self.skill_manager
                )
                if active_skill_manager is not None and not preserve_only:
                    self.skill_manager = active_skill_manager
                    primary = run_context.turn_environments.primary() if run_context.turn_environments is not None else None
                    async for skill_event in activate_turn_skills(
                        active_skill_manager,
                        boundary_input.content,
                        self.state,
                        self.tool_context.run_context.mcp_manager if self.tool_context.run_context else None,
                        self.tool_context.approval_handler,
                        self.tool_context.run_context.publish_nested_event if self.tool_context.run_context else None,
                        permission_context=self.tool_context.permission,
                        permission_profile=(self.tool_context.sandbox_policy.resolve(cwd=self.tool_context.workspace_root)
                            if self.tool_context.sandbox_policy is not None else None),
                        permission_scope=primary.permission_scope if primary is not None else None,
                        prompted_dependencies=self.context.prompted_mcp_dependencies,
                        feature_flags=self.tool_context.model_execution.config.feature_flags,
                        originator="minicode-desktop" if run_context.session_source == "desktop" else run_context.session_source,
                    ):
                        events.append(skill_event)
                original_attachments = self.state.attachments
                if boundary_input.attachments is not None:
                    self.state.attachments = [
                        dict(item) for item in boundary_input.attachments
                    ]
                try:
                    submitted_input = (boundary_input.consumed_steer.original_command.data
                        if boundary_input.consumed_steer is not None else self.metadata)
                    if "_app_turn_input" in submitted_input:
                        self.state.prompt_context["app_turn_input"] = submitted_input["_app_turn_input"]
                    # session/turn.rs::run_hooks_and_record_input_entries records
                    # client context and its accepted input as one history change.
                    if boundary_input.consumed_steer is None and initial_turn_pending:
                        self.context.append_client_additional_context(run_context.submitted_additional_context)
                        run_context.submitted_additional_context = None
                    if boundary_input.consumed_steer is not None:
                        self.context.append_client_additional_context(submitted_input.get("additional_context"))
                        update_responses_client_metadata(
                            self.metadata, submitted_input.get("responsesapi_client_metadata"),
                            submitted_input.get("responsesapi_client_metadata_patch"),
                        )
                    goal_steering = bool(self.metadata.get("_goal_continuation")) and boundary_input.consumed_steer is None
                    if preserve_only:
                        # session/turn.rs::run_hooks_and_record_inputs preserves
                        # the input but starts no skills, MCP installs or model step.
                        agent_inputs = self.state.prompt_context.pop("agent_input_messages", None)
                        if agent_inputs:
                            admitted_message = self.context.append_agent_input_messages(agent_inputs)
                        else:
                            admitted_message = self.context.append_preserved_input(
                                boundary_input.content, self.state.attachments,
                                input_role="developer" if goal_steering else "user",
                                app_turn_input=self.state.prompt_context.pop("app_turn_input", None))
                    elif goal_steering:
                        admitted_message = await self.context.start_turn(boundary_input.content, self.state, input_role="developer")
                    else:
                        admitted_message = await self.context.start_turn(boundary_input.content, self.state)
                finally:
                    self.state.attachments = original_attachments
                if admitted_message is not None:
                    source = str(self.metadata.get("query_source") or "user")
                    if boundary_input.consumed_steer is not None:
                        # A newly admitted input owns its provenance even when it
                        # steers a turn originally started by a heartbeat/worker.
                        origin = boundary_input.consumed_steer.input_origin
                    elif admitted_message.input_origin == "agent":
                        origin = "agent"
                    elif "input_origin" in self.metadata:
                        origin = self.metadata["input_origin"]
                    else:
                        origin = "agent" if (
                            self.turn_kernel.run_record.parent_run_id
                            or source.startswith(("memory", "side_query", "extension", "guardian"))
                            or source == "auto_followup" or goal_steering
                        ) else "user"
                    admitted_message.input_origin = origin
                    accepted_id = (
                        boundary_input.consumed_steer.original_command.data.get("user_message_id")
                        if boundary_input.consumed_steer is not None
                        else self.metadata.get("user_message_id")
                    )
                    evidence = self.context.guardian_evidence
                    accepted_input = (boundary_input.consumed_steer.original_command.data
                        if boundary_input.consumed_steer is not None else self.metadata)
                    order = accepted_input.get("_guardian_acceptance_order")
                    if order is None:
                        order = evidence.reserve_order()
                    # Native agent_message input has its own attribution. Other
                    # builders still commit admitted input with its actual origin.
                    if not goal_steering and not any(item.get("type") == "agent_message" for item in admitted_message.provider_items):
                        self.context.record_admitted_user_input(admitted_message,
                            text=boundary_input.content, turn_id=str(self.metadata["turn_id"]),
                            message_id=accepted_id, acceptance_order=order)
                    # Capture host-authenticated sender user instructions for
                    # cross-thread delegation deliveries (`sender_context.rs`).
                    # Only turn-input admission runs this; ordinary tool outputs
                    # carry `call_id != None` and can never establish provenance.
                    delivery_candidates: list[Any] = [
                        item
                        for item in getattr(admitted_message, "provider_items", ())
                        if isinstance(item, dict) and item.get("type") == "function_call_output" and item.get("call_id") is None
                    ]
                    host_delivery = accepted_input.get("turn_tool_output") or accepted_input.get("_guardian_delegation_delivery")
                    if isinstance(host_delivery, dict):
                        delivery_candidates.append(host_delivery)
                    if delivery_candidates:
                        from backend.agent.guardian.sender_context import capture_sender_user_messages

                        receiver_id = str(getattr(self.tool_context, "conversation_id", "") or "")
                        for delivery_item in delivery_candidates:
                            sender_fragment = await capture_sender_user_messages(
                                delivery_item,
                                receiver_thread_id=receiver_id,
                                repository=getattr(run_context, "conversation_repository", None),
                            )
                            if sender_fragment is not None:
                                evidence.record_sender_messages(sender_fragment)
                commit_turn_admission = self.metadata.get("commit_turn_admission")
                if callable(commit_turn_admission):
                    committed = commit_turn_admission(
                        boundary_input=boundary_input,
                        history_start=history_start,
                        history_end=self.context.history_length,
                        capture_snapshot=capture_admitted_snapshot,
                    )
                    if hasattr(committed, "__await__"):
                        await committed
            except BaseException:
                self.context.load_snapshot(admission_snapshot)
                raise
            report_turn_admission = self.metadata.get("report_turn_admission")
            if callable(report_turn_admission):
                reported = report_turn_admission(boundary_input=boundary_input)
                if hasattr(reported, "__await__"):
                    await reported
            await self.turn_kernel.acknowledge_boundary_input(boundary_input)
            publish_turn_admission = self.metadata.get("publish_turn_admission")
            if callable(publish_turn_admission):
                published = publish_turn_admission(boundary_input=boundary_input)
                if hasattr(published, "__await__"):
                    await published
            for content in pending_turn_context:
                self.context.append_user_context(content)
            pending_turn_context.clear()

        if preserve_only:
            return step

        # Claude collects completed AsyncHookRegistry responses for every
        # model query, not only when the next user turn starts.  Poll the
        # conversation-owned manager at this same iteration boundary so a
        # hook that finishes while tools are running can affect the next
        # provider call without leaking into another conversation.
        hook_manager = self.context.hook_manager
        take_async_context = getattr(hook_manager, "take_async_context", None)
        if callable(take_async_context):
            self.context.append_hook_contexts(take_async_context())

        consume_skill_delta = getattr(self.context, "consume_skill_catalog_delta", None)
        skill_delta = consume_skill_delta() if callable(consume_skill_delta) else ""
        consume_cmd_delta = getattr(self.context, "consume_command_session_delta", None)
        cmd_delta = consume_cmd_delta(self.state) if callable(consume_cmd_delta) else ""
        self.state.prompt_context["runtime_deltas"] = "\n\n".join(
            part for part in (skill_delta, cmd_delta) if part
        )
        trace.record_span(
            f"iter_prepare:{id(self.state)}:{len(trace._spans)}",
            kind="prepare",
            name="iteration.prepare",
            start_ms=step.started_ms,
            end_ms=max(step.started_ms, (time.monotonic() - trace.started) * 1000.0),
            parent_span_id=trace.root_span_id,
        )

        capability = require_tool_calling(self.llm, tool_count=len(tool_schemas))
        if capability.ok:
            return TurnIterationPreparation(tool_schemas, schema_state, events)

        capabilities_payload = (
            capability.capabilities.to_dict()
            if capability.capabilities is not None
            else {}
        )
        events.extend(
            [
                AgentEvent.error(
                    message=(
                        "当前模型或 provider 不支持工具调用，因此不能安全执行这轮 agent 任务。"
                        "请切换到支持 tool/function calling 的模型或 provider 后重试。"
                    ),
                    recoverable=True,
                    error_type="provider_capability",
                    provider_error_type="unsupported_capability",
                ),
                AgentEvent.inspector_update(
                    "provider",
                    f"{self.run_record.run_id}:provider-capability:{self.state.iterations + 1}",
                    {
                        "kind": "provider_capability",
                        "capability": capability.capability,
                        "reason": capability.reason,
                        "capabilities": capabilities_payload,
                    },
                ),
            ]
        )
        return TurnIterationPreparation(tool_schemas, schema_state, events, terminal=True)
