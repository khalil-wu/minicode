"""The memory policy captured with each application/run configuration."""
from __future__ import annotations

from dataclasses import asdict, dataclass, replace
from enum import StrEnum
from typing import Any, Mapping, MutableMapping


class MemoryVersion(StrEnum):
    V1 = "v1"
    V2 = "v2"


DEFAULT_MEMORIES_MAX_RAW_MEMORIES_FOR_CONSOLIDATION = 256
MIN_MEMORIES_MAX_RAW_MEMORIES_FOR_CONSOLIDATION = 1
MAX_MEMORIES_MAX_RAW_MEMORIES_FOR_CONSOLIDATION = 4096
DEFAULT_MEMORIES_MAX_UNUSED_DAYS = 30
MIN_MEMORIES_MAX_UNUSED_DAYS = 0
MAX_MEMORIES_MAX_UNUSED_DAYS = 365
DEFAULT_MEMORIES_MAX_ROLLOUT_AGE_DAYS = 10
MIN_MEMORIES_MAX_ROLLOUT_AGE_DAYS = 0
MAX_MEMORIES_MAX_ROLLOUT_AGE_DAYS = 90
DEFAULT_MEMORIES_MAX_ROLLOUTS_PER_STARTUP = 2
MIN_MEMORIES_MAX_ROLLOUTS_PER_STARTUP = 1
MAX_MEMORIES_MAX_ROLLOUTS_PER_STARTUP = 128
DEFAULT_MEMORIES_MIN_ROLLOUT_IDLE_HOURS = 6
MIN_MEMORIES_MIN_ROLLOUT_IDLE_HOURS = 1
MAX_MEMORIES_MIN_ROLLOUT_IDLE_HOURS = 48
DEFAULT_MEMORIES_CONSOLIDATION_SERVICE_TIER = "default"


def _clamped_int(values: Mapping[str, Any], key: str, default: int, minimum: int, maximum: int) -> int:
    raw = values.get(key)
    if raw is None or isinstance(raw, bool):
        parsed = default
    elif isinstance(raw, int):
        parsed = raw
    else:
        try:
            parsed = int(str(raw).strip())
        except (TypeError, ValueError):
            parsed = default
    return max(minimum, min(maximum, parsed))


def _optional_model_name(values: Mapping[str, Any], key: str) -> str | None:
    raw = values.get(key)
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    return cleaned or None


def _normalize_consolidation_service_tier(raw: Any) -> str:
    if not isinstance(raw, str):
        return DEFAULT_MEMORIES_CONSOLIDATION_SERVICE_TIER
    cleaned = raw.strip()
    if not cleaned:
        return DEFAULT_MEMORIES_CONSOLIDATION_SERVICE_TIER
    lowered = cleaned.lower()
    if lowered in {"default", "standard"}:
        return "default"
    if lowered in {"fast", "priority"}:
        return "priority"
    if lowered == "flex":
        return "flex"
    return cleaned


@dataclass(frozen=True)
class MemorySettings:
    generate_memories: bool = True
    use_memories: bool = True
    disable_on_external_context: bool = False
    version: MemoryVersion = MemoryVersion.V1
    dual_write: bool = False
    dedicated_tools: bool = False
    max_raw_memories_for_consolidation: int = DEFAULT_MEMORIES_MAX_RAW_MEMORIES_FOR_CONSOLIDATION
    max_unused_days: int = DEFAULT_MEMORIES_MAX_UNUSED_DAYS
    max_rollout_age_days: int = DEFAULT_MEMORIES_MAX_ROLLOUT_AGE_DAYS
    max_rollouts_per_startup: int = DEFAULT_MEMORIES_MAX_ROLLOUTS_PER_STARTUP
    min_rollout_idle_hours: int = DEFAULT_MEMORIES_MIN_ROLLOUT_IDLE_HOURS
    extract_model: str | None = None
    consolidation_model: str | None = None
    consolidation_service_tier: str = DEFAULT_MEMORIES_CONSOLIDATION_SERVICE_TIER

    def generation_versions(self) -> tuple[MemoryVersion, ...]:
        return (MemoryVersion.V1, MemoryVersion.V2) if self.dual_write and self.version is MemoryVersion.V1 else (self.version,)


def normalize_memory_config(config: MutableMapping[str, Any]) -> None:
    """Resolve the external-context memory alias within one layer before precedence merging."""
    memories = config.get("memories")
    if not isinstance(memories, Mapping) or "no_memories_if_mcp_or_web_search" not in memories:
        return
    normalized = dict(memories)
    legacy_value = normalized.pop("no_memories_if_mcp_or_web_search")
    if "disable_on_external_context" not in normalized:
        normalized["disable_on_external_context"] = legacy_value
    config["memories"] = normalized


def memory_settings_from_config(settings: Mapping[str, Any], *, enabled: bool = False) -> MemorySettings:
    raw_values = settings.get("memories")
    values: Mapping[str, Any] = raw_values if isinstance(raw_values, Mapping) else {}
    selected = values.get("version")
    if selected is None and enabled and values.get("dual_write") is not False:
        from backend.memory.file_memory import MEMORY_DIR
        try:
            MEMORY_DIR.stat()
        except FileNotFoundError:
            selected = MemoryVersion.V2
        except OSError:
            # Source preserves the V1 selection when absence cannot be proved.
            selected = MemoryVersion.V1
    return MemorySettings(
        generate_memories=bool(values.get("generate_memories", True)),
        use_memories=bool(values.get("use_memories", True)),
        disable_on_external_context=bool(
            values.get(
                "disable_on_external_context",
                values.get("no_memories_if_mcp_or_web_search", False),
            )
        ),
        version=MemoryVersion(selected if selected is not None else MemoryVersion.V1),
        dual_write=bool(values.get("dual_write", False)),
        dedicated_tools=bool(values.get("dedicated_tools", False)),
        max_raw_memories_for_consolidation=_clamped_int(
            values,
            "max_raw_memories_for_consolidation",
            DEFAULT_MEMORIES_MAX_RAW_MEMORIES_FOR_CONSOLIDATION,
            MIN_MEMORIES_MAX_RAW_MEMORIES_FOR_CONSOLIDATION,
            MAX_MEMORIES_MAX_RAW_MEMORIES_FOR_CONSOLIDATION,
        ),
        max_unused_days=_clamped_int(
            values,
            "max_unused_days",
            DEFAULT_MEMORIES_MAX_UNUSED_DAYS,
            MIN_MEMORIES_MAX_UNUSED_DAYS,
            MAX_MEMORIES_MAX_UNUSED_DAYS,
        ),
        max_rollout_age_days=_clamped_int(
            values,
            "max_rollout_age_days",
            DEFAULT_MEMORIES_MAX_ROLLOUT_AGE_DAYS,
            MIN_MEMORIES_MAX_ROLLOUT_AGE_DAYS,
            MAX_MEMORIES_MAX_ROLLOUT_AGE_DAYS,
        ),
        max_rollouts_per_startup=_clamped_int(
            values,
            "max_rollouts_per_startup",
            DEFAULT_MEMORIES_MAX_ROLLOUTS_PER_STARTUP,
            MIN_MEMORIES_MAX_ROLLOUTS_PER_STARTUP,
            MAX_MEMORIES_MAX_ROLLOUTS_PER_STARTUP,
        ),
        min_rollout_idle_hours=_clamped_int(
            values,
            "min_rollout_idle_hours",
            DEFAULT_MEMORIES_MIN_ROLLOUT_IDLE_HOURS,
            MIN_MEMORIES_MIN_ROLLOUT_IDLE_HOURS,
            MAX_MEMORIES_MIN_ROLLOUT_IDLE_HOURS,
        ),
        extract_model=_optional_model_name(values, "extract_model"),
        consolidation_model=_optional_model_name(values, "consolidation_model"),
        consolidation_service_tier=_normalize_consolidation_service_tier(
            values.get("consolidation_service_tier")
        ),
    )


def apply_conversation_memory_overrides(
    settings: MemorySettings,
    conversation: Any,
) -> MemorySettings:
    """Apply per-conversation ``ephemeral`` and ``use_memories`` overrides."""
    if conversation is None:
        return settings
    snapshot = getattr(conversation, "context_snapshot", None)
    snapshot_dict = snapshot if isinstance(snapshot, Mapping) else {}
    is_ephemeral = bool(getattr(conversation, "ephemeral", False)) or snapshot_dict.get("ephemeral") is True
    raw_use_memories = snapshot_dict.get("use_memories")
    use_memories = (
        False
        if is_ephemeral
        else (raw_use_memories if isinstance(raw_use_memories, bool) else settings.use_memories)
    )
    generate_memories = False if is_ephemeral else settings.generate_memories
    if use_memories == settings.use_memories and generate_memories == settings.generate_memories:
        return settings
    return replace(
        settings,
        use_memories=use_memories,
        generate_memories=generate_memories,
    )


def memory_policy_snapshot(config) -> dict[str, Any]:
    return {"enabled": config.feature_flags.enabled("memories"), **asdict(config.memories)}


def memory_settings_for_workspace(workspace_root=None) -> MemorySettings:
    from pathlib import Path
    from backend.config import load_config_layer_stack
    from backend.feature_flags import load_feature_flags
    stack = load_config_layer_stack(cwd=Path(workspace_root) if workspace_root else None)
    settings = stack.effective_config()
    features = load_feature_flags(settings, managed_requirements=stack.requirements.feature_requirements)
    return memory_settings_from_config(settings, enabled=features.enabled("memories"))
