"""Plugin packaging, archive safety, and install-directory validation."""

from __future__ import annotations

import json
import os
import re
import shutil
import stat
import zipfile
import zlib
from pathlib import Path
from typing import Any
from collections.abc import Mapping
from uuid import uuid4

from backend.feature_flags import feature_enabled
from backend.plugins.layout import (
    PLUGIN_MANIFEST_DIRECTORIES,
    plugin_install_root,
    find_plugin_manifest_path,
    plugin_manifest_path,
)
from backend.plugins.manifest import (
    _count_plugin_skills,
    _manifest_component_counts,
    _plugin_manifest_paths,
    _plugin_metadata,
    _validate_plugin_manifest,
    plugin_name_from_directory,
)
from backend.plugins.materializer import MaterializationError, _safe_archive_member
from backend.plugins.policy import PluginSettingsError
from backend.security.sensitive_files import _is_dangerous_path
from backend.workspace import trust as _workspace_trust

_ZIP_COPY_CHUNK_BYTES = 64 * 1024
_PROTECTED_OUTPUT_DIRS = (
    Path("/etc"),
    Path("/usr"),
    Path("/bin"),
    Path("/sbin"),
    Path("/System"),
    Path("/Library"),
    Path("/private/etc"),
)


def _validate_package_output_dir(
    output_dir: str | Path | None,
    *,
    source: Path,
    restrict_to_trusted: bool = False,
) -> Path:
    default_root = (plugin_install_root().parent / "plugin-packages").resolve()
    if output_dir is None or not str(output_dir).strip():
        return default_root
    raw = Path(str(output_dir).strip()).expanduser()
    try:
        if raw.is_symlink():
            raise PluginSettingsError(
                "Plugin package output_dir cannot be a symbolic link",
                status_code=403,
            )
        resolved = raw.resolve()
    except PluginSettingsError:
        raise
    except OSError as exc:
        raise PluginSettingsError(f"Invalid plugin package output_dir: {exc}", status_code=400) from exc
    parts_lower = [part.casefold() for part in resolved.parts if part not in {"", "/", "\\"}]
    if any(part in {".ssh", ".aws", ".gnupg", ".kube"} for part in parts_lower):
        raise PluginSettingsError("Refusing to write plugin package into a protected directory", status_code=403)
    if parts_lower and _is_dangerous_path(Path(*parts_lower[-2:]) if len(parts_lower) >= 2 else Path(parts_lower[-1])):
        raise PluginSettingsError("Refusing to write plugin package into a protected directory", status_code=403)
    for protected in _PROTECTED_OUTPUT_DIRS:
        try:
            if resolved == protected.resolve() or resolved.is_relative_to(protected.resolve()):
                raise PluginSettingsError(
                    "Refusing to write plugin package into a system directory",
                    status_code=403,
                )
        except OSError:
            continue
    allowed_roots: list[Path] = [default_root]
    allowed_roots.extend(_workspace_trust.trusted_workspace_roots())
    trusted = _workspace_trust.is_workspace_trusted(resolved)
    if not trusted and not restrict_to_trusted:
        try:
            source_resolved = source.resolve()
            allowed_roots.append(source_resolved)
            home_resolved = Path.home().resolve()
            if source_resolved.parent != source_resolved and source_resolved.parent != home_resolved:
                allowed_roots.append(source_resolved.parent)
        except OSError:
            pass
    matching_root = next((root for root in allowed_roots if _is_relative_to(resolved, root)), None)
    if not trusted and matching_root is None:
        raise PluginSettingsError(
            "Plugin package output_dir must be inside the plugin packages directory or a trusted workspace",
            status_code=403,
        )
    # Reject symlinks anywhere under the matched root (without false-positives on OS links like /var -> /private/var).
    if matching_root is not None:
        try:
            abs_raw = raw.absolute()
            if abs_raw.is_relative_to(matching_root):
                cursor = matching_root
                for part in abs_raw.relative_to(matching_root).parts:
                    cursor = cursor / part
                    if cursor.is_symlink():
                        raise PluginSettingsError(
                            "Plugin package output_dir cannot traverse symbolic links",
                            status_code=403,
                        )
        except PluginSettingsError:
            raise
        except OSError:
            pass
    return resolved


def package_plugin_directory(
    source_path: str | Path,
    output_dir: str | Path | None = None,
    *,
    overwrite: bool = False,
    restrict_output_to_trusted: bool = False,
) -> dict[str, Any]:
    if not feature_enabled("plugin_lifecycle_api", True):
        raise PluginSettingsError("Plugin lifecycle API is disabled", status_code=404)

    source = _resolve_plugin_source_directory(source_path)
    validation = validate_plugin_directory(source)
    if not validation.get("ok"):
        first_error = str((validation.get("errors") or ["Plugin validation failed"])[0])
        raise PluginSettingsError(first_error, status_code=400)

    files, excluded = _collect_packable_plugin_files(source)
    if not files:
        raise PluginSettingsError("Plugin directory has no packageable files", status_code=400)

    plugin = validation.get("plugin") if isinstance(validation.get("plugin"), Mapping) else {}
    plugin_name = str(plugin.get("name") or plugin_name_from_directory(source)).strip()
    version = str(plugin.get("version") or "dev").strip()
    filename = _plugin_package_filename(plugin_name, version)
    output_root = _validate_package_output_dir(
        output_dir,
        source=source,
        restrict_to_trusted=restrict_output_to_trusted,
    )
    output_root.mkdir(parents=True, exist_ok=True)
    package_path = output_root / filename
    if package_path.is_symlink():
        raise PluginSettingsError("Refusing to overwrite a symbolic link package path", status_code=403)
    if not overwrite and package_path.exists():
        raise PluginSettingsError(
            f"Plugin package already exists: {package_path.name}",
            status_code=409,
        )
    tmp_path = output_root / f".{filename}.{uuid4().hex}.tmp"

    try:
        with zipfile.ZipFile(tmp_path, mode="w", compression=zipfile.ZIP_DEFLATED) as archive:
            for file_path, rel_path, _size in files:
                archive.write(file_path, rel_path)
        tmp_path.replace(package_path)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise

    return {
        "ok": True,
        "package": {
            "name": filename,
            "path": str(package_path),
            "file_count": len(files),
            "total_bytes": sum(size for _path, _rel, size in files),
        },
        "validation": {
            **validation,
            "excluded": excluded[:80],
        },
    }

def validate_plugin_directory(source_path: str | Path) -> dict[str, Any]:
    if not feature_enabled("plugin_lifecycle_api", True):
        raise PluginSettingsError("Plugin lifecycle API is disabled", status_code=404)

    source = _resolve_plugin_source_directory(source_path)
    linked_paths = _plugin_symlink_paths(source)
    if linked_paths:
        return {
            "ok": False,
            "manifests": [],
            "warnings": [],
            "errors": [
                "Plugin directories cannot contain symbolic links or junctions: "
                + ", ".join(linked_paths[:3])
            ],
            "excluded": [],
        }
    manifest_paths = _plugin_manifest_paths(source)
    warnings: list[str] = []
    errors: list[str] = []
    manifests: list[dict[str, Any]] = []

    if not manifest_paths:
        errors.append("Plugin must contain .minicode-plugin/plugin.json.")

    for manifest_path in manifest_paths:
        manifest_result = _validate_plugin_manifest(manifest_path)
        manifests.append(manifest_result["manifest"])
        warnings.extend(manifest_result["warnings"])
        errors.extend(manifest_result["errors"])

    skill_count = _count_plugin_skills(source)
    component_counts = _manifest_component_counts(manifest_paths[0]) if manifest_paths and not errors else {
        "mcp_server_count": 0,
        "app_count": 0,
        "hook_count": 0,
        "extension_count": 0,
    }
    if skill_count <= 0 and not any(component_counts.values()):
        warnings.append(
            "Plugin manifest does not expose skills, MCP servers, apps, hooks, or extensions."
        )

    files, excluded = _collect_packable_plugin_files(source)
    if not files:
        errors.append("Plugin directory has no packageable files.")

    metadata = _plugin_metadata(source, manifest_paths)
    plugin_name = metadata.get("name") or plugin_name_from_directory(source)
    plugin = {
        "name": plugin_name,
        "version": metadata.get("version", ""),
        "description": metadata.get("description", ""),
        "path": str(source),
        "manifest_paths": [str(path) for path in manifest_paths],
        "skill_count": skill_count,
        **component_counts,
        "file_count": len(files),
        "total_bytes": sum(size for _path, _rel, size in files),
    }
    return {
        "ok": not errors,
        "plugin": plugin,
        "manifests": manifests,
        "warnings": warnings,
        "errors": errors,
        "excluded": excluded[:80],
    }

def _resolve_plugin_source_directory(source_path: str | Path) -> Path:
    source_text = str(source_path or "").strip()
    if not source_text:
        raise PluginSettingsError("Plugin source path is required", status_code=400)
    source = Path(source_text).expanduser()
    if not source.is_dir():
        raise PluginSettingsError("Plugin source path must be an existing directory", status_code=400)
    try:
        return source.resolve()
    except OSError:
        return source.absolute()

def _looks_like_remote_plugin_source(value: str) -> bool:
    text = str(value or "").strip()
    if not text:
        return False
    if text.startswith(("http://", "https://", "git@", "ssh://", "npm:")):
        return True
    # Accept GitHub shorthand (owner/repo or owner/repo#ref).
    if "/" in text and not text.startswith(("./", "../", ".\\", "..\\", "/")):
        parts = text.split("/", 2)
        if len(parts) == 2 and all(parts) and all(
            all(char.isalnum() or char in "-_.@#" for char in part)
            for part in parts
        ):
            return True
    return False

def _collect_packable_plugin_files(plugin_dir: Path) -> tuple[list[tuple[Path, str, int]], list[str]]:
    files: list[tuple[Path, str, int]] = []
    excluded: list[str] = []
    total_bytes = 0
    for root, dirnames, filenames in os.walk(plugin_dir):
        root_path = Path(root)
        kept_dirs: list[str] = []
        for dirname in dirnames:
            rel = _relative_plugin_path(root_path / dirname, plugin_dir)
            if dirname in _PLUGIN_EXCLUDED_DIRS:
                excluded.append(rel)
                continue
            kept_dirs.append(dirname)
        dirnames[:] = kept_dirs

        for filename in filenames:
            file_path = root_path / filename
            rel = _relative_plugin_path(file_path, plugin_dir)
            if filename in _PLUGIN_EXCLUDED_FILES or filename.endswith((".pyc", ".pyo", ".tmp", ".log")):
                excluded.append(rel)
                continue
            try:
                size = file_path.stat().st_size
            except OSError as exc:
                raise PluginSettingsError(f"Cannot package plugin file {rel}: {exc}") from exc
            if size > _MAX_PLUGIN_PACKAGE_FILE_BYTES:
                raise PluginSettingsError(f"Plugin file exceeds the package file limit: {rel}")
            if total_bytes + size > _MAX_PLUGIN_PACKAGE_BYTES:
                raise PluginSettingsError("Plugin exceeds the total package size limit")
            files.append((file_path, rel, size))
            total_bytes += size
            if len(files) > _MAX_PLUGIN_ARCHIVE_ENTRIES:
                raise PluginSettingsError("Plugin exceeds the package file count limit")
    files.sort(key=lambda item: item[1].lower())
    return files, sorted(excluded)

def _plugin_symlink_paths(plugin_dir: Path, *, limit: int = 20) -> list[str]:
    """Return in-tree links without ever traversing their targets.

    Plugin packages must be self-contained. Following a directory-import link
    would otherwise silently copy files from outside the selected plugin, and
    package creation would archive those external files under a trusted name.
    """
    found: list[str] = []
    for root, dirnames, filenames in os.walk(plugin_dir, followlinks=False):
        root_path = Path(root)
        for name in [*dirnames, *filenames]:
            candidate = root_path / name
            try:
                metadata = candidate.lstat()
            except OSError:
                continue
            if not (
                stat.S_ISLNK(metadata.st_mode)
                or os.name == "nt" and metadata.st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT
            ):
                continue
            found.append(candidate.relative_to(plugin_dir).as_posix())
            if name in dirnames:
                dirnames.remove(name)
            if len(found) >= limit:
                return found
    return found

def _read_zip_member_bounded(
    archive: zipfile.ZipFile,
    info: zipfile.ZipInfo,
    *,
    max_bytes: int,
    label: str = "",
) -> bytes:
    chunks: list[bytes] = []
    total = 0
    try:
        with archive.open(info, "r") as source:
            while True:
                chunk = source.read(min(_ZIP_COPY_CHUNK_BYTES, max_bytes + 1 - total))
                if not chunk:
                    break
                total += len(chunk)
                if total > max_bytes:
                    raise PluginSettingsError(
                        f"Plugin package file exceeds decompressed size limit: {label or info.filename}",
                        status_code=400,
                    )
                chunks.append(chunk)
    except (zipfile.BadZipFile, zlib.error) as exc:
        raise PluginSettingsError(
            f"Plugin package archive entry is corrupted: {label or info.filename}",
            status_code=400,
        ) from exc
    return b"".join(chunks)


def _extract_plugin_package(package_path: Path, destination: Path) -> None:
    try:
        archive = zipfile.ZipFile(package_path)
    except zipfile.BadZipFile as exc:
        raise PluginSettingsError("Plugin package is not a valid zip file", status_code=400) from exc
    dest_resolved = destination.resolve()
    total_written = 0
    with archive:
        for info, rel in _validated_plugin_package_infos(archive):
            target = destination / rel
            try:
                target.resolve().relative_to(dest_resolved)
            except ValueError as exc:
                raise PluginSettingsError(f"Plugin package escapes destination: {info.filename}", status_code=400) from exc
            target.parent.mkdir(parents=True, exist_ok=True)
            entry_written = 0
            try:
                with archive.open(info, "r") as source, target.open("wb") as output:
                    while True:
                        chunk = source.read(_ZIP_COPY_CHUNK_BYTES)
                        if not chunk:
                            break
                        entry_written += len(chunk)
                        if entry_written > _MAX_PLUGIN_PACKAGE_FILE_BYTES:
                            raise PluginSettingsError(
                                f"Plugin package file exceeds decompressed size limit: {rel}",
                                status_code=400,
                            )
                        total_written += len(chunk)
                        if total_written > _MAX_PLUGIN_PACKAGE_BYTES:
                            raise PluginSettingsError(
                                "Plugin package exceeds total decompressed size limit",
                                status_code=400,
                            )
                        output.write(chunk)
            except (zipfile.BadZipFile, zlib.error) as exc:
                try:
                    target.unlink(missing_ok=True)
                except OSError:
                    pass
                raise PluginSettingsError(
                    f"Plugin package archive entry is corrupted: {rel}",
                    status_code=400,
                ) from exc
            except Exception:
                try:
                    target.unlink(missing_ok=True)
                except OSError:
                    pass
                raise

def _plugin_name_from_package(package_path: Path) -> str:
    try:
        archive = zipfile.ZipFile(package_path)
    except zipfile.BadZipFile as exc:
        raise PluginSettingsError("Plugin package is not a valid zip file", status_code=400) from exc
    with archive:
        validated_infos = _validated_plugin_package_infos(archive)
        candidates = [
            (info, rel)
            for info, rel in validated_infos
            if len(Path(rel).parts) >= 2 and Path(rel).parts[-2] in PLUGIN_MANIFEST_DIRECTORIES and Path(rel).name == "plugin.json"
        ]
        candidate_rels = {rel for _info, rel in candidates}
        from backend.plugins.source_agent_manifest import is_agent_plugin_schema, resolve_agent_manifest

        agent_manifest_error: str | None = None
        for info, rel in validated_infos:
            if Path(rel).name != "plugin.json" or rel in candidate_rels:
                continue
            try:
                payload = _read_zip_member_bounded(
                    archive,
                    info,
                    max_bytes=_MAX_PLUGIN_PACKAGE_FILE_BYTES,
                    label=rel,
                )
                raw = json.loads(payload.decode("utf-8"))
            except PluginSettingsError:
                raise
            except (json.JSONDecodeError, UnicodeDecodeError) as exc:
                if not candidates and agent_manifest_error is None:
                    agent_manifest_error = f"Plugin package manifest is not valid UTF-8 JSON: {rel} ({exc})"
                continue
            if isinstance(raw, Mapping) and is_agent_plugin_schema(raw):
                try:
                    resolve_agent_manifest(raw, Path(rel).parent)
                except ValueError as exc:
                    raise PluginSettingsError(
                        f"Plugin package manifest is invalid ({rel}): {exc}",
                        status_code=400,
                    ) from exc
                candidates.append((info, rel))
                candidate_rels.add(rel)
        if not candidates:
            raise PluginSettingsError(
                agent_manifest_error or "Plugin package must contain .minicode-plugin/plugin.json",
                status_code=400,
            )
        candidates.sort(key=lambda item: (len(Path(item[1]).parts), item[1].casefold()))
        try:
            payload = _read_zip_member_bounded(
                archive,
                candidates[0][0],
                max_bytes=_MAX_PLUGIN_PACKAGE_FILE_BYTES,
                label=candidates[0][1],
            )
            raw = json.loads(payload.decode("utf-8"))
        except PluginSettingsError:
            raise
        except (json.JSONDecodeError, UnicodeDecodeError) as exc:
            raise PluginSettingsError(
                "Plugin package manifest is not valid UTF-8 JSON",
                status_code=400,
            ) from exc
        name = str(raw.get("name") or "").strip() if isinstance(raw, Mapping) else ""
        if not name:
            raise PluginSettingsError(
                "Plugin package manifest name is required",
                status_code=400,
            )
        return name

def _validated_plugin_package_infos(
    archive: zipfile.ZipFile,
) -> list[tuple[zipfile.ZipInfo, str]]:
    infos = [info for info in archive.infolist() if not info.is_dir()]
    if not infos:
        raise PluginSettingsError("Plugin package is empty", status_code=400)
    if len(infos) > _MAX_PLUGIN_ARCHIVE_ENTRIES:
        raise PluginSettingsError("Plugin package has too many files", status_code=400)
    validated: list[tuple[zipfile.ZipInfo, str]] = []
    total_bytes = 0
    for info in infos:
        rel = _safe_zip_member_path(info.filename)
        if rel is None:
            raise PluginSettingsError(
                f"Plugin package contains unsafe path: {info.filename}",
                status_code=400,
            )
        if Path(rel).parts[0] in _PLUGIN_EXCLUDED_DIRS:
            continue
        if info.file_size > _MAX_PLUGIN_PACKAGE_FILE_BYTES:
            raise PluginSettingsError(
                f"Plugin package file is too large: {rel}",
                status_code=400,
            )
        total_bytes += info.file_size
        if total_bytes > _MAX_PLUGIN_PACKAGE_BYTES:
            raise PluginSettingsError("Plugin package is too large", status_code=400)
        validated.append((info, rel))
    return validated

def _safe_zip_member_path(name: str) -> str | None:
    # Same member rules as marketplace archives: traversal, drive/ADS colons
    # and Windows device names are all refused before extraction.
    try:
        return _safe_archive_member(name).as_posix()
    except MaterializationError:
        return None

def _normalized_extracted_plugin_dir(extract_root: Path) -> Path:
    if _is_plugin_directory(extract_root):
        return extract_root
    children = [child for child in extract_root.iterdir() if child.is_dir()]
    if len(children) == 1 and _is_plugin_directory(children[0]):
        return children[0]
    raise PluginSettingsError(
            "Plugin package must contain .minicode-plugin/plugin.json at the root",
            status_code=400,
        )

def _relative_plugin_path(path: Path, root: Path) -> str:
    try:
        rel = path.resolve().relative_to(root.resolve())
    except ValueError:
        rel = path.absolute().relative_to(root.absolute())
    return rel.as_posix()

def _plugin_package_filename(plugin_name: str, version: str) -> str:
    base = _safe_plugin_folder_name(plugin_name) or "plugin"
    version_part = _safe_plugin_folder_name(version) or "dev"
    return f"{base}-{version_part}.zip"

def _is_plugin_directory(path: Path) -> bool:
    return find_plugin_manifest_path(path) is not None

def _safe_plugin_folder_name(name: str) -> str:
    value = re.sub(r"[^A-Za-z0-9_.-]+", "-", str(name or "").strip()).strip(".-")
    return value[:80]

def _is_relative_to(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except ValueError:
        return False

def _same_path(left: Path, right: Path) -> bool:
    try:
        return left.resolve() == right.resolve()
    except OSError:
        return left.absolute() == right.absolute()

def _remove_within_root(path: Path, root: Path) -> None:
    root_resolved = root.resolve()
    path_resolved = path.resolve()
    if not _is_relative_to(path_resolved, root_resolved) or path_resolved == root_resolved:
        raise PluginSettingsError("Refusing to remove a path outside the plugin root", status_code=400)
    if path.is_dir():
        shutil.rmtree(path)
    elif path.exists():
        path.unlink()

_PLUGIN_EXCLUDED_DIRS = {
    ".git",
    ".hg",
    ".svn",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
}

_PLUGIN_EXCLUDED_FILES = {".DS_Store", "Thumbs.db"}

_MAX_PLUGIN_PACKAGE_BYTES = 50 * 1024 * 1024

_MAX_PLUGIN_PACKAGE_FILE_BYTES = 5 * 1024 * 1024

_MAX_PLUGIN_ARCHIVE_ENTRIES = 1000
