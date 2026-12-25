from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING, Any

from backend.tools.contracts import ToolSpec

if TYPE_CHECKING:
    from backend.tools.registry import ToolRegistry


BRIDGE_TOOL_NAMES = {"tool_search"}

# Clock tools can be installed after thread/start by a receiving model's
# capabilities. Reserve their flattened registry slots even across switches.
CLOCK_TOOL_KEYS = {"clock__sleep": "clock.sleep", "clock__curr_time": "clock.curr_time"}


def qualified_dynamic_name(namespace: str | None, name: str) -> str:
    """A registry-only key for a collision between different native ToolNames."""
    return f"{namespace or 'functions'}.{name}"


def is_dynamic_alias_call(call: Any) -> bool:
    return bool(call.native_name and call.name == qualified_dynamic_name(call.native_namespace, call.native_name))


def resolve_dynamic_tool_call(call: Any, registry: ToolRegistry, *, inactive_keys: frozenset[str] = frozenset()) -> Any:
    """Resolve deferred functions, which have no direct schema in the adapter."""
    if not call.native_name:
        return call
    namespace = call.native_namespace or "functions"
    tool = registry.get_tool(call.name)
    if call.name in CLOCK_TOOL_KEYS and (namespace == "functions" or tool is None or call.name in inactive_keys):
        # An unqualified clock__sleep is never a call to clock.sleep. A
        # disabled builtin may have a dynamic replacement at the same pair.
        return replace(call, name=qualified_dynamic_name(namespace, call.native_name))
    if tool is not None and not getattr(tool, "is_dynamic_tool", False):
        return call
    if tool is not None and (tool.dynamic_namespace or "functions", tool.dynamic_tool_name) == (namespace, call.native_name):
        return call
    # A flattened name can be a different top-level function. Only use the
    # matching qualified entry, leaving unknown pairs for the ordinary guard.
    qualified = qualified_dynamic_name(namespace, call.native_name)
    if tool is None and not getattr(registry.get_tool(qualified), "is_dynamic_tool", False):
        return call
    return replace(call, name=qualified)


def canonical_tool_policy_name(name: str, tool_registry: "ToolRegistry | None") -> str:
    """Bind an exact known tool rule to its durable raw identity.

    Globs and ambiguous historical normalized aliases remain authored patterns;
    they must not be resolved to an arbitrary tool from a colliding catalog.
    """
    if tool_registry is None:
        return name
    tool = tool_registry.get_tool(name)
    if tool is None:
        matches = [candidate for candidate in tool_registry.get_tools() if name in candidate.policy_aliases]
        if len(matches) == 1:
            tool = matches[0]
    return tool.policy_identity if tool is not None else name

def _registered_tool_spec(tool_registry: ToolRegistry, tool_name: str) -> ToolSpec:
    tool = tool_registry.get_tool(tool_name)
    if tool is None:
        raise KeyError(f"Tool is not registered: {tool_name}")
    return tool_spec_from_instance(tool, name=tool_name)


def tool_spec_from_instance(tool: Any, *, name: str) -> ToolSpec:
    """Resolve canonical metadata before a selected tool enters a registry."""
    tool_name = name
    get_spec = getattr(tool, "get_spec", None)
    spec = get_spec() if callable(get_spec) else None
    if isinstance(spec, ToolSpec):
        if getattr(tool, "third_party", False) and not spec.third_party:
            spec = replace(spec, third_party=True)
        if not spec.namespace:
            spec = replace(spec, namespace="functions")
        if spec.name != tool_name:
            raise ValueError(
                f"Tool spec name mismatch: registry={tool_name}, spec={spec.name}"
            )
        if tool_name.startswith("mcp__") and spec.exposure == "core":
            # MCP schemas stay lazy so large connector catalogs do not flood
            # every provider turn, but their names remain discoverable through
            # the explicit deferred-tool directory. Hidden made installed MCP
            # capabilities impossible for the model to reach at all.
            return replace(spec, exposure="deferred", toolset="mcp")
        return spec

    # Third-party and local tools commonly provide only a JSON Schema. Preserve
    # its required arguments in the runtime contract so repair, validation, and
    # model history all agree on what a valid call looks like.
    schema = tool.get_schema()
    parameters = getattr(schema, "parameters", None)
    if not isinstance(parameters, dict) and isinstance(schema, dict):
        parameters = schema.get("parameters")
    if not isinstance(parameters, dict):
        raise ValueError(f"Tool {tool_name} does not expose an object schema")
    raw_required = parameters.get("required")
    required = tuple(
        str(arg).strip()
        for arg in raw_required
        if isinstance(arg, str) and str(arg).strip()
    ) if isinstance(raw_required, list) else ()
    # MCP capabilities are installed dynamically and stay behind the shared
    # deferred directory unless the tool explicitly opts into always-load.
    # Keep this rule at the canonical registry boundary so a plain BaseTool
    # implementation cannot accidentally flood the provider schema.
    is_mcp = tool_name.startswith("mcp__")
    declared_exposure = getattr(tool, "tool_exposure", None)
    return ToolSpec(
        name=tool_name,
        toolset="mcp" if is_mcp else "default",
        exposure=declared_exposure or (
            "core" if getattr(tool, "always_load", False)
            else "deferred" if is_mcp or getattr(tool, "should_defer", False)
            else "core"
        ),
        required_args=required,
        policy_aliases=tool.policy_aliases,
        policy_identity=tool.policy_identity,
        policy_deny_aliases=tool.policy_deny_aliases,
        third_party=bool(getattr(tool, "third_party", False)),
        namespace=getattr(schema, "namespace", "") or "functions",
    )


def tool_spec_for(tool_name: str, tool_registry: ToolRegistry) -> ToolSpec:
    """Return runtime metadata for one registered MiniCode tool."""
    spec = _registered_tool_spec(tool_registry, tool_name)
    tool = tool_registry.get_tool(tool_name)
    if tool is None:
        raise KeyError(f"Tool is not registered: {tool_name}")
    updated = spec
    if (
        getattr(tool, "should_defer", False)
        and updated.exposure in {"core", "direct_model_only"}
        and not updated.always_load
        and not getattr(tool, "always_load", False)
    ):
        updated = replace(
            updated,
            exposure="deferred_model_only" if updated.exposure == "direct_model_only" else "deferred",
            toolset=updated.toolset if updated.toolset != "core" else "default",
        )
    if getattr(tool, "always_load", False) and not updated.always_load:
        updated = replace(updated, always_load=True)
    return updated


def schema_name(schema: dict[str, Any]) -> str:
    return str((schema.get("function") or {}).get("name") or "")


def canonicalize_tool_schemas(
    schemas: list[dict[str, Any]] | tuple[dict[str, Any], ...] | None,
    *,
    tool_registry: "ToolRegistry | None" = None,
    tool_specs: dict[str, ToolSpec] | None = None,
) -> list[dict[str, Any]]:
    """Return the stable tool wire order used by mature agent runtimes.

    Core/built-in tools form one contiguous prefix; MCP/deferred connector
    tools follow it in lexical order.  Object keys are recursively ordered,
    while schema lists retain their semantic order.  Duplicate names keep the
    first registration, matching the registry's precedence instead of making
    the provider payload depend on incidental insertion order.
    """

    def canonical(value: Any) -> Any:
        if isinstance(value, dict):
            return {
                str(key): canonical(item)
                for key, item in sorted(value.items(), key=lambda pair: str(pair[0]))
            }
        if isinstance(value, list):
            return [canonical(item) for item in value]
        if isinstance(value, tuple):
            return [canonical(item) for item in value]
        return value

    selected: dict[str, dict[str, Any]] = {}
    unnamed: list[dict[str, Any]] = []
    for raw in schemas or ():
        if not isinstance(raw, dict):
            continue
        item = canonical(raw)
        name = schema_name(item).strip()
        if not name:
            unnamed.append(item)
            continue
        if name not in selected:
            selected[name] = item

    def is_mcp(name: str) -> bool:
        if name.startswith("mcp__"):
            return True
        if tool_specs is not None:
            return tool_specs[name].toolset == "mcp"
        if tool_registry is not None:
            return tool_spec_for(name, tool_registry).toolset == "mcp"
        return False

    ordered = sorted(
        selected.items(),
        key=lambda pair: (1 if is_mcp(pair[0]) else 0, pair[0]),
    )
    # Schemas without a name are invalid for function calling but retaining
    # them at the end preserves the provider's existing validation behavior.
    return [schema for _name, schema in ordered] + unnamed
