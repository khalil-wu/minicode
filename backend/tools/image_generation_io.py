"""Reference and generated image files in the tool's accepted filesystem."""
from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import logging
import os
import stat
from collections import Counter
from io import BytesIO
from pathlib import Path
from typing import Any

from PIL import Image

from backend.atomic_io import atomic_write_bytes
from backend.mcp.result_projection import mcp_output_images
from backend.permissions.context import ToolExecutionContext
from backend.sandbox.policy import sandbox_policy_for_permission_context
from backend.tools.path_resolution import _is_bypass_mode, _resolve_path
from backend.workspace.executor_service import ExecutorWorkspaceService, uses_executor_io

logger = logging.getLogger(__name__)

GENERATED_IMAGE_ARTIFACTS_DIR = "generated_images"
MAX_IMAGE_GENERATION_OUTPUT_HINT_BYTES = 1024
MAX_EXECUTOR_GENERATED_IMAGE_BYTES = 32 * 1024 * 1024
MAX_EXECUTOR_GENERATED_IMAGE_BASE64_BYTES = ((MAX_EXECUTOR_GENERATED_IMAGE_BYTES + 2) // 3) * 4

_SUPPORTED_REFERENCE_MEDIA_TYPES = {
    "PNG": "image/png",
    "JPEG": "image/jpeg",
    "WEBP": "image/webp",
    "GIF": "image/gif",
}


def detect_generated_image_format(b64_data: str) -> tuple[str, str]:
    """Identify GIF vs PNG from base64 magic header (`codex-rs/ext/image-generation/src/artifact.rs:15-31`)."""
    cleaned = str(b64_data or "").strip()
    if cleaned.startswith(("R0lGODdh", "R0lGODlh")):
        return "gif", "image/gif"
    return "png", "image/png"


def _sanitize_artifact_segment(value: str) -> str:
    sanitized = "".join(
        ch if (ch.isascii() and ch.isalnum()) or ch in {"-", "_"} else "_"
        for ch in str(value or "")
    )
    return sanitized or "generated_image"


def image_generation_artifact_path(
    save_root: Path,
    session_id: str,
    call_id: str,
    extension: str,
) -> Path:
    """Return `<save_root>/generated_images/<session_id>/<call_id>.<ext>` (`artifact.rs:34-65`)."""
    ext = "gif" if str(extension).lower().lstrip(".") == "gif" else "png"
    return (
        Path(save_root)
        / GENERATED_IMAGE_ARTIFACTS_DIR
        / _sanitize_artifact_segment(session_id)
        / f"{_sanitize_artifact_segment(call_id)}.{ext}"
    )


def image_generation_output_hint(output_dir: str | Path, output_path: str | Path) -> str | None:
    """Return the model-facing output hint, or None if >1024 bytes (`artifact.rs:68-76`)."""
    hint = (
        f"Generated images are saved to {output_dir} as {output_path} by default.\n"
        "If you need to use a generated image at another path, copy it and leave the original in place unless the user explicitly asks you to delete it.\n"
        "The generated image is already displayed to the user. There is no need to render it in the final response as a Markdown image or file link."
    )
    return hint if len(hint.encode("utf-8")) <= MAX_IMAGE_GENERATION_OUTPUT_HINT_BYTES else None


def local_image_path(value: str, context: ToolExecutionContext, *, write: bool = False) -> Path:
    path = _resolve_path(value, context, allow_workspace_escape=_is_bypass_mode(context), allow_declared_read_root=not write)
    policy = context.sandbox_policy or sandbox_policy_for_permission_context(context.workspace_root, context.permission)
    access = policy.resolve(cwd=context.workspace_root).resolve_access(path)
    if not (access.can_write if write else access.can_read):
        raise PermissionError(f"Image {'write' if write else 'read'} permission denied: {path}")
    return path


async def read_reference_images_with_identities(
    paths: list[str],
    context: ToolExecutionContext,
) -> tuple[list[tuple[str, bytes, str]], list[dict[str, str]]]:
    """Read reference images and compute raw lowercase SHA-256 identities (`tool.rs:665-698`)."""
    images: list[tuple[str, bytes, str]] = []
    identities: list[dict[str, str]] = []
    for value in paths:
        if uses_executor_io(context):
            async with ExecutorWorkspaceService(context) as service:
                path = service.resolve(value)
                if not service.scope.resolve_access(path.uri).can_read:
                    raise PermissionError(f"Image read permission denied: {value}")
                canonical = service.resolve(
                    await service.filesystem.canonicalize(path.uri, sandbox=service.sandbox)
                )
                if not service.scope.resolve_access(canonical.uri).can_read:
                    raise PermissionError(f"Image read permission denied: {value}")
                raw = await service.read_bytes(canonical, limit=50 * 1024 * 1024)
                name = path.name or canonical.name
                display_path = path.native
        else:
            path = local_image_path(value, context)
            raw = await asyncio.to_thread(path.read_bytes)
            name = path.name
            display_path = str(path)
        sha256 = hashlib.sha256(raw).hexdigest()
        try:
            with Image.open(BytesIO(raw)) as image:
                media_type = _SUPPORTED_REFERENCE_MEDIA_TYPES.get(str(image.format or "").upper())
                if media_type is None:
                    raise ValueError(f"Unsupported reference image format: {image.format!r}")
                image.verify()
        except ValueError:
            raise
        except Exception as exc:
            raise ValueError(f"Invalid reference image '{value}': {exc}") from exc
        images.append((name, raw, media_type))
        identities.append({"path": display_path, "sha256": sha256})
    return images, identities


async def read_reference_images(paths: list[str], context: ToolExecutionContext) -> list[tuple[str, bytes, str]]:
    images, _identities = await read_reference_images_with_identities(paths, context)
    return images


async def read_recent_images(context: ToolExecutionContext, count: int) -> list[tuple[str, bytes, str]]:
    """Resolve recent conversation images under their existing attachment owner."""
    if context.run_context is None or context.run_context.context_builder is None:
        raise ValueError("Conversation images are unavailable in this execution context")
    builder = context.run_context.context_builder
    history = tuple(builder._history)

    def collect() -> list[tuple[str, bytes, str]]:
        found: list[tuple[str, bytes, str]] = []
        generated_aliases: Counter[str] = Counter()
        for message in reversed(history):
            images_by_id = {item["artifact_id"]: item for item in message.images if item.get("artifact_id")}
            candidates = []
            for ref in message.attachment_refs:
                if ref.get("kind") != "image":
                    continue
                candidates.append({"reference": ref, "image": images_by_id.pop(ref["artifact_id"], None)})
            candidates.extend(item for item in message.images
                if not item.get("artifact_id") or item["artifact_id"] in images_by_id)
            for output in (message.mcp_output, message.code_mode_output, message.history_notes_output, message.native_tool_output):
                if output is not None:
                    candidates.extend(mcp_output_images(output))
            for item in message.provider_items:
                if item.get("type") == "image_generation_call" and item.get("result"):
                    candidates.append({"data": item["result"], "media_type": "image/png", "generated_result": True})
            for candidate in reversed(candidates):
                ref = candidate.get("reference")
                image = candidate.get("image") if ref else candidate
                if ref and (image is None or not image.get("data")):
                    payload = builder._attachment_store.get_payload(
                        ref["artifact_id"], conversation_id=context.conversation_id,
                        workspace_root=str(context.workspace_root or ""),
                    )
                    if payload is None or not payload.get("native_data"):
                        raise ValueError(f"Conversation image is unavailable: {ref['artifact_id']}")
                    image = {"data": payload["native_data"], "media_type": ref.get("media_type") or "image/png"}
                if not image.get("data"):
                    continue
                encoded = image["data"]
                if ref and ref.get("input_source") == "assistant_generated":
                    generated_aliases[encoded] += 1
                elif (message.name == "generate_image" or image.get("generated_result")) and generated_aliases[encoded]:
                    generated_aliases[encoded] -= 1
                    continue
                try:
                    raw = base64.b64decode(encoded, validate=True)
                    with Image.open(BytesIO(raw)) as decoded:
                        media_type = _SUPPORTED_REFERENCE_MEDIA_TYPES.get(str(decoded.format or "").upper())
                        if media_type is None:
                            raise ValueError(f"Unsupported conversation image format: {decoded.format!r}")
                        decoded.verify()
                except ValueError:
                    raise
                except (binascii.Error, Exception) as exc:
                    raise ValueError(f"Invalid conversation image data: {exc}") from exc
                found.append((f"image-{len(found) + 1}.{media_type.split('/')[1]}", raw, media_type))
                if len(found) == count:
                    return list(reversed(found))
        raise ValueError(f"Requested the last {count} conversation images, but only {len(found)} were available")

    return await asyncio.to_thread(collect)


async def prepare_image_output(value: str, context: ToolExecutionContext) -> None:
    if uses_executor_io(context):
        async with ExecutorWorkspaceService(context) as service:
            path = service.resolve(value)
            if not service.scope.resolve_access(path.uri).can_write:
                raise PermissionError(f"Image write permission denied: {value}")
            exists = await service.metadata(path) is not None
    else:
        exists = local_image_path(value, context, write=True).exists()
    if exists:
        raise FileExistsError(f"Image output already exists; choose a new path: {value}")


async def save_image_output(value: str, image_data: str, context: ToolExecutionContext) -> str:
    raw = base64.b64decode(image_data, validate=True)
    if uses_executor_io(context):
        async with ExecutorWorkspaceService(context) as service:
            path = service.resolve(value)
            if not service.scope.resolve_access(path.uri).can_write:
                raise PermissionError(f"Image write permission denied: {value}")
            async with service.mutate([path]):
                if await service.metadata(path) is not None:
                    raise FileExistsError(f"Image output already exists; choose a new path: {value}")
                await service.write_bytes(path, raw)
            return path.native
    else:
        path = local_image_path(value, context, write=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        await asyncio.to_thread(atomic_write_bytes, path, raw, overwrite=False)
        return str(path)


def _assert_real_local_directory(directory: Path) -> None:
    """Verify `directory` is a real non-symlink directory (`tool.rs:448-455`)."""
    try:
        st = directory.lstat()
    except OSError as exc:
        raise PermissionError(f"generated image directory is unavailable: {exc}") from exc
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        raise PermissionError("generated image directory is not a real directory")


def _ensure_real_local_directory(directory: Path) -> None:
    """Create `directory` without ever creating subdirectories through a symlinked parent."""
    if os.path.lexists(directory):
        _assert_real_local_directory(directory)
        return
    directory.mkdir(parents=False, exist_ok=True)
    _assert_real_local_directory(directory)


def _write_local_no_overwrite(path: Path, raw: bytes) -> None:
    if os.path.lexists(path):
        raise FileExistsError("generated image destination already exists")
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(str(path), flags, 0o644)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(raw)
    except BaseException:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise


async def save_default_generated_image(
    image_data: str,
    context: ToolExecutionContext | None,
    *,
    session_id: str,
    call_id: str,
    save_root: Path | None = None,
) -> tuple[str, str] | None:
    """Persist generated image by default with 32 MiB, symlink-dir, and AlreadyExists guards (`tool.rs:362-490`).

    Returns `(output_dir, saved_path)` on success, or `None` on non-fatal save failure.
    """
    cleaned = str(image_data or "").strip()
    ext, _mime = detect_generated_image_format(cleaned)
    try:
        if save_root is not None:
            if len(cleaned) > MAX_EXECUTOR_GENERATED_IMAGE_BASE64_BYTES:
                raise ValueError("generated image exceeds the executor file size limit")
            raw = base64.b64decode(cleaned, validate=True)
            if len(raw) > MAX_EXECUTOR_GENERATED_IMAGE_BYTES:
                raise ValueError("generated image exceeds the executor file size limit")
            base_root = Path(save_root)
            target = image_generation_artifact_path(base_root, session_id, call_id, ext)
            output_dir = target.parent
            root_dir = base_root / GENERATED_IMAGE_ARTIFACTS_DIR
            await asyncio.to_thread(base_root.mkdir, parents=True, exist_ok=True)
            await asyncio.to_thread(_ensure_real_local_directory, root_dir)
            await asyncio.to_thread(_ensure_real_local_directory, output_dir)
            await asyncio.to_thread(_write_local_no_overwrite, target, raw)
            return str(output_dir), str(target)

        if context is None:
            return None

        if len(cleaned) > MAX_EXECUTOR_GENERATED_IMAGE_BASE64_BYTES:
            raise ValueError("generated image exceeds the executor file size limit")
        raw = base64.b64decode(cleaned, validate=True)
        if len(raw) > MAX_EXECUTOR_GENERATED_IMAGE_BYTES:
            raise ValueError("generated image exceeds the executor file size limit")

        filename = f"{_sanitize_artifact_segment(call_id)}.{ext}"
        if uses_executor_io(context):
            async with ExecutorWorkspaceService(context) as service:
                output_dir_path = service.resolve(GENERATED_IMAGE_ARTIFACTS_DIR)
                target_path = service.resolve(f"{GENERATED_IMAGE_ARTIFACTS_DIR}/{filename}")
                if not service.scope.resolve_access(target_path.uri).can_write:
                    raise PermissionError("generated image directory is not writable in executor scope")
                existing_meta = await service.metadata(output_dir_path)
                if existing_meta is not None:
                    if existing_meta.get("isSymlink") or not existing_meta.get("isDirectory"):
                        raise PermissionError("generated image directory is not a real directory")
                else:
                    await service.filesystem.create_directory(
                        output_dir_path.uri,
                        sandbox=service.sandbox,
                        recursive=False,
                        follow_symlinks=False,
                    )
                parent_meta = await service.filesystem.get_metadata(
                    output_dir_path.uri,
                    sandbox=service.sandbox,
                    follow_symlinks=False,
                )
                if parent_meta.get("isSymlink") or not parent_meta.get("isDirectory"):
                    raise PermissionError("generated image directory is not a real directory")
                async with service.mutate([target_path]):
                    if await service.metadata(target_path) is not None:
                        raise FileExistsError("generated image destination already exists")
                    await service.write_bytes(target_path, raw)
                return output_dir_path.native, target_path.native

        if context.workspace_root is None:
            return None
        workspace = Path(context.workspace_root).expanduser().resolve()
        output_dir = workspace / GENERATED_IMAGE_ARTIFACTS_DIR
        await asyncio.to_thread(_ensure_real_local_directory, output_dir)
        target = local_image_path(str(output_dir / filename), context, write=True)
        await asyncio.to_thread(_write_local_no_overwrite, target, raw)
        return str(output_dir), str(target)
    except Exception as exc:
        logger.warning(
            "Failed to default-save generated image (call_id=%s): %s",
            call_id,
            exc,
        )
        return None
