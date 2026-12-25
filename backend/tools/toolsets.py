from __future__ import annotations

from dataclasses import dataclass, field, replace
from copy import deepcopy
from collections.abc import Mapping
from typing import Any, Iterable
import json
import logging

from backend.tools.contracts import ToolSpec


# "Every registered group", the default session selection. Naming a concrete
# group list must mean "only these groups", otherwise a caller can never exclude
# a group by omitting it; a sentinel keeps that meaning without forcing the
# policy to enumerate groups that plugins may add at runtime.
ALL_TOOLSETS = "*"
CODE_MODE_TOOLS = frozenset({"exec", "wait", "tool_exec", "tool_wait"})
CODE_MODE_DIRECT_TOOLS = CODE_MODE_TOOLS | {"tool_search"}
SOURCE_V1_COORDINATION_TOOLS = frozenset({
    "multi_agent_v1__spawn_agent", "send_input", "resume_agent", "multi_agent_v1__wait_agent", "close_agent",
})
SOURCE_V2_COORDINATION_TOOLS = frozenset({
    "spawn_agent", "send_message", "followup_task", "wait_agent", "list_agents", "interrupt_agent",
})
SOURCE_MESSAGE_BOARD_TOOLS = frozenset({
    "create_channel", "get_channels", "list_threads", "search_posts", "read_thread", "read_post",
    "subscribe", "unsubscribe", "post",
})

# Keep the immutable/session-owned selection separate from the per-iteration
# effective policy.  The latter includes child-profile attenuation and loaded
# deferred tools, so feeding it back as the next iteration's session policy
# would make temporary denies impossible to remove (for example when a
# teammate enters Plan mode and should gain ExitPlanMode).
ACTIVE_TOOLSET_POLICY_METADATA_KEY = "_toolset_policy"
SESSION_TOOLSET_POLICY_METADATA_KEY = "_session_toolset_policy"


@dataclass(frozen=True)
class ToolAvailabilityFilter:
    """One composable availability clause for a runtime tool surface.

    A clause is a union: a tool is accepted when its exact name, toolset, or
    capability matches.  Multiple clauses on ``ToolsetPolicy`` are an
    intersection.  Keeping clauses separate lets independent owners (for
    example a Pi session whitelist and a background-agent safety profile)
    attenuate the same surface without flattening their rules into provider-
    specific branches.
    """

    tools: frozenset[str] = field(default_factory=frozenset)
    toolsets: frozenset[str] = field(default_factory=frozenset)
    capabilities: frozenset[str] = field(default_factory=frozenset)

    @classmethod
    def from_mapping(cls, raw: Mapping[str, Any]) -> "ToolAvailabilityFilter":
        """Restore one availability clause from durable/runtime metadata.

        The parser intentionally accepts a single string as one name rather
        than iterating its characters.  Invalid container shapes fail closed
        with ``ValueError`` so a malformed persisted capability cannot widen a
        child agent's tool surface.
        """

        if not isinstance(raw, Mapping):
            raise ValueError("availability filter must be an object")

        allowed_keys = {"tools", "toolsets", "capabilities"}
        unknown_keys = sorted(str(key) for key in raw if key not in allowed_keys)
        if unknown_keys:
            raise ValueError(
                "availability filter has unknown field(s): " + ", ".join(unknown_keys)
            )

        def _values(key: str) -> frozenset[str]:
            if key not in raw:
                return frozenset()
            value = raw[key]
            if isinstance(value, str):
                value = [value]
            if not isinstance(value, (list, tuple, set, frozenset)):
                raise ValueError(f"availability filter {key!r} must be a string or list")
            return _strict_name_set(value, field=f"availability filter {key!r}")

        return cls(
            tools=_values("tools"),
            toolsets=_values("toolsets"),
            capabilities=_values("capabilities"),
        )

    def allows(self, spec: ToolSpec) -> bool:
        return bool(
            any(name in self.tools for name in spec.policy_names)
            or spec.toolset in self.toolsets
            or (spec.capability and spec.capability in self.capabilities)
        )

    def cache_key(self) -> str:
        return ";".join(
            [
                f"tools={','.join(sorted(self.tools))}",
                f"toolsets={','.join(sorted(self.toolsets))}",
                f"capabilities={','.join(sorted(self.capabilities))}",
            ]
        )

    def to_mapping(self) -> dict[str, list[str]]:
        return {
            "tools": sorted(self.tools),
            "toolsets": sorted(self.toolsets),
            "capabilities": sorted(self.capabilities),
        }


@dataclass(frozen=True)
class ToolsetPolicy:
    """Decide registered tool eligibility and model exposure this turn.

    ToolSpec.exposure is the tool author's default. ToolsetPolicy is the
    session-level capability filter: it can include or exclude toolsets without
    scattering visibility decisions through registry, loop, and UI code.
    """

    enabled_toolsets: frozenset[str] = field(default_factory=lambda: frozenset({ALL_TOOLSETS}))
    disabled_toolsets: frozenset[str] = field(default_factory=frozenset)
    enabled_tools: frozenset[str] = field(default_factory=frozenset)
    disabled_tools: frozenset[str] = field(default_factory=frozenset)
    include_deferred_directly: bool = False
    code_mode_only: bool = False
    code_mode_enabled: bool = True
    nested_surface: bool = False
    supports_search_tool: bool = False
    strict_third_party: bool = False
    direct_only_tool_namespaces: frozenset[str] = frozenset()
    excluded_tool_namespaces: frozenset[str] = frozenset()
    availability_filters: tuple[ToolAvailabilityFilter, ...] = ()
    # Ephemeral receiving-step facts. They are rebuilt from the actual
    # attachment snapshot and never restored from persisted model metadata.
    inactive_registry_keys: frozenset[str] = frozenset()
    environment_count: int | None = None
    advertise_environment_tools: bool = True
    windows_shell_guidance: bool | None = None
    environment_login_parameter: bool | None = None
    unified_exec_enabled: bool = True
    unified_exec_tty_enabled: bool = True
    supports_image_detail_original: bool = False
    native_web_literature_enabled: bool = False
    imagegen_gif_enabled: bool = False
    default_exec_yield_time_ms: int = 30_000
    code_mode_input_schema_max_bytes: int | None = None
    image_detail_hidden: bool = False
    code_mode_tool_search_enabled: bool = True
    hosted_web_search_tool: Mapping[str, Any] | None = field(default=None, repr=False)
    model_messages: Mapping[str, Any] | None = field(default=None, repr=False)
    coordination_options: Mapping[str, Any] | None = field(default=None, repr=False)
    # Receiving-step choices; only schema guidance belongs in the schema cache.
    spawn_model_catalog: Any | None = field(default=None, repr=False)
    # Live host capability. It never enters durable policy mappings or model metadata.
    realtime_service: Any | None = field(default=None, repr=False, compare=False)

    def __post_init__(self):
        object.__setattr__(self, "hosted_web_search_tool", deepcopy(self.hosted_web_search_tool))
        object.__setattr__(self, "model_messages", deepcopy(self.model_messages))
        object.__setattr__(self, "coordination_options", deepcopy(self.coordination_options))

    @classmethod
    def default(cls) -> "ToolsetPolicy":
        return cls()

    def to_mapping(self) -> dict[str, Any]:
        """Return the durable, provider-neutral session capability shape."""

        return {
            "enabled_toolsets": sorted(self.enabled_toolsets),
            "disabled_toolsets": sorted(self.disabled_toolsets),
            "enabled_tools": sorted(self.enabled_tools),
            "disabled_tools": sorted(self.disabled_tools),
            "include_deferred_directly": bool(self.include_deferred_directly),
            "code_mode_only": bool(self.code_mode_only),
            "code_mode_enabled": bool(self.code_mode_enabled),
            "supports_search_tool": self.supports_search_tool,
            "availability_filters": [
                clause.to_mapping() for clause in self.availability_filters
            ],
        }

    @classmethod
    def from_mapping(cls, raw: Mapping[str, Any]) -> "ToolsetPolicy":
        """Restore a session policy without allowing malformed data to widen it."""

        if not isinstance(raw, Mapping):
            raise ValueError("toolset policy must be an object")

        allowed_keys = {
            "enabled_toolsets",
            "disabled_toolsets",
            "enabled_tools",
            "disabled_tools",
            "include_deferred_directly",
            "code_mode_only",
            "code_mode_enabled",
            "supports_search_tool",
            "availability_filters",
        }
        unknown_keys = sorted(str(key) for key in raw if key not in allowed_keys)
        if unknown_keys:
            raise ValueError(
                "toolset policy has unknown field(s): " + ", ".join(unknown_keys)
            )

        def _bool(value: Any) -> bool:
            if isinstance(value, bool):
                return value
            if isinstance(value, (int, float)) and value in {0, 1}:
                return bool(value)
            token = str(value or "").strip().lower()
            if token in {"true", "1", "yes", "on"}:
                return True
            if token in {"false", "0", "no", "off", ""}:
                return False
            raise ValueError("toolset policy boolean is invalid")

        raw_filters = raw.get("availability_filters", [])
        if not isinstance(raw_filters, (list, tuple)):
            raise ValueError("toolset policy availability_filters must be a list")
        filters = tuple(
            ToolAvailabilityFilter.from_mapping(item) for item in raw_filters
        )
        return cls(
            enabled_toolsets=(
                frozenset({ALL_TOOLSETS})
                if "enabled_toolsets" not in raw
                else _strict_name_set(
                    raw["enabled_toolsets"], field="toolset policy 'enabled_toolsets'"
                )
            ),
            disabled_toolsets=_strict_name_set(
                raw.get("disabled_toolsets", ()),
                field="toolset policy 'disabled_toolsets'",
            ),
            enabled_tools=_strict_name_set(
                raw.get("enabled_tools", ()),
                field="toolset policy 'enabled_tools'",
            ),
            disabled_tools=_strict_name_set(
                raw.get("disabled_tools", ()),
                field="toolset policy 'disabled_tools'",
            ),
            include_deferred_directly=(
                False
                if "include_deferred_directly" not in raw
                else _bool(raw["include_deferred_directly"])
            ),
            code_mode_only=(
                False if "code_mode_only" not in raw else _bool(raw["code_mode_only"])
            ),
            code_mode_enabled=(
                True if "code_mode_enabled" not in raw else _bool(raw["code_mode_enabled"])
            ),
            availability_filters=filters,
            supports_search_tool=_bool(raw.get("supports_search_tool", False)),
        )

    @classmethod
    def from_iterables(
        cls,
        *,
        enabled_toolsets: Iterable[str] | None = None,
        disabled_toolsets: Iterable[str] | None = None,
        enabled_tools: Iterable[str] | None = None,
        disabled_tools: Iterable[str] | None = None,
        include_deferred_directly: bool = False,
        code_mode_only: bool = False,
        code_mode_enabled: bool = True,
        nested_surface: bool = False,
        supports_search_tool: bool = False,
    ) -> "ToolsetPolicy":
        # ``None`` means "use the normal session selection: every group".  An
        # explicitly empty iterable is a real whitelist boundary used by Pi's
        # setActiveTools: only names in enabled_tools are available.  Collapsing
        # both cases made it impossible to disable every tool or select an exact
        # subset.
        resolved_enabled_toolsets = (
            frozenset({ALL_TOOLSETS})
            if enabled_toolsets is None
            else _clean_set(enabled_toolsets)
        )
        return cls(
            enabled_toolsets=resolved_enabled_toolsets,
            disabled_toolsets=_clean_set(disabled_toolsets),
            enabled_tools=_clean_set(enabled_tools),
            disabled_tools=_clean_set(disabled_tools),
            include_deferred_directly=include_deferred_directly,
            code_mode_only=code_mode_only,
            code_mode_enabled=code_mode_enabled,
            nested_surface=nested_surface,
            supports_search_tool=supports_search_tool,
        )

    def with_disabled_tools(self, values: Iterable[str]) -> "ToolsetPolicy":
        """Intersect this policy with an additional name deny-list."""

        additions = _clean_set(values)
        if not additions:
            return self
        return replace(
            self,
            disabled_tools=frozenset(self.disabled_tools) | additions,
        )

    def with_availability_filter(
        self,
        *,
        tools: Iterable[str] | None = None,
        toolsets: Iterable[str] | None = None,
        capabilities: Iterable[str] | None = None,
    ) -> "ToolsetPolicy":
        """Intersect the policy with one capability-oriented allow clause."""

        clause = ToolAvailabilityFilter(
            tools=_clean_set(tools),
            toolsets=_clean_set(toolsets),
            capabilities=_clean_set(capabilities),
        )
        if clause in self.availability_filters:
            return self
        return replace(
            self,
            availability_filters=(*self.availability_filters, clause),
        )

    def with_active_tool_selection(self, names: Iterable[str]) -> "ToolsetPolicy":
        """Intersect this policy with one explicit active-tool selection.

        Pi's ``setActiveTools`` is an exact runtime selection, and selected
        deferred tools become direct on the next model request.  The selection
        must still remain below the session/parent policy: adding the names to
        ``enabled_tools`` would turn an empty or toolset-restricted ceiling
        into an allow-list and could widen a delegated child.  An additional
        name-only availability clause preserves every existing deny, allow,
        and capability filter; enabling deferred presentation makes only the
        selected (and otherwise permitted) deferred tools direct.
        """

        selection = ToolAvailabilityFilter(tools=_clean_set(names))
        if selection in self.availability_filters and self.include_deferred_directly:
            return self
        filters = list(self.availability_filters)
        if selection not in filters:
            filters.append(selection)
        return replace(
            self,
            include_deferred_directly=True,
            availability_filters=tuple(filters),
        )

    def restricted_by(self, policy: "ToolsetPolicy") -> "ToolsetPolicy":
        """Apply only the attenuating parts of another policy.

        Session selection (enabled toolsets/tools and deferred presentation)
        stays owned by ``self``.  Child execution profiles may only remove
        capabilities, never widen the session surface.
        """

        filters = list(self.availability_filters)
        for clause in policy.availability_filters:
            if clause not in filters:
                filters.append(clause)
        return replace(
            self,
            disabled_toolsets=(
                frozenset(self.disabled_toolsets)
                | frozenset(policy.disabled_toolsets)
            ),
            disabled_tools=(
                frozenset(self.disabled_tools) | frozenset(policy.disabled_tools)
            ),
            availability_filters=tuple(filters),
        )

    def cache_key(self) -> str:
        return "|".join(
            [
                ",".join(sorted(self.enabled_toolsets)),
                ",".join(sorted(self.disabled_toolsets)),
                ",".join(sorted(self.enabled_tools)),
                ",".join(sorted(self.disabled_tools)),
                "inactive_keys=" + ",".join(sorted(self.inactive_registry_keys)),
                "deferred=1" if self.include_deferred_directly else "deferred=0",
                "code_mode_only=1" if self.code_mode_only else "code_mode_only=0",
                "code_mode_enabled=1" if self.code_mode_enabled else "code_mode_enabled=0",
                "nested_surface=1" if self.nested_surface else "nested_surface=0",
                "search=1" if self.supports_search_tool else "search=0",
                f"strict_3p={self.strict_third_party}",
                "direct_namespaces=" + ",".join(sorted(self.direct_only_tool_namespaces)),
                "excluded_namespaces=" + ",".join(sorted(self.excluded_tool_namespaces)),
                f"environments={self.environment_count}:{self.advertise_environment_tools}:{self.windows_shell_guidance}:{self.environment_login_parameter}",
                f"image_detail_original={1 if self.supports_image_detail_original else 0}",
                f"native_web_literature={self.native_web_literature_enabled}",
                f"imagegen_gif={self.imagegen_gif_enabled}",
                f"exec_yield={self.default_exec_yield_time_ms}",
                f"code_schema_bytes={self.code_mode_input_schema_max_bytes}",
                f"image_detail_hidden={self.image_detail_hidden}",
                f"code_tool_search={self.code_mode_tool_search_enabled}",
                "hosted_web_search=" + json.dumps(self.hosted_web_search_tool, sort_keys=True, separators=(",", ":")),
                f"unified_exec={1 if self.unified_exec_enabled else 0}",
                f"unified_exec_tty={1 if self.unified_exec_tty_enabled else 0}",
                "model_messages=" + json.dumps(self.model_messages, sort_keys=True, ensure_ascii=False, separators=(",", ":")),
                "coordination=" + json.dumps(self.coordination_options, sort_keys=True, ensure_ascii=False, separators=(",", ":")),
                "spawn_catalog=" + (self.spawn_model_catalog.schema_guidance() if self.spawn_model_catalog is not None else ""),
                f"realtime={bool(self.realtime_service is not None and self.realtime_service.active and self.realtime_service.started and not self.realtime_service.closing)}",
                "realtime_desktop=" + ",".join(name for name in ("capture_screen_context", "transfer_voice_call")
                    if self.realtime_service is not None and self.realtime_service.desktop_client is not None
                    and self.realtime_service.desktop_client.supports(name)),
                *(
                    f"availability[{index}]={clause.cache_key()}"
                    for index, clause in enumerate(self.availability_filters)
                ),
            ]
        )

    def _toolset_enabled(self, toolset: str) -> bool:
        return ALL_TOOLSETS in self.enabled_toolsets or toolset in self.enabled_toolsets

    def validate_against(self, specs: Iterable[ToolSpec]) -> None:
        """Reject a selection that names a tool or group the registry lacks.

        An unknown name in the session selection silently *shrinks* the surface —
        the observed failure was a whitelist that resolved to zero tools with no
        error at all — so it is a configuration error, not an empty selection.
        Unknown names in the attenuating directions stay tolerated: disabling or
        filtering for a capability that is not installed is already satisfied,
        and safety profiles legitimately name optional toolsets (``mcp``).
        """

        specs = list(specs)
        known_tools = {name for spec in specs for name in spec.policy_names}
        known_toolsets = {spec.toolset for spec in specs} | {ALL_TOOLSETS}
        unknown_toolsets = sorted(self.enabled_toolsets - known_toolsets)
        if unknown_toolsets:
            raise ValueError(
                "Unknown toolset(s) in enabled_toolsets: " + ", ".join(unknown_toolsets)
            )
        unknown_tools = sorted(self.enabled_tools - known_tools)
        if unknown_tools:
            migration = (
                "; MCP selections must use the tool's policy_identity (mcp::server/tool). "
                "Reauthorize legacy or model wire aliases."
                if any(name.startswith("mcp__") for name in unknown_tools) else ""
            )
            raise ValueError(
                "Unknown tool name(s) in enabled_tools: " + ", ".join(unknown_tools) + migration
            )

    def is_execution_available(self, spec: ToolSpec) -> bool:
        """Apply capability restrictions independently of model exposure."""

        if spec.name in self.inactive_registry_keys:
            return False
        if spec.name in {"end_realtime_voice_call", "capture_screen_context", "transfer_voice_call"} and (self.realtime_service is None
                or not self.realtime_service.active or not self.realtime_service.started or self.realtime_service.closing):
            return False
        if spec.name in {"capture_screen_context", "transfer_voice_call"} and (self.realtime_service.desktop_client is None
                or not self.realtime_service.desktop_client.supports(spec.name)):
            return False
        if spec.name == "tool_search" and not self.supports_search_tool:
            return False
        if any(name in self.disabled_tools for name in spec.restriction_policy_names) or spec.toolset in self.disabled_toolsets:
            return False
        if not any(name in self.enabled_tools for name in spec.policy_names) and not self._toolset_enabled(spec.toolset):
            return False
        if any(
            not availability_filter.allows(spec)
            for availability_filter in self.availability_filters
        ):
            return False
        return True

    def is_available(self, spec: ToolSpec) -> bool:
        return spec.exposure != "hidden" and self.is_execution_available(spec)

    def is_directly_visible(self, spec: ToolSpec) -> bool:
        spec = self.project_tool_spec(spec)
        if not self.is_available(spec):
            return False
        if self.nested_surface:
            if not self.is_code_mode_available(spec):
                return False
        else:
            if self.strict_third_party and (spec.third_party or (
                    spec.name == "tool_search" and spec.exposure != "direct_model_only")):
                return False
            if spec.exposure == "code_mode_only":
                return False
            if not self.code_mode_enabled and spec.name in CODE_MODE_TOOLS:
                return False
            if self.code_mode_only and spec.exposure not in {"direct_model_only", "deferred_model_only"} and spec.name not in CODE_MODE_DIRECT_TOOLS:
                return False
            # DynamicToolHandler::from_parts assigns Deferred independently of
            # model search support. Discovery carries the schema in the result.
            if spec.is_dynamic_tool and spec.exposure in {"deferred", "deferred_model_only"}:
                return False
        if any(name in self.enabled_tools for name in spec.policy_names):
            return True
        if not self.enabled_toolsets:
            return False
        # always_load forces a deferred tool into the direct list (CC parity):
        # its full schema must appear on turn 1 without a tool_search round-trip.
        if getattr(spec, "always_load", False):
            return True
        if spec.exposure in {"core", "direct_model_only", "code_mode_only"}:
            return self._toolset_enabled(spec.toolset)
        if spec.exposure in {"deferred", "deferred_model_only"}:
            return (self.nested_surface or not self.supports_search_tool or self.include_deferred_directly) and self._toolset_enabled(spec.toolset)
        return False

    def project_tool_spec(self, spec: ToolSpec) -> ToolSpec:
        options = self.coordination_options
        if options is not None and spec.name in SOURCE_V2_COORDINATION_TOOLS:
            spec = replace(spec, exposure="direct_model_only" if options["non_code_mode_only"] else spec.exposure,
                namespace=options["tool_namespace"] or "functions")
        if spec.exposure == "hidden":
            return spec
        # Caller exposure preferences cannot remove the exec route in strict
        # mode. Eligibility/permission checks still run on the projected spec.
        if self.strict_third_party and spec.third_party:
            return replace(spec, exposure="deferred", always_load=False)
        if spec.mcp_omit_tools_from:
            surfaces = {"direct", "deferred", "code_mode"} - spec.mcp_omit_tools_from
            if spec.namespace in self.direct_only_tool_namespaces:
                surfaces.difference_update({"deferred", "code_mode"})
            if self.supports_search_tool and "deferred" in surfaces and (not self.code_mode_only or "code_mode" in surfaces):
                surfaces.discard("direct")
            else:
                surfaces.discard("deferred")
            exposure = {
                frozenset(): "hidden", frozenset({"code_mode"}): "code_mode_only",
                frozenset({"direct"}): "direct_model_only", frozenset({"direct", "code_mode"}): "core",
                frozenset({"deferred"}): "deferred_model_only", frozenset({"deferred", "code_mode"}): "deferred",
            }[frozenset(surfaces)]
            spec = replace(spec, exposure=exposure, always_load=False)
        if spec.namespace in self.direct_only_tool_namespaces and spec.exposure in {"core", "deferred", "code_mode_only"}:
            spec = replace(spec, exposure="direct_model_only")
        return spec

    def is_code_mode_available(self, spec: ToolSpec) -> bool:
        spec = self.project_tool_spec(spec)
        return (self.code_mode_enabled and self.is_available(spec)
            and (spec.name != "tool_search" or self.code_mode_tool_search_enabled)
            and spec.name not in CODE_MODE_TOOLS
            and spec.exposure not in {"direct_model_only", "deferred_model_only", "hidden"}
            and (spec.namespace not in self.excluded_tool_namespaces or self.strict_third_party and spec.third_party))

    def _apply_catalog_tool_override(
        self,
        name: str,
        schema,
        override: Mapping[str, Any],
        *,
        allow_parameter_override: bool = True,
        require_message_parameter: bool = False,
    ):
        if override.get("description") is not None:
            schema = replace(schema, description=override["description"])
        if override.get("parameters") is not None:
            from backend.tools.mcp_tools import _catalog_parameter_schema

            if not allow_parameter_override:
                logging.getLogger(__name__).warning(
                    "Channel tool parameters cannot be overridden for %s; using bundled parameters",
                    name,
                )
            else:
                try:
                    raw_parameters = override["parameters"]
                    parameters = (
                        json.loads(raw_parameters)
                        if isinstance(raw_parameters, str)
                        else raw_parameters
                    )
                    if not isinstance(parameters, dict) or parameters.get("type") != "object":
                        raise ValueError("schema must declare an object type")
                    parameters = _catalog_parameter_schema(parameters)
                    if require_message_parameter and "message" not in parameters.get("properties", {}):
                        raise ValueError("schema omits an encrypted parameter")
                except (ValueError, TypeError) as error:
                    # multi_agent_tool.rs keeps the bundled declaration and reports
                    # malformed model-owned schemas at this catalog boundary.
                    logging.getLogger(__name__).warning(
                        "Invalid catalog tool parameters for %s; using bundled parameters: %s",
                        name,
                        error,
                    )
                else:
                    schema = replace(schema, parameters=parameters)
        return schema

    def project_tool_schema(self, name: str, schema):
        """Project captured V2 presentation without mutating the shared executor."""
        options = self.coordination_options
        if options is None or name not in SOURCE_V2_COORDINATION_TOOLS | SOURCE_MESSAGE_BOARD_TOOLS:
            if name in {"new_context", "get_context_remaining"}:
                context_messages = ((self.model_messages or {}).get("tools") or {}).get("context_management") or {}
                override = context_messages.get(name) or {}
                if override:
                    schema = self._apply_catalog_tool_override(name, schema, override)
            if self.spawn_model_catalog is not None and self.spawn_model_catalog.expose_overrides and name == self.spawn_model_catalog.tool_name:
                schema = replace(schema, description=schema.description + "\n\n" + self.spawn_model_catalog.schema_guidance())
            return schema
        namespace = options["tool_namespace"]
        schema = replace(schema, namespace=namespace or "", namespace_tool_name=name,
            namespace_description="Tools for spawning and managing sub-agents.")
        if name == "spawn_agent":
            properties = dict(schema.parameters["properties"])
            if not options["expose_agent_type"]:
                properties.pop("agent_type", None)
            if not options["expose_spawn_agent_model_overrides"]:
                properties.pop("model", None)
                properties.pop("reasoning_effort", None)
            output = {"task_name": {"type": "string"}}
            if not options["hide_spawn_agent_metadata"]:
                output["nickname"] = {"type": ["string", "null"]}
            schema = replace(schema, parameters={**schema.parameters, "properties": properties},
                output_schema={"type": "object", "properties": output, "required": list(output), "additionalProperties": False})
        elif name in {"list_agents", "wait_agent", "interrupt_agent"}:
            agent_status_schema = {
                "oneOf": [
                    {
                        "type": "string",
                        "enum": ["pending_init", "running", "interrupted", "shutdown", "not_found"],
                    },
                    {
                        "type": "object",
                        "properties": {"completed": {"type": ["string", "null"]}},
                        "required": ["completed"],
                        "additionalProperties": False,
                    },
                    {
                        "type": "object",
                        "properties": {"errored": {"type": "string"}},
                        "required": ["errored"],
                        "additionalProperties": False,
                    },
                ]
            }
            if name == "list_agents":
                output_schema = {
                    "type": "object",
                    "properties": {
                        "agents": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "properties": {
                                    "agent_name": {"type": "string"},
                                    "agent_status": {"allOf": [agent_status_schema]},
                                },
                                "required": ["agent_name", "agent_status"],
                                "additionalProperties": False,
                            },
                        }
                    },
                    "required": ["agents"],
                    "additionalProperties": False,
                }
            elif name == "wait_agent":
                output_schema = {
                    "type": "object",
                    "properties": {
                        "message": {"type": "string"},
                        "timed_out": {"type": "boolean"},
                    },
                    "required": ["message", "timed_out"],
                    "additionalProperties": False,
                }
            else:
                output_schema = {
                    "type": "object",
                    "properties": {
                        "previous_status": {"allOf": [agent_status_schema]},
                    },
                    "required": ["previous_status"],
                    "additionalProperties": False,
                }
            schema = replace(schema, output_schema=output_schema)
        tool_messages = ((self.model_messages or {}).get("tools") or {}).get("multi_agent") or {}
        override = tool_messages.get(name) or {}
        schema = self._apply_catalog_tool_override(
            name,
            schema,
            override,
            allow_parameter_override=name not in SOURCE_MESSAGE_BOARD_TOOLS,
            require_message_parameter=name in {"spawn_agent", "send_message", "followup_task"},
        )
        if name in {"spawn_agent", "send_message", "followup_task"}:
            properties = schema.parameters["properties"]
            schema = replace(schema, parameters={**schema.parameters, "properties": {
                **properties, "message": {**properties["message"], "encrypted": True},
            }})
        if name == "spawn_agent" and self.spawn_model_catalog is not None and self.spawn_model_catalog.expose_overrides:
            schema = replace(schema, description=schema.description + "\n\n" + self.spawn_model_catalog.schema_guidance())
        if name == "spawn_agent" and options["usage_hint_text"] is not None:
            schema = replace(schema, description=schema.description + "\n\n" + options["usage_hint_text"])
        return schema


def _clean_set(values: Iterable[str] | None) -> frozenset[str]:
    if values is None:
        return frozenset()
    if isinstance(values, str):
        return frozenset({values.strip()} if values.strip() else set())
    return frozenset(str(value).strip() for value in values if str(value).strip())


def _strict_name_set(value: Any, *, field: str) -> frozenset[str]:
    """Parse a durable list of names without coercing corrupt values."""

    if isinstance(value, str):
        values = [value]
    elif isinstance(value, (list, tuple, set, frozenset)):
        values = value
    else:
        raise ValueError(f"{field} must be a string or list")

    names: set[str] = set()
    for item in values:
        if not isinstance(item, str):
            raise ValueError(f"{field} entries must be strings")
        name = item.strip()
        if not name:
            raise ValueError(f"{field} entries must be non-empty")
        names.add(name)
    return frozenset(names)
