"""Exact production model records shared by configuration and adapters."""

from __future__ import annotations

from collections.abc import Mapping
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field, replace
import json
from pathlib import Path
import threading
from typing import Any


# models-manager/src/model_info.rs::model_info_from_slug
MODEL_CONTEXT_WINDOW_DEFAULT = 272_000


@dataclass(frozen=True)
class ResponsesModelCatalogEntry:
    context_window: int
    max_context_window: int
    reasoning_effort_levels: tuple[str, ...]
    default_reasoning_effort: str
    default_reasoning_summary: str
    multi_agent_reasoning_effort: str = ""
    persistent_instructions: str | None = field(default=None, repr=False)
    experimental_supported_tools: tuple[str, ...] | None = None
    native_model_info: Mapping[str, Any] | None = field(default=None, repr=False, hash=False)
    provider_ids: tuple[str, ...] = ()

    def belongs_to(self, provider_id: str) -> bool:
        return not self.provider_ids or provider_id in self.provider_ids

    @property
    def reasoning_effort_wire_map(self) -> dict[str, str]:
        if "ultra" not in self.reasoning_effort_levels:
            return {}
        # ModelInfo::resolve_reasoning_effort treats Ultra as collaboration
        # mode, then selects its model-owned ordinary inference effort.
        wire = self.multi_agent_reasoning_effort or next(
            (level for level in ("max", *reversed(self.reasoning_effort_levels)) if level != "ultra" and level in self.reasoning_effort_levels)
        )
        return {"ultra": wire}


_RESPONSES_MODEL_CATALOG: dict[str, ResponsesModelCatalogEntry] = {
    # Codex models-manager/models.json at 970111f6.
    "gpt-6.1-sol": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max", "ultra"),
        default_reasoning_effort="low",
        default_reasoning_summary="none",
        multi_agent_reasoning_effort="xhigh",
    ),
    "gpt-6.1-terra": ResponsesModelCatalogEntry(
        context_window=500_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max", "ultra"),
        default_reasoning_effort="low",
        default_reasoning_summary="none",
        multi_agent_reasoning_effort="xhigh",
    ),
    "gpt-6-sol": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max", "ultra"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "gpt-6-luna": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "gpt-6-astra": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max", "ultra"),
        default_reasoning_effort="low",
        default_reasoning_summary="none",
        multi_agent_reasoning_effort="xhigh",
    ),
    "gpt-5.6-sol": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max", "ultra"),
        default_reasoning_effort="low",
        default_reasoning_summary="none",
    ),
    "gpt-5.6-terra": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max", "ultra"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "gpt-5.6-luna": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "gpt-daybreak-blue-latest": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max", "ultra"),
        default_reasoning_effort="low",
        default_reasoning_summary="none",
    ),
    "gpt-daybreak-red-latest": ResponsesModelCatalogEntry(
        context_window=372_000,
        max_context_window=372_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max", "ultra"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "codex-auto-review": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=872_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh", "max"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "gpt-5.5": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=272_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "gpt-5.4": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=1_000_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "gpt-5.4-mini": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=272_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh"),
        default_reasoning_effort="medium",
        default_reasoning_summary="none",
    ),
    "gpt-5.2": ResponsesModelCatalogEntry(
        context_window=272_000,
        max_context_window=272_000,
        reasoning_effort_levels=("low", "medium", "high", "xhigh"),
        default_reasoning_effort="medium",
        default_reasoning_summary="auto",
    ),
}


def terminal_model_id(model: str) -> str:
    return str(model or "").strip().lower().rsplit("/", 1)[-1]


_CATALOG_LOCK = threading.RLock()
_CUSTOM_MODEL_CATALOG: dict[str, ResponsesModelCatalogEntry] = {}
_CUSTOM_MODEL_CATALOG_SOURCE: str = ""
_SCOPED_CATALOG_UNSET = object()
_SCOPED_CUSTOM_MODEL_CATALOG: ContextVar[Any] = ContextVar(
    "minicode_scoped_custom_model_catalog",
    default=_SCOPED_CATALOG_UNSET,
)


def _parse_custom_catalog_entry(slug: str, raw: Any) -> ResponsesModelCatalogEntry:
    from backend.services.llm_provider_helpers import _NATIVE_MODEL_REQUIRED_FIELDS, parse_native_model_catalog

    if not isinstance(raw, Mapping):
        raise ValueError(f"Custom model catalog entry for '{slug}' must be an object")
    # core/config/mod.rs::load_catalog_json decodes a complete ModelsResponse.
    # Keep its ModelInfo for the thread adapter. Legacy compact entries can
    # still supply a template without claiming to be native descriptors.
    if _NATIVE_MODEL_REQUIRED_FIELDS.issubset(raw):
        native = parse_native_model_catalog({"models": [raw]}, explicit=True)[0]
        context_window = native.get("context_window") or MODEL_CONTEXT_WINDOW_DEFAULT
        return ResponsesModelCatalogEntry(
            context_window=context_window,
            max_context_window=native.get("max_context_window") or context_window,
            reasoning_effort_levels=tuple(item["effort"] for item in native["supported_reasoning_levels"]),
            default_reasoning_effort=native.get("default_reasoning_level") or "",
            default_reasoning_summary=native["default_reasoning_summary"],
            multi_agent_reasoning_effort=native.get("multi_agent_reasoning_effort") or "",
            native_model_info=native,
        )
    messages = raw.get("model_messages")
    if messages is not None and not isinstance(messages, Mapping):
        raise ValueError(f"Custom model '{slug}' model_messages must be an object")
    persistent = (messages or {}).get("persistent_instructions")
    if persistent is not None and not isinstance(persistent, str):
        raise ValueError(f"Custom model '{slug}' persistent_instructions must be a string")
    tools = raw.get("experimental_supported_tools")
    if tools is not None and (not isinstance(tools, list) or any(not isinstance(tool, str) for tool in tools)):
        raise ValueError(f"Custom model '{slug}' experimental_supported_tools must be a list of strings")
    raw_ctx = raw.get("context_window", MODEL_CONTEXT_WINDOW_DEFAULT)
    if isinstance(raw_ctx, bool) or not isinstance(raw_ctx, int) or raw_ctx < 1:
        raise ValueError(f"Custom model '{slug}' context_window must be a positive integer")
    raw_max = raw.get("max_context_window", raw_ctx)
    if isinstance(raw_max, bool) or not isinstance(raw_max, int) or raw_max < raw_ctx:
        raise ValueError(f"Custom model '{slug}' max_context_window must be >= context_window")
    raw_levels = (
        raw.get("reasoning_effort_levels")
        if raw.get("reasoning_effort_levels") is not None
        else raw.get("supported_reasoning_levels")
    )
    levels: list[str] = []
    if raw_levels is not None:
        if not isinstance(raw_levels, list):
            raise ValueError(f"Custom model '{slug}' reasoning_effort_levels must be a list")
        for item in raw_levels:
            lvl = (
                str(item.get("effort") or item.get("level") or "").strip().lower()
                if isinstance(item, Mapping)
                else str(item or "").strip().lower()
            )
            if lvl and lvl not in levels:
                levels.append(lvl)
    if not levels:
        levels = ["low", "medium", "high", "xhigh"]
    default_effort = str(
        raw.get("default_reasoning_effort") or raw.get("default_reasoning_level") or levels[0]
    ).strip().lower()
    if default_effort not in levels:
        levels.append(default_effort)
    default_summary = str(raw.get("default_reasoning_summary") or "none").strip().lower() or "none"
    multi_agent_effort = str(raw.get("multi_agent_reasoning_effort") or "").strip().lower()
    return ResponsesModelCatalogEntry(
        context_window=raw_ctx,
        max_context_window=raw_max,
        reasoning_effort_levels=tuple(levels),
        default_reasoning_effort=default_effort,
        default_reasoning_summary=default_summary,
        multi_agent_reasoning_effort=multi_agent_effort,
        persistent_instructions=persistent,
        experimental_supported_tools=tuple(tools) if tools is not None else None,
    )


def parse_custom_model_catalog_payload(payload: Any) -> dict[str, ResponsesModelCatalogEntry]:
    """Validate and convert `model_catalog_json` payload into catalog entries."""
    if not isinstance(payload, Mapping):
        raise ValueError("model_catalog_json root must be a JSON object")
    parsed: dict[str, ResponsesModelCatalogEntry] = {}
    if "models" in payload:
        models_raw = payload.get("models")
        if not isinstance(models_raw, list):
            raise ValueError("model_catalog_json 'models' field must be an array")
        for item in models_raw:
            if not isinstance(item, Mapping):
                raise ValueError("Each entry in model_catalog_json 'models' must be an object")
            slug = str(item.get("slug") or item.get("id") or item.get("model") or "").strip().lower()
            if not slug:
                raise ValueError("Each entry in model_catalog_json 'models' requires a non-empty slug")
            parsed[slug] = _parse_custom_catalog_entry(slug, item)
        return parsed
    for raw_slug, raw_entry in payload.items():
        slug = str(raw_slug or "").strip().lower()
        if not slug:
            raise ValueError("Custom model catalog keys must be non-empty model slugs")
        parsed[slug] = _parse_custom_catalog_entry(slug, raw_entry)
    return parsed


def load_custom_model_catalog_json(path: Path | str) -> dict[str, ResponsesModelCatalogEntry]:
    """Read and parse a custom JSON model catalog from disk."""
    target = Path(path).expanduser()
    try:
        raw_text = target.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        raise ValueError(f"Failed to read model_catalog_json '{target}': {exc}") from exc
    try:
        payload = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise ValueError(f"Invalid JSON in model_catalog_json '{target}': {exc}") from exc
    return parse_custom_model_catalog_payload(payload)


def resolve_custom_model_catalog_from_settings(
    settings_data: Mapping[str, Any] | None,
    *,
    base_dir: Path | None = None,
) -> tuple[Path | None, dict[str, ResponsesModelCatalogEntry]]:
    """Resolve `model_catalog_json` for one config/runtime scope without global side effects."""
    if not isinstance(settings_data, Mapping):
        return None, {}
    raw = settings_data.get("model_catalog_json")
    if raw is None:
        return None, {}
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("model_catalog_json must be a non-empty file path string")
    candidate = Path(raw.strip()).expanduser()
    if not candidate.is_absolute():
        anchor = base_dir.expanduser().resolve() if isinstance(base_dir, Path) else Path.cwd().resolve()
        candidate = (anchor / candidate).resolve()
    from backend.config_helpers import _configured_provider_raw, get_active_provider_id

    entries = load_custom_model_catalog_json(candidate)
    # A legacy built-in can also be presented through its generated profile id.
    settings = dict(settings_data)
    selected = get_active_provider_id(settings)
    configured = _configured_provider_raw(settings).lower()
    owners = (selected, configured) if configured in {"openai", "custom"} and configured != selected else (selected,)
    return candidate, {slug: replace(entry, provider_ids=owners) for slug, entry in entries.items()}


def is_custom_model_catalog_scoped() -> bool:
    """True when the current task/thread has an explicit config-scoped catalog active."""
    return _SCOPED_CUSTOM_MODEL_CATALOG.get() is not _SCOPED_CATALOG_UNSET


@contextmanager
def scoped_custom_model_catalog(
    entries: Mapping[str, ResponsesModelCatalogEntry] | None,
    *,
    provider_id: str | None = None,
):
    """Scope every lookup, including context prefixes and effort aliases, to one catalog owner."""
    normalized = {
        str(slug or "").strip().lower(): entry
        for slug, entry in (entries or {}).items()
        if str(slug or "").strip() and (provider_id is None or entry.belongs_to(provider_id))
    }
    token = _SCOPED_CUSTOM_MODEL_CATALOG.set(normalized)
    try:
        yield normalized
    finally:
        _SCOPED_CUSTOM_MODEL_CATALOG.reset(token)


def register_custom_model_catalog(
    entries: Mapping[str, ResponsesModelCatalogEntry],
    *,
    source_path: str = "",
) -> None:
    """Install validated custom model catalog entries for runtime lookup."""
    with _CATALOG_LOCK:
        global _CUSTOM_MODEL_CATALOG_SOURCE
        _CUSTOM_MODEL_CATALOG.clear()
        for slug, entry in entries.items():
            clean = str(slug or "").strip().lower()
            if clean:
                _CUSTOM_MODEL_CATALOG[clean] = entry
        _CUSTOM_MODEL_CATALOG_SOURCE = str(source_path or "")


def clear_custom_model_catalog() -> None:
    """Clear registered custom model catalog entries (used in tests/reloads)."""
    with _CATALOG_LOCK:
        global _CUSTOM_MODEL_CATALOG_SOURCE
        _CUSTOM_MODEL_CATALOG.clear()
        _CUSTOM_MODEL_CATALOG_SOURCE = ""


def custom_model_catalog_snapshot() -> dict[str, ResponsesModelCatalogEntry]:
    scoped = _SCOPED_CUSTOM_MODEL_CATALOG.get()
    if scoped is not _SCOPED_CATALOG_UNSET:
        return dict(scoped)
    with _CATALOG_LOCK:
        return dict(_CUSTOM_MODEL_CATALOG)


def _merged_model_catalog(
    custom_catalog: Mapping[str, ResponsesModelCatalogEntry] | None = None,
) -> dict[str, ResponsesModelCatalogEntry]:
    if custom_catalog is not None:
        if not custom_catalog:
            return _RESPONSES_MODEL_CATALOG
        merged = dict(_RESPONSES_MODEL_CATALOG)
        for slug, entry in custom_catalog.items():
            clean = str(slug or "").strip().lower()
            if clean:
                merged[clean] = entry
        return merged
    scoped = _SCOPED_CUSTOM_MODEL_CATALOG.get()
    if scoped is not _SCOPED_CATALOG_UNSET:
        if not scoped:
            return _RESPONSES_MODEL_CATALOG
        merged = dict(_RESPONSES_MODEL_CATALOG)
        merged.update(scoped)
        return merged
    with _CATALOG_LOCK:
        if not _CUSTOM_MODEL_CATALOG:
            return _RESPONSES_MODEL_CATALOG
        merged = dict(_RESPONSES_MODEL_CATALOG)
        merged.update(_CUSTOM_MODEL_CATALOG)
        return merged


def responses_model_catalog_exact(
    model: str,
    *,
    custom_catalog: Mapping[str, ResponsesModelCatalogEntry] | None = None,
) -> bool:
    """True only for a catalog id or its alias, never for a prefix lookalike."""
    from backend.llm.bedrock import MODEL_ALIASES
    model_id = terminal_model_id(model)
    catalog = _merged_model_catalog(custom_catalog)
    return MODEL_ALIASES.get(model_id, model_id) in catalog


def responses_model_catalog_entry(
    model: str,
    *,
    custom_catalog: Mapping[str, ResponsesModelCatalogEntry] | None = None,
) -> ResponsesModelCatalogEntry | None:
    from backend.llm.bedrock import MODEL_ALIASES
    model_id = terminal_model_id(model)
    source_id = MODEL_ALIASES.get(model_id, model_id)
    catalog = _merged_model_catalog(custom_catalog)
    entry = catalog.get(source_id)
    if entry is None:
        matches = (name for name in catalog if source_id.startswith(name))
        name = max(matches, key=len, default="")
        entry = catalog.get(name)
    if model_id in MODEL_ALIASES and source_id == "gpt-5.5" and entry is not None:
        return replace(entry, context_window=272000, max_context_window=272000)
    return entry


__all__ = [
    "MODEL_CONTEXT_WINDOW_DEFAULT",
    "ResponsesModelCatalogEntry",
    "clear_custom_model_catalog",
    "custom_model_catalog_snapshot",
    "is_custom_model_catalog_scoped",
    "load_custom_model_catalog_json",
    "parse_custom_model_catalog_payload",
    "register_custom_model_catalog",
    "resolve_custom_model_catalog_from_settings",
    "responses_model_catalog_entry",
    "responses_model_catalog_exact",
    "scoped_custom_model_catalog",
    "terminal_model_id",
]
