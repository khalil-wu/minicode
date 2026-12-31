"""Capability registry for tools and command metadata."""

from __future__ import annotations

import asyncio
import json
import logging
from collections import Counter, OrderedDict
from copy import deepcopy
from dataclasses import replace
from itertools import count
from typing import Any, TYPE_CHECKING

if TYPE_CHECKING:
    from backend.permissions.checker import PermissionChecker
    from backend.permissions.context import PermissionContext
    from backend.tools.toolsets import ToolsetPolicy
    from backend.tools.contracts import ToolSpec

from backend.permissions.context import ToolExecutionContext
from backend.atomic_io import await_task_despite_cancellation
from backend.async_cleanup import (
    CANCELLATION_DRAIN_TIMEOUT_SECONDS,
    cancel_and_drain,
    cancel_and_drain_receipt,
)
from backend.tools.base import (
    BaseTool, FatalToolError, PermissionLevel, ToolCallAborted, ToolCallBlocked,
    ToolCallCompleted, ToolCallFailed, ToolCallOutcome, ToolResult,
    execution_exception_result, validate_tool_input,
)

logger = logging.getLogger(__name__)
_SCHEMA_REVISIONS = count(1)


def get_task_tool_delegate(registry: Any) -> Any | None:
    """Resolve the host's subagent runner without adding a model tool."""
    get_tool = getattr(registry, "get_tool", None)
    if callable(get_tool):
        legacy = get_tool("task")
        if legacy is not None:
            return legacy
    delegate = getattr(registry, "_task_tool_delegate", None)
    if delegate is not None:
        return delegate
    if callable(get_tool):
        for name in ("spawn_agent", "multi_agent_v1__spawn_agent"):
            delegate = getattr(get_tool(name), "task_tool", None)
            if delegate is not None:
                return delegate
    return None



def _record_goal_tool_outcome(context: ToolExecutionContext | None, tool: BaseTool | None, outcome: ToolCallOutcome) -> None:
    if context is None or context.run_context is None or context.run_context.is_subagent:
        return
    accounting = context.run_context.goal_accounting
    if accounting is None or accounting.conversation_id != context.conversation_id:
        return
    from backend.tools.code_execution import ToolExecTool

    accounting.record_tool_outcome(outcome, default_exec=isinstance(tool, ToolExecTool))


class CapabilityRegistry:
    """In-memory registry for tools, commands, and skills."""

    def __init__(self) -> None:
        self._tools: dict[str, BaseTool] = {}
        self._commands: dict[str, Any] = {}
        self._skills: dict[str, dict[str, Any]] = {}
        self._tool_owners: dict[str, str] = {}
        self._tool_schema_revisions: dict[str, int] = {}
        self._schema_cache: dict[str, list[dict[str, Any]]] = {}
        self._schema_templates: OrderedDict[str, str] = OrderedDict()
        self._validated_policies: set[tuple[str, int]] = set()
        self._version = 0
        self._schema_source = object()
        self.mcp_tool_registry: Any | None = None
        self._task_tool_delegate: Any | None = None

    def register(
        self,
        tool: BaseTool,
        *,
        replace: bool = False,
        owner: str | None = None,
    ) -> None:
        if tool.name in self._tools:
            if not replace:
                existing_owner = self._tool_owners.get(tool.name, "unknown")
                raise ValueError(
                    f"Tool name conflict for '{tool.name}' "
                    f"(existing owner: {existing_owner})"
                )
            logger.warning("Replacing tool '%s' owned by %s", tool.name, self._tool_owners.get(tool.name, "unknown"))
        self._tools[tool.name] = tool
        self._tool_schema_revisions[tool.name] = next(_SCHEMA_REVISIONS)
        self._tool_owners[tool.name] = str(owner or getattr(tool, "owner", None) or "builtin")
        self._touch()

    def unregister(self, name: str) -> bool:
        removed = self._tools.pop(name, None) is not None
        if removed:
            self._tool_owners.pop(name, None)
            self._tool_schema_revisions.pop(name)
            self._touch()
        return removed

    def get_tool_owner(self, name: str) -> str | None:
        return self._tool_owners.get(name)

    def register_command(self, name: str, handler: Any) -> None:
        if name in self._commands:
            logger.warning("Command name conflict detected for '%s'; overriding previous registration", name)
        self._commands[name] = handler
        self._touch()

    def unregister_command(self, name: str) -> bool:
        removed = self._commands.pop(name, None) is not None
        if removed:
            self._touch()
        return removed

    def get_command(self, name: str) -> Any | None:
        return self._commands.get(name)

    def list_commands(self) -> list[str]:
        return list(self._commands.keys())

    def get_commands(self) -> dict[str, Any]:
        return dict(self._commands)

    def register_skill(self, name: str, metadata: Any) -> None:
        """Register a skill descriptor for the runtime capability catalog.

        Skills are prompt/runtime capabilities, not model-callable tools. Keep
        their metadata in the same versioned registry as commands so UI and
        websocket capability snapshots describe one coherent session surface.
        """

        clean_name = str(name or "").strip()
        if not clean_name:
            raise ValueError("skill name is required")
        payload = self._build_named_metadata(clean_name, metadata)
        self._skills[clean_name] = payload
        self._touch()

    def unregister_skill(self, name: str) -> bool:
        removed = self._skills.pop(str(name or "").strip(), None) is not None
        if removed:
            self._touch()
        return removed

    def list_skills(self) -> list[str]:
        return list(self._skills.keys())

    def get_skills(self) -> dict[str, dict[str, Any]]:
        return deepcopy(self._skills)

    def fork(self) -> "CapabilityRegistry":
        """Build an agent-run-local registry from the current base maps.

        Reusing tool instances is intentional: canonical executors and their
        control plane stay shared, while mutable registration maps and schema
        projections must not leak between parent/child runs or conversations.
        """

        clone = CapabilityRegistry()
        clone._tools = dict(self._tools)
        clone._tool_owners = dict(self._tool_owners)
        clone._tool_schema_revisions = dict(self._tool_schema_revisions)
        clone._commands = deepcopy(self._commands)
        clone._skills = deepcopy(self._skills)
        # Each run owns mutable projections; equivalent sibling runs can read
        # one immutable serialized template for the exact tool generations.
        clone._schema_templates = self._schema_templates
        clone._validated_policies = set(self._validated_policies)
        clone._version = self._version
        clone._schema_source = self._schema_source
        clone._task_tool_delegate = self._task_tool_delegate
        if self.mcp_tool_registry is not None:
            self.mcp_tool_registry.fork(clone)
        return clone

    def _resolve_toolset_policy(self, toolset_policy: 'ToolsetPolicy | None', *, tool_specs: 'dict[str, ToolSpec] | None' = None) -> Any:
        """Return the active policy after checking it against this registry.

        The registry owns the universe of tool and toolset names, so it is the
        only place that can tell a deliberate whitelist from a selection whose
        names no longer exist. An unresolvable allow-list is raised instead of
        silently handing the model a shrunken (or empty) tool surface.

        Materializing every ToolSpec is expensive, so the answer is memoized per
        (policy, registry version) and skipped entirely for a policy that names
        no group or tool to resolve.
        """
        from backend.tools.toolsets import ALL_TOOLSETS, ToolsetPolicy

        policy = toolset_policy or ToolsetPolicy.default()
        if not (policy.enabled_tools or (policy.enabled_toolsets - {ALL_TOOLSETS})):
            return policy
        cache_key = (policy.cache_key(), self._version)
        if cache_key in self._validated_policies:
            return policy
        policy.validate_against(tool_specs.values() if tool_specs is not None else (self.get_tool_spec(name) for name in self._tools))
        self._validated_policies.add(cache_key)
        return policy

    @staticmethod
    def _schema_permission_level(
        permission_checker: 'PermissionChecker | None',
        permission_context: 'PermissionContext | None',
        name: str,
        tool: BaseTool,
    ) -> PermissionLevel:
        if permission_context is None:
            return tool.permission
        if permission_checker is None:
            return tool.capability_permission_level(permission_context)
        from backend.permissions.checker import evaluate_permission_decision

        return evaluate_permission_decision(
            permission_checker,
            name,
            context=permission_context,
            tool=tool,
        ).permission_level

    @staticmethod
    def _schema_permission_decision(
        permission_checker: 'PermissionChecker',
        permission_context: 'PermissionContext',
        name: str,
        tool: BaseTool,
        permission_decisions: dict[str, Any] | None = None,
    ):
        from backend.permissions.checker import evaluate_permission_decision

        if permission_decisions is not None and name in permission_decisions:
            return permission_decisions[name]
        schema_args: dict[str, Any] = {}
        if (
            permission_context is not None
            and getattr(permission_context, "mode", None) == "plan"
            and name in {"write_file", "edit_file"}
        ):
            from backend.agent.plans import current_plan_paths

            plan_paths = current_plan_paths(permission_context)
            if plan_paths:
                schema_args = {"file_path": str(plan_paths[0])}
        decision = evaluate_permission_decision(
            permission_checker,
            name,
            args=schema_args,
            context=permission_context,
            tool=tool,
        )
        if permission_decisions is not None:
            permission_decisions[name] = decision
        return decision

    def build_schema_views(
        self,
        *,
        toolset_policy: 'ToolsetPolicy | None' = None,
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
        materialize_schema: bool = True,
        permission_decisions: dict[str, Any] | None = None,
    ) -> list[Any]:
        """Return one ToolSchemaView per registered tool (Phase 1.2).

        Single source of truth for exposure (direct/deferred/hidden) and the
        model-vs-runtime split. ``schema`` is populated only for direct tools
        when materialization is requested; deferred tools expose lightweight
        catalog metadata and load full schema after tool_search activates it.
        """
        active_policy = self._resolve_toolset_policy(toolset_policy)
        views: list[Any] = []
        for name, tool in self._tools.items():
            views.append(
                self._build_schema_view_for_tool(
                    name,
                    tool,
                    active_policy=active_policy,
                    permission_checker=permission_checker,
                    permission_context=permission_context,
                    materialize_schema=materialize_schema,
                    permission_decisions=permission_decisions,
                )
            )
        return views

    def get_schema_view(
        self,
        name: str,
        *,
        toolset_policy: 'ToolsetPolicy | None' = None,
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
        materialize_schema: bool = True,
        permission_decisions: dict[str, Any] | None = None,
    ) -> Any | None:
        """Return the current ToolSchemaView for one registered tool."""
        tool = self._tools.get(name)
        if tool is None:
            return None
        return self._build_schema_view_for_tool(
            name,
            tool,
            active_policy=self._resolve_toolset_policy(toolset_policy),
            permission_checker=permission_checker,
            permission_context=permission_context,
            materialize_schema=materialize_schema,
            permission_decisions=permission_decisions,
        )

    def _build_schema_view_for_tool(
        self,
        name: str,
        tool: BaseTool,
        *,
        active_policy: Any,
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
        materialize_schema: bool = True,
        permission_decisions: dict[str, Any] | None = None,
        tool_specs: 'dict[str, ToolSpec] | None' = None,
    ) -> Any:
        from backend.tools.contracts import ToolSchemaView

        spec = active_policy.project_tool_spec(tool_specs[name] if tool_specs is not None else self.get_tool_spec(name))
        policy_available = active_policy.is_available(spec)
        if tool.requires_execution_environment and not tool.execution_environment_fields and not active_policy.advertise_environment_tools:
            policy_available = False
        direct = policy_available and active_policy.is_directly_visible(spec)
        denied = False
        level = None
        if permission_checker and permission_context:
            capability_check = getattr(permission_checker, "capability_available", None)
            if callable(capability_check):
                allowed, _reason = capability_check(name, context=permission_context, tool=tool)
                decision = self._schema_permission_decision(
                    permission_checker,
                    permission_context,
                    name,
                    tool,
                    permission_decisions,
                )
                denied = not allowed or decision.decision == "deny"
                level = decision.permission_level
            else:
                from backend.permissions.checker import evaluate_permission_decision
                decision = evaluate_permission_decision(
                    permission_checker, name, context=permission_context, tool=tool
                )
                level = decision.permission_level
                denied = not decision.capability_allowed
        elif permission_context:
            level = tool.capability_permission_level(permission_context)
            denied = not tool.is_capability_available(permission_context)
        exposure = spec.exposure if spec else "core"
        if not policy_available:
            exposure = "hidden"
        if denied:
            exposure = "hidden"
        direct = direct and not denied
        schema_available = exposure != "hidden"
        code_mode_available = schema_available and active_policy.is_code_mode_available(spec)
        model_description = self._model_description_for_tool(tool, active_policy, tool_specs=tool_specs)
        schema = None
        if materialize_schema and direct and schema_available:
            schema_for_policy = getattr(tool, "model_schema_for_policy", None)
            tool_schema = (
                schema_for_policy(active_policy)
                if callable(schema_for_policy)
                else tool.model_schema() or tool.get_schema()
            )
            if model_description and model_description != str(tool_schema.description or "").strip():
                tool_schema = tool_schema.with_description(model_description)
            tool_schema = active_policy.project_tool_schema(name, tool_schema)
            schema = tool_schema.to_openai_tool()
        meta = tool.to_runtime_metadata()
        if level is not None:
            meta = {**meta, "permission": level.value}
        return ToolSchemaView(
            name=name,
            exposure=exposure,
            schema=schema,
            direct=direct,
            schema_available=schema_available,
            code_mode_available=code_mode_available,
            catalog_text=self._build_catalog_text(name, tool, spec, model_description),
            search_hint=getattr(tool, "search_hint", "") or "",
            short_description=model_description,
            runtime_metadata=meta,
        )

    def get_runtime_metadata(
        self,
        *,
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
        permission_decisions: dict[str, Any] | None = None,
    ) -> dict[str, dict[str, Any]]:
        """Per-tool non-model-facing metadata (permission, capability hints).

        Keeps permission/UI info out of the model schema (Phase 1.3) while still
        giving UI/event consumers the data that used to be appended to the
        function description.
        """
        out: dict[str, dict[str, Any]] = {}
        for name, tool in self._tools.items():
            if tool.private_model_only:
                continue
            meta = tool.to_runtime_metadata()
            if permission_context:
                if permission_checker:
                    capability_check = getattr(permission_checker, "capability_available", None)
                    if callable(capability_check):
                        allowed, _reason = capability_check(name, context=permission_context, tool=tool)
                        decision = self._schema_permission_decision(
                            permission_checker,
                            permission_context,
                            name,
                            tool,
                            permission_decisions,
                        )
                        level = decision.permission_level
                        if not allowed or decision.decision == "deny":
                            level = PermissionLevel.ALWAYS_DENY
                    else:
                        from backend.permissions.checker import check_permission_level
                        level = check_permission_level(
                            permission_checker, name, context=permission_context, tool=tool
                        )
                else:
                    level = tool.capability_permission_level(permission_context)
                meta = {**meta, "permission": level.value}
            out[name] = meta
        return out

    def build_snapshot(
        self,
        *,
        toolset_policy: 'ToolsetPolicy | None' = None,
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
        mcp_registry_version: int = 0,
        include_tool_schemas: bool = True,
    ) -> dict[str, Any]:
        """Return capability inventory, optionally with provider-facing schemas."""
        # Each synchronous snapshot shares decisions; the next call evaluates
        # its current permission context again.
        permission_decisions: dict[str, Any] = {}
        views = self.build_schema_views(
            toolset_policy=toolset_policy,
            permission_checker=permission_checker,
            permission_context=permission_context,
            materialize_schema=False,
            permission_decisions=permission_decisions,
        )
        views = [view for view in views if not self._tools[view.name].private_model_only]
        if include_tool_schemas:
            tools = deepcopy([schema for schema in self.get_schemas(
                permission_checker=permission_checker,
                permission_context=permission_context,
                toolset_policy=toolset_policy,
                mcp_registry_version=mcp_registry_version,
                permission_decisions=permission_decisions,
            ) if not self._tools[schema["function"]["name"]].private_model_only])
        else:
            from backend.tools.catalog import canonicalize_tool_schemas

            tools = canonicalize_tool_schemas([
                {"type": "function", "function": {"name": view.name}}
                for view in views if view.direct and view.schema_available
            ], tool_registry=self)
        return {
            "version": self._version,
            "tools": tools,
            "tool_views": [
                self._build_tool_view_metadata(view)
                for view in sorted(views, key=lambda item: item.name)
            ],
            "tool_runtime_metadata": self.get_runtime_metadata(
                permission_checker=permission_checker,
                permission_context=permission_context,
                permission_decisions=permission_decisions,
            ),
            "commands": [
                self._build_named_metadata(name, metadata)
                for name, metadata in sorted(self._commands.items())
            ],
            "skills": [
                deepcopy(metadata)
                for _name, metadata in sorted(self._skills.items())
            ],
            "summary": self._build_capability_summary(views),
        }

    def build_capability_summary(
        self,
        *,
        toolset_policy: 'ToolsetPolicy | None' = None,
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
    ) -> dict[str, Any]:
        """Return the compact capability summary without materializing schemas."""
        views = self.build_schema_views(
            toolset_policy=toolset_policy,
            permission_checker=permission_checker,
            permission_context=permission_context,
            materialize_schema=False,
        )
        return self._build_capability_summary(views)

    def has_tool(self, name: str) -> bool:
        return name in self._tools

    def get_tool(self, name: str) -> BaseTool | None:
        return self._tools.get(name)

    def get_tool_spec(self, name: str):
        from backend.tools.catalog import tool_spec_for

        return tool_spec_for(name, self)

    def get_tools(self) -> list[BaseTool]:
        return list(self._tools.values())

    def _build_catalog_text(self, name: str, tool: BaseTool, spec: Any, model_description: str) -> str:
        """Return lightweight search text without materializing JSON schema."""
        if spec.is_dynamic_tool:
            return tool.search_hint
        parts = [
            name,
            getattr(tool, "search_hint", "") or "",
            getattr(spec, "capability", "") or "",
            getattr(spec, "toolset", "") or "",
            model_description,
        ]
        required_args = getattr(spec, "required_args", ()) or ()
        parts.extend(str(arg) for arg in required_args)
        return " ".join(str(part) for part in parts if str(part).strip())

    def _model_description_for_tool(self, tool, policy, *, tool_specs=None) -> str:
        from backend.tools.tool_search import ToolSearchTool

        if isinstance(tool, ToolSearchTool):
            return tool.model_description_for_policy(policy, registry=self, tool_specs=tool_specs)
        describe = getattr(tool, "model_description_for_policy", None)
        description = str(describe(policy) if callable(describe) else tool.model_description() or "")
        return description if tool.name in {"exec", "wait"} else description.strip()

    def _direct_schema_fingerprint(
        self,
        active_policy: Any,
        *,
        tool_specs: 'dict[str, ToolSpec]',
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
        permission_decisions: dict[str, Any] | None = None,
    ) -> str:
        """Fingerprint only tools that can affect this turn's direct schema list."""
        from backend.tools.tool_search import ToolSearchTool

        direct_items: list[tuple[Any, ...]] = []
        for name, tool in self._tools.items():
            spec = tool_specs[name]
            direct = active_policy.is_directly_visible(spec)
            if tool.requires_execution_environment and not tool.execution_environment_fields and not active_policy.advertise_environment_tools:
                direct = False
            if not direct:
                continue
            exposure = spec.exposure if spec else "core"
            if permission_checker and permission_context:
                capability_check = getattr(permission_checker, "capability_available", None)
                if callable(capability_check):
                    allowed, _reason = capability_check(name, context=permission_context, tool=tool)
                    decision = self._schema_permission_decision(
                        permission_checker,
                        permission_context,
                        name,
                        tool,
                        permission_decisions,
                    )
                    if decision.decision == "deny":
                        allowed = False
                else:
                    from backend.permissions.checker import evaluate_permission_decision
                    allowed = evaluate_permission_decision(
                        permission_checker, name, context=permission_context, tool=tool
                    ).capability_allowed
                if not allowed:
                    direct = False
                    exposure = "hidden"
            if not direct or exposure == "hidden":
                continue
            direct_items.append(
                (
                    0 if exposure == "core" else 1,
                    name,
                    id(tool),
                    self._tool_schema_revisions[name],
                    tool.model_schema_revision(),
                    getattr(spec, "toolset", ""),
                    getattr(spec, "exposure", ""),
                    bool(getattr(spec, "always_load", False)),
                    bool(getattr(spec, "third_party", False)),
                    getattr(spec, "namespace", ""),
                    self._model_description_for_tool(tool, active_policy, tool_specs=tool_specs)
                    if isinstance(tool, ToolSearchTool) else "",
                )
            )
        direct_items.sort()
        return json.dumps(direct_items, ensure_ascii=False, sort_keys=True, default=str)

    def get_tool_schema(
        self,
        name: str,
        *,
        toolset_policy: 'ToolsetPolicy | None' = None,
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
        require_deferred: bool = False,
    ) -> dict[str, Any] | None:
        """Materialize one tool schema on demand.

        Used when tool_search activates deferred tools. This is intentionally
        separate from build_schema_views so catalog/search paths can stay
        schema-lazy.
        """
        from backend.tools.toolsets import ToolsetPolicy

        tool = self._tools.get(name)
        if tool is None:
            return None
        view = self.get_schema_view(
            name,
            toolset_policy=toolset_policy,
            permission_checker=permission_checker,
            permission_context=permission_context,
            materialize_schema=False,
        )
        if view is None or not bool(getattr(view, "schema_available", False)):
            return None
        if require_deferred and (view.exposure not in {"deferred", "deferred_model_only"} or bool(view.direct)):
            return None
        schema_for_policy = getattr(tool, "model_schema_for_policy", None)
        tool_schema = (
            schema_for_policy(toolset_policy or ToolsetPolicy.default())
            if callable(schema_for_policy)
            else tool.model_schema() or tool.get_schema()
        )
        model_description = self._model_description_for_tool(tool, toolset_policy or ToolsetPolicy.default())
        if model_description and model_description != str(tool_schema.description or "").strip():
            tool_schema = tool_schema.with_description(model_description)
        tool_schema = (toolset_policy or ToolsetPolicy.default()).project_tool_schema(name, tool_schema)
        return tool_schema.to_openai_tool()

    def get_schemas(
        self,
        permission_checker: 'PermissionChecker | None' = None,
        permission_context: 'PermissionContext | None' = None,
        toolset_policy: 'ToolsetPolicy | None' = None,
        mcp_registry_version: int = 0,
        permission_decisions: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        # One synchronous construction owns these current definitions. Reuse
        # them across outer/nested visibility, fingerprints and wire ordering;
        # the next call captures live tool metadata again.
        return self._schemas_from_specs(
            {name: self.get_tool_spec(name) for name in self._tools},
            permission_checker=permission_checker, permission_context=permission_context,
            toolset_policy=toolset_policy, permission_decisions=permission_decisions,
        )

    def _schemas_from_specs(
        self,
        tool_specs: 'dict[str, ToolSpec]',
        *,
        permission_checker: 'PermissionChecker | None',
        permission_context: 'PermissionContext | None',
        toolset_policy: 'ToolsetPolicy | None',
        permission_decisions: dict[str, Any] | None,
        eager_only: bool = False,
    ) -> list[dict[str, Any]]:
        if permission_decisions is None:
            permission_decisions = {}
        active_policy = self._resolve_toolset_policy(toolset_policy, tool_specs=tool_specs)
        # mcp_registry_version is intentionally ignored for the default direct
        # schema payload: deferred/MCP catalog churn must not perturb the model's
        # tools array. Direct visibility changes still affect the fingerprint.
        direct_fingerprint = self._direct_schema_fingerprint(
            active_policy,
            tool_specs=tool_specs,
            permission_checker=permission_checker,
            permission_context=permission_context,
            permission_decisions=permission_decisions,
        )
        if active_policy.code_mode_only and not active_policy.nested_surface:
            nested_prompt_policy = replace(active_policy, nested_surface=True)
            # exec's description contains the nested directory. Its cache must
            # change when an internal tool is registered, replaced or denied,
            # even though the outer tools array still has the same three names.
            direct_fingerprint += self._direct_schema_fingerprint(
                nested_prompt_policy,
                tool_specs=tool_specs,
                permission_checker=permission_checker,
                permission_context=permission_context,
                permission_decisions=permission_decisions,
            )
        cache_key = f"{active_policy.cache_key()}_{direct_fingerprint}"
        if permission_checker and permission_context:
            overrides_hash = hash(frozenset(permission_context.session_overrides.items())) if permission_context.session_overrides else 0
            cache_key = (
                f"{permission_context.mode}"
                f"_{permission_context.approval_policy}"
                f"_{tuple(sorted((permission_context.granular_approval or {}).items()))}"
                f"_{hash(frozenset(permission_context.tool_deny_rules))}"
                f"_{overrides_hash}"
                f"_{active_policy.cache_key()}_{direct_fingerprint}"
            )
        cache_key += f"_eager_only={eager_only}"

        cached = self._schema_cache.get(cache_key)
        if cached is not None:
            return cached
        template = self._schema_templates.get(cache_key)
        if template is not None:
            self._schema_templates.move_to_end(cache_key)
            schemas = json.loads(template)
            self._schema_cache[cache_key] = schemas
            return schemas

        # Single source of truth: derive direct schemas from ToolSchemaView.
        # A view has a non-None schema iff it is directly visible and not denied.
        from backend.tools.schema import postprocess_tool_schema
        from backend.tools.catalog import canonicalize_tool_schemas

        views = [
            self._build_schema_view_for_tool(
                name, tool, active_policy=active_policy,
                tool_specs=tool_specs,
                permission_checker=permission_checker,
                permission_context=permission_context,
                permission_decisions=permission_decisions,
            )
            for name, tool in self._tools.items()
            if active_policy.is_directly_visible(tool_specs[name])
            and not (eager_only and tool_specs[name].third_party)
        ]
        direct_views = sorted(
            (v for v in views if v.direct and v.schema is not None),
            key=lambda view: (
                0 if view.exposure == "core" else 1,
                view.name,
            ),
        )
        visible_names = {v.name for v in direct_views}
        schemas: list[dict[str, Any]] = [
            # Model-facing schema stays free of permission/UI noise (Phase 1.3);
            # permission lives in view.runtime_metadata for UI consumers.
            deepcopy(dict(v.schema))
            if v.name in {"exec", "wait"} or tool_specs[v.name].capability == "time.sleep" or tool_specs[v.name].is_dynamic_tool
            else postprocess_tool_schema(dict(v.schema), visible_tool_names=visible_names)
            for v in direct_views
        ]
        if not active_policy.nested_surface and "exec" in visible_names:
            from backend.tools.source_code_mode import build_exec_description, namespace_prefixes, select_nested_schemas

            enabled_schemas = []
            if active_policy.code_mode_only:
                nested_schemas = self._schemas_from_specs(tool_specs,
                    permission_checker=permission_checker, permission_context=permission_context,
                    toolset_policy=replace(active_policy, nested_surface=True), permission_decisions=permission_decisions)
                # spec_plan.rs::register_code_mode_executors resolves collisions before
                # hiding deferred entries. Their names still belong to the runtime.
                registration_order = {tool.name: index for index, tool in enumerate(self.get_tools())}
                registered = sorted(nested_schemas, key=lambda schema: registration_order[schema["function"]["name"]])
                enabled_schemas = [schema for schema in select_nested_schemas(registered) if active_policy.project_tool_spec(
                    tool_specs[schema["function"]["name"]]).exposure not in {"deferred", "deferred_model_only"}]
            description = build_exec_description(active_policy, enabled_schemas=enabled_schemas,
                prefixes=namespace_prefixes(active_policy, self))
            for schema in schemas:
                if schema["function"]["name"] == "exec":
                    schema["function"]["description"] = description
                    schema["_minicode_freeform"]["description"] = description
        if active_policy.code_mode_only and not active_policy.nested_surface and "tool_exec" in visible_names:
            from backend.tools.schema import (
                CODE_MODE_MCP_TYPESCRIPT_PREAMBLE,
                code_mode_mcp_structured_content_schema,
                code_mode_parameters,
                code_mode_tool_name,
            )

            nested_schemas = self._schemas_from_specs(
                tool_specs,
                permission_checker=permission_checker,
                permission_context=permission_context,
                toolset_policy=nested_prompt_policy,
                permission_decisions=permission_decisions,
                eager_only=active_policy.strict_third_party,
            )
            catalog = []
            seen_public_names: set[str] = set()
            has_mcp_tools = False
            for nested in nested_schemas:
                function = nested.get("function") or {}
                raw_name = function.get("name")
                if not raw_name or raw_name in {"exec", "wait", "tool_exec", "tool_wait"} or (raw_name == "tool_search" and raw_name in visible_names):
                    continue
                public_name = code_mode_tool_name(nested)
                if public_name in seen_public_names:
                    continue
                seen_public_names.add(public_name)
                if nested.get("_minicode_freeform"):
                    args = "input: string"
                else:
                    parameters = function.get("parameters") or {}
                    args = code_mode_parameters(parameters)
                result_schema = nested.get("_minicode_output_schema")
                structured_mcp = code_mode_mcp_structured_content_schema(result_schema)
                is_mcp = raw_name.startswith("mcp__") or structured_mcp is not None
                if is_mcp:
                    has_mcp_tools = True
                if structured_mcp is not None:
                    structured_type = code_mode_parameters(structured_mcp)
                    result_type = (
                        " -> Promise<CallToolResult>"
                        if structured_type == "unknown"
                        else f" -> Promise<CallToolResult<{structured_type}>>"
                    )
                elif result_schema is not None:
                    result_type = f" -> Promise<{code_mode_parameters(result_schema)}>"
                elif is_mcp:
                    result_type = " -> Promise<CallToolResult>"
                else:
                    result_type = ""
                description = str(function.get("description") or "")
                accessor = f"tools.{public_name}" if public_name.isidentifier() else f"tools[{json.dumps(public_name)}]"
                catalog.append(f"- {accessor}({args}){result_type}: {description}")
            directory = ""
            if has_mcp_tools:
                directory += f"\n\nShared MCP Types:\n```ts\n{CODE_MODE_MCP_TYPESCRIPT_PREAMBLE}\n```"
            directory += "\n\nNested tools available through tools.name(args):\n" + "\n".join(catalog)
            directory += "\nUse ALL_TOOLS to inspect complete schemas before calling unfamiliar tools."
            for schema in schemas:
                if schema["function"]["name"] in {"exec", "tool_exec"}:
                    schema["function"]["description"] += directory
                    if freeform := schema.get("_minicode_freeform"):
                        freeform["description"] += directory
        schemas = canonicalize_tool_schemas(schemas, tool_specs=tool_specs)

        self._schema_cache[cache_key] = schemas
        self._schema_templates[cache_key] = json.dumps(schemas, ensure_ascii=False, separators=(",", ":"))
        self._schema_templates.move_to_end(cache_key)
        while len(self._schema_templates) > 32:
            self._schema_templates.popitem(last=False)
        return schemas

    async def execute(
        self,
        name: str,
        args: dict[str, Any],
        *,
        context: ToolExecutionContext | None = None,
        expected_policy_identity: str = "",
        expected_tool_revision: str = "",
        prepared_tool: BaseTool | None = None,
    ) -> ToolResult:
        tool = prepared_tool if prepared_tool is not None else self._tools.get(name)
        def finish(result: ToolResult, outcome: ToolCallOutcome) -> ToolResult:
            result.tool_call_outcome = outcome
            _record_goal_tool_outcome(context, tool, outcome)
            return result
        if tool is None:
            return finish(ToolResult(
                content=f"Tool '{name}' does not exist. Available: {', '.join(self._tools.keys())}",
                is_error=True,
            ), ToolCallFailed(handler_executed=False))
        if prepared_tool is not None and prepared_tool.name != name:
            return finish(ToolResult(content="The prepared tool does not belong to this invocation.", is_error=True,
                status="blocked", error_kind="approval_stale"), ToolCallBlocked())
        if expected_policy_identity and tool.policy_identity != expected_policy_identity:
            return finish(ToolResult(content="The tool identity changed while this request was pending; submit the action again.",
                is_error=True, status="blocked", error_kind="approval_stale"), ToolCallBlocked())
        if expected_tool_revision and str(getattr(tool, "approval_revision", "") or "").strip() != expected_tool_revision:
            return finish(ToolResult(content="The tool definition changed while this request was pending; submit the action again.",
                is_error=True, status="blocked", error_kind="approval_stale"), ToolCallBlocked())

        validation_error = validate_tool_input(tool, args)
        if validation_error:
            return finish(ToolResult(
                content=f"Invalid input for tool '{name}': {validation_error}",
                is_error=True,
                status="failed",
                error_kind="validation_error",
                user_summary="工具输入未通过结构化校验。",
                developer_detail=validation_error,
                model_observation=(
                    f"The {name} input does not match its schema: {validation_error}. "
                    "Correct the arguments and call the tool again."
                ),
            ), ToolCallFailed(handler_executed=False))

        cancel_event = getattr(context, "cancel_event", None) if context is not None else None
        if cancel_event is not None and cancel_event.is_set():
            _record_goal_tool_outcome(context, tool, ToolCallAborted())
            raise asyncio.CancelledError

        async def invoke() -> ToolResult:
            try:
                return await tool.execute(args, context=context)
            except (asyncio.CancelledError, Exception) as exc:
                resource_receipt = getattr(exc, "cleanup_receipt", None)
                if context is not None and resource_receipt and resource_receipt.get("pending"):
                    resource_evidence = dict(resource_receipt)
                    resource_evidence.update(
                        conversation_id=context.command_scope_id,
                        workspace_root=str(context.workspace_root or ""),
                    )
                    call_id = context.tool_call_id or name
                    context.cleanup_receipts.setdefault(call_id, {}).update(
                        resource_kind="tool", resource_id=call_id,
                        reason=resource_evidence["reason"],
                        requested=True, acknowledged=True, completed=False,
                        pending=resource_evidence["pending"],
                        manual_recovery_required=True, retry_safe=False,
                        resource_cleanup=resource_evidence,
                    )
                raise

        execution_task = asyncio.ensure_future(invoke())
        if context is not None and context.run_context is not None and context.run_context.retain_model is not None:
            context.run_context.retain_model(context.llm, execution_task)
        cancel_wait_task = (
            asyncio.create_task(cancel_event.wait())
            if cancel_event is not None
            else None
        )
        cancel_reason = "cancelled"
        try:
            if cancel_wait_task is None:
                result = await execution_task
            else:
                done, _ = await asyncio.wait(
                    {execution_task, cancel_wait_task},
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if execution_task in done:
                    result = execution_task.result()
                else:
                    cancel_reason = "interrupted"
                    raise asyncio.CancelledError
        except asyncio.CancelledError:
            # A CancelEvent can enter cleanup before the enclosing task is
            # cancelled. Both requests must wait for this same bounded drain.
            cleanup = asyncio.create_task(cancel_and_drain_receipt(
                [execution_task],
                timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                label=f"{cancel_reason} registry tool {name}",
                owner=getattr(context, "pending_cleanup_tasks", None),
            ))
            receipt = await await_task_despite_cancellation(cleanup)
            if receipt.pending and context is not None:
                # The wrapper can finish while the concrete tool still owns
                # resources. Its call watcher must follow that actual child.
                if context.tool_call_id:
                    context.cleanup_tasks_by_call[context.tool_call_id] = execution_task
                run_context = context.run_context
                if run_context is not None and run_context.retain_model is not None:
                    run_context.retain_model(context.llm, execution_task)
            _publish_registry_cleanup_receipt(context, name, receipt, reason=cancel_reason)
            _record_goal_tool_outcome(context, tool, ToolCallAborted())
            raise
        except FatalToolError:
            _record_goal_tool_outcome(context, tool, ToolCallFailed(handler_executed=True))
            raise
        except Exception as exc:
            result = execution_exception_result(exc, label=f"Tool '{name}' execution")
            if context is not None:
                call_receipt = context.cleanup_receipts.get(context.tool_call_id or name)
                if call_receipt and call_receipt.get("resource_cleanup"):
                    result.cleanup_receipt = call_receipt
            return finish(result, ToolCallFailed(handler_executed=True))
        finally:
            if cancel_wait_task is not None and not cancel_wait_task.done():
                cancel_wait_task.cancel()
                await cancel_and_drain(
                    [cancel_wait_task],
                    timeout=CANCELLATION_DRAIN_TIMEOUT_SECONDS,
                    label=f"registry cancellation waiter {name}",
                )
        outcome = (
            result.tool_call_outcome
            if result.tool_call_outcome is not None
            else ToolCallCompleted(success=not result.is_error)
        )
        return finish(result, outcome)


    def list_tools(self) -> list[str]:
        return list(self._tools.keys())

    @property
    def count(self) -> int:
        return len(self._tools)

    @property
    def version(self) -> int:
        return self._version

    @property
    def schema_source(self) -> object:
        return self._schema_source

    def _build_named_metadata(self, name: str, metadata: Any) -> dict[str, Any]:
        if isinstance(metadata, dict):
            payload = dict(metadata)
        elif metadata is None:
            payload = {}
        else:
            payload = {"handler": getattr(metadata, "__name__", metadata.__class__.__name__)}
        payload["name"] = name
        return payload

    def _build_tool_view_metadata(self, view: Any) -> dict[str, Any]:
        spec = self.get_tool_spec(str(view.name))
        runtime_metadata = dict(getattr(view, "runtime_metadata", {}) or {})
        short_description = str(getattr(view, "short_description", "") or "").strip()
        if short_description.endswith("."):
            short_description = short_description[:-1]
        return {
            "name": str(view.name),
            "exposure": str(view.exposure),
            "direct": bool(view.direct),
            "schema_available": bool(getattr(view, "schema_available", False)),
            "code_mode_available": view.code_mode_available,
            "toolset": str(getattr(spec, "toolset", "") or ""),
            "capability": str(getattr(spec, "capability", "") or ""),
            "permission": str(runtime_metadata.get("permission") or "auto"),
            "read_only": bool(runtime_metadata.get("read_only", False)),
            "short_description": short_description,
        }

    def _build_capability_summary(self, views: list[Any]) -> dict[str, Any]:
        views = [view for view in views if not self._tools[view.name].private_model_only]
        tool_names = {str(view.name) for view in views if view.schema_available}
        exposure_counts = Counter(str(view.exposure) for view in views)
        mcp_resource_bridge = {"list_mcp_resources", "read_mcp_resource"} <= tool_names
        mcp_resource_template_bridge = {"list_mcp_resource_templates"} <= tool_names
        mcp_resource_subscription_bridge = {
            "subscribe_mcp_resource",
            "unsubscribe_mcp_resource",
            "list_mcp_resource_notifications",
        } <= tool_names
        mcp_prompt_bridge = {"list_mcp_prompts", "get_mcp_prompt"} <= tool_names
        deferred_bridge = "tool_search" in tool_names
        return {
            "tools_total": len(views),
            "direct_tools": sum(
                1
                for view in views
                if bool(view.direct) and bool(getattr(view, "schema_available", False))
            ),
            "core_tools": sum(exposure_counts.get(kind, 0) for kind in ("core", "direct_model_only", "code_mode_only")),
            "deferred_tools": sum(1 for view in views if not view.direct and view.exposure in {"deferred", "deferred_model_only"}),
            "code_mode_tools": sum(1 for view in views if not view.direct and view.code_mode_available and view.exposure in {"core", "code_mode_only"}),
            "hidden_tools": exposure_counts.get("hidden", 0),
            "mcp_proxy_tools": sum(1 for name in tool_names if name.startswith("mcp__")),
            "commands": len(self._commands),
            "skills": len(self._skills),
            "mcp_resource_bridge": mcp_resource_bridge,
            "mcp_resource_template_bridge": mcp_resource_template_bridge,
            "mcp_resource_subscription_bridge": mcp_resource_subscription_bridge,
            "mcp_prompt_bridge": mcp_prompt_bridge,
            "deferred_bridge": deferred_bridge,
            "skill_catalog": bool(self._skills),
        }

    async def aclose(self) -> None:
        """Close any registered tools that hold async network/client resources."""
        for tool in list(self._tools.values()):
            closer = getattr(tool, "aclose", None)
            if callable(closer):
                try:
                    maybe = closer()
                    if asyncio.iscoroutine(maybe) or hasattr(maybe, "__await__"):
                        await maybe
                except Exception:
                    logger.debug("Tool %s aclose() failed", getattr(tool, "name", tool), exc_info=True)

    def _touch(self) -> None:
        self._version += 1
        # Schema cache entries are keyed by the direct tool fingerprint. Deferred
        # tool, command, and MCP catalog churn should not evict the stable
        # direct tools payload; direct tool changes naturally use a new key.


ToolRegistry = CapabilityRegistry


def _publish_registry_cleanup_receipt(
    context: ToolExecutionContext | None,
    tool_name: str,
    receipt: Any,
    *,
    reason: str,
) -> None:
    """Expose nested tool-task cleanup through the canonical call context."""

    if context is None:
        return
    evidence = receipt.to_evidence(
        resource_kind="tool",
        resource_id=str(getattr(context, "tool_call_id", "") or tool_name),
        reason=reason,
    )
    call_id = str(getattr(context, "tool_call_id", "") or tool_name).strip()
    resource_cleanup = context.cleanup_receipts.get(call_id, {}).get("resource_cleanup")
    if resource_cleanup and resource_cleanup.get("pending"):
        evidence.update(
            completed=False, pending=resource_cleanup["pending"],
            manual_recovery_required=True, retry_safe=False,
            resource_cleanup=resource_cleanup,
        )
    metadata = getattr(context, "metadata", None)
    if isinstance(metadata, dict):
        metadata["_registry_cleanup_receipt"] = evidence
    receipts = getattr(context, "cleanup_receipts", None)
    if call_id and isinstance(receipts, dict):
        # Keep the call's receipt object and watchdog provenance alive: a
        # ToolResult may already hold this exact dictionary after a timeout.
        receipts.setdefault(call_id, {}).update(evidence)
