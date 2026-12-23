"""Source model support and child request settings, independent of transport."""
from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from backend.llm.provider_contracts import ModelDefinition, ReasoningPolicy


_SOURCE_MODELS = json.loads(Path(__file__).with_name("source-model-request-capabilities.json").read_text(encoding="utf-8"))["models"]


_VALID_WEB_SEARCH_CONTEXT_SIZES = frozenset({"low", "medium", "high"})


@dataclass(frozen=True)
class WebSearchLocation:
    country: str | None = None
    region: str | None = None
    city: str | None = None
    timezone: str | None = None

    def to_user_location(self) -> dict[str, Any]:
        payload: dict[str, Any] = {"type": "approximate"}
        if self.country:
            payload["country"] = self.country
        if self.region:
            payload["region"] = self.region
        if self.city:
            payload["city"] = self.city
        if self.timezone:
            payload["timezone"] = self.timezone
        return payload


@dataclass(frozen=True)
class WebSearchConfig:
    allowed_domains: tuple[str, ...] = ()
    user_location: WebSearchLocation | None = None
    search_context_size: str | None = None
    search_content_types: tuple[str, ...] = ()


def resolve_web_search_config(config: Any) -> WebSearchConfig | None:
    """Resolve Codex ``[tools.web_search]`` configuration from effective config layers."""
    if config is None:
        return None
    stack = getattr(config, "config_layer_stack", None)
    effective = stack.effective_config() if stack is not None else {}
    if not isinstance(effective, dict):
        return None
    tools_cfg = effective.get("tools")
    raw = tools_cfg.get("web_search") if isinstance(tools_cfg, dict) else None
    if not isinstance(raw, dict):
        return None

    context_size_raw = raw.get("context_size")
    if context_size_raw is None:
        context_size_raw = raw.get("search_context_size")
    context_size = (
        str(context_size_raw).strip().lower()
        if isinstance(context_size_raw, str)
        and str(context_size_raw).strip().lower() in _VALID_WEB_SEARCH_CONTEXT_SIZES
        else None
    )

    raw_domains = raw.get("allowed_domains")
    if raw_domains is None and isinstance(raw.get("filters"), dict):
        raw_domains = raw["filters"].get("allowed_domains")
    allowed_domains = tuple(
        str(item).strip()
        for item in (raw_domains if isinstance(raw_domains, list) else ())
        if isinstance(item, str) and item.strip()
    )

    raw_loc = raw.get("location")
    if raw_loc is None:
        raw_loc = raw.get("user_location")
    location: WebSearchLocation | None = None
    if isinstance(raw_loc, dict):
        country = str(raw_loc.get("country") or "").strip() or None
        region = str(raw_loc.get("region") or "").strip() or None
        city = str(raw_loc.get("city") or "").strip() or None
        timezone = str(raw_loc.get("timezone") or "").strip() or None
        if any((country, region, city, timezone)):
            location = WebSearchLocation(
                country=country,
                region=region,
                city=city,
                timezone=timezone,
            )

    raw_content_types = raw.get("search_content_types")
    content_types = tuple(
        str(item).strip().lower()
        for item in (raw_content_types if isinstance(raw_content_types, list) else ())
        if isinstance(item, str) and item.strip().lower() in {"text", "image"}
    )

    if not allowed_domains and location is None and context_size is None and not content_types:
        return None
    return WebSearchConfig(
        allowed_domains=allowed_domains,
        user_location=location,
        search_context_size=context_size,
        search_content_types=content_types,
    )


def resolve_web_search_mode(config: Any, *, permission_mode: str = "") -> str:
    """Source config resolution; cached access never means a live API search."""
    effective = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    preferred = effective.get("web_search")
    if preferred is None:
        preferred = ("cached" if config.feature_flags.enabled("web_search_cached", False)
            else "live" if config.feature_flags.enabled("web_search_request", False) else "cached")
    allowed = config.config_layer_stack.requirements.value_for("allowed_web_search_modes") if config.config_layer_stack is not None else None
    candidates = (["live", "cached", "disabled"] if permission_mode == "bypass" and preferred not in {"disabled", "indexed"}
        else [preferred, "cached", "live", "disabled"])
    return next((mode for mode in candidates if allowed is None or mode == "disabled" or mode in allowed), "disabled")


@dataclass(frozen=True)
class ModelRequestPolicy:
    model: str = ""
    reasoning_summary: str | None = None
    verbosity: str | None = None
    service_tier: str | None = None
    service_tiers: tuple[str, ...] = ()
    supports_reasoning_summary_parameter: bool = True
    use_responses_lite: bool = False
    final_output_json_schema: dict[str, Any] | None = None
    final_output_json_schema_strict: bool = True
    prompt_cache_key_override: str | None = None
    # None keeps the provider's own effort resolver. A native ModelInfo can
    # deliberately leave effort unset (empty string), including for a known slug.
    responses_reasoning_effort: str | None = None

    def request_signature(self) -> tuple[Any, ...]:
        return (self.reasoning_summary, self.verbosity, self.service_tier_for_request(self.service_tier),
            self.final_output_json_schema, self.final_output_json_schema_strict, self.prompt_cache_key_override,
            self.use_responses_lite, self.responses_reasoning_effort)

    def service_tier_for_request(self, tier: str | None) -> str | None:
        return tier if tier != "default" and (tier == "flex" or tier in self.service_tiers) else None


def native_reasoning_policy(definition: ModelDefinition, selected: str) -> ReasoningPolicy:
    """Codex 37103d7f client.rs::build_reasoning and ModelInfo::resolve_reasoning_effort."""
    levels = definition.reasoning_effort_levels

    def wire(effort: str) -> str:
        if effort == "persistent":
            return "disabled"
        if effort != "ultra":
            return effort
        multi_agent = definition.extra.get("multi_agent_reasoning_effort")
        if multi_agent != "ultra" and multi_agent in levels:
            return multi_agent
        if "max" in levels:
            return "max"
        return next((level for level in reversed(levels) if level != "ultra"), "medium")

    level = selected or definition.default_reasoning_effort
    return ReasoningPolicy(level=level, wire_level=wire(level), levels=levels,
        wire_levels=tuple(dict.fromkeys(wire(value) for value in levels)))


def source_model_request_capabilities(model: str, definition: Any = None) -> dict[str, Any]:
    """Use exact catalog records; configured metadata overrides their fields."""
    capabilities = {"support_verbosity": False, "supports_reasoning_summary_parameter": True, "service_tiers": [], "use_responses_lite": False,
        **_SOURCE_MODELS.get(model, {})}
    if definition is not None:
        capabilities.update({key: value for key, value in definition.extra.items() if key in {
            "support_verbosity", "default_verbosity", "supports_reasoning_summary_parameter", "service_tiers", "multi_agent_version", "experimental_supported_tools",
            "description", "show_in_picker", "visibility", "shell_type", "apply_patch_tool_type", "use_responses_lite"}})
    return capabilities


def configured_service_tier(value: Any, catalog: list[dict[str, Any]]) -> str | None:
    """Resolve the saved default against the selected model, preserving custom IDs.

    step_settings.rs maps the legacy fast alias to priority. Provider catalogs
    that explicitly declare a fast ID still own that exact ID.
    """
    tier = str(value or "").strip()
    if not tier or tier == "default":
        return None
    if tier == "fast" and not any(item.get("id") == "fast" for item in catalog):
        return "priority"
    return tier


def enabled_service_tier(config: Any, tier: str | None) -> str | None:
    """Codex features/src/lib.rs::service_tier_enabled, independent of ModelInfo."""
    if tier is None or tier == "flex":
        return tier
    return tier if config.feature_flags.enabled("ultrafast_mode" if tier == "ultrafast" else "fast_mode", True) else None


def resolve_model_request_policy(config: Any, *, model: str, definition: Any = None, root_service_tier: str | None = None) -> ModelRequestPolicy:
    effective = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    capability = source_model_request_capabilities(model, definition)
    # child_config::apply_spawn_agent_service_tier replaces the role tier with
    # the root user's selected tier, including clearing it when the root is None.
    tier = enabled_service_tier(config, root_service_tier)
    return ModelRequestPolicy(model=model, reasoning_summary=effective.get("model_reasoning_summary") if capability["supports_reasoning_summary_parameter"] else "none",
        verbosity=effective.get("model_verbosity", capability.get("default_verbosity")) if capability["support_verbosity"] else None,
        service_tier=tier, service_tiers=tuple(entry["id"] for entry in capability["service_tiers"]),
        supports_reasoning_summary_parameter=capability["supports_reasoning_summary_parameter"],
        use_responses_lite=capability["use_responses_lite"] is True,
        final_output_json_schema=config.model_request_policy.final_output_json_schema if config.model_request_policy is not None else None,
        final_output_json_schema_strict=config.model_request_policy.final_output_json_schema_strict if config.model_request_policy is not None else True,
        prompt_cache_key_override=config.model_request_policy.prompt_cache_key_override if config.model_request_policy is not None else None)
