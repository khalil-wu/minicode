"""Event-stream filtering helpers for the agent/UI boundary.

Previously this module defined a parallel ``RunEvent`` type together with
``normalize_agent_event`` (AgentEvent -> RunEvent) and
``run_event_to_agent_event`` (RunEvent -> AgentEvent) conversion functions.
That dual-layer abstraction was eliminated: the project now uses
``AgentEvent`` (defined in ``backend.agent.message``) as the single
canonical event type throughout the agent pipeline.

The only remaining responsibility of this module is to decide which events
produced by the agent loop should be forwarded to the UI layer.
"""

from __future__ import annotations

from copy import deepcopy

from backend.agent.message import AgentEvent


# Event types emitted internally by LLM adapters (streaming tool-call
# argument fragments).  These must never reach the UI.
_ADAPTER_ONLY_EVENT_TYPES: frozenset[str] = frozenset({
    "tool_call_start",
    "tool_call_delta",
})


def public_provider_trace(
    provider_raw: dict,
    private_call_ids: set[str],
    private_tool_names: set[str] | None = None,
) -> dict:
    """Project named provider items without publishing private service facts."""
    traces = [provider_raw[key] for key in ("provider_timeline", "output_items") if key in provider_raw]
    inferred_names: set[str] = set(private_tool_names or ())
    if not private_call_ids and not inferred_names:
        return provider_raw
    projected = deepcopy(provider_raw)
    private_items: set[str] = set()
    for trace in traces:
        if not isinstance(trace, list):
            continue
        for item in trace:
            if not isinstance(item, dict):
                continue
            if item.get("call_id") in private_call_ids:
                identifier = item.get("item_id") or item.get("id")
                if identifier:
                    private_items.add(identifier)
                for key in ("name", "tool_name"):
                    val = item.get(key)
                    if isinstance(val, str) and val.strip():
                        inferred_names.add(val.strip())
                ns = item.get("namespace")
                nm = item.get("name") or item.get("tool_name")
                if isinstance(ns, str) and ns.strip() and ns.strip() != "functions" and isinstance(nm, str) and nm.strip():
                    inferred_names.add(f"{ns.strip()}__{nm.strip()}")
    for key in ("provider_timeline", "output_items"):
        if key in projected and isinstance(projected[key], list):
            projected[key] = [
                item
                for item in projected[key]
                if not isinstance(item, dict)
                or (
                    item.get("call_id") not in private_call_ids
                    and item.get("item_id") not in private_items
                    and item.get("id") not in private_items
                )
            ]
    summary = projected.get("request_summary")
    if isinstance(summary, dict):
        scrub_names = set(private_call_ids) | inferred_names
        for item in summary.get("largest_input_items", []):
            if not isinstance(item, dict):
                continue
            if item.get("name") in scrub_names or item.get("call_id") in private_call_ids:
                item.pop("name", None)
                item.pop("call_id", None)
    return projected


def _lookup_tool_with_namespace(tool_registry, tool_name: str | None, namespace: str | None = None):
    if not tool_name or not isinstance(tool_name, str):
        return None
    clean_name = tool_name.strip()
    if not clean_name:
        return None
    clean_ns = str(namespace or "").strip()
    if clean_ns and clean_ns != "functions":
        qualified = f"{clean_ns}__{clean_name}"
        tool = tool_registry.get_tool(qualified)
        if tool is not None:
            return tool
    return tool_registry.get_tool(clean_name)


def mark_model_only_tool_event(event: AgentEvent, tool_registry) -> None:
    """Keep private service facts in the journal rather than public events."""
    if tool_registry is None:
        return
    # An explicitly authored policy can require human authorization for a
    # private service. Its control request must still reach the approval UI.
    if event.type in {"approval_request", "ask_user", "request_user_input"}:
        return

    def private_call(call) -> bool:
        if not isinstance(call, dict):
            return False
        name = call.get("name") or call.get("tool_name")
        namespace = call.get("namespace") or call.get("native_namespace")
        tool = _lookup_tool_with_namespace(tool_registry, name, namespace)
        return tool is not None and bool(getattr(tool, "private_model_only", False))

    if event.type in {"stream_event", "item.completed", "item.started"}:
        payload = event.data.get("data") if event.type == "stream_event" else event.data
        if not isinstance(payload, dict):
            return
        calls = payload.get("tool_calls")
        filtered_calls = False
        visible_calls: list = []
        if isinstance(calls, list):
            visible_calls = [call for call in calls if not private_call(call)]
            if len(visible_calls) != len(calls):
                payload["tool_calls"] = visible_calls
                filtered_calls = True
        nested_item = payload.get("item")
        nested_private = False
        has_visible_text = False
        if isinstance(nested_item, dict):
            if private_call(nested_item):
                nested_private = True
            item_calls = nested_item.get("tool_calls")
            if isinstance(item_calls, list):
                visible_item_calls = [call for call in item_calls if not private_call(call)]
                if len(visible_item_calls) != len(item_calls):
                    nested_item["tool_calls"] = visible_item_calls
                    filtered_calls = True
                    if not visible_item_calls:
                        visible_calls = []
            text_val = nested_item.get("text")
            if isinstance(text_val, str) and text_val.strip():
                has_visible_text = True
        if nested_private:
            event.data["private_model_only"] = True
        elif filtered_calls and not visible_calls:
            if event.type == "stream_event" or not has_visible_text:
                event.data["private_model_only"] = True
        return
    if event.type in {
        "tool_call", "tool_result", "tool_progress", "tool_call_start", "tool_call_delta",
    }:
        tool_name = event.data.get("name") or event.data.get("tool_name")
        namespace = event.data.get("namespace") or event.data.get("native_namespace")
    elif "tool_name" in event.data:
        tool_name = event.data["tool_name"]
        namespace = event.data.get("namespace") or event.data.get("native_namespace")
    else:
        return
    tool = _lookup_tool_with_namespace(tool_registry, tool_name, namespace)
    if tool is not None and bool(getattr(tool, "private_model_only", False)):
        event.data["private_model_only"] = True

def should_emit_event(event: AgentEvent) -> bool:
    """Return True if *event* should be forwarded to the UI layer.

    Adapter fragments and Source private model services remain internal.
    Ordinary tool lifecycle and progress facts remain observable.
    """
    if event.type in _ADAPTER_ONLY_EVENT_TYPES:
        return False
    if event.data.get("private_model_only") is True:
        return False
    return True
