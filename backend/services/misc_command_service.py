from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from backend.agent.message import AgentEvent


def is_conversation_effort_command(data: dict[str, Any], conversation_id: str | None) -> bool:
    source = str(data.get("source") or "")
    return bool(conversation_id and data.get("reasoning_effort") is not None
                and (source == "frontend.footer" or source.startswith("slash:")))


@dataclass(frozen=True)
class ModelCommandRequest:
    model: str
    selection_mode: str = "model"
    reasoning_effort: str | None = None
    error_event: AgentEvent | None = None


def parse_model_command(data: dict[str, Any]) -> ModelCommandRequest:
    raw_mode = data.get("selection_mode")
    selection_mode = "model" if raw_mode is None else str(raw_mode).strip()
    if selection_mode not in {"model", "default"}:
        return ModelCommandRequest(model="", error_event=AgentEvent.error("Unknown model selection mode", recoverable=True))
    raw_model = data.get("model")
    requested_model = "" if raw_model is None else str(raw_model).strip()
    if selection_mode == "model" and not requested_model:
        return ModelCommandRequest(
            model="",
            error_event=AgentEvent.error("Model name is required", recoverable=True),
        )
    raw_effort = data.get("reasoning_effort")
    reasoning_effort = str(raw_effort).strip().lower() if raw_effort is not None else None
    return ModelCommandRequest(model=requested_model, selection_mode=selection_mode,
        reasoning_effort=reasoning_effort)
