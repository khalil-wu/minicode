"""Deterministic conversation-scoped local file staging for user-uploaded attachments."""
from __future__ import annotations

import base64
import binascii
import hashlib
import os
import re
import shutil
import stat
from collections.abc import Mapping, MutableMapping, Sequence
from pathlib import Path
from typing import Any
from urllib.parse import unquote
from uuid import uuid4

_SAFE_CONV_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
_SAFE_TOKEN_RE = re.compile(r"[^A-Za-z0-9._-]+")
_MIME_EXTENSION_MAP: dict[str, str] = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/bmp": ".bmp",
    "image/tiff": ".tiff",
    "image/svg+xml": ".svg",
    "image/x-icon": ".ico",
    "image/heic": ".heic",
    "image/heif": ".heif",
    "image/avif": ".avif",
    "application/pdf": ".pdf",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/ogg": ".ogg",
    "audio/flac": ".flac",
    "audio/mp4": ".m4a",
    "audio/aac": ".aac",
    "audio/webm": ".webm",
    "text/plain": ".txt",
    "text/markdown": ".md",
    "text/csv": ".csv",
    "text/html": ".html",
    "application/json": ".json",
}


def conversation_uploads_root(base_dir: str | Path | None = None) -> Path:
    """Return ``<CONVERSATION_DATA_DIR>/uploads`` resolved dynamically."""
    if base_dir is not None:
        conv_root = Path(base_dir).expanduser().resolve(strict=False)
    else:
        from backend.conversations import repository as _conv_repo

        conv_root = Path(_conv_repo.CONVERSATION_DATA_DIR).expanduser().resolve(strict=False)
    return (conv_root / "uploads").resolve(strict=False)


def normalize_upload_conversation_id(conversation_id: str | None) -> str | None:
    clean = str(conversation_id or "").strip()
    if not clean or clean in {".", ".."} or "/" in clean or "\\" in clean or "\x00" in clean:
        return None
    if not _SAFE_CONV_ID_RE.fullmatch(clean):
        return None
    return clean


def conversation_uploads_dir(
    conversation_id: str | None,
    *,
    base_dir: str | Path | None = None,
) -> Path | None:
    """Return ``<CONVERSATION_DATA_DIR>/uploads/<conversation_id>`` if ``conversation_id`` is valid."""
    clean_conv = normalize_upload_conversation_id(conversation_id)
    if clean_conv is None:
        return None
    root = conversation_uploads_root(base_dir)
    candidate = root / clean_conv
    if candidate.is_symlink() or candidate.resolve(strict=False) != candidate:
        return None
    return candidate


def is_conversation_upload_storage_path(
    path: str | Path,
    *,
    base_dir: str | Path | None = None,
) -> bool:
    """Return True when *path* points anywhere inside ``<CONVERSATION_DATA_DIR>/uploads``."""
    try:
        candidate = Path(path).expanduser()
        resolved = candidate.resolve(strict=False)
        root = conversation_uploads_root(base_dir)
        resolved.relative_to(root)
        return True
    except (OSError, RuntimeError, ValueError):
        return False


def is_conversation_upload_path(
    path: str | Path,
    *,
    conversation_id: str = "",
    base_dir: str | Path | None = None,
) -> bool:
    """Return True when *path* is a regular non-symlink file owned by *conversation_id*."""
    owner_dir = conversation_uploads_dir(conversation_id, base_dir=base_dir)
    if owner_dir is None:
        return False
    try:
        candidate = Path(path).expanduser()
        if candidate.is_symlink():
            return False
        resolved = candidate.resolve(strict=False)
        if resolved.parent != owner_dir or resolved.name.startswith("."):
            return False
        st = resolved.lstat()
        return stat.S_ISREG(st.st_mode)
    except (OSError, RuntimeError, ValueError):
        return False


def _sanitize_filename(file_name: str, *, media_type: str = "", kind: str = "") -> str:
    raw_name = Path(str(file_name or "").replace("\\", "/")).name.strip()
    stem = Path(raw_name).stem if raw_name else ""
    suffix = Path(raw_name).suffix.lower() if raw_name else ""
    safe_stem = _SAFE_TOKEN_RE.sub("_", stem).strip("._-")[:80] or (
        "image" if kind == "image" or str(media_type).lower().startswith("image/") else "attachment"
    )
    safe_suffix = re.sub(r"[^.a-z0-9]", "", suffix)[:10]
    if not safe_suffix or safe_suffix == ".":
        clean_mime = str(media_type or "").split(";", 1)[0].strip().lower()
        safe_suffix = _MIME_EXTENSION_MAP.get(clean_mime, ".png" if kind == "image" else ".bin")
    return f"{safe_stem}{safe_suffix}"


def _sanitize_attachment_id(raw_id: str, data: bytes) -> str:
    cleaned = _SAFE_TOKEN_RE.sub("_", str(raw_id or "").strip()).strip("._-")[:64]
    if cleaned:
        return cleaned
    return f"inline_{hashlib.sha256(data).hexdigest()[:16]}"


_TEXTUAL_MEDIA_TYPES: frozenset[str] = frozenset({
    "application/json",
    "application/xml",
    "application/javascript",
    "application/x-javascript",
    "application/typescript",
    "application/x-yaml",
    "application/yaml",
    "application/toml",
    "application/sql",
    "application/x-sh",
    "application/x-python-code",
    "image/svg+xml",
})
_BINARY_MEDIA_PREFIXES: tuple[str, ...] = ("image/", "audio/", "video/")
_BINARY_MEDIA_TYPES: frozenset[str] = frozenset({
    "application/pdf",
    "application/octet-stream",
    "application/zip",
    "application/gzip",
    "application/x-tar",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
})


def _is_textual_media_type(media_type: str, kind: str = "") -> bool:
    clean_mime = str(media_type or "").split(";", 1)[0].strip().lower()
    if clean_mime:
        if clean_mime.startswith("text/") or clean_mime in _TEXTUAL_MEDIA_TYPES:
            return True
        if clean_mime.endswith(("+json", "+xml")):
            return True
    clean_kind = str(kind or "").strip().lower()
    return clean_kind in {"text", "code", "markdown"}


def _is_binary_media_type(media_type: str, kind: str = "") -> bool:
    clean_mime = str(media_type or "").split(";", 1)[0].strip().lower()
    if clean_mime in _TEXTUAL_MEDIA_TYPES:
        return False
    if clean_mime and (clean_mime.startswith(_BINARY_MEDIA_PREFIXES) or clean_mime in _BINARY_MEDIA_TYPES):
        return True
    clean_kind = str(kind or "").strip().lower()
    return clean_kind in {"image", "audio", "video", "pdf", "binary"}


def _decode_strict_base64(raw: str) -> bytes | None:
    compact = re.sub(r"[\r\n]+", "", raw.strip())
    if not compact or len(compact) % 4 == 1:
        return None
    padding = "=" * (-len(compact) % 4)
    try:
        return base64.b64decode(compact + padding, validate=True)
    except (binascii.Error, ValueError):
        return None


def decode_inline_attachment_bytes(attachment: Mapping[str, Any]) -> tuple[bytes | None, str]:
    """Extract raw bytes and detected MIME type from inline ``data_url`` / ``data`` / ``contents_base64``."""
    data_url = str(attachment.get("data_url") or attachment.get("image_url") or "").strip()
    if data_url.startswith("data:"):
        match = re.match(r"^data:([^,]*?)(;base64)?,(.*)$", data_url, re.IGNORECASE | re.DOTALL)
        if match:
            meta, is_b64, body = match.group(1), match.group(2), match.group(3)
            mime = meta.split(";", 1)[0].strip().lower()
            if is_b64:
                decoded = _decode_strict_base64(body)
                return decoded, mime
            return unquote(body).encode("utf-8"), mime

    for b64_key in ("data", "contents_base64", "native_data"):
        raw_b64 = attachment.get(b64_key)
        if isinstance(raw_b64, str) and raw_b64.strip():
            cleaned = raw_b64.strip()
            if cleaned.startswith("data:"):
                match = re.match(r"^data:([^,]*?)(;base64)?,(.*)$", cleaned, re.IGNORECASE | re.DOTALL)
                if match and match.group(2):
                    mime = match.group(1).split(";", 1)[0].strip().lower()
                    return _decode_strict_base64(match.group(3)), mime
            decoded = _decode_strict_base64(cleaned)
            if decoded is not None:
                return decoded, str(attachment.get("media_type") or "").strip()
    return None, str(attachment.get("media_type") or "").strip()


def _write_staged_bytes(owner_dir: Path, filename: str, payload: bytes) -> Path | None:
    try:
        owner_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(owner_dir, 0o700)
        except OSError:
            pass
        target = owner_dir / filename
        if target.parent != owner_dir or target.is_symlink():
            return None
        if target.is_file():
            try:
                if target.stat().st_size == len(payload) and target.read_bytes() == payload:
                    return target
            except OSError:
                pass
        tmp_file = owner_dir / f".tmp-{uuid4().hex}-{filename}"
        tmp_file.write_bytes(payload)
        try:
            os.chmod(tmp_file, 0o600)
        except OSError:
            pass
        os.replace(tmp_file, target)
        return target
    except OSError:
        return None


def materialize_attachment_bytes(
    *,
    conversation_id: str,
    attachment_id: str = "",
    file_name: str = "",
    media_type: str = "",
    kind: str = "",
    raw_bytes: bytes,
    base_dir: str | Path | None = None,
) -> Path | None:
    """Deterministically materialize *raw_bytes* under ``<CONVERSATION_DATA_DIR>/uploads/<conversation_id>``."""
    if raw_bytes is None:
        return None
    owner_dir = conversation_uploads_dir(conversation_id, base_dir=base_dir)
    if owner_dir is None:
        return None
    safe_id = _sanitize_attachment_id(attachment_id, raw_bytes)
    safe_name = _sanitize_filename(file_name, media_type=media_type, kind=kind)
    if safe_name.startswith(f"{safe_id}_"):
        staged_filename = safe_name
    else:
        staged_filename = f"{safe_id}_{safe_name}"
    return _write_staged_bytes(owner_dir, staged_filename, raw_bytes)


def materialize_conversation_attachment(
    attachment: Mapping[str, Any],
    *,
    conversation_id: str,
    workspace_root: str | Path | None = "",
    attachment_store: Any = None,
    artifact_store: Any = None,
    raw_bytes: bytes | None = None,
    base_dir: str | Path | None = None,
) -> Path | None:
    """Ensure *attachment* has a deterministic readable local file path for *conversation_id*."""
    owner_dir = conversation_uploads_dir(conversation_id, base_dir=base_dir)
    if owner_dir is None:
        return None

    for key in ("local_path", "path"):
        existing_raw = str(attachment.get(key) or "").strip()
        if raw_bytes is None and existing_raw and is_conversation_upload_path(
            existing_raw,
            conversation_id=conversation_id,
            base_dir=base_dir,
        ):
            resolved = Path(existing_raw).expanduser().resolve(strict=False)
            if isinstance(attachment, MutableMapping):
                attachment["local_path"] = str(resolved)
                attachment["path"] = str(resolved)
            return resolved

    artifact_id = str(
        attachment.get("artifact_id")
        or attachment.get("artifactId")
        or attachment.get("id")
        or ""
    ).strip()
    file_name = str(attachment.get("file_name") or attachment.get("fileName") or attachment.get("filename") or "").strip()
    media_type = str(attachment.get("media_type") or attachment.get("mediaType") or "").strip()
    kind = str(attachment.get("kind") or "").strip()

    resolved_bytes = raw_bytes
    if resolved_bytes is None and artifact_id and attachment_store is not None:
        get_payload = getattr(attachment_store, "get_payload", None)
        if callable(get_payload):
            try:
                stored = get_payload(
                    artifact_id,
                    conversation_id=str(conversation_id or ""),
                    workspace_root=str(workspace_root or ""),
                )
            except (OSError, ValueError, RuntimeError, TypeError):
                stored = None
            if isinstance(stored, Mapping):
                meta_att = ((stored.get("metadata") or {}).get("attachment") or {}) if isinstance(stored.get("metadata"), Mapping) else {}
                if isinstance(meta_att, Mapping):
                    file_name = file_name or str(meta_att.get("file_name") or "").strip()
                    media_type = media_type or str(meta_att.get("media_type") or "").strip()
                    kind = kind or str(meta_att.get("kind") or "").strip()
                    # Forked immutable uploads retain source metadata but own
                    # an explicitly copied file in the target conversation.
                    original_path = str(meta_att.get("local_path") or meta_att.get("path") or "")
                    if original_path and is_conversation_upload_storage_path(original_path, base_dir=base_dir):
                        owned_copy = owner_dir / Path(original_path).name
                        if is_conversation_upload_path(owned_copy, conversation_id=conversation_id, base_dir=base_dir):
                            if isinstance(attachment, MutableMapping):
                                attachment["local_path"] = str(owned_copy)
                                attachment["path"] = str(owned_copy)
                            return owned_copy
                native_b64 = stored.get("native_data")
                if isinstance(native_b64, str) and native_b64.strip():
                    resolved_bytes = _decode_strict_base64(native_b64)
                elif _is_textual_media_type(media_type, kind) and isinstance(stored.get("content"), str):
                    resolved_bytes = stored["content"].encode("utf-8")

    if resolved_bytes is None and artifact_id and artifact_store is not None:
        getter = getattr(artifact_store, "get", None)
        if callable(getter):
            try:
                art = getter(
                    artifact_id,
                    conversation_id=str(conversation_id or ""),
                    workspace_root=str(workspace_root or ""),
                )
            except (OSError, ValueError, RuntimeError, TypeError):
                art = None
            if isinstance(art, Mapping):
                art_content = art.get("content")
                art_data = art.get("data")
                raw_content = art_content if art_content is not None else art_data
                media_type = media_type or str(art.get("media_type") or "").strip()
                art_meta = art.get("metadata") if isinstance(art.get("metadata"), Mapping) else {}
                encoding = str(art.get("encoding") or art_meta.get("encoding") or "").strip().lower()
                explicit_b64 = encoding in {"base64", "b64"} or bool(art.get("is_base64")) or bool(art_meta.get("is_base64"))
                if isinstance(raw_content, bytes):
                    resolved_bytes = raw_content
                elif isinstance(raw_content, str) and raw_content:
                    stripped = raw_content.strip()
                    if stripped.startswith("data:") and ";base64," in stripped[:128].lower():
                        match = re.match(r"^data:([^,]*?);base64,(.*)$", stripped, re.IGNORECASE | re.DOTALL)
                        decoded = _decode_strict_base64(match.group(2)) if match else None
                        if decoded is not None:
                            resolved_bytes = decoded
                            if not media_type and match:
                                media_type = match.group(1).split(";", 1)[0].strip().lower()
                    elif explicit_b64:
                        decoded = _decode_strict_base64(stripped)
                        resolved_bytes = decoded
                    elif _is_textual_media_type(media_type, kind):
                        resolved_bytes = raw_content.encode("utf-8")
                    elif _is_binary_media_type(media_type, kind) or (art_content is None and isinstance(art_data, str)):
                        decoded = _decode_strict_base64(stripped)
                        resolved_bytes = decoded
                    else:
                        resolved_bytes = raw_content.encode("utf-8")

    if resolved_bytes is None:
        inline_bytes, detected_mime = decode_inline_attachment_bytes(attachment)
        if inline_bytes is not None:
            resolved_bytes = inline_bytes
            if not media_type and detected_mime:
                media_type = detected_mime

    if resolved_bytes is None:
        return None

    staged = materialize_attachment_bytes(
        conversation_id=conversation_id,
        attachment_id=artifact_id,
        file_name=file_name,
        media_type=media_type,
        kind=kind,
        raw_bytes=resolved_bytes,
        base_dir=base_dir,
    )
    if staged is not None and isinstance(attachment, MutableMapping):
        attachment["local_path"] = str(staged)
        attachment["path"] = str(staged)
    return staged


def materialize_conversation_attachments(
    attachments: Sequence[Mapping[str, Any]] | None,
    *,
    conversation_id: str,
    workspace_root: str | Path | None = "",
    attachment_store: Any = None,
    artifact_store: Any = None,
    base_dir: str | Path | None = None,
) -> list[dict[str, Any]]:
    """Return copied attachment dicts with deterministic ``path`` / ``local_path`` populated when bytes exist."""
    if not attachments:
        return []
    result: list[dict[str, Any]] = []
    for raw in attachments:
        if not isinstance(raw, Mapping):
            continue
        copied = dict(raw)
        materialize_conversation_attachment(
            copied,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
            attachment_store=attachment_store,
            artifact_store=artifact_store,
            base_dir=base_dir,
        )
        result.append(copied)
    return result


def copy_conversation_uploads(
    source_conversation_id: str,
    target_conversation_id: str,
    *,
    filenames: set[str],
    base_dir: str | Path | None = None,
) -> int:
    """Copy only the uploads whose attachment ownership was granted to a fork."""
    src_dir = conversation_uploads_dir(source_conversation_id, base_dir=base_dir)
    dst_dir = conversation_uploads_dir(target_conversation_id, base_dir=base_dir)
    if src_dir is None or dst_dir is None or src_dir == dst_dir or not src_dir.is_dir():
        return 0
    copied = 0
    try:
        dst_dir.mkdir(parents=True, exist_ok=True)
        for entry in src_dir.iterdir():
            if entry.name not in filenames or entry.name.startswith(".") or entry.is_symlink() or not entry.is_file():
                continue
            target = dst_dir / entry.name
            if not target.exists():
                shutil.copy2(entry, target)
                copied += 1
    except OSError:
        return copied
    return copied
