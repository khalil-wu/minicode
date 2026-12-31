"""Helper functions for LLM model discovery."""

from __future__ import annotations

import json
import logging
from datetime import datetime, timezone
from collections.abc import Mapping
from copy import deepcopy
from typing import Any
from urllib.parse import urlencode, urlsplit, urlunsplit

import httpx
from backend.application_network import application_http_client

from backend.secret_redaction import redact_secrets
from backend.llm.errors import llm_error_status_code as _http_error_status
from backend.llm.provider_contracts import copy_model_info_metadata, is_model_info_i64, normalize_model_limit

logger = logging.getLogger(__name__)
MAX_MODELS_RESPONSE_BYTES = 8 * 1024 * 1024


def native_models_request_url(provider: Mapping[str, Any], client_version: str) -> str:
    """ModelsClient's full catalog URL, or its provider-owned `/models` URL."""
    catalog = provider.get("model_catalog_url")
    base = str(catalog if catalog is not None else provider["resolved_base_url"])
    parsed = urlsplit(base)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError("model_catalog_url must be an absolute URL")
    if catalog is None:
        parsed = parsed._replace(path=parsed.path.rstrip("/") + "/models")
    params = provider.get("query_params") or {}
    query = urlencode(list(params.items()) + [("client_version", client_version)])
    return urlunsplit(parsed._replace(query=parsed.query + ("&" if parsed.query else "") + query))


_NATIVE_MODEL_REQUIRED_FIELDS = frozenset({
    "slug", "display_name", "supported_reasoning_levels", "shell_type", "visibility",
    "supported_in_api", "priority", "support_verbosity", "truncation_policy", "experimental_supported_tools",
})
_NATIVE_MODEL_DEFAULTS = {
    # Native ModelInfo's absent Option is None, including unknown-model fallback.
    # Keep this in the native decoder; legacy models retain their own contract.
    "apply_patch_tool_type": None,
    "additional_speed_tiers": [], "service_tiers": [], "include_skills_usage_instructions": False,
    "include_plugin_usage_instructions": False, "include_apps_usage_instructions": True,
    "supports_reasoning_summary_parameter": True, "default_reasoning_summary": "auto",
    "web_search_tool_type": "text", "supports_image_detail_original": False,
    "effective_context_window_percent": 95, "input_modalities": ["text", "image"],
    "supports_search_tool": False, "supports_experimental_context": False, "use_responses_lite": False,
    "supports_reasoning_effort_updates": False, "node_repl_auto_review_required": False, "node_repl_disabled": False,
}
# protocol/src/openai_models.rs (37103d7f). These are local preset values.
# The Responses wire alias for Persistent is applied only when sending a request.
_NATIVE_REASONING_EFFORTS = frozenset({
    "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent",
})
_NATIVE_MODEL_ENUMS = {
    "visibility": {"list", "hide", "none"}, "shell_type": {"unified_exec", "disabled", "default", "local", "shell_command"},
    "default_reasoning_level": _NATIVE_REASONING_EFFORTS,
    "multi_agent_reasoning_effort": _NATIVE_REASONING_EFFORTS,
    "default_reasoning_summary": {"auto", "concise", "detailed", "none"},
    "default_verbosity": {"low", "medium", "high"}, "apply_patch_tool_type": {"freeform"},
    "web_search_tool_type": {"text", "text_and_image"}, "web_search_provider": {"standalone", "search_mcp"},
}

# protocol/openai_models.rs and its sparse message modules. These are wire
# types only: template/schema fallbacks belong to their existing consumers.
_NATIVE_MESSAGE_TYPES = {
    "model_messages": {"apps": "apps", "plugins": "plugins", "tools": "tools", "approvals": "approvals",
        "collaboration_modes": "collaboration_modes", "auto_review": "auto_review", "permissions": "permissions",
        "multi_agent": "multi_agent", "token_budget": "token_budget", "guardian_v2": "guardian_v2",
        "persistent_turn_budget": "persistent_turn_budget",
        "confirmation_policies": "confirmation_policies", **dict.fromkeys(("content_filter_guidance",
            "persistent_instructions", "instructions_template"), "string")},
    "apps": {"usage_instructions": "string"},
    "plugins": {"generic": "generic_plugin", "selected": "selected_plugin", "recommendations": "recommendations"},
    "generic_plugin": dict.fromkeys(("intro", "usage_instructions"), "string"),
    "selected_plugin": dict.fromkeys(("intro", "search_tools", "skill_namespace", "apps", "mcp_servers",
        "closing", "omitted"), "string"),
    "recommendations": {"intro": "string"},
    "confirmation_policies": dict.fromkeys(("browser_use", "computer_use"), "string"),
    "tools": {"history": "history", "notes": "notes", "context_management": "context_management",
        "incremental_tools": "incremental_tools", "functions_namespace_functions_description_prefixes": "string_map",
        "indirect_description_prefixes": "indirect_description_prefixes", "send_user_message_async": "tool_message",
        "send_message_to_user_async": "tool_message",
        "multi_agent": "multi_agent_tools", "code_mode": "code_mode", "mcp_resources": "mcp_resources"},
    "tool_message": dict.fromkeys(("description", "parameters"), "string"),
    "history": {"namespace_description": "string", **dict.fromkeys(("list_windows", "list_items", "read_item",
        "search_contents"), "tool_message")},
    "notes": {"namespace_description": "string", **dict.fromkeys(("list_files_by_prefix", "read_file",
        "search_contents", "append_to_file", "write_file"), "tool_message")},
    "context_management": dict.fromkeys(("new_context", "get_context_remaining"), "tool_message"),
    "incremental_tools": dict.fromkeys(("tool_update_hint", "removed_tools_header", "removed_namespaces_header",
        "namespace_instructions_prefix", "namespace_instructions_cleared", "exec_tools_update_hint",
        "exec_tools_removed_definitions_header"), "string"),
    "indirect_description_prefixes": dict.fromkeys(("namespaces", "mcp_servers"), "string_map"),
    "multi_agent_tools": dict.fromkeys(("spawn_agent", "send_message", "followup_task", "wait_agent",
        "interrupt_agent", "list_agents", "create_channel", "get_channels", "list_threads", "search_posts",
        "read_thread", "read_post", "subscribe", "unsubscribe", "post"), "tool_message"),
    "code_mode": {"exec": "tool_message", "wait": "tool_message", "deferred_nested_tools_guidance": "string",
        "mcp_typescript_preamble": "string"},
    "mcp_resources": dict.fromkeys(("list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"), "tool_message"),
    "approvals": {**dict.fromkeys(("on_request", "on_request_auto_review", "never", "unless_trusted",
        "request_permissions", "auto_review_suffix"), "string"), "granular": "granular"},
    "granular": dict.fromkeys(("intro", "prompted_categories", "rejected_categories"), "string"),
    "collaboration_modes": dict.fromkeys(("default", "plan"), "string"),
    "auto_review": dict.fromkeys(("policy", "policy_template", "node_repl_policy", "rejection_instructions",
        "timeout_instructions"), "string"),
    "permissions": dict.fromkeys(("danger_full_access", "workspace_write", "read_only", "approved_prefixes",
        "approved_command_prefix_saved", "writable_root", "writable_roots", "omitted_paths", "denied_reads"), "string"),
    "multi_agent": {"role": "multi_agent_role", "mode": "multi_agent_mode"},
    "multi_agent_role": dict.fromkeys(("root", "subagent"), "string"),
    "multi_agent_mode": dict.fromkeys(("explicit", "proactive", "hint_text"), "string"),
    "token_budget": {"enabled": "bool", "use_history_notes_extension": "bool",
        "reminder_threshold_tokens": "i64", "reminder_message_template": "string", "guidance_message": "string",
        "auto_compact_fallback_prompt": "string", "auto_compact_fallback_buffer_tokens": "i64"},
    "persistent_turn_budget": {"instructions": "string", "deadline_template": "string",
        "budget_seconds": "u32", "refresh_interval_seconds": "u32"},
    "guardian_v2": {"async_classifier_mode": "classifier_mode", "classifier_instructions": "string",
        "review_threshold_basis_points": "u16", "reasoning_effort": "reasoning_effort", "transcript": "transcript",
        "reuse_parent_compaction": "bool", **dict.fromkeys(("async_classifier_conversation_token_limit",
            "max_tool_call_lag", "max_action_tokens", "max_classifier_instruction_tokens", "max_parent_compaction_tokens"), "u64")},
    "transcript": {"sources": "strings", "include_images": "bool", **dict.fromkeys(("max_message_entry_tokens",
        "max_tool_entry_tokens", "max_message_transcript_tokens", "max_tool_transcript_tokens", "max_recent_non_user_entries"), "u64")},
}


def _decode_native_message(value: Any, kind: str) -> dict[str, Any]:
    invalid = ValueError("failed to decode models response")
    if not isinstance(value, Mapping):
        raise invalid
    value = dict(value)
    if kind == "approvals" and "request_permissions_tool" in value:
        if "request_permissions" in value:
            raise invalid
        value["request_permissions"] = value.pop("request_permissions_tool")
    fields = _NATIVE_MESSAGE_TYPES[kind]
    if kind == "token_budget":
        required = fields.keys() - {"enabled", "use_history_notes_extension"}
        if any(key not in value or value[key] is None for key in required):
            raise invalid
        value = {"enabled": False, "use_history_notes_extension": False, **value}
    if kind == "persistent_turn_budget":
        # Desktop 49173 PersistentTurnBudget has one optional refresh interval.
        if any(value.get(key) is None for key in fields.keys() - {"refresh_interval_seconds"}):
            raise invalid
    decoded = {}
    for key, item in value.items():
        field_type = fields.get(key)
        if field_type is None:
            continue
        if item is None:
            if kind == "token_budget":
                raise invalid
        elif field_type in _NATIVE_MESSAGE_TYPES:
            item = _decode_native_message(item, field_type)
        elif field_type == "string" and not isinstance(item, str):
            raise invalid
        elif field_type == "bool" and type(item) is not bool:
            raise invalid
        elif field_type == "i64" and not is_model_info_i64(item):
            raise invalid
        elif field_type in {"u16", "u32", "u64"} and (type(item) is not int or not 0 <= item < 2**int(field_type[1:])):
            raise invalid
        elif field_type == "strings" and (not isinstance(item, list) or any(not isinstance(v, str) for v in item)):
            raise invalid
        elif field_type == "string_map" and (not isinstance(item, Mapping)
                or any(not isinstance(k, str) or not isinstance(v, str) for k, v in item.items())):
            raise invalid
        elif field_type == "classifier_mode" and (not isinstance(item, str) or item not in {"snapshot", "conversation"}):
            raise invalid
        elif field_type == "reasoning_effort" and (not isinstance(item, str) or item not in _NATIVE_REASONING_EFFORTS):
            raise invalid
        decoded[key] = deepcopy(item)
    return decoded


def _native_retirement_timestamp(value: Any) -> str | None:
    # Native custom deserializer intentionally ignores malformed/non-string dates.
    if not isinstance(value, str) or "T" not in value.upper():
        return None
    try:
        timestamp = datetime.fromisoformat(value.replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        return None
    return timestamp.astimezone(timezone.utc).isoformat() if timestamp.tzinfo is not None else None


def parse_native_model_catalog(payload: Any, *, explicit: bool) -> list[dict[str, Any]]:
    """Decode ModelsResponse/ModelInfo rather than public API discovery aliases.

    Diagnostics deliberately contain no provider-controlled values (native
    models_endpoint.rs strips explicit catalog error bodies and headers).
    """
    invalid = ValueError("failed to decode models response")
    if not isinstance(payload, Mapping) or not isinstance(payload.get("models"), list):
        raise invalid
    models: list[dict[str, Any]] = []
    slugs: set[str] = set()
    for raw in payload["models"]:
        if not isinstance(raw, Mapping) or not _NATIVE_MODEL_REQUIRED_FIELDS.issubset(raw):
            raise invalid
        model = {**deepcopy(_NATIVE_MODEL_DEFAULTS), **copy_model_info_metadata(raw)}
        if any(not isinstance(model.get(key), str) for key in ("slug", "display_name")):
            raise invalid
        if explicit and (not model["slug"].strip() or model["slug"] in slugs):
            raise ValueError("model catalog must contain unique, non-empty model slugs")
        slugs.add(model["slug"])
        for key in ("context_window", "max_context_window", "auto_compact_token_limit", "effective_context_window_percent"):
            if key in raw and (raw[key] is not None or key == "effective_context_window_percent") and not is_model_info_i64(raw[key]):
                raise invalid
        if type(model["priority"]) is not int or not -(2**31) <= model["priority"] < 2**31:
            raise invalid
        for key in ("supported_in_api", "support_verbosity", *[key for key, value in _NATIVE_MODEL_DEFAULTS.items() if type(value) is bool]):
            if type(model[key]) is not bool:
                raise invalid
        for key, values in _NATIVE_MODEL_ENUMS.items():
            value = model.get(key)
            if (value is not None or key in {"visibility", "shell_type", "default_reasoning_summary", "web_search_tool_type"}) and (not isinstance(value, str) or value not in values):
                raise invalid
        if model["shell_type"] in {"default", "local", "shell_command"}:
            model["shell_type"] = "unified_exec"
        for key in ("additional_speed_tiers", "experimental_supported_tools", "input_modalities"):
            if not isinstance(model[key], list) or any(not isinstance(value, str) for value in model[key]):
                raise invalid
        if any(value not in {"text", "image", "audio"} for value in model["input_modalities"]):
            raise invalid
        levels = model["supported_reasoning_levels"]
        if not isinstance(levels, list) or any(not isinstance(value, Mapping)
                or not isinstance(value.get("effort"), str) or value["effort"] not in _NATIVE_REASONING_EFFORTS
                or not isinstance(value.get("description"), str) for value in levels):
            raise invalid
        truncation = model["truncation_policy"]
        if (not isinstance(truncation, Mapping) or truncation.get("mode") not in {"bytes", "tokens"}
                or not is_model_info_i64(truncation.get("limit"))):
            raise invalid
        for key in ("guardian", "model_messages", "available_access_programs", "availability_nux", "upgrade"):
            if model.get(key) is not None and not isinstance(model[key], Mapping):
                raise invalid
        if model.get("model_messages") is not None:
            model["model_messages"] = _decode_native_message(model["model_messages"], "model_messages")
        if "base_instructions" in raw and raw["base_instructions"] is not None and not isinstance(raw["base_instructions"], str):
            raise invalid
        if (model.get("model_messages") or {}).get("instructions_template") is None:
            if raw.get("base_instructions") is None:
                raise invalid
            model["model_messages"] = {**(model.get("model_messages") or {}), "instructions_template": raw["base_instructions"]}
        if model.get("guardian") is not None:
            policy = model["guardian"]
            decoded_policy = {}
            for key in ("computer_use", "shell", "file_changes", "mcp", "network", "permissions", "other_tools", "unscored_action"):
                if key in policy:
                    value = policy[key]
                    if value is None and key not in {"other_tools", "unscored_action"}:
                        decoded_policy[key] = None
                    elif not isinstance(value, str):
                        raise invalid
                    elif key == "unscored_action":
                        decoded_policy[key] = value if value in {"ignore", "age_score", "invalidate_score"} else "invalidate_score"
                    else:
                        decoded_policy[key] = value if value in {"disabled", "synchronous", "adaptive"} else "unknown"
            for key in ("initial_cua_call", "sandboxed_exec_commands"):
                if key in policy:
                    if policy[key] is not None and type(policy[key]) is not bool:
                        raise invalid
                    decoded_policy[key] = policy[key]
            model["guardian"] = {"other_tools": "disabled", "unscored_action": "invalidate_score", **decoded_policy}
        if model.get("availability_nux") is not None:
            if not isinstance(model["availability_nux"].get("message"), str):
                raise invalid
            model["availability_nux"] = {"message": model["availability_nux"]["message"]}
        if model.get("upgrade") is not None:
            upgrade = model["upgrade"]
            if any(not isinstance(upgrade.get(key), str) for key in ("model", "migration_markdown")):
                raise invalid
            model["upgrade"] = {key: upgrade[key] for key in ("model", "migration_markdown")}
            if "retirement_at" in upgrade:
                model["upgrade"]["retirement_at"] = _native_retirement_timestamp(upgrade["retirement_at"])
        if model.get("available_access_programs") is not None:
            programs = model["available_access_programs"].get("cyber")
            if not isinstance(programs, list) or any(not isinstance(value, str) for value in programs):
                raise invalid
            model["available_access_programs"] = {"cyber": [value for value in programs
                if value in {"standard", "daybreak_blue", "daybreak_red"}]}
        if not isinstance(model["service_tiers"], list) or any(not isinstance(value, Mapping)
                or any(not isinstance(value.get(key), str) for key in ("id", "name", "description"))
                for value in model["service_tiers"]):
            raise invalid
        for key in ("description", "comp_hash", "auto_review_model_override", "model_specialty", "default_service_tier"):
            if model.get(key) is not None and not isinstance(model[key], str):
                raise invalid
        for key, values in (("tool_mode", {"direct", "code_mode", "code_mode_only"}),
                            ("multi_agent_version", {"disabled", "v1", "v2"})):
            if key in model and model[key] is not None:
                if not isinstance(model[key], str):
                    raise invalid
                if model[key] not in values:
                    model[key] = None
        models.append(model)
    return models

# ── Normalization / resolution helpers ──


def _normalize_provider_value(value: str) -> str:
    normalized = str(value or "").strip().lower()
    if normalized in {"openai", "anthropic", "custom", "gcp", "ollama", "lmstudio"}:
        return normalized
    raise ValueError(
        f"Unknown LLM provider '{str(value or '').strip() or '<empty>'}'. "
        "Choose one of: openai, anthropic, custom, gcp, ollama, lmstudio."
    )


def _model_id_from_item(item: Any) -> str:
    if isinstance(item, str):
        return item.strip()
    if not isinstance(item, dict):
        return ""
    for key in ("id", "slug", "model", "name", "value"):
        value = item.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _model_created_from_item(item: Any) -> float | None:
    if not isinstance(item, dict):
        return None
    raw_created = item.get("created", item.get("created_at"))
    if isinstance(raw_created, (int, float)):
        return float(raw_created)
    return None


def _candidate_model_items(payload: Any) -> list[Any] | None:
    """Distinguish an explicitly empty catalog from a missing model list."""
    if isinstance(payload, list):
        return payload
    if not isinstance(payload, dict):
        return None
    for key in ("data", "models", "available_models"):
        value = payload.get(key)
        if isinstance(value, list):
            return value
    empty = None
    for key in ("result", "response"):
        nested = payload.get(key)
        if isinstance(nested, (dict, list)):
            items = _candidate_model_items(nested)
            if items:
                return items
            if items is not None:
                empty = items
    return empty


def _extract_model_ids(payload: Any) -> list[str]:
    raw_items = _candidate_model_items(payload) or []
    model_items: list[tuple[str, float | None, int]] = []
    for index, item in enumerate(raw_items):
        model_id = _model_id_from_item(item)
        created_at = _model_created_from_item(item)
        if model_id:
            model_items.append((model_id, created_at, index))

    if any(created_at is not None for _, created_at, _ in model_items):
        model_items.sort(
            key=lambda entry: (entry[1] is not None, entry[1] or 0.0, -entry[2]),
            reverse=True,
        )

    models: list[str] = []
    for model_id, _, _ in model_items:
        if model_id not in models:
            models.append(model_id)
    return models


class ModelDiscovery(list[str]):
    """List-compatible discovery result with provider-declared model metadata."""

    def __init__(
        self,
        models: list[str],
        model_metadata: dict[str, dict[str, Any]] | None = None,
    ) -> None:
        super().__init__(models)
        self.model_metadata = deepcopy(model_metadata or {})
        # Compatibility for older callers while the persisted source of truth
        # is the per-model metadata catalog.
        self.reasoning_efforts = {
            model_id: list(metadata.get("reasoning_effort_levels") or [])
            for model_id, metadata in self.model_metadata.items()
            if metadata.get("reasoning_effort_levels")
        }


def _reasoning_effort_from_item(item: Any) -> str:
    if isinstance(item, str):
        candidate = item.strip().lower()
    elif isinstance(item, dict):
        candidate = ""
        for key in (
            "reasoning_effort",
            # MiniCode app-server ReasoningEffortOption uses this exact field.
            "reasoningEffort",
            "effort",
            "id",
            "value",
            "name",
        ):
            value = item.get(key)
            if isinstance(value, str) and value.strip():
                candidate = value.strip().lower()
                break
    else:
        candidate = ""
    # MiniCode's catalog protocol deliberately preserves future/model-defined
    # effort strings. The value is still gated later against this exact
    # model's provider-declared list before MiniCode sends it on the wire.
    return candidate


def _model_reasoning_efforts(item: dict[str, Any]) -> list[str]:
    capabilities = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
    raw_levels = next((source[key] for source in (item, capabilities) for key in (
        "supported_reasoning_levels", "reasoning_effort_levels",
        "supported_reasoning_efforts", "supportedReasoningEfforts",
    ) if key in source), None)
    if not isinstance(raw_levels, list):
        return []
    levels = [
        effort
        for raw_level in raw_levels
        if (effort := _reasoning_effort_from_item(raw_level))
    ]
    return list(dict.fromkeys(levels))


def _positive_model_integer(item: dict[str, Any], keys: tuple[str, ...]) -> int:
    capabilities = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
    for source in (item, capabilities):
        for key in keys:
            parsed = normalize_model_limit(source.get(key))
            if parsed > 0:
                return parsed
    return 0


def _extract_model_discovery(payload: Any, *, require_catalog: bool = False) -> ModelDiscovery:
    items = _candidate_model_items(payload)
    models = _extract_model_ids(items)
    if require_catalog and not models and (items != [] or isinstance(payload, dict) and payload.get("error")):
        raise ValueError("Provider response did not contain a valid model list")
    model_metadata: dict[str, dict[str, Any]] = {}
    for item in items or []:
        if not isinstance(item, dict):
            continue
        model_id = _model_id_from_item(item)
        if not model_id:
            continue
        metadata: dict[str, Any] = {}
        context_window = _positive_model_integer(
            item,
            (
                "context_window",
                "contextWindow",
                "context_length",
                "contextLength",
                # MiniCode model capabilities use this exact field.
                "max_input_tokens",
            ),
        )
        if context_window:
            metadata["context_window"] = context_window
        max_context_window = _positive_model_integer(
            item,
            ("max_context_window", "maxContextWindow"),
        )
        if max_context_window:
            metadata["max_context_window"] = max_context_window
        max_output_tokens = _positive_model_integer(
            item,
            (
                "max_output_tokens",
                "maxOutputTokens",
                "max_tokens",
                "maxTokens",
            ),
        )
        if max_output_tokens:
            metadata["max_output_tokens"] = max_output_tokens
        levels = _model_reasoning_efforts(item)
        if levels:
            metadata["reasoning_effort_levels"] = levels
        for source in (
            item,
            item.get("capabilities")
            if isinstance(item.get("capabilities"), dict)
            else {},
        ):
            default_effort = str(
                source.get("default_reasoning_effort")
                or source.get("defaultReasoningEffort")
                or source.get("default_reasoning_level")
                or source.get("defaultReasoningLevel")
                or ""
            ).strip().lower()
            if default_effort:
                metadata["default_reasoning_effort"] = default_effort
                break
        for source in (
            item,
            item.get("capabilities")
            if isinstance(item.get("capabilities"), dict)
            else {},
        ):
            default_summary = str(
                source.get("default_reasoning_summary")
                or source.get("defaultReasoningSummary")
                or ""
            ).strip().lower()
            if default_summary:
                metadata["default_reasoning_summary"] = default_summary
                break
        for key in (
            "supports_custom_tools",
            "supports_hosted_web_search",
            "native_compaction",
            "supports_reasoning_effort_updates",
            "use_responses_lite",
        ):
            for source in (item, item.get("capabilities") or {}):
                if isinstance(source, dict) and isinstance(source.get(key), bool):
                    metadata[key] = source[key]
                    break
        effective_pct = _positive_model_integer(
            item, ("effective_context_window_percent", "effectiveContextWindowPercent")
        )
        if effective_pct:
            metadata["effective_context_window_percent"] = effective_pct
        auto_compact_limit = _positive_model_integer(
            item, ("auto_compact_token_limit", "autoCompactTokenLimit")
        )
        if auto_compact_limit:
            metadata["auto_compact_token_limit"] = auto_compact_limit
        for source in (item, item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}):
            modalities = source.get("input_modalities") or source.get("inputModalities")
            if isinstance(modalities, list):
                clean_modalities = [str(m).strip() for m in modalities if isinstance(m, str) and str(m).strip()]
                if clean_modalities:
                    metadata["input_modalities"] = list(dict.fromkeys(clean_modalities))
                    break
        # ModelInfo is the provider-owned descriptor. Compatibility aliases
        # must not drop native false/null/empty values or nested instructions.
        capabilities = item.get("capabilities") if isinstance(item.get("capabilities"), dict) else {}
        native = copy_model_info_metadata(capabilities)
        native.update(copy_model_info_metadata(item))
        metadata.update(native)
        if "default_reasoning_level" in native:
            metadata["default_reasoning_effort"] = str(native["default_reasoning_level"] or "").strip().lower()
        if metadata:
            metadata["source"] = "provider"
            model_metadata[model_id] = metadata
    return ModelDiscovery(models, model_metadata)


def _build_openai_models_url(base_url: str) -> str:
    root = base_url.strip()
    if not root:
        return ""

    parsed = urlsplit(root)
    if not parsed.scheme or not parsed.netloc:
        return f"{root.rstrip('/')}/models"

    path = parsed.path.rstrip("/")
    for suffix in ("/chat/completions", "/responses", "/completions"):
        if path.endswith(suffix):
            path = path[: -len(suffix)].rstrip("/")
            break
    if path.endswith("/models"):
        next_path = path
    elif not path:
        next_path = "/v1/models"
    else:
        next_path = f"{path}/models"

    return urlunsplit((parsed.scheme, parsed.netloc, next_path, parsed.query, ""))


def _build_anthropic_models_url(base_url: str) -> str:
    root = base_url.strip()
    if not root:
        return "https://api.anthropic.com/v1/models"

    parsed = urlsplit(root)
    if not parsed.scheme or not parsed.netloc:
        endpoint = root.rstrip("/")
        if not endpoint.endswith("/v1"):
            endpoint = f"{endpoint}/v1"
        return f"{endpoint}/models"

    path = parsed.path.rstrip("/")
    if path.endswith("/models"):
        next_path = path
    elif path.endswith("/v1"):
        next_path = f"{path}/models"
    else:
        next_path = f"{path}/v1/models" if path else "/v1/models"

    return urlunsplit((parsed.scheme, parsed.netloc, next_path, parsed.query, ""))




def _merge_models(models: list[str], current_model: str) -> list[str]:
    merged: list[str] = []
    current = current_model.strip()
    for model in models:
        if model and model not in merged:
            merged.append(model)
    if current and current not in merged:
        merged.append(current)
    return merged


def _select_refreshed_model(provider_id: str, models: list[str], current_model: str) -> str:
    del provider_id
    current = str(current_model or "").strip()
    # A configured model is an explicit selection. Keep it visible when live
    # discovery no longer advertises it so the subsequent adapter boundary can
    # report the mismatch instead of silently switching to another model.
    if current:
        return current
    return next((str(item).strip() for item in models if str(item).strip()), "")


def _manual_models_from_payload(payload: Any) -> list[str]:
    available = getattr(payload, "available_models", [])
    return [model.strip() for model in available if isinstance(model, str) and model.strip()]


# ── HTTP model fetching ──


def _set_header_case_insensitive(headers: dict[str, str], name: str, value: str) -> None:
    target_lower = name.lower()
    for existing in [k for k in headers if k.lower() == target_lower]:
        headers.pop(existing, None)
    headers[name] = value


def _setdefault_header_case_insensitive(headers: dict[str, str], name: str, value: str) -> None:
    target_lower = name.lower()
    if any(k.lower() == target_lower for k in headers):
        return
    headers[name] = value


def _provider_request_headers(
    *,
    api_key: str,
    headers: Mapping[str, str],
    auth_header: bool,
    wire_api: str,
    include_content_type: bool = False,
) -> dict[str, str]:
    request_headers = {
        str(name): str(value)
        for name, value in headers.items()
        if str(name).strip()
    }
    key = api_key.strip()
    if auth_header and not key:
        raise ValueError("auth_header=true requires an API key")
    if key:
        if auth_header or wire_api != "anthropic":
            _set_header_case_insensitive(request_headers, "Authorization", f"Bearer {key}")
        else:
            _set_header_case_insensitive(request_headers, "x-api-key", key)
    if wire_api == "anthropic":
        _setdefault_header_case_insensitive(request_headers, "anthropic-version", "2023-06-01")
    if include_content_type:
        _setdefault_header_case_insensitive(request_headers, "Content-Type", "application/json")
    return request_headers


async def _fetch_bounded_models_json(
    client: Any,
    models_url: str,
    *,
    headers: dict[str, str],
    max_bytes: int = MAX_MODELS_RESPONSE_BYTES,
) -> Any:
    stream_fn = getattr(client, "stream", None)
    if callable(stream_fn):
        async with stream_fn("GET", models_url, headers=headers) as response:
            response.raise_for_status()
            raw_len = getattr(response, "headers", {}).get("content-length")
            if raw_len is not None:
                try:
                    if int(raw_len) > max_bytes:
                        raise ValueError(
                            f"Models endpoint response exceeded maximum allowed size ({max_bytes} bytes)"
                        )
                except ValueError as exc:
                    if "maximum allowed size" in str(exc):
                        raise
            chunks = bytearray()
            async for chunk in response.aiter_bytes():
                chunks.extend(chunk)
                if len(chunks) > max_bytes:
                    raise ValueError(
                        f"Models endpoint response exceeded maximum allowed size ({max_bytes} bytes)"
                    )
            return json.loads(chunks.decode("utf-8", errors="replace"))

    response = await client.get(models_url, headers=headers)
    response.raise_for_status()
    raw_content = getattr(response, "content", None)
    if isinstance(raw_content, (bytes, bytearray)) and len(raw_content) > max_bytes:
        raise ValueError(
            f"Models endpoint response exceeded maximum allowed size ({max_bytes} bytes)"
        )
    return response.json()


async def _fetch_openai_compatible_models(
    base_url: str,
    api_key: str,
    *,
    headers: Mapping[str, str],
    auth_header: bool,
    proxy_mode: str = "inherit",
) -> list[str]:
    if not base_url.strip():
        raise ValueError("Provider base URL is required for model discovery")
    models_url = _build_openai_models_url(base_url)
    if not models_url:
        raise ValueError("Provider models endpoint could not be resolved")
    async with application_http_client(models_url, proxy_mode=proxy_mode,
        timeout=10.0, follow_redirects=False) as client:
        payload = await _fetch_bounded_models_json(
            client,
            models_url,
            headers=_provider_request_headers(
                api_key=api_key,
                headers=headers,
                auth_header=auth_header,
                wire_api="openai",
            ),
        )
        return _extract_model_discovery(payload)


async def _fetch_anthropic_models(
    base_url: str,
    api_key: str,
    *,
    headers: Mapping[str, str],
    auth_header: bool,
    proxy_mode: str = "inherit",
) -> list[str]:
    models_url = _build_anthropic_models_url(base_url)
    async with application_http_client(models_url, proxy_mode=proxy_mode,
        timeout=10.0, follow_redirects=False) as client:
        payload = await _fetch_bounded_models_json(
            client,
            models_url,
            headers=_provider_request_headers(
                api_key=api_key,
                headers=headers,
                auth_header=auth_header,
                wire_api="anthropic",
            ),
        )
        return _extract_model_discovery(payload)


# ── Error / status helpers ──


def _status_hint_for_provider(provider_id: str, status_code: int | None, has_api_key: bool) -> str:
    if not has_api_key:
        return (
            "No API key was sent. Keyless endpoints are supported; if this endpoint "
            "requires authentication, configure its key or custom headers."
        )
    if status_code in {401, 403}:
        return "Authentication failed. Check that API key, base URL, and provider match."
    if status_code == 404:
        return "The selected model or API endpoint was not found. Check Base URL, API format, and model."
    if status_code == 429:
        return "The provider is rate limited. Retry later or switch model/key."
    if status_code and status_code >= 500:
        return "The upstream provider is temporarily unavailable. Retry later or switch provider."
    return ""


def _is_network_error(exc: Exception) -> bool:
    return isinstance(
        exc,
        (
            httpx.RequestError,
            TimeoutError,
            ConnectionError,
        ),
    )


def _http_error_message(exc: Exception) -> str:
    response = getattr(exc, "response", None)
    if response is not None and _http_error_status(exc) is not None:
        try:
            text = redact_secrets(str(getattr(response, "text", "") or "").strip())
        except httpx.ResponseNotRead:
            # Streaming discovery checks status before consuming the bounded
            # model list. Use the status below without reading an error body.
            text = ""
        if text:
            return text[:500]
        reason_phrase = str(getattr(response, "reason_phrase", "") or "").strip()
        status_code = _http_error_status(exc)
        return f"HTTP {status_code}{f' {reason_phrase}' if reason_phrase else ''}"
    return redact_secrets(str(exc))[:500]
