"""Codex-aligned view_image tool and shared image validation helpers."""
from __future__ import annotations

import base64
from collections import OrderedDict
from dataclasses import dataclass, replace
import hashlib
from io import BytesIO
import math
from pathlib import Path
from threading import Lock
from typing import Any

from PIL import Image

from backend.async_cleanup import to_thread_cancel_safe
from backend.llm.capabilities import capabilities_for_adapter
from backend.media_types import media_type_for_path
from backend.permissions.context import ToolExecutionContext
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.contracts import ToolSpec
from backend.tools.file_tools_common import MAX_FILE_READ_BYTES
from backend.tools.path_resolution import PathTraversalError, _is_bypass_mode, _resolve_path


VIEW_IMAGE_UNSUPPORTED_MESSAGE = "view_image is not allowed because you do not support image inputs"
VIEW_IMAGE_INVALID_MESSAGE = "unable to process image: invalid or unsupported image data"
VALID_IMAGE_DETAILS = frozenset({"high", "original"})

PROMPT_IMAGE_PATCH_SIZE = 32
HIGH_DETAIL_LIMITS: tuple[int, int] = (2048, 2_500)
ORIGINAL_DETAIL_LIMITS: tuple[int, int] = (6000, 10_000)
MAX_IMAGE_CACHE_BYTES = 64 * 1024 * 1024
MAX_IMAGE_CACHE_ENTRIES = 32

_PRESERVABLE_PIL_FORMATS = frozenset({"PNG", "JPEG", "JPG", "WEBP"})
_PIL_FORMAT_TO_MEDIA_TYPE: dict[str, str] = {
    "PNG": "image/png",
    "JPEG": "image/jpeg",
    "JPG": "image/jpeg",
    "WEBP": "image/webp",
    "GIF": "image/gif",
    "BMP": "image/bmp",
    "TIFF": "image/tiff",
    "HEIF": "image/heif",
    "HEIC": "image/heic",
    "ICO": "image/x-icon",
}


@dataclass(frozen=True)
class PreparedPromptImage:
    bytes: bytes
    media_type: str
    source_width: int
    source_height: int
    width: int
    height: int


_PREPARED_IMAGE_CACHE: OrderedDict[tuple[bytes, str], PreparedPromptImage] = OrderedDict()
_PREPARED_IMAGE_CACHE_BYTES = 0
_PREPARED_IMAGE_CACHE_LOCK = Lock()


def normalize_view_image_detail(raw_detail: Any) -> str | None:
    """Validate optional ``view_image.detail`` argument matching Codex semantics."""

    if raw_detail is None:
        return None
    if not isinstance(raw_detail, str):
        raise ValueError(
            f"view_image.detail must be a string; got {type(raw_detail).__name__}"
        )
    if raw_detail not in VALID_IMAGE_DETAILS:
        raise ValueError(
            "view_image.detail only supports `high` or `original`; "
            f"omit `detail` for default high resized behavior, got `{raw_detail}`"
        )
    return raw_detail


def resolve_view_image_detail(
    requested_detail: str | None,
    *,
    supports_original: bool,
) -> str:
    """Return effective image detail level (``high`` or ``original``)."""

    if supports_original and requested_detail == "original":
        return "original"
    return "high"


def context_supports_image_inputs(context: ToolExecutionContext | None) -> bool:
    """Check whether the issuing model/adapter accepts native image inputs."""

    if context is None:
        return True
    model_execution = getattr(context, "model_execution", None)
    if model_execution is not None:
        model_info = getattr(model_execution, "model_info", None)
        modalities = getattr(model_info, "input", ()) if model_info is not None else ()
        if modalities and "image" not in {str(item).strip().lower() for item in modalities}:
            return False
        cfg_llm = getattr(getattr(model_execution, "config", None), "llm", None)
        cfg_modalities = getattr(cfg_llm, "input_modalities", ()) if cfg_llm is not None else ()
        if cfg_modalities and "image" not in {str(item).strip().lower() for item in cfg_modalities}:
            return False
    llm = getattr(context, "llm", None)
    if llm is not None and capabilities_for_adapter(llm).vision is False:
        return False
    return True


def context_supports_original_image_detail(context: ToolExecutionContext | None) -> bool:
    """Return whether the issuing model explicitly supports ``detail='original'``."""

    if context is None:
        return False
    model_execution = getattr(context, "model_execution", None)
    if model_execution is not None:
        model_info = getattr(model_execution, "model_info", None)
        if model_info is not None:
            return bool(getattr(model_info, "supports_image_detail_original", False))
        cfg_llm = getattr(getattr(model_execution, "config", None), "llm", None)
        if cfg_llm is not None:
            return bool(getattr(cfg_llm, "supports_image_detail_original", False))
    llm = getattr(context, "llm", None)
    settings = getattr(llm, "_settings", None) if llm is not None else None
    if settings is not None:
        return bool(getattr(settings, "supports_image_detail_original", False))
    return False


def verify_and_classify_image(
    image_bytes: bytes,
    *,
    fallback_path: str | Path = "",
) -> str:
    """Verify encoded image bytes with Pillow and return the resolved MIME type."""

    if not image_bytes:
        raise ValueError(VIEW_IMAGE_INVALID_MESSAGE)
    try:
        with Image.open(BytesIO(image_bytes)) as loaded:
            pil_format = str(loaded.format or "").strip().upper()
            loaded.verify()
    except Exception as exc:
        raise ValueError(VIEW_IMAGE_INVALID_MESSAGE) from exc

    media_type = _PIL_FORMAT_TO_MEDIA_TYPE.get(pil_format)
    if media_type:
        return media_type
    if fallback_path:
        guessed = media_type_for_path(fallback_path)
        if guessed.startswith("image/"):
            return guessed
    return "image/png"


def _prompt_image_dimensions_fit(
    width: int,
    height: int,
    *,
    max_dimension: int,
    max_patches: int,
) -> bool:
    patches_wide = (width + PROMPT_IMAGE_PATCH_SIZE - 1) // PROMPT_IMAGE_PATCH_SIZE
    patches_high = (height + PROMPT_IMAGE_PATCH_SIZE - 1) // PROMPT_IMAGE_PATCH_SIZE
    return (
        width <= max_dimension
        and height <= max_dimension
        and (patches_wide * patches_high) <= max_patches
    )


def prompt_image_output_dimensions(
    width: int,
    height: int,
    *,
    detail: str = "high",
) -> tuple[int, int]:
    """Compute target dimensions matching ``codex-rs/utils/image`` resize limits."""
    max_dimension, max_patches = (
        ORIGINAL_DETAIL_LIMITS if detail == "original" else HIGH_DETAIL_LIMITS
    )
    w = max(1, int(width))
    h = max(1, int(height))
    if _prompt_image_dimensions_fit(
        w, h, max_dimension=max_dimension, max_patches=max_patches
    ):
        return w, h

    max_dim_scale = min(1.0, float(max_dimension) / float(max(w, h)))
    w = max(1, int(round(float(w) * max_dim_scale)))
    h = max(1, int(round(float(h) * max_dim_scale)))
    if _prompt_image_dimensions_fit(
        w, h, max_dimension=max_dimension, max_patches=max_patches
    ):
        return w, h

    patch_size = float(PROMPT_IMAGE_PATCH_SIZE)
    scale = math.sqrt(
        patch_size * patch_size * float(max_patches) / float(w) / float(h)
    )
    scaled_patches_wide = float(w) * scale / patch_size
    scaled_patches_high = float(h) * scale / patch_size
    scale *= min(
        math.floor(scaled_patches_wide) / scaled_patches_wide,
        math.floor(scaled_patches_high) / scaled_patches_high,
    )
    return (
        max(1, int(math.floor(float(w) * scale))),
        max(1, int(math.floor(float(h) * scale))),
    )


def _extract_safe_image_metadata(img: Image.Image) -> tuple[bytes | None, bytes | None]:
    """Keep only RGB ICC profiles (bytes 16..20 == b'RGB ') and EXIF metadata."""
    raw_icc = img.info.get("icc_profile")
    icc_profile: bytes | None = None
    if isinstance(raw_icc, (bytes, bytearray)):
        icc_bytes = bytes(raw_icc)
        if len(icc_bytes) >= 20 and icc_bytes[16:20] == b"RGB ":
            icc_profile = icc_bytes
    raw_exif = img.info.get("exif")
    exif = bytes(raw_exif) if isinstance(raw_exif, (bytes, bytearray)) and raw_exif else None
    return icc_profile, exif


def _encode_prompt_image(
    img: Image.Image,
    *,
    preferred_format: str | None,
    icc_profile: bytes | None,
    exif: bytes | None,
) -> tuple[bytes, str]:
    target_format = (
        "JPEG"
        if preferred_format in {"JPEG", "JPG"}
        else "WEBP"
        if preferred_format == "WEBP"
        else "PNG"
    )
    save_kwargs: dict[str, Any] = {}
    if icc_profile is not None:
        save_kwargs["icc_profile"] = icc_profile
    if exif is not None:
        save_kwargs["exif"] = exif

    if target_format == "JPEG":
        converted = img.convert("RGB")
        save_kwargs["quality"] = 85
        media_type = "image/jpeg"
    elif target_format == "WEBP":
        converted = img.convert("RGBA")
        save_kwargs["lossless"] = True
        media_type = "image/webp"
    else:
        converted = img.convert("RGBA")
        media_type = "image/png"

    # Pillow copies source ``info`` (including non-RGB ICC profiles) through
    # ``resize``/``convert``; strip inherited metadata so only vetted metadata
    # in ``save_kwargs`` is written.
    converted.info.pop("icc_profile", None)
    converted.info.pop("exif", None)

    buf = BytesIO()
    try:
        converted.save(buf, format=target_format, **save_kwargs)
    except Exception:
        # Retry without EXIF if the source carried malformed EXIF metadata.
        save_kwargs.pop("exif", None)
        buf = BytesIO()
        converted.save(buf, format=target_format, **save_kwargs)
    return buf.getvalue(), media_type


def _cache_prepared_image(
    key: tuple[bytes, str],
    prepared: PreparedPromptImage,
) -> None:
    global _PREPARED_IMAGE_CACHE_BYTES
    entry_size = len(prepared.bytes)
    if entry_size > MAX_IMAGE_CACHE_BYTES:
        return
    with _PREPARED_IMAGE_CACHE_LOCK:
        existing = _PREPARED_IMAGE_CACHE.pop(key, None)
        if existing is not None:
            _PREPARED_IMAGE_CACHE_BYTES -= len(existing.bytes)
        _PREPARED_IMAGE_CACHE[key] = prepared
        _PREPARED_IMAGE_CACHE_BYTES += entry_size
        while (
            len(_PREPARED_IMAGE_CACHE) > MAX_IMAGE_CACHE_ENTRIES
            or _PREPARED_IMAGE_CACHE_BYTES > MAX_IMAGE_CACHE_BYTES
        ):
            _, evicted = _PREPARED_IMAGE_CACHE.popitem(last=False)
            _PREPARED_IMAGE_CACHE_BYTES -= len(evicted.bytes)


def prepare_image_for_prompt(
    image_bytes: bytes,
    *,
    detail: str = "high",
) -> PreparedPromptImage:
    """Validate, resize, transcode non-standard formats to PNG, and strip non-RGB ICC profiles.

    Mirrors ``codex-rs/utils/image/src/lib.rs::load_for_prompt_bytes``:
    - ``high`` enforces ``2048px / 2500 patches`` (32x32 patches);
    - ``original`` enforces ``6000px / 10000 patches``;
    - preserves source bytes only for unresized PNG/JPEG/WebP;
    - transcodes BMP/TIFF/GIF/ICO/HEIF/HEIC and other formats to PNG;
    - retains only RGB ICC profiles and EXIF metadata on re-encode;
    - caches prepared outputs in a 64 MiB SHA-1 LRU cache.
    """
    if not image_bytes:
        raise ValueError(VIEW_IMAGE_INVALID_MESSAGE)

    normalized_detail = "original" if detail == "original" else "high"
    cache_key = (hashlib.sha1(image_bytes).digest(), normalized_detail)
    with _PREPARED_IMAGE_CACHE_LOCK:
        cached = _PREPARED_IMAGE_CACHE.get(cache_key)
        if cached is not None:
            _PREPARED_IMAGE_CACHE.move_to_end(cache_key)
            return cached

    try:
        with Image.open(BytesIO(image_bytes)) as loaded:
            pil_format = str(loaded.format or "").strip().upper()
            icc_profile, exif = _extract_safe_image_metadata(loaded)
            loaded.load()
            source_width, source_height = loaded.size
            if source_width <= 0 or source_height <= 0:
                raise ValueError(VIEW_IMAGE_INVALID_MESSAGE)

            target_width, target_height = prompt_image_output_dimensions(
                source_width,
                source_height,
                detail=normalized_detail,
            )
            preservable = pil_format in _PRESERVABLE_PIL_FORMATS
            needs_resize = (target_width, target_height) != (source_width, source_height)

            if needs_resize:
                resized = loaded.resize(
                    (target_width, target_height),
                    Image.Resampling.BILINEAR,
                )
                out_bytes, media_type = _encode_prompt_image(
                    resized,
                    preferred_format=pil_format if preservable else None,
                    icc_profile=icc_profile,
                    exif=exif,
                )
                prepared = PreparedPromptImage(
                    bytes=out_bytes,
                    media_type=media_type,
                    source_width=source_width,
                    source_height=source_height,
                    width=target_width,
                    height=target_height,
                )
            elif preservable:
                media_type = _PIL_FORMAT_TO_MEDIA_TYPE.get(pil_format, "image/png")
                prepared = PreparedPromptImage(
                    bytes=image_bytes,
                    media_type=media_type,
                    source_width=source_width,
                    source_height=source_height,
                    width=source_width,
                    height=source_height,
                )
            else:
                out_bytes, media_type = _encode_prompt_image(
                    loaded,
                    preferred_format=None,
                    icc_profile=icc_profile,
                    exif=exif,
                )
                prepared = PreparedPromptImage(
                    bytes=out_bytes,
                    media_type=media_type,
                    source_width=source_width,
                    source_height=source_height,
                    width=source_width,
                    height=source_height,
                )
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError(VIEW_IMAGE_INVALID_MESSAGE) from exc

    _cache_prepared_image(cache_key, prepared)
    return prepared


class ViewImageTool(BaseTool):
    """View a local image file from disk or an attached execution environment."""

    name = "view_image"
    permission = PermissionLevel.AUTO
    read_only = True
    result_kind = "image_view"
    activity_kind = "imageView"
    display_label = "View image"
    requires_execution_environment = True
    workspace_path_fields = ("path",)
    allow_workspace_root_path = True
    allow_tool_result_path = True
    description = (
        "View a local image file from the filesystem when visual inspection is needed. "
        "Use this for images already available on disk."
    )

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            capability="workspace.read",
            toolset="core",
            exposure="core",
            required_args=("path",),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "additionalProperties": False,
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Local filesystem path to an image file.",
                    },
                    "detail": {
                        "type": "string",
                        "enum": ["high", "original"],
                        "description": (
                            "Image detail level. Defaults to `high`; use `original` "
                            "to preserve exact resolution."
                        ),
                    },
                },
                "required": ["path"],
            },
            output_schema={
                "type": "object",
                "properties": {
                    "image_url": {
                        "type": "string",
                        "description": "Data URL for the loaded image.",
                    },
                    "detail": {
                        "type": "string",
                        "enum": ["high", "original"],
                        "description": (
                            "Image detail hint returned by view_image. Returns `high` "
                            "for default resized behavior or `original` when original "
                            "resolution is preserved."
                        ),
                    },
                },
                "required": ["image_url", "detail"],
                "additionalProperties": False,
            },
        )

    def model_schema_for_policy(self, policy) -> ToolSchema:
        schema = super().model_schema_for_policy(policy)
        if not bool(getattr(policy, "supports_image_detail_original", False)):
            properties = {
                key: value
                for key, value in schema.parameters.get("properties", {}).items()
                if key != "detail"
            }
            schema = replace(
                schema,
                parameters={**schema.parameters, "properties": properties},
            )
        return schema

    def validate_input(self, args: dict[str, Any] | None = None) -> str:
        payload = args or {}
        path_value = payload.get("path")
        if not isinstance(path_value, str) or not path_value.strip():
            return "path must be a non-empty image file path string"
        try:
            normalize_view_image_detail(payload.get("detail"))
        except ValueError as exc:
            return str(exc)
        return ""

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        if not context_supports_image_inputs(context):
            return ToolResult(VIEW_IMAGE_UNSUPPORTED_MESSAGE, is_error=True)

        path_value = str(args.get("path") or "").strip()
        if not path_value:
            return ToolResult("Missing path argument", is_error=True)

        try:
            requested_detail = normalize_view_image_detail(args.get("detail"))
        except ValueError as exc:
            return ToolResult(str(exc), is_error=True)

        effective_detail = resolve_view_image_detail(
            requested_detail,
            supports_original=context_supports_original_image_detail(context),
        )

        from backend.workspace.executor_service import ExecutorWorkspaceService, uses_executor_io

        if uses_executor_io(context):
            try:
                async with ExecutorWorkspaceService(context) as service:
                    resolved = service.resolve(path_value)
                    if not service.scope.resolve_access(resolved.uri).can_read:
                        return ToolResult(
                            f"unable to read image at `{resolved.native}`: permission denied by sandbox policy",
                            is_error=True,
                        )
                    try:
                        canonical = service.resolve(
                            await service.filesystem.canonicalize(resolved.uri, sandbox=service.sandbox)
                        )
                    except FileNotFoundError:
                        return ToolResult(
                            f"unable to locate image at `{resolved.native}`: file does not exist",
                            is_error=True,
                        )
                    if not service.scope.resolve_access(canonical.uri).can_read:
                        return ToolResult(
                            f"unable to read image at `{resolved.native}`: permission denied by sandbox policy",
                            is_error=True,
                        )
                    metadata = await service.metadata(canonical)
                    if metadata is None:
                        return ToolResult(
                            f"unable to locate image at `{resolved.native}`: file does not exist",
                            is_error=True,
                        )
                    if not metadata["isFile"]:
                        return ToolResult(
                            f"image path `{resolved.native}` is not a file",
                            is_error=True,
                        )
                    size = int(metadata.get("size") or 0)
                    if size > MAX_FILE_READ_BYTES:
                        return ToolResult(
                            f"Image is too large ({size} bytes); limit is {MAX_FILE_READ_BYTES} bytes",
                            is_error=True,
                        )
                    image_bytes = await service.read_bytes(canonical)
                    display = resolved.native
                    image_name = resolved.name or canonical.name
            except Exception as exc:
                return ToolResult(
                    f"unable to read image at `{path_value}`: {exc}",
                    is_error=True,
                )
        else:
            try:
                resolved_path = _resolve_path(
                    path_value,
                    context,
                    allow_workspace_escape=_is_bypass_mode(context),
                    allow_tool_result_root=True,
                    allow_declared_read_root=True,
                    allow_current_plan_file=True,
                )
            except PathTraversalError as exc:
                return ToolResult(str(exc), is_error=True)

            def _read_local_image() -> tuple[str | None, bytes | None]:
                try:
                    stat_result = resolved_path.stat()
                except FileNotFoundError:
                    return f"unable to locate image at `{resolved_path}`: file does not exist", None
                except OSError as exc:
                    return f"unable to read image at `{resolved_path}`: {exc}", None
                import stat as _stat

                if not _stat.S_ISREG(stat_result.st_mode):
                    return f"image path `{resolved_path}` is not a file", None
                if stat_result.st_size > MAX_FILE_READ_BYTES:
                    return f"Image is too large ({stat_result.st_size} bytes); limit is {MAX_FILE_READ_BYTES} bytes", None
                try:
                    return None, resolved_path.read_bytes()
                except OSError as exc:
                    return f"unable to read image at `{resolved_path}`: {exc}", None

            error_msg, image_bytes = await to_thread_cancel_safe(_read_local_image)
            if error_msg is not None or image_bytes is None:
                return ToolResult(error_msg or f"unable to read image at `{resolved_path}`", is_error=True)
            display = str(resolved_path)
            image_name = resolved_path.name

        try:
            prepared = await to_thread_cancel_safe(
                prepare_image_for_prompt,
                image_bytes,
                detail=effective_detail,
            )
        except ValueError as exc:
            return ToolResult(str(exc), is_error=True)

        media_type = prepared.media_type
        encoded = base64.b64encode(prepared.bytes).decode("ascii")
        return ToolResult(
            content=f"Loaded image: {display}",
            display_summary=display,
            result_kind=self.result_kind,
            output_files=[
                {
                    "path": display,
                    "name": image_name,
                    "mime_type": media_type,
                    "size": len(prepared.bytes),
                    "is_image": True,
                }
            ],
            images=[
                {
                    "media_type": media_type,
                    "data": encoded,
                    "detail": effective_detail,
                }
            ],
            runtime_metadata={
                "code_mode_result": {
                    "image_url": f"data:{media_type};base64,{encoded}",
                    "detail": effective_detail,
                },
                "image_view": {
                    "path": display,
                    "detail": effective_detail,
                    "media_type": media_type,
                    "size": len(prepared.bytes),
                    "width": prepared.width,
                    "height": prepared.height,
                    "source_width": prepared.source_width,
                    "source_height": prepared.source_height,
                },
            },
        )
