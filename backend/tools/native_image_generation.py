"""Source imagegen admission and active-provider Images JSON requests."""
from __future__ import annotations

import asyncio
import base64
from io import BytesIO
from typing import Any

from PIL import Image

from backend.llm.openai_adapter import _openai_http_stream
from backend.llm.responses_metadata import extension_turn_metadata
from backend.llm.base import emit_provider_lifecycle_response


def image_generation_available(config, definition, runtime=None, provider=None) -> bool:
    """Source extension.rs provider gate and spec_plan.rs:image_generation_available."""
    if config is None or not config.feature_flags.enabled("image_generation"):
        return False
    if definition is None or "image" not in definition.input:
        return False
    settings = config.llm
    if settings.provider == "gcp" or settings.aws is not None:
        return False
    auth = runtime.token_budget_auth_context(definition or provider or settings.provider) if runtime is not None else None
    if auth is not None and str(auth.account_plan_type or "").lower() == "free":
        return False
    effective = config.config_layer_stack.effective_config() if config.config_layer_stack is not None else {}
    info = effective.get("model_providers", {}).get(provider or settings.provider, {})
    requires_auth = auth.requires_openai_auth if auth is not None else bool(info.get("requires_openai_auth", False))
    actor = not requires_auth and any(name.lower() == "x-openai-actor-authorization" and str(value).strip()
        for name, value in settings.default_headers)
    extension_available = settings.provider == "openai" or requires_auth or actor
    authorized = actor or (requires_auth and auth is not None and auth.auth_mode == "chatgpt"
        and auth.supports_codex_backend_routes)
    return settings.wire_api == "responses" and extension_available and authorized


def _decode_native_result(value: str) -> tuple[str, str]:
    # The native endpoint returns the first PNG/GIF result. A successful
    # HTTP response alone must not create a file or a broken image card.
    encoded = str(value or "").strip()
    try:
        raw = base64.b64decode(encoded, validate=True)
        with Image.open(BytesIO(raw), formats=("PNG", "GIF")) as image:
            mime = Image.MIME[image.format]
            image.verify()
    except (ValueError, OSError, SyntaxError, Image.DecompressionBombError) as error:
        raise ValueError("Images API returned invalid image data") from error
    return encoded, mime


async def native_image_request(adapter, prompt, *, input_images, transparent_background, gif,
        context, response_meta_sink):
    """Source CodexImagesBackend→ImagesClient typed JSON, preserving the current provider."""
    payload: dict[str, Any] = {"prompt": prompt, "background": "transparent" if transparent_background else "opaque",
        "model": "gpt-image-2", "quality": "auto", "size": "auto"}
    if gif is not None:
        payload["output_format"] = "gif"
        payload.update({key: value for key, value in gif.items() if value is not None})
    if input_images:
        payload["images"] = [{"image_url": f"data:{mime};base64,{base64.b64encode(content).decode()}"}
            for _, content, mime in input_images]
    metadata = context.metadata
    sent_payload, headers = await adapter._prepare_http_request(payload, metadata=metadata,
        base_headers=adapter._images_headers())
    headers["x-codex-image-turn-id"] = context.turn_id
    step = context.model_execution
    turn_metadata = extension_turn_metadata(metadata, configured=step.config.llm.responses_api_metadata,
        model=step.model, reasoning_effort=step.thinking_level)
    if turn_metadata:
        headers["x-codex-turn-metadata"] = turn_metadata
    operation = "edits" if input_images else "generations"
    async with _openai_http_stream(adapter._http_client, "POST", adapter._images_url(operation),
            headers=headers, json_payload=sent_payload) as response:
        await emit_provider_lifecycle_response(metadata, response.status_code, response.headers)
        response_meta_sink.clear()
        if response.headers.get("x-codex-imagegen-request-id"):
            response_meta_sink["imagegen_request_id"] = response.headers["x-codex-imagegen-request-id"]
        await adapter._responses_http_raise_for_status(response)
        await response.aread()
        body = response.json()
        if body.get("background") is not None:
            response_meta_sink["background"] = body["background"]
        images = body.get("data") or []
        if not images:
            return []
        if not isinstance(images, list) or not isinstance(images[0], dict):
            raise ValueError("Images API returned invalid image data")
        first = images[0]
        decoded = await asyncio.to_thread(_decode_native_result, first.get("b64_json"))
        if first.get("generation_id"):
            response_meta_sink["generation_id"] = first["generation_id"]
        return [decoded]
