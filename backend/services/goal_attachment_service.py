"""Goal attachment and long-objective disk materialization aligned with Codex rDNP."""

from __future__ import annotations

import base64
import binascii
import json
import os
import re
import shutil
import urllib.parse
from pathlib import Path
from typing import Any, Sequence
from uuid import uuid4

from backend.atomic_io import atomic_write_text
from backend.config import DATA_ROOT
from backend.owner_scope import canonical_workspace_root
from backend.services.chat_api_service import ChatApiServiceError

GOAL_ATTACHMENT_DATA_DIR = DATA_ROOT / "attachments"
GOAL_OBJECTIVE_MAX_CHARS = 4000
GOAL_OBJECTIVE_FILE_PREFIX = "Read the Codex goal objective file at "
GOAL_OBJECTIVE_FILE_SUFFIX = " before continuing."
GOAL_OBJECTIVE_FILENAME = "goal-objective.md"
GOAL_OWNER_MANIFEST = ".goal-owner.json"
_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)


def _goal_root(base_dir: Path | None = None) -> Path:
    return (base_dir or GOAL_ATTACHMENT_DATA_DIR).expanduser().resolve(strict=False)


def _read_owner_manifest(directory: Path) -> dict[str, str] | None:
    if directory.is_symlink() or not directory.is_dir():
        return None
    manifest_path = directory / GOAL_OWNER_MANIFEST
    if manifest_path.is_symlink() or not manifest_path.is_file():
        return None
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    owner = str(payload.get("conversation_id") or "").strip()
    if not owner:
        return None
    return {
        "conversation_id": owner,
        "workspace_root": str(payload.get("workspace_root") or ""),
    }


def _owner_matches(
    manifest: dict[str, str],
    *,
    conversation_id: str,
    workspace_root: str | Path | None,
) -> bool:
    clean_conv = str(conversation_id or "").strip()
    if not clean_conv or manifest["conversation_id"] != clean_conv:
        return False
    try:
        expected_ws = canonical_workspace_root(workspace_root)
    except ValueError:
        return False
    return manifest["workspace_root"] == expected_ws


def extract_goal_objective_file_path(objective: str) -> str | None:
    text = str(objective or "")
    if not text.startswith(GOAL_OBJECTIVE_FILE_PREFIX) or not text.endswith(GOAL_OBJECTIVE_FILE_SUFFIX):
        return None
    raw_path = text[len(GOAL_OBJECTIVE_FILE_PREFIX) : len(text) - len(GOAL_OBJECTIVE_FILE_SUFFIX)]
    return raw_path if raw_path else None


def is_goal_attachment_storage_path(
    path: str | Path,
    *,
    base_dir: Path | None = None,
) -> bool:
    """Return True if *path* points anywhere inside the goal attachment storage root."""
    try:
        candidate = Path(path).expanduser()
        resolved = candidate.resolve(strict=False)
        root = _goal_root(base_dir)
        resolved.relative_to(root)
        return True
    except (OSError, RuntimeError, ValueError):
        return False


def is_goal_attachment_path(
    path: str | Path,
    *,
    conversation_id: str = "",
    workspace_root: str | Path | None = None,
    base_dir: Path | None = None,
) -> bool:
    """Return True if *path* is an owner-bound materialized goal attachment file."""
    try:
        candidate = Path(path).expanduser()
        if candidate.is_symlink():
            return False
        resolved = candidate.resolve()
        root = _goal_root(base_dir)
        if not resolved.is_file() or resolved.name == GOAL_OWNER_MANIFEST:
            return False
        directory = resolved.parent
        if directory.parent != root or not _UUID_RE.fullmatch(directory.name):
            return False
        manifest = _read_owner_manifest(directory)
        if manifest is None:
            return False
        return _owner_matches(
            manifest,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
        )
    except (OSError, RuntimeError, ValueError):
        return False


def _image_extension(*, filename: str = "", media_type: str = "", data_url: str = "") -> str:
    match = re.search(r"\.([a-z0-9]{1,8})$", str(filename or "").strip(), re.IGNORECASE)
    if match:
        return match.group(1).lower()
    clean_media = str(media_type or "").split(";", 1)[0].strip().lower()
    if not clean_media and data_url:
        url_match = re.match(r"^data:([^;,]+)", data_url, re.IGNORECASE)
        if url_match:
            clean_media = url_match.group(1).strip().lower()
    if clean_media.startswith("image/"):
        subtype = clean_media.split("/", 1)[1].split("+", 1)[0]
        if subtype == "jpeg":
            return "jpg"
        cleaned = re.sub(r"[^a-z0-9]", "", subtype)[:8]
        if cleaned:
            return cleaned
    return "png"


def _decode_data_url_bytes(data_url: str) -> tuple[bytes, str]:
    match = re.match(r"^data:([^,]*?)(;base64)?,(.*)$", data_url, re.IGNORECASE | re.DOTALL)
    if not match:
        raise ChatApiServiceError(400, "Unable to decode goal image")
    meta, is_base64, body = match.group(1), match.group(2), match.group(3)
    media_type = meta.split(";", 1)[0].strip().lower()
    if is_base64:
        try:
            return base64.b64decode(body, validate=True), media_type
        except (binascii.Error, ValueError) as exc:
            raise ChatApiServiceError(400, "Unable to decode goal image") from exc
    return urllib.parse.unquote(body).encode("utf-8"), media_type


def _append_section(objective: str, header: str, lines: Sequence[str]) -> str:
    if not lines:
        return objective
    prefix = f"{objective}\n\n" if objective else ""
    return f"{prefix}{header}\n" + "\n".join(lines)


def materialize_goal_draft(
    *,
    conversation_id: str,
    workspace_root: str = "",
    objective: str = "",
    pasted_text_attachments: Sequence[dict[str, Any]] = (),
    image_attachments: Sequence[dict[str, Any]] = (),
    attachment_store: Any = None,
    base_dir: Path | None = None,
) -> dict[str, Any]:
    """Materialize goal images, pasted text, and >4000-char objectives per Codex rDNP.KA."""
    clean_conversation = str(conversation_id or "").strip()
    if not clean_conversation:
        raise ChatApiServiceError(400, "conversation_id is required.")
    try:
        canonical_ws = canonical_workspace_root(workspace_root)
    except ValueError as exc:
        raise ChatApiServiceError(400, str(exc)) from exc

    trimmed = str(objective or "").strip()
    if not trimmed and not pasted_text_attachments and not image_attachments:
        raise ChatApiServiceError(400, "Goal objective must not be empty")

    pasted_files: list[tuple[str, bytes]] = []
    for index, item in enumerate(pasted_text_attachments, start=1):
        artifact_id = str(item.get("artifact_id") or "").strip()
        raw_base64 = item.get("contents_base64")
        raw_text = item.get("content")
        data: bytes
        if artifact_id and attachment_store is not None:
            payload = attachment_store.get_payload(
                artifact_id,
                conversation_id=clean_conversation,
                workspace_root=str(workspace_root or ""),
            )
            if payload is None:
                raise ChatApiServiceError(404, "Goal pasted text attachment was not found in this conversation.")
            native_data = payload.get("native_data")
            if isinstance(native_data, str) and native_data:
                try:
                    data = base64.b64decode(native_data, validate=True)
                except (binascii.Error, ValueError) as exc:
                    raise ChatApiServiceError(500, "Stored pasted text attachment is invalid.") from exc
            else:
                data = str(payload.get("content") or "").encode("utf-8")
        elif isinstance(raw_base64, str) and raw_base64:
            try:
                data = base64.b64decode(raw_base64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ChatApiServiceError(400, "Invalid base64 in pasted text attachment.") from exc
        elif isinstance(raw_text, str):
            data = raw_text.encode("utf-8")
        else:
            raise ChatApiServiceError(400, f"Goal pasted text attachment #{index} has no content.")
        pasted_files.append((f"pasted-text-{index}.txt", data))

    local_images: list[tuple[int, str, bytes]] = []
    remote_image_urls: list[tuple[int, str]] = []
    for position, item in enumerate(image_attachments, start=1):
        remote_url = str(item.get("url") or "").strip()
        if re.match(r"^https?://", remote_url, re.IGNORECASE):
            remote_image_urls.append((position, remote_url))
            continue

        artifact_id = str(item.get("artifact_id") or "").strip()
        data_url = str(item.get("data_url") or "").strip()
        raw_base64 = item.get("contents_base64")
        filename = str(item.get("filename") or "").strip()
        media_type = str(item.get("media_type") or "").strip()

        if artifact_id and attachment_store is not None:
            payload = attachment_store.get_payload(
                artifact_id,
                conversation_id=clean_conversation,
                workspace_root=str(workspace_root or ""),
            )
            if payload is None:
                raise ChatApiServiceError(404, "Goal image attachment was not found in this conversation.")
            native_data = payload.get("native_data")
            if not isinstance(native_data, str) or not native_data:
                raise ChatApiServiceError(400, f"Goal image attachment '{filename or artifact_id}' has no binary content.")
            try:
                image_bytes = base64.b64decode(native_data, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ChatApiServiceError(500, "Stored goal image attachment is invalid.") from exc
            attachment_meta = (payload.get("metadata") or {}).get("attachment") or {}
            if not filename:
                filename = str(attachment_meta.get("file_name") or "").strip()
            if not media_type:
                media_type = str(attachment_meta.get("media_type") or "").strip()
        elif data_url.startswith("data:"):
            image_bytes, detected_media = _decode_data_url_bytes(data_url)
            if not media_type:
                media_type = detected_media
        elif isinstance(raw_base64, str) and raw_base64:
            try:
                image_bytes = base64.b64decode(raw_base64, validate=True)
            except (binascii.Error, ValueError) as exc:
                raise ChatApiServiceError(400, "Invalid base64 in goal image attachment.") from exc
        else:
            raise ChatApiServiceError(400, f"Goal image attachment #{position} has no content.")

        ext = _image_extension(filename=filename, media_type=media_type, data_url=data_url)
        local_images.append((position, f"image-{position}.{ext}", image_bytes))

    created_dir: Path | None = None
    root = _goal_root(base_dir)

    def ensure_dir() -> Path:
        nonlocal created_dir
        if created_dir is not None:
            return created_dir
        root.mkdir(parents=True, exist_ok=True)
        directory = (root / str(uuid4())).resolve(strict=False)
        directory.mkdir(parents=True, exist_ok=False)
        created_dir = directory
        atomic_write_text(
            directory / GOAL_OWNER_MANIFEST,
            json.dumps(
                {
                    "conversation_id": clean_conversation,
                    "workspace_root": canonical_ws,
                },
                ensure_ascii=False,
                indent=2,
            ),
        )
        return directory

    def write_file_in_dir(filename: str, data: bytes) -> Path:
        directory = ensure_dir()
        target = (directory / filename).resolve(strict=False)
        if target.parent != directory:
            raise ChatApiServiceError(400, "Invalid goal attachment filename.")
        tmp_path = directory / f".tmp-{uuid4().hex}-{filename}"
        tmp_path.write_bytes(data)
        os.replace(tmp_path, target)
        return target

    try:
        pasted_lines: list[str] = []
        for filename, data in pasted_files:
            written = write_file_in_dir(filename, data)
            pasted_lines.append(f"- pasted text file: {written}. Read this file before continuing.")
        next_objective = _append_section(trimmed, "Referenced pasted text files:", pasted_lines)

        image_lines: list[str] = []
        for position, filename, image_bytes in local_images:
            written = write_file_in_dir(filename, image_bytes)
            image_lines.append(f"- [Image #{position}]: {written}")
        next_objective = _append_section(next_objective, "Referenced image files:", image_lines)

        remote_lines = [f"- [Image #{position}]: {url}" for position, url in remote_image_urls]
        next_objective = _append_section(next_objective, "Referenced image URLs:", remote_lines)

        if len(next_objective) <= GOAL_OBJECTIVE_MAX_CHARS:
            return {
                "objective": next_objective,
                "attachment_directory": str(created_dir) if created_dir is not None else None,
            }

        objective_path = write_file_in_dir(GOAL_OBJECTIVE_FILENAME, next_objective.encode("utf-8"))
        reference = f"{GOAL_OBJECTIVE_FILE_PREFIX}{objective_path}{GOAL_OBJECTIVE_FILE_SUFFIX}"
        if len(reference) > GOAL_OBJECTIVE_MAX_CHARS:
            raise ChatApiServiceError(400, "Goal objective file reference exceeds 4000 characters")
        return {
            "objective": reference,
            "attachment_directory": str(created_dir),
        }
    except Exception:
        if created_dir is not None:
            shutil.rmtree(created_dir, ignore_errors=True)
        raise


def resolve_goal_objective(
    *,
    conversation_id: str,
    workspace_root: str = "",
    objective: str,
    base_dir: Path | None = None,
) -> dict[str, Any]:
    """Resolve an objective file reference back into its full text per Codex rDNP.kG."""
    raw_objective = str(objective or "")
    target_str = extract_goal_objective_file_path(raw_objective)
    if target_str is None:
        return {"objective": raw_objective, "materialized": False, "path": None}

    root = _goal_root(base_dir)
    try:
        candidate = Path(target_str).expanduser()
        if candidate.is_symlink():
            return {"objective": raw_objective, "materialized": False, "path": None}
        resolved = candidate.resolve(strict=False)
    except (OSError, RuntimeError, ValueError):
        return {"objective": raw_objective, "materialized": False, "path": None}

    directory = resolved.parent
    if (
        directory.parent != root
        or not _UUID_RE.fullmatch(directory.name)
        or resolved.name != GOAL_OBJECTIVE_FILENAME
    ):
        return {"objective": raw_objective, "materialized": False, "path": None}

    manifest = _read_owner_manifest(directory)
    if manifest is None or not _owner_matches(
        manifest,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
    ):
        raise ChatApiServiceError(403, "Goal objective file does not belong to this conversation.")
    if not resolved.is_file():
        raise ChatApiServiceError(404, "Materialized goal objective file was not found.")
    try:
        contents = resolved.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as exc:
        raise ChatApiServiceError(500, f"Unable to read goal objective file: {exc}") from exc
    return {
        "objective": contents,
        "materialized": True,
        "path": str(resolved),
    }


def cleanup_goal_attachment_directory(
    *,
    conversation_id: str,
    workspace_root: str = "",
    attachment_directory: str,
    base_dir: Path | None = None,
) -> bool:
    """Remove an orphaned owner-bound goal attachment directory per Codex rDNP.fF."""
    clean_dir = str(attachment_directory or "").strip()
    if not clean_dir:
        return False
    root = _goal_root(base_dir)
    try:
        candidate = Path(clean_dir).expanduser()
        if candidate.is_symlink():
            return False
        resolved = candidate.resolve(strict=False)
    except (OSError, RuntimeError, ValueError):
        return False
    if resolved.parent != root or not _UUID_RE.fullmatch(resolved.name):
        return False
    manifest = _read_owner_manifest(resolved)
    if manifest is None or not _owner_matches(
        manifest,
        conversation_id=conversation_id,
        workspace_root=workspace_root,
    ):
        return False
    shutil.rmtree(resolved, ignore_errors=True)
    return True


def cleanup_goal_attachments_for_conversation(
    *,
    conversation_id: str,
    workspace_root: str | Path | None = None,
    goal: dict[str, Any] | None = None,
    base_dir: Path | None = None,
) -> int:
    """Remove all owner-bound materialized goal attachment directories for a conversation."""
    clean_conv = str(conversation_id or "").strip()
    if not clean_conv:
        return 0
    ws_str = str(workspace_root or "")
    removed_dirs: set[Path] = set()
    removed = 0

    if isinstance(goal, dict):
        obj_path = extract_goal_objective_file_path(str(goal.get("text") or ""))
        if obj_path:
            candidate_dir = Path(obj_path).expanduser().parent
            if cleanup_goal_attachment_directory(
                conversation_id=clean_conv,
                workspace_root=ws_str,
                attachment_directory=str(candidate_dir),
                base_dir=base_dir,
            ):
                removed += 1
                removed_dirs.add(candidate_dir.resolve(strict=False))

    root = _goal_root(base_dir)
    if not root.is_dir():
        return removed
    try:
        entries = list(root.iterdir())
    except OSError:
        return removed
    for entry in entries:
        if entry.is_symlink() or not entry.is_dir() or not _UUID_RE.fullmatch(entry.name):
            continue
        resolved_entry = entry.resolve(strict=False)
        if resolved_entry in removed_dirs:
            continue
        manifest = _read_owner_manifest(resolved_entry)
        if manifest is None:
            continue
        if manifest["conversation_id"] != clean_conv:
            continue
        if ws_str and not _owner_matches(
            manifest,
            conversation_id=clean_conv,
            workspace_root=ws_str,
        ):
            continue
        shutil.rmtree(resolved_entry, ignore_errors=True)
        removed += 1
    return removed
