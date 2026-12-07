from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from backend.llm.capabilities import capabilities_for_adapter


# MiniCode derives these from the provider request limits: Anthropic caps an
# encoded image at 5 MiB, so raw bytes must stay at or below 3.75 MiB after the
# 4/3 base64 expansion; a PDF must stay below 20 MiB to leave room inside the
# 32 MiB request envelope.  These conservative limits also keep fallback
# providers safe instead of accepting an attachment that only the primary can
# serialize.
NATIVE_IMAGE_LIMIT_BYTES = (5 * 1024 * 1024 * 3) // 4
NATIVE_PDF_LIMIT_BYTES = 20 * 1024 * 1024
NATIVE_PDF_PAGE_LIMIT = 100
NATIVE_MEDIA_COUNT_LIMIT = 100
NATIVE_MEDIA_UNIFIED_BUDGET_BYTES = 20 * 1024 * 1024
UNIFIED_IMAGE_BUDGET_DEFAULT_BYTES = 16 * 1024 * 1024

IMAGE_PREPARATION_MODE_UNIFIED_BUDGET = "unified_budget"
IMAGE_PREPARATION_MODE_DETAIL_BASED = "detail_based"
UNSUPPORTED_LOW_DETAIL_PLACEHOLDER = (
    "image content omitted because detail 'low' is not supported; use 'high', 'original', or 'auto'"
)

PDF_MEDIA_TYPE = "application/pdf"


def image_preparation_mode(
    feature_flags: Any = None,
    *,
    model_info: Any = None,
    llm: Any = None,
) -> str:
    """Return Codex ImagePreparationMode (`unified_budget` or `detail_based`)."""
    if unified_image_budget_enabled(feature_flags, model_info=model_info, llm=llm):
        return IMAGE_PREPARATION_MODE_UNIFIED_BUDGET
    return IMAGE_PREPARATION_MODE_DETAIL_BASED


def resolve_image_detail(
    raw_detail: Any,
    *,
    unified_budget: bool,
) -> tuple[str | None, str | None]:
    """Resolve effective image detail hint per `codex-rs/core/src/image_preparation.rs`.

    Returns ``(effective_detail, error_placeholder)``. When ``unified_budget`` is
    enabled, all inline images share the unified pixel/byte budget and normalize
    their detail hint to ``"original"`` without rejecting ``"low"``. In
    ``detail_based`` mode, explicit ``"low"`` detail is rejected with Codex's
    unsupported-low-detail placeholder.
    """
    normalized = str(raw_detail or "").strip().lower() if raw_detail is not None else ""
    if unified_budget:
        return "original", None
    if normalized == "low":
        return None, UNSUPPORTED_LOW_DETAIL_PLACEHOLDER
    if normalized in {"auto", "high", "original"}:
        return normalized, None
    return "high", None


def unified_image_budget_enabled(
    feature_flags: Any = None,
    *,
    model_info: Any = None,
    llm: Any = None,
) -> bool:
    """Return True when Feature::UnifiedImageBudget applies to the target model."""
    enabled = True
    if feature_flags is not None:
        checker = getattr(feature_flags, "enabled", None)
        if callable(checker):
            enabled = bool(checker("unified_image_budget", True))
        elif isinstance(feature_flags, dict):
            enabled = bool(feature_flags.get("unified_image_budget", True))
    if not enabled:
        return False
    info = model_info
    if info is None and llm is not None:
        info = getattr(llm, "model_info", None) or getattr(llm, "_model_info", None)
    if info is None:
        return True
    if getattr(info, "use_responses_lite", False) or getattr(info, "supports_image_detail_original", False):
        return True
    return bool(getattr(info, "supports_vision", True))


def format_image_resize_notice(
    file_name: str,
    *,
    original_width: int,
    original_height: int,
    resized_width: int,
    resized_height: int,
) -> str:
    """Describe image downscaling and coordinate scale back to original pixels."""
    scale_x = original_width / resized_width
    scale_y = original_height / resized_height
    return (
        f"- {file_name}: image resized from {original_width}x{original_height} to "
        f"{resized_width}x{resized_height}; multiply coordinates in this image by "
        f"({scale_x:.2f}, {scale_y:.2f}) to map back to the original image."
    )


def _positive_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None
    return parsed if parsed > 0 else None


def _extract_image_resize_dimensions(
    source_metadata: dict[str, Any],
    attachment: dict[str, Any],
) -> tuple[int, int, int, int] | None:
    def pick(*keys: str) -> int | None:
        for container in (source_metadata, attachment):
            for key in keys:
                parsed = _positive_int(container.get(key))
                if parsed is not None:
                    return parsed
        return None

    orig_w = pick("original_width", "originalWidth")
    orig_h = pick("original_height", "originalHeight")
    resized_w = pick("resized_width", "resizedWidth", "width")
    resized_h = pick("resized_height", "resizedHeight", "height")
    if orig_w is None or orig_h is None or resized_w is None or resized_h is None:
        return None
    if orig_w == resized_w and orig_h == resized_h:
        return None
    return orig_w, orig_h, resized_w, resized_h


def _fits_unified_media_budget(
    total_media_bytes: int,
    size_bytes: int,
    max_total_media_bytes: int | None,
) -> bool:
    if max_total_media_bytes is None or max_total_media_bytes <= 0 or size_bytes <= 0:
        return True
    return total_media_bytes + size_bytes <= max_total_media_bytes

@dataclass(frozen=True)
class AttachmentInputPlan:
    images: list[dict[str, str]] = field(default_factory=list)
    documents: list[dict[str, str]] = field(default_factory=list)
    text_hints: list[str] = field(default_factory=list)
    inlined_texts: list[dict[str, str]] = field(default_factory=list)
    unavailable: list[dict[str, str]] = field(default_factory=list)
    retained_files: list[dict[str, str]] = field(default_factory=list)


class AttachmentUnavailableError(RuntimeError):
    """Raised when a current-turn attachment cannot be resolved by its owner."""

    def __init__(self, attachments: list[dict[str, str]]) -> None:
        self.attachments = [dict(item) for item in attachments]
        labels = [
            str(item.get("file_name") or item.get("artifact_id") or "attachment")
            for item in attachments
        ]
        rendered = ", ".join(dict.fromkeys(labels))
        super().__init__(
            f"The attachment is no longer available in this conversation: {rendered}. "
            "Restore or upload it again before sending."
        )


def build_attachment_input_plan(
    attachments: list[dict[str, Any]],
    *,
    llm: Any | None = None,
    attachment_store: Any | None = None,
    conversation_id: str = "",
    workspace_root: str = "",
    retain_native_media: bool = False,
    emit_resize_notice: bool = False,
    max_total_media_bytes: int | None = None,
    unified_image_budget: bool | None = None,
) -> AttachmentInputPlan:
    """Choose native multimodal payloads and cheap artifact fallbacks.

    By default this is the active provider's input projection. Canonical
    history uses retain_native_media so switching providers cannot discard
    image/PDF bytes or persist a previous model's capability warning. Original
    files and extracted text remain in the owner-scoped attachment store.
    """

    capability_llm = _primary_llm_adapter(llm)
    mode = _detect_llm_wire_mode(capability_llm)
    images: list[dict[str, str]] = []
    documents: list[dict[str, str]] = []
    hints: list[str] = []
    inlined_texts: list[dict[str, str]] = []
    unavailable: list[dict[str, str]] = []
    retained_files: list[dict[str, str]] = []
    total_media_bytes = 0
    use_unified_budget = True if unified_image_budget is None else bool(unified_image_budget)
    effective_media_budget = (
        max_total_media_bytes
        if max_total_media_bytes is not None
        else (UNIFIED_IMAGE_BUDGET_DEFAULT_BYTES if use_unified_budget else None)
    )

    for attachment in attachments:
        file_name = (
            str(attachment.get("file_name") or "attachment").strip() or "attachment"
        )
        media_type = str(attachment.get("media_type") or "").strip()
        kind = str(attachment.get("kind") or "").strip()
        artifact_id = str(attachment.get("artifact_id") or "").strip()
        data = str(attachment.get("data") or "").strip()
        if not data:
            from backend.attachments.materializer import decode_inline_attachment_bytes

            inline_bytes, detected_mime = decode_inline_attachment_bytes(attachment)
            if inline_bytes:
                import base64 as _b64

                data = _b64.b64encode(inline_bytes).decode("ascii")
                if not media_type and detected_mime:
                    media_type = detected_mime
                if not kind and (media_type or "").startswith("image/"):
                    kind = "image"
        stored_attachment: dict[str, Any] = {}
        payload = None
        if artifact_id and attachment_store is not None:
            payload = attachment_store.get_payload(
                artifact_id,
                conversation_id=conversation_id,
                workspace_root=workspace_root,
            )
            if payload is None:
                # Owner-scoped runtime inputs must resolve through the durable
                # store. Unscoped SDK/local ingestion may still pass a direct
                # in-process payload because there is no cross-session owner to
                # confuse with another conversation.
                if conversation_id or workspace_root:
                    unavailable.append(
                        {"artifact_id": artifact_id, "file_name": file_name}
                    )
                    continue
            if payload is not None:
                metadata = payload.get("metadata")
                if isinstance(metadata, dict):
                    raw_stored_attachment = metadata.get("attachment")
                    if isinstance(raw_stored_attachment, dict):
                        stored_attachment = raw_stored_attachment
                data = str(payload.get("native_data") or "").strip()
                file_name = (
                    str(stored_attachment.get("file_name") or file_name).strip()
                    or "attachment"
                )
                media_type = str(
                    stored_attachment.get("media_type") or media_type
                ).strip()
                kind = str(stored_attachment.get("kind") or kind).strip()
        size_bytes = _native_data_size_bytes(data) if data else int(
            stored_attachment.get("size_bytes")
            or attachment.get("size_bytes")
            or 0
        )
        source_metadata = stored_attachment or attachment
        # Only the importing host can establish a selected file's original
        # path. Client attachment refs cannot turn an uploaded copy into a
        # filesystem reference, including after a history reload or fork.
        source_path = str(stored_attachment.get("source_path") or "")
        if source_path:
            hints.append(f"- {file_name}: original file path: {source_path}")
        staged_local_path = ""
        if conversation_id:
            from backend.attachments.materializer import (
                is_conversation_upload_path,
                materialize_attachment_bytes,
            )

            for candidate_container in (stored_attachment, attachment):
                candidate_local = str(
                    candidate_container.get("local_path") or candidate_container.get("path") or ""
                ).strip()
                if candidate_local and is_conversation_upload_path(
                    candidate_local,
                    conversation_id=conversation_id,
                ):
                    staged_local_path = candidate_local
                    break
            if not staged_local_path and data:
                from backend.attachments.materializer import decode_inline_attachment_bytes

                decoded_bytes, _ = decode_inline_attachment_bytes({"data": data, "media_type": media_type})
                if decoded_bytes:
                    staged_obj = materialize_attachment_bytes(
                        conversation_id=conversation_id,
                        attachment_id=artifact_id,
                        file_name=file_name,
                        media_type=media_type,
                        kind=kind,
                        raw_bytes=decoded_bytes,
                    )
                    if staged_obj is not None:
                        staged_local_path = str(staged_obj)
        readable_path = source_path or staged_local_path
        if readable_path:
            retained_files.append({"file_name": file_name, "path": readable_path})
        source_hint = _attachment_source_hint(
            artifact_id, path=readable_path, fallback="the retained attachment",
        )
        parse_error = str(source_metadata.get("parse_error") or "").strip()
        parse_warning = str(source_metadata.get("parse_warning") or "").strip()
        try:
            page_count = max(
                0,
                int(source_metadata.get("page_count") or source_metadata.get("pages") or 0),
            )
        except (TypeError, ValueError):
            page_count = 0
        input_source = str(attachment.get("input_source") or "").strip()

        if parse_warning:
            hints.append(f"- {file_name}: extracted text may be incomplete: {parse_warning}")

        used_native = False
        within_unified_budget = _fits_unified_media_budget(
            total_media_bytes, size_bytes, effective_media_budget
        )
        if kind == "image" and data:
            metadata_hint = _attachment_source_hint(
                artifact_id, path=readable_path, fallback="the attachment metadata"
            )
            if not retain_native_media and not _supports_native_images(mode, capability_llm):
                hints.append(unsupported_image_hint(file_name, artifact_id, path=readable_path))
            elif len(images) + len(documents) >= NATIVE_MEDIA_COUNT_LIMIT:
                hints.append(
                    f"- {file_name}: native media input skipped because the request already contains "
                    f"the provider maximum of {NATIVE_MEDIA_COUNT_LIMIT} media items (images/PDFs)."
                )
            elif not within_unified_budget:
                hints.append(
                    f"- {file_name}: native image input skipped because it would exceed the request's "
                    f"unified media byte budget; use {metadata_hint} for stored metadata if needed."
                )
            elif _fits_limit(size_bytes, NATIVE_IMAGE_LIMIT_BYTES):
                raw_detail = (
                    attachment.get("detail")
                    if attachment.get("detail") is not None
                    else source_metadata.get("detail")
                )
                effective_detail, detail_error = resolve_image_detail(
                    raw_detail,
                    unified_budget=use_unified_budget,
                )
                if detail_error is not None:
                    hints.append(f"- {file_name}: {detail_error}")
                else:
                    image_payload: dict[str, str] = {
                        "media_type": media_type or "image/png",
                        "data": data,
                    }
                    if retain_native_media and payload is not None:
                        image_payload["artifact_id"] = artifact_id
                    if not retain_native_media:
                        if use_unified_budget:
                            image_payload["detail"] = effective_detail or "original"
                        elif raw_detail is not None and effective_detail:
                            image_payload["detail"] = effective_detail
                    elif raw_detail is not None and effective_detail:
                        image_payload["detail"] = effective_detail
                    images.append(image_payload)
                    total_media_bytes += max(0, size_bytes)
                    used_native = True
                    if emit_resize_notice:
                        resized_dims = _extract_image_resize_dimensions(source_metadata, attachment)
                        if resized_dims is not None:
                            hints.append(
                                format_image_resize_notice(
                                    file_name,
                                    original_width=resized_dims[0],
                                    original_height=resized_dims[1],
                                    resized_width=resized_dims[2],
                                    resized_height=resized_dims[3],
                                )
                            )
            else:
                hints.append(
                    f"- {file_name}: native image input skipped because the file is too large; "
                    f"use {metadata_hint} for stored metadata if needed."
                )
        elif kind == "image":
            metadata_hint = _attachment_source_hint(
                artifact_id, path=readable_path, fallback="the attachment metadata"
            )
            hints.append(
                f"- {file_name}: image attachment has no inline native image bytes available; "
                f"use {metadata_hint} for stored metadata if needed."
            )
        elif media_type == PDF_MEDIA_TYPE and (
            data or (not retain_native_media and not _supports_native_pdf(mode, capability_llm))
        ):
            text_hint = _attachment_source_hint(
                artifact_id,
                path=readable_path,
                fallback="the extracted attachment text if available",
            )
            if (
                data
                and (retain_native_media or _supports_native_pdf(mode, capability_llm))
                and within_unified_budget
                and _fits_limit(size_bytes, NATIVE_PDF_LIMIT_BYTES)
                and (page_count <= 0 or page_count <= NATIVE_PDF_PAGE_LIMIT)
                and len(images) + len(documents) < NATIVE_MEDIA_COUNT_LIMIT
            ):
                documents.append(
                    {
                        "media_type": PDF_MEDIA_TYPE,
                        "data": data,
                        "file_name": file_name,
                        **({"artifact_id": artifact_id} if retain_native_media and payload is not None else {}),
                    }
                )
                total_media_bytes += max(0, size_bytes)
                used_native = True
            elif len(images) + len(documents) >= NATIVE_MEDIA_COUNT_LIMIT:
                hints.append(
                    f"- {file_name}: native media input skipped because the request already contains "
                    f"the provider maximum of {NATIVE_MEDIA_COUNT_LIMIT} media items (images/PDFs)."
                )
            elif not within_unified_budget:
                hints.append(
                    f"- {file_name}: native PDF input skipped because it would exceed the request's "
                    f"unified media byte budget; use {text_hint} for extracted text."
                )
            elif page_count > NATIVE_PDF_PAGE_LIMIT:
                hints.append(
                    f"- {file_name}: native PDF input skipped because it has {page_count} pages, "
                    f"above the provider maximum of {NATIVE_PDF_PAGE_LIMIT}; use {text_hint} for extracted text."
                )
            elif not _fits_limit(size_bytes, NATIVE_PDF_LIMIT_BYTES):
                hints.append(
                    f"- {file_name}: native PDF input skipped because it exceeds the safe request limit; "
                    f"use {text_hint} for extracted text."
                )
            elif not retain_native_media and not _supports_native_pdf(mode, capability_llm):
                hints.append(
                    f"- {file_name}: the active API format does not accept native PDF input; "
                    f"use {text_hint} for extracted text."
                )

        if parse_error:
            diagnostic_hint = _attachment_source_hint(
                artifact_id,
                path=readable_path,
                fallback="the attachment diagnostic metadata",
            )
            if used_native and media_type == PDF_MEDIA_TYPE and retain_native_media:
                hints.append(
                    f"- {file_name}: text extraction failed; the original PDF is retained. "
                    "Use its native contents only with a supported model instead of inferring from the title."
                )
            elif used_native and media_type == PDF_MEDIA_TYPE:
                hints.append(
                    f"- {file_name}: text extraction failed, but the native PDF is attached for the model to read. "
                    "If the model cannot inspect the native PDF, say that the PDF body is unavailable instead of inferring from the title."
                )
            else:
                hints.append(
                    f"- {file_name}: PDF/text extraction failed and no native PDF was attached to this model request. "
                    f"Do not summarize or interpret the document body from the title alone. "
                    f"Use {diagnostic_hint} to retry extraction from the stored original, or ask the user to retry with a supported parser/model."
                )
            continue

        # MiniCode preserves the complete pasted/file text in the
        # user turn. Size changes must not turn the user's message into a
        # compulsory follow-up tool call with different semantics.
        if (
            payload is not None
            and kind != "image"
            and not used_native
        ):
            content = str(payload.get("content") or "")
            if content.strip():
                inlined_texts.append({"file_name": file_name, "artifact_id": artifact_id, "content": content})
                continue

        if artifact_id and kind != "image":
            if used_native and media_type == PDF_MEDIA_TYPE:
                hints.append(
                    f"- {file_name}: {'original PDF is retained' if retain_native_media else 'native PDF is attached'}; "
                    f"the original is available as {source_hint}."
                )
            else:
                if input_source == "pasted_text":
                    hints.append(
                        f"- {file_name}: this file is the user's pasted message body. Before responding, "
                        f"you must read its full contents with {source_hint} and treat those "
                        "contents as the user message. Do not answer from the filename, title, or summary."
                    )
                else:
                    hints.append(
                        f"- {file_name}: before answering about this file, use {source_hint} "
                        "and base claims on the returned contents. "
                        "Do not infer document contents from the filename, title, or summary."
                    )

    return AttachmentInputPlan(
        images=images,
        documents=documents,
        text_hints=_dedupe(hints),
        inlined_texts=inlined_texts,
        unavailable=unavailable,
        retained_files=retained_files,
    )


def unsupported_image_hint(file_name: str, artifact_id: str = "", *, path: str = "") -> str:
    metadata_hint = _attachment_source_hint(artifact_id, path=path, fallback="the attachment metadata")
    return (
        f"- {file_name}: the active model/API does not support native image input, "
        "so the image pixels were not sent to the model. "
        f"Only stored metadata is available via {metadata_hint}; "
        "switch to a vision-capable model to inspect the image itself."
    )


def _primary_llm_adapter(llm: Any | None) -> Any | None:
    """Return the concrete adapter hidden behind a session-owned wrapper."""
    current = llm
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        wrapped = getattr(current, "_llm", None) or getattr(current, "llm", None)
        if wrapped is not None:
            current = wrapped
            continue
        break
    return current


def _attachment_source_hint(
    artifact_id: str,
    *,
    path: str = "",
    fallback: str,
) -> str:
    if path:
        import json

        return f"the file at {json.dumps(path, ensure_ascii=False)}"
    return f"retained attachment {artifact_id!r}" if artifact_id else fallback


def _detect_llm_wire_mode(llm: Any | None) -> str:
    if llm is None:
        return "auto"

    # The adapter is the source of truth for its wire contract. Do not infer
    # protocol or model capabilities from Python class names, hostnames, or
    # model slugs.
    capabilities = capabilities_for_adapter(llm)
    wire_api = str(capabilities.wire_api or "").strip().lower()
    if wire_api in {"responses", "chat"}:
        return f"openai_{wire_api}"
    if wire_api == "anthropic":
        return "anthropic"

    return "auto"


def supports_native_pdf_input(llm: Any | None) -> bool:
    adapter = _primary_llm_adapter(llm)
    return _supports_native_pdf(_detect_llm_wire_mode(adapter), adapter)


def _supports_native_pdf(mode: str, llm: Any | None = None) -> bool:
    capability = capabilities_for_adapter(llm).native_pdf
    if capability is not None:
        return capability
    return mode in {"auto", "openai_responses", "anthropic"}


def _supports_native_images(mode: str, llm: Any | None) -> bool:
    # Match MiniCode's model-input contract: unknown metadata stays permissive, and
    # only an explicit provider declaration can suppress image bytes. Never
    # infer vision support from a hostname or a model-name substring.
    del mode
    return capabilities_for_adapter(llm).vision is not False


def _fits_limit(size_bytes: int, limit: int) -> bool:
    return size_bytes <= 0 or size_bytes <= limit


def _native_data_size_bytes(data: str) -> int:
    """Return decoded base64 size without allocating a second large buffer."""
    compact = "".join(str(data or "").split())
    if not compact:
        return 0
    padding = 2 if compact.endswith("==") else 1 if compact.endswith("=") else 0
    return max(0, (len(compact) * 3) // 4 - padding)


def _dedupe(lines: list[str]) -> list[str]:
    seen: set[str] = set()
    deduped: list[str] = []
    for line in lines:
        if line in seen:
            continue
        seen.add(line)
        deduped.append(line)
    return deduped
