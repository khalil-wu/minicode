"""Codex-aligned audio preparation and degradation pipeline (``codex-rs/utils/audio``)."""
from __future__ import annotations

import base64
import binascii
import logging
from typing import Any

logger = logging.getLogger(__name__)

MAX_PROMPT_AUDIO_INPUT_BYTES = 50 * 1024 * 1024
MAX_PROMPT_AUDIO_BASE64_BYTES = ((MAX_PROMPT_AUDIO_INPUT_BYTES + 2) // 3) * 4

AUDIO_PROCESSING_ERROR_PLACEHOLDER = (
    "audio content omitted because it could not be processed"
)
AUDIO_TOO_LARGE_PLACEHOLDER = (
    "audio content omitted because it exceeded the supported size limit; use a smaller audio file"
)
UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER = (
    "audio content omitted because its format is not supported; use wav, mp3, m4a, webm, or ogg"
)

_CANONICAL_AUDIO_MIMES: dict[str, str] = {
    "audio/wav": "audio/wav",
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/vnd.wave": "audio/wav",
    "audio/mpeg": "audio/mpeg",
    "audio/mp3": "audio/mpeg",
    "audio/mp4": "audio/mp4",
    "audio/m4a": "audio/mp4",
    "audio/x-m4a": "audio/mp4",
    "audio/webm": "audio/webm",
    "audio/ogg": "audio/ogg",
}


def canonical_audio_mime(mime: str) -> str | None:
    """Map supported audio MIME aliases to their canonical Responses API MIME type."""
    if not isinstance(mime, str):
        return None
    return _CANONICAL_AUDIO_MIMES.get(mime.strip().lower())


def prepare_audio_url(audio_url: Any) -> tuple[str | None, str | None]:
    """Validate and canonicalize an inline ``data:`` audio URL.

    Returns ``(canonical_data_url, None)`` when valid, or
    ``(None, placeholder_text)`` matching ``codex-rs/utils/audio/src/lib.rs``
    when the audio input is malformed, unsupported, empty, or exceeds
    ``MAX_PROMPT_AUDIO_INPUT_BYTES``.
    """
    if not isinstance(audio_url, str) or len(audio_url) < 5 or audio_url[:5].lower() != "data:":
        logger.warning("Failed to prepare audio: audio input must be a data URL")
        return None, AUDIO_PROCESSING_ERROR_PLACEHOLDER

    if "," not in audio_url:
        logger.warning("Failed to prepare audio: missing payload separator")
        return None, AUDIO_PROCESSING_ERROR_PLACEHOLDER

    metadata, payload = audio_url.split(",", 1)
    raw_metadata = metadata[5:]
    metadata_parts = raw_metadata.split(";")
    mime = metadata_parts[0].strip() if metadata_parts else ""
    if not mime:
        logger.warning("Failed to prepare audio: missing media type")
        return None, AUDIO_PROCESSING_ERROR_PLACEHOLDER

    canonical_mime = canonical_audio_mime(mime)
    if canonical_mime is None:
        logger.warning("Failed to prepare audio: unsupported format %r", mime)
        return None, UNSUPPORTED_AUDIO_FORMAT_PLACEHOLDER

    if not any(part.strip().lower() == "base64" for part in metadata_parts[1:]):
        logger.warning("Failed to prepare audio: payload is not base64 encoded")
        return None, AUDIO_PROCESSING_ERROR_PLACEHOLDER

    if len(payload) > MAX_PROMPT_AUDIO_BASE64_BYTES:
        logger.warning(
            "Failed to prepare audio: base64 payload too large (%d bytes)",
            len(payload),
        )
        return None, AUDIO_TOO_LARGE_PLACEHOLDER

    try:
        decoded = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError):
        logger.warning("Failed to prepare audio: invalid base64 payload")
        return None, AUDIO_PROCESSING_ERROR_PLACEHOLDER

    if not decoded:
        logger.warning("Failed to prepare audio: empty audio payload")
        return None, AUDIO_PROCESSING_ERROR_PLACEHOLDER

    if len(decoded) > MAX_PROMPT_AUDIO_INPUT_BYTES:
        logger.warning(
            "Failed to prepare audio: decoded audio too large (%d bytes)",
            len(decoded),
        )
        return None, AUDIO_TOO_LARGE_PLACEHOLDER

    encoded = base64.b64encode(decoded).decode("ascii")
    return f"data:{canonical_mime};base64,{encoded}", None


def prepare_output_content_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Canonicalize ``input_audio`` content items and degrade invalid entries to ``input_text``."""
    prepared: list[dict[str, Any]] = []
    for item in items:
        if isinstance(item, dict) and item.get("type") == "input_audio":
            if "audio_url" in item:
                canonical_url, placeholder = prepare_audio_url(item.get("audio_url"))
                if placeholder is not None:
                    prepared.append({"type": "input_text", "text": placeholder})
                else:
                    prepared.append({**item, "audio_url": canonical_url})
                continue
        prepared.append(item)
    return prepared


def prepare_response_items(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Walk Responses API items and canonicalize/degrade all inline ``input_audio`` entries."""
    prepared_items: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            prepared_items.append(item)
            continue
        item_type = item.get("type")
        if item_type == "message" and isinstance(item.get("content"), list):
            prepared_items.append(
                {**item, "content": prepare_output_content_items(item["content"])}
            )
        elif item_type in {"function_call_output", "custom_tool_call_output"} and isinstance(
            item.get("output"), list
        ):
            prepared_items.append(
                {**item, "output": prepare_output_content_items(item["output"])}
            )
        else:
            prepared_items.append(item)
    return prepared_items
