"""Allowlisted file CRUD operations for editable installed/local plugins."""
from __future__ import annotations

import errno
import hashlib
import mimetypes
import os
from pathlib import Path
import shutil
import stat
import tempfile
from typing import Any

from backend.atomic_io import atomic_write_text
from backend.config import DATA_ROOT, STATE_ROOT
from backend.plugins.manager import BUNDLED_MARKETPLACE_ROOT, PluginManager
from backend.services.plugin_settings_service import PluginSettingsError
from backend.workspace import trust as _workspace_trust

MAX_PLUGIN_FILE_BYTES = 1024 * 1024  # 1 MiB per text file
MAX_PLUGIN_RAW_DOWNLOAD_BYTES = 25 * 1024 * 1024  # 25 MiB per raw file download
MAX_PLUGIN_FILES = 200
MAX_TREE_DEPTH = 8


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _allowed_plugin_parent_roots() -> tuple[Path, ...]:
    import backend.config as _cfg

    candidates = (
        Path(_cfg.STATE_ROOT) / "extensions" / "plugins",
        Path(_cfg.DATA_ROOT) / "extensions" / "plugins",
        Path(STATE_ROOT) / "extensions" / "plugins",
        Path(DATA_ROOT) / "extensions" / "plugins",
    )
    resolved: list[Path] = []
    seen: set[Path] = set()
    for candidate in candidates:
        try:
            r = candidate.expanduser().resolve()
        except OSError:
            continue
        if r not in seen:
            seen.add(r)
            resolved.append(r)
    return tuple(resolved)


def _check_no_symlink_escape(root: Path, raw_target: Path) -> Path:
    """Reject any symlink component inside `root` or resolving outside `root`."""
    try:
        rel = raw_target.relative_to(root)
    except ValueError as exc:
        raise PluginSettingsError("Path escapes plugin directory.", status_code=400) from exc
    cursor = root
    for part in rel.parts:
        cursor = cursor / part
        if cursor.is_symlink():
            raise PluginSettingsError("Symbolic links inside editable plugin directories are forbidden.", status_code=403)
    resolved = raw_target.resolve()
    if resolved != root and not _is_within(resolved, root):
        raise PluginSettingsError("Path escapes plugin directory.", status_code=403)
    return resolved


def resolve_editable_plugin_root(
    plugin_id: str,
    *,
    config_stack: Any,
    workspace_root: Path | None = None,
    require_writable: bool = True,
) -> tuple[str, Path, bool]:
    """Resolve an installed/local plugin root strictly within allowlisted locations."""
    clean_id = str(plugin_id or "").strip()
    if not clean_id or "/" in clean_id or "\\" in clean_id or "\x00" in clean_id:
        raise PluginSettingsError("Invalid plugin identifier.", status_code=400)

    manager = PluginManager(config_stack=config_stack, workspace_root=workspace_root)
    entry = manager.resolve(clean_id, require_enabled=False)
    if entry is None:
        snap = manager.snapshot()
        entry = next(
            (
                item
                for item in snap.plugins
                if isinstance(item, dict)
                and (item.get("id") == clean_id or item.get("name") == clean_id)
            ),
            None,
        )
    if entry is None:
        raise PluginSettingsError(f"Installed plugin '{clean_id}' not found.", status_code=404)

    raw_path_str = str(entry.get("path") or "").strip()
    if not raw_path_str:
        raise PluginSettingsError(f"Plugin '{clean_id}' has no local directory.", status_code=404)
    raw_root = Path(raw_path_str).expanduser()
    if raw_root.is_symlink():
        raise PluginSettingsError("Refusing to edit symlinked plugin root.", status_code=403)
    plugin_root = raw_root.resolve()
    if not plugin_root.is_dir():
        raise PluginSettingsError(f"Plugin directory does not exist: {plugin_root}", status_code=404)

    bundled_root = BUNDLED_MARKETPLACE_ROOT.resolve()
    is_bundled = plugin_root == bundled_root or _is_within(plugin_root, bundled_root)
    allowed_parents = _allowed_plugin_parent_roots()
    in_installed_store = any(
        plugin_root != parent and _is_within(plugin_root, parent)
        for parent in allowed_parents
    )
    in_trusted_workspace = (not is_bundled) and _workspace_trust.is_workspace_trusted(plugin_root)
    editable = (not is_bundled) and (in_installed_store or in_trusted_workspace)

    if require_writable and not editable:
        raise PluginSettingsError(
            "Bundled or untrusted plugin directories are read-only.",
            status_code=403,
        )
    resolved_id = str(entry.get("id") or clean_id)
    return resolved_id, plugin_root, editable


def _resolve_relative_plugin_path(plugin_root: Path, relative_path: str, *, allow_root: bool = False) -> tuple[str, Path]:
    raw = str(relative_path or "").strip().replace("\\", "/")
    if "\x00" in raw:
        raise PluginSettingsError("Null bytes are not allowed in plugin paths.", status_code=400)
    if raw in {"", "."}:
        if allow_root:
            return "", plugin_root
        raise PluginSettingsError("Relative file path is required.", status_code=400)
    if raw.startswith("/") or (len(raw) >= 2 and raw[1] == ":"):
        raise PluginSettingsError("Plugin file paths must be relative.", status_code=400)
    segments = [seg for seg in raw.split("/") if seg not in {"", "."}]
    if not segments or any(seg == ".." for seg in segments):
        raise PluginSettingsError("Path traversal ('..') is forbidden.", status_code=400)
    normalized_rel = "/".join(segments)
    raw_target = plugin_root.joinpath(*segments)
    resolved = _check_no_symlink_escape(plugin_root, raw_target)
    return normalized_rel, resolved


def _file_etag(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _count_plugin_entries(plugin_root: Path) -> int:
    total = 0
    for dirpath, dirnames, filenames in os.walk(plugin_root, followlinks=False):
        dirnames[:] = [d for d in dirnames if not (Path(dirpath) / d).is_symlink()]
        total += len(dirnames) + len(filenames)
        if total > MAX_PLUGIN_FILES:
            return total
    return total


def list_plugin_files_tree(
    plugin_id: str,
    *,
    config_stack: Any,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    resolved_id, plugin_root, editable = resolve_editable_plugin_root(
        plugin_id,
        config_stack=config_stack,
        workspace_root=workspace_root,
        require_writable=False,
    )
    entries: list[dict[str, Any]] = []

    def walk(current_dir: Path, rel_prefix: str, depth: int) -> None:
        if depth > MAX_TREE_DEPTH or len(entries) >= MAX_PLUGIN_FILES:
            return
        try:
            children = sorted(
                current_dir.iterdir(),
                key=lambda item: (not item.is_dir(), item.name.lower()),
            )
        except OSError:
            return
        for child in children:
            if len(entries) >= MAX_PLUGIN_FILES:
                return
            if child.is_symlink():
                continue
            rel = f"{rel_prefix}/{child.name}" if rel_prefix else child.name
            is_dir = child.is_dir()
            size_bytes = 0
            if not is_dir:
                try:
                    size_bytes = child.stat().st_size
                except OSError:
                    size_bytes = 0
            entries.append({
                "path": rel,
                "name": child.name,
                "is_dir": is_dir,
                "size_bytes": size_bytes,
                "depth": depth,
            })
            if is_dir:
                walk(child, rel, depth + 1)

    walk(plugin_root, "", 0)
    return {
        "plugin_id": resolved_id,
        "root": str(plugin_root),
        "editable": editable,
        "files": entries,
    }


def read_plugin_file(
    plugin_id: str,
    relative_path: str,
    *,
    config_stack: Any,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    resolved_id, plugin_root, editable = resolve_editable_plugin_root(
        plugin_id,
        config_stack=config_stack,
        workspace_root=workspace_root,
        require_writable=False,
    )
    rel, target = _resolve_relative_plugin_path(plugin_root, relative_path)
    if not target.is_file():
        raise PluginSettingsError(f"Plugin file not found: {rel}", status_code=404)
    st = target.stat()
    if st.st_size > MAX_PLUGIN_FILE_BYTES:
        raise PluginSettingsError(f"Plugin file exceeds 1 MiB editor limit ({st.st_size} bytes).", status_code=413)
    raw_bytes = target.read_bytes()
    try:
        content = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise PluginSettingsError("Binary or non-UTF-8 plugin files cannot be edited as text.", status_code=415) from exc
    etag = _file_etag(raw_bytes)
    return {
        "plugin_id": resolved_id,
        "path": rel,
        "editable": editable,
        "content": content,
        "size_bytes": len(raw_bytes),
        "etag": etag,
        "content_hash": etag,
        "mtime_ns": st.st_mtime_ns,
    }


def read_plugin_file_raw(
    plugin_id: str,
    relative_path: str,
    *,
    config_stack: Any,
    workspace_root: Path | None = None,
) -> tuple[str, str, bytes]:
    """Read raw bytes of a single file inside an installed/local plugin directory."""
    _, plugin_root, _ = resolve_editable_plugin_root(
        plugin_id,
        config_stack=config_stack,
        workspace_root=workspace_root,
        require_writable=False,
    )
    rel, target = _resolve_relative_plugin_path(plugin_root, relative_path)
    _check_no_symlink_escape(plugin_root, plugin_root / rel)
    if not target.is_file():
        raise PluginSettingsError(f"Plugin file not found: {rel}", status_code=404)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(target, flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise PluginSettingsError(
                "Symbolic links inside editable plugin directories are forbidden.",
                status_code=403,
            ) from exc
        if exc.errno == errno.ENOENT:
            raise PluginSettingsError(f"Plugin file not found: {rel}", status_code=404) from exc
        raise
    with os.fdopen(fd, "rb") as fh:
        st = os.fstat(fh.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise PluginSettingsError(f"Plugin file not found: {rel}", status_code=404)
        if st.st_size > MAX_PLUGIN_RAW_DOWNLOAD_BYTES:
            raise PluginSettingsError(
                f"Plugin file exceeds raw download limit ({st.st_size} bytes > {MAX_PLUGIN_RAW_DOWNLOAD_BYTES} bytes).",
                status_code=413,
            )
        data = fh.read(MAX_PLUGIN_RAW_DOWNLOAD_BYTES + 1)
    if len(data) > MAX_PLUGIN_RAW_DOWNLOAD_BYTES:
        raise PluginSettingsError(
            f"Plugin file exceeds raw download limit ({len(data)} bytes > {MAX_PLUGIN_RAW_DOWNLOAD_BYTES} bytes).",
            status_code=413,
        )
    filename = Path(rel).name or "download"
    guessed, _ = mimetypes.guess_type(filename)
    media_type = guessed or "application/octet-stream"
    return filename, media_type, data


def write_plugin_file(
    plugin_id: str,
    relative_path: str,
    content: str,
    *,
    expected_etag: str | None = None,
    config_stack: Any,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    resolved_id, plugin_root, _ = resolve_editable_plugin_root(
        plugin_id,
        config_stack=config_stack,
        workspace_root=workspace_root,
        require_writable=True,
    )
    rel, target = _resolve_relative_plugin_path(plugin_root, relative_path)
    encoded = content.encode("utf-8")
    if len(encoded) > MAX_PLUGIN_FILE_BYTES:
        raise PluginSettingsError(f"Plugin file exceeds 1 MiB editor limit ({len(encoded)} bytes).", status_code=413)
    if target.is_dir():
        raise PluginSettingsError(f"Target path is a directory: {rel}", status_code=409)
    existed = target.is_file()
    if expected_etag is not None:
        clean_expected = str(expected_etag).strip()
        if existed:
            current_etag = _file_etag(target.read_bytes())
            if current_etag != clean_expected:
                raise PluginSettingsError(
                    "Plugin file changed on disk since it was loaded (etag conflict).",
                    status_code=409,
                )
        elif clean_expected:
            raise PluginSettingsError("Plugin file no longer exists on disk (etag conflict).", status_code=409)
    if not existed and _count_plugin_entries(plugin_root) >= MAX_PLUGIN_FILES:
        raise PluginSettingsError(f"Plugin exceeds maximum file count ({MAX_PLUGIN_FILES}).", status_code=400)
    target.parent.mkdir(parents=True, exist_ok=True)
    _check_no_symlink_escape(plugin_root, target.parent)
    atomic_write_text(target, content)
    st = target.stat()
    etag = _file_etag(encoded)
    return {
        "plugin_id": resolved_id,
        "path": rel,
        "created": not existed,
        "size_bytes": len(encoded),
        "etag": etag,
        "content_hash": etag,
        "mtime_ns": st.st_mtime_ns,
    }


def mkdir_plugin_path(
    plugin_id: str,
    relative_path: str,
    *,
    config_stack: Any,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    resolved_id, plugin_root, _ = resolve_editable_plugin_root(
        plugin_id,
        config_stack=config_stack,
        workspace_root=workspace_root,
        require_writable=True,
    )
    rel, target = _resolve_relative_plugin_path(plugin_root, relative_path)
    if target.is_file():
        raise PluginSettingsError(f"A file already exists at {rel}.", status_code=409)
    if not target.exists() and _count_plugin_entries(plugin_root) >= MAX_PLUGIN_FILES:
        raise PluginSettingsError(f"Plugin exceeds maximum file count ({MAX_PLUGIN_FILES}).", status_code=400)
    target.mkdir(parents=True, exist_ok=True)
    return {"plugin_id": resolved_id, "path": rel, "created": True}


def rename_plugin_path(
    plugin_id: str,
    from_path: str,
    to_path: str,
    *,
    config_stack: Any,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    resolved_id, plugin_root, _ = resolve_editable_plugin_root(
        plugin_id,
        config_stack=config_stack,
        workspace_root=workspace_root,
        require_writable=True,
    )
    src_rel, src = _resolve_relative_plugin_path(plugin_root, from_path)
    dst_rel, dst = _resolve_relative_plugin_path(plugin_root, to_path)
    if not src.exists():
        raise PluginSettingsError(f"Source path not found: {src_rel}", status_code=404)
    if dst.exists():
        raise PluginSettingsError(f"Destination path already exists: {dst_rel}", status_code=409)
    if src.is_dir() and _is_within(dst, src):
        raise PluginSettingsError("Cannot move a directory inside itself.", status_code=400)
    dst.parent.mkdir(parents=True, exist_ok=True)
    _check_no_symlink_escape(plugin_root, dst.parent)
    src.rename(dst)
    return {"plugin_id": resolved_id, "from_path": src_rel, "to_path": dst_rel}


def delete_plugin_path(
    plugin_id: str,
    relative_path: str,
    *,
    config_stack: Any,
    workspace_root: Path | None = None,
) -> dict[str, Any]:
    resolved_id, plugin_root, _ = resolve_editable_plugin_root(
        plugin_id,
        config_stack=config_stack,
        workspace_root=workspace_root,
        require_writable=True,
    )
    rel, target = _resolve_relative_plugin_path(plugin_root, relative_path)
    if target == plugin_root:
        raise PluginSettingsError("Cannot delete the plugin root directory.", status_code=400)
    if not target.exists():
        raise PluginSettingsError(f"Path not found: {rel}", status_code=404)
    if target.is_dir():
        shutil.rmtree(target)
    else:
        target.unlink()
    return {"plugin_id": resolved_id, "path": rel, "deleted": True}
