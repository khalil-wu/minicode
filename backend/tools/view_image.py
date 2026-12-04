"""Codex-aligned view_image tool and shared image validation helpers."""
from __future__ import annotations

import base64
from dataclasses import replace
from io import BytesIO
from pathlib import Path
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
VIEW_IMAGE_INVALID_MESSAGE = "image could not be decoded as a supported image"
VALID_IMAGE_DETAILS = frozenset({"high", "original"})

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
            media_type = await to_thread_cancel_safe(
                verify_and_classify_image,
                image_bytes,
                fallback_path=display,
            )
        except ValueError as exc:
            return ToolResult(str(exc), is_error=True)

        encoded = base64.b64encode(image_bytes).decode("ascii")
        return ToolResult(
            content=f"Loaded image: {display}",
            display_summary=display,
            result_kind=self.result_kind,
            output_files=[
                {
                    "path": display,
                    "name": image_name,
                    "mime_type": media_type,
                    "size": len(image_bytes),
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
                    "size": len(image_bytes),
                },
            },
        )
