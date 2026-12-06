"""Native Files line search on the request's original disk/process owner."""
from __future__ import annotations

import asyncio
import codecs
from contextlib import aclosing
from copy import deepcopy
from dataclasses import dataclass
import json
import logging
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import shutil
import subprocess
import sys
from typing import Annotated, Literal

import anyio
from fastapi import HTTPException
from pydantic import BaseModel, Field, StrictInt, StrictStr, ValidationError, field_validator

from backend.async_cleanup import to_thread_cancel_safe
from backend.environments.errors import ExecutorProtocolError, ExecutorRpcError
from backend.permissions.environment_scope import EnvironmentPermissionScope
from backend.sandbox.policy import (
    FileSystemAccessMode,
    FileSystemPath,
    FileSystemSandboxEntry,
    FileSystemSandboxPolicy,
    FileSystemSpecialPath,
    PermissionProfile,
)
from backend.security.sensitive_files import _is_dangerous_path
from backend.workspace.executor_editor import ExecutorEditorService
from backend.workspace.executor_local import LocalExecutionEnvironmentBackend
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.executor_service import not_found
from backend.workspace.trust import is_workspace_trusted

logger = logging.getLogger(__name__)

FILE_SEARCH_LIMIT = 100
FILE_SEARCH_OUTPUT_LIMIT = 128 * 1024 * 1024
FILE_SEARCH_IGNORED_NAMES = (
    ".git", ".gradle", ".idea", ".kotlin", ".next", ".turbo", ".venv",
    "build", "coverage", "dist", "node_modules", "out", "target", "vendor",
    ".ssh", ".aws", ".gnupg", ".kube", ".minicode", ".codex", ".agents",
)
_SENSITIVE_SEARCH_DIR_NAMES = frozenset({
    ".git", ".ssh", ".aws", ".gnupg", ".kube", ".minicode", ".codex", ".agents",
})
_SENSITIVE_SEARCH_FILE_GLOBS = (
    "!**/.gitconfig",
    "!**/.gitmodules",
    "!**/.mcp.json",
    "!**/.zshrc",
    "!**/.zprofile",
    "!**/.bashrc",
    "!**/.bash_profile",
    "!**/.profile",
    "!**/.ripgreprc",
)


def _is_sensitive_search_path(path: ExecutorPath) -> bool:
    parts = [part.casefold() for part in path.pure.parts if part not in {"", "/", "\\"}]
    if any(part in _SENSITIVE_SEARCH_DIR_NAMES for part in parts):
        return True
    if parts:
        rel_probe = PurePosixPath(*parts[-2:]) if len(parts) >= 2 else PurePosixPath(parts[-1])
        if _is_dangerous_path(rel_probe):
            return True
    return False


def _readonly_workspace_search_scope(cwd: Path, platform_os: str) -> EnvironmentPermissionScope:
    resolved_cwd = cwd.resolve()
    cwd_uri = resolved_cwd.as_uri()
    entries: list[FileSystemSandboxEntry] = [
        FileSystemSandboxEntry(FileSystemPath.special(FileSystemSpecialPath.ROOT), FileSystemAccessMode.READ),
    ]
    home = Path.home().resolve()
    for sensitive in (".ssh", ".aws", ".gnupg", ".kube", ".minicode", ".codex", ".agents"):
        entries.append(
            FileSystemSandboxEntry(
                FileSystemPath("path", (home / sensitive).as_uri()),
                FileSystemAccessMode.DENY,
            )
        )
        entries.append(
            FileSystemSandboxEntry(
                FileSystemPath("path", (resolved_cwd / sensitive).as_uri()),
                FileSystemAccessMode.DENY,
            )
        )
    policy = FileSystemSandboxPolicy.restricted(tuple(entries))
    return EnvironmentPermissionScope(
        "local-readonly-search",
        PermissionProfile.managed(policy),
        cwd_uri,
        (cwd_uri,),
        platform_os,
    )


async def _admit_file_search_path(service, value: str) -> ExecutorPath:
    if isinstance(service, ExecutorEditorService):
        resolved = service.resolve(value)
        if _is_sensitive_search_path(resolved):
            raise HTTPException(403, "Refusing to search protected path.")
        if not service.scope.resolve_access(resolved).can_read:
            raise HTTPException(403, f"Executor read permission denied: {resolved.uri}")
        try:
            canonical_uri = await service.filesystem.canonicalize(resolved.uri, sandbox=service.sandbox)
            canonical = service.resolve(canonical_uri)
        except (OSError, ExecutorRpcError) as exc:
            if not_found(exc):
                canonical = resolved
            else:
                raise HTTPException(403, f"Executor read permission denied: {resolved.uri}") from exc
        except Exception as exc:
            raise HTTPException(403, f"Executor read permission denied: {resolved.uri}") from exc
        if _is_sensitive_search_path(canonical):
            raise HTTPException(403, "Refusing to search protected path.")
        if not service.scope.resolve_access(canonical).can_read:
            raise HTTPException(403, f"Executor read permission denied: {canonical.uri}")
        return resolved

    cwd = (await to_thread_cancel_safe(service.workspace_root_path)).resolve()
    if not await to_thread_cancel_safe(is_workspace_trusted, cwd):
        raise HTTPException(403, "Workspace folder is not trusted.")
    cwd_exec = ExecutorPath.parse(cwd.as_uri())
    resolved = ExecutorPath.resolve(value, cwd_uri=cwd_exec.uri, platform_os=None)
    if not resolved.is_relative_to(cwd_exec):
        raise HTTPException(403, "Search path is outside workspace root.")
    try:
        local_canonical = (await to_thread_cancel_safe(resolved.to_local_path().resolve))
    except (OSError, ValueError) as exc:
        raise HTTPException(400, f"Invalid search path: {value}") from exc
    if not local_canonical.is_relative_to(cwd):
        raise HTTPException(403, "Search path resolves outside workspace root.")
    canonical_exec = ExecutorPath.parse(local_canonical.as_uri())
    if _is_sensitive_search_path(resolved) or _is_sensitive_search_path(canonical_exec):
        raise HTTPException(403, "Refusing to search protected path.")
    return resolved


def _utf16_length(value: str) -> int:
    return len(value.encode("utf-16-le", errors="surrogatepass")) // 2


class WorkspaceFileContentSearchRequest(BaseModel):
    hostId: StrictStr
    roots: list[Annotated[StrictStr, Field(min_length=1)]] = Field(min_length=1, max_length=20)
    query: StrictStr = Field(min_length=1)
    fileMask: StrictStr
    priorityFolders: list[Annotated[StrictStr, Field(min_length=1)]] | None = Field(default=None, max_length=20)

    @field_validator("query", "fileMask")
    @classmethod
    def single_line(cls, value: str) -> str:
        if _utf16_length(value) > 256 or any(character in value for character in "\r\n\0"):
            raise ValueError("Use a single line with at most 256 characters")
        return value

    @field_validator("priorityFolders")
    @classmethod
    def priority_paths(cls, values: list[str] | None) -> list[str] | None:
        if values is not None and any(_utf16_length(value) > 4096
                or any(character in value for character in "\r\n\0") for value in values):
            raise ValueError("Priority folders must be single-line paths with at most 4096 characters")
        return values


class _RgText(BaseModel):
    text: StrictStr


class _RgRange(BaseModel):
    start: Annotated[StrictInt, Field(ge=0)]
    end: Annotated[StrictInt, Field(ge=0)]


class _RgData(BaseModel):
    path: _RgText
    lines: _RgText
    line_number: Annotated[StrictInt, Field(gt=0)]
    submatches: list[_RgRange]


class _RgMatch(BaseModel):
    type: Literal["match"]
    data: _RgData


class FileSearchError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def split_file_search_masks(value: str) -> list[str] | None:
    masks, start, braces = [], 0, 0
    character_class = escaped = False
    for index, character in enumerate(value):
        if escaped:
            escaped = False
            continue
        if character == "\\":
            escaped = True
        elif character == "[":
            character_class = True
        elif character == "]":
            character_class = False
        elif not character_class:
            if character == "{":
                braces += 1
            elif character == "}":
                braces -= 1
                if braces < 0:
                    return None
            elif character == "," and braces == 0:
                masks.append(value[start:index].strip())
                start = index + 1
    if braces != 0 or character_class or escaped:
        return None
    masks.append(value[start:].strip())
    return [mask for mask in masks if mask]


def file_search_arguments(executable: str, masks: list[str]) -> list[str]:
    args = [executable, "--json", "--line-buffered", "--no-config", "--fixed-strings", "--smart-case",
        "--hidden", "--no-follow", "--no-ignore-dot", "--max-filesize", "10M"]
    for mask in [*(mask for mask in masks if not mask.startswith("!")),
            *(mask for mask in masks if mask.startswith("!"))]:
        args.extend(("--glob", mask))
    for name in FILE_SEARCH_IGNORED_NAMES:
        args.extend(("--iglob", f"!**/{name}/**"))
    for glob_pattern in _SENSITIVE_SEARCH_FILE_GLOBS:
        args.extend(("--iglob", glob_pattern))
    return args


def _glob_literal(path: str) -> str:
    return re.sub(r"[\\*?\[\]{}!]", lambda match: "\\" + match.group(), path)


def file_search_line(data: _RgData, root: ExecutorPath, display_root: str) -> dict | None:
    text = re.sub(r"\r?\n$", "", data.lines.text)
    encoded = text.encode("utf-8")
    ranges, byte_cursor, unit_cursor = [], 0, 0
    for match in data.submatches[:32]:
        start = unit_cursor + _utf16_length(encoded[byte_cursor:match.start].decode("utf-8", errors="replace"))
        end = start + _utf16_length(encoded[match.start:match.end].decode("utf-8", errors="replace"))
        ranges.append({"start": start, "end": end})
        byte_cursor, unit_cursor = match.end, end
    if not ranges:
        return None
    units = text.encode("utf-16-le", errors="surrogatepass")
    length = len(units) // 2
    start = 0 if length <= 512 else max(0, ranges[0]["start"] - 24)
    unit = lambda index: int.from_bytes(units[index * 2:index * 2 + 2], "little")
    if start > 0 and 0xDC00 <= unit(start) <= 0xDFFF:
        start -= 1
    prefix = "…" if start else ""
    end = min(length, start + 512 - len(prefix))
    if end < length:
        end -= 1
    if end > start and 0xD800 <= unit(end - 1) <= 0xDBFF:
        end -= 1
    preview = prefix + units[start * 2:end * 2].decode("utf-16-le", errors="surrogatepass") + ("…" if end < length else "")
    path = ExecutorPath.resolve(data.path.text, cwd_uri=root.uri, platform_os=root.platform_os)
    relative = data.path.text.replace("\\", "/") if root.convention == "windows" else data.path.text
    return {"path": path.uri if display_root.startswith("file:") else path.native,
        "root": display_root, "relativePath": re.sub(r"^\./", "", relative),
        "line": data.line_number, "column": ranges[0]["start"] + 1, "preview": preview,
        "matchRanges": [{"start": match["start"] - start + len(prefix),
            "end": min(match["end"], end) - start + len(prefix)} for match in ranges if match["start"] < end]}


async def resolve_file_search_roots(service, values: list[str]) -> list[ExecutorPath]:
    return [await _admit_file_search_path(service, value) for value in values]


@dataclass
class FileSearchHost:
    environment: object
    cwd: ExecutorPath
    platform_os: str
    is_local: bool
    sandbox: dict | None
    process_sandbox: dict | None
    env_policy: dict | None
    lease: object = None
    owned_backend: object = None

    @classmethod
    async def capture(cls, service) -> FileSearchHost:
        if isinstance(service, ExecutorEditorService):
            policy = service.config.shell_environment_policy
            platform_os = service.scope.platform_os
            if platform_os is None:
                platform_os = (await service.environment.info())["platformOs"]
            local_os = "windows" if sys.platform == "win32" else "macos" if sys.platform == "darwin" else sys.platform
            return cls(service.environment, service.cwd, platform_os,
                not service.context.turn_environment.is_remote and platform_os == local_os,
                deepcopy(service.sandbox), service.scope.process_sandbox_context(),
                {"inherit": policy.inherit, "ignoreDefaultExcludes": policy.ignore_default_excludes,
                    "exclude": list(policy.exclude), "set": dict(policy.set_values), "includeOnly": list(policy.include_only)},
                lease=service.lease.clone())
        backend = LocalExecutionEnvironmentBackend()
        platform_os = "windows" if sys.platform == "win32" else "macos" if sys.platform == "darwin" else sys.platform
        cwd = (await to_thread_cancel_safe(service.workspace_root_path)).resolve()
        if not await to_thread_cancel_safe(is_workspace_trusted, cwd):
            await backend.close()
            raise HTTPException(403, "Workspace folder is not trusted.")
        scope = _readonly_workspace_search_scope(cwd, platform_os)
        return cls(
            backend,
            ExecutorPath.parse(cwd.as_uri()),
            platform_os,
            True,
            scope.sandbox_context(),
            scope.process_sandbox_context(),
            None,
            owned_backend=backend,
        )

    def resolve(self, path: str) -> ExecutorPath:
        return ExecutorPath.resolve(path, cwd_uri=self.cwd.uri, platform_os=self.platform_os)

    def borrow_for_install(self) -> FileSearchHost:
        return FileSearchHost(self.environment, self.cwd, self.platform_os, self.is_local,
            self.sandbox, self.process_sandbox, self.env_policy, lease=self.environment.borrow())

    async def start(self, args: list[str], cwd: ExecutorPath):
        return await self.environment.process.start(args, cwd.uri,
            sandbox=self.process_sandbox, env_policy=self.env_policy)

    async def close_process(self, process) -> None:
        with anyio.CancelScope(shield=True):
            receipt = await process.aclose()
        if not receipt["closed"] or receipt.get("failure") or receipt.get("cleanup_failure"):
            raise ExecutorProtocolError(f"File search process did not confirm clean closure: {receipt}")

    async def command(self, args: list[str], *, cwd: str = "/", timeout: float = 10,
            output_limit: int = 4096) -> subprocess.CompletedProcess:
        process = await self.start(args, self.resolve(cwd))
        stdout, stderr, cursor = bytearray(), bytearray(), 0
        try:
            async with asyncio.timeout(timeout):
                while True:
                    result = await process.read(after_seq=cursor, max_bytes=64 * 1024, wait_ms=1000)
                    if result.failure:
                        raise ExecutorProtocolError(result.failure)
                    for chunk in result.chunks:
                        (stderr if chunk.stream == "stderr" else stdout).extend(chunk.chunk)
                        if len(stdout) + len(stderr) > output_limit:
                            raise OSError(f"File search command output exceeded {output_limit} bytes")
                    cursor = result.next_seq - 1
                    if result.closed:
                        return subprocess.CompletedProcess(args, result.exit_code, bytes(stdout), bytes(stderr))
        finally:
            await self.close_process(process)

    async def aclose(self) -> None:
        with anyio.CancelScope(shield=True):
            if self.lease is not None:
                await self.lease.aclose()
            if self.owned_backend is not None:
                await self.owned_backend.close()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        await self.aclose()


async def file_search_directory(service, value: str) -> dict:
    """MCzV's executor-folder branch, on the same captured filesystem owner."""
    root = await _admit_file_search_path(service, value)
    async with await FileSearchHost.capture(service) as host:
        entries = await host.environment.filesystem.read_directory(root.uri, sandbox=host.sandbox)
        visible_entries = []
        for entry in entries:
            if not entry["isDirectory"]:
                continue
            child = root.joinpath(entry["fileName"])
            if _is_sensitive_search_path(child):
                continue
            if isinstance(service, ExecutorEditorService) and not service.scope.resolve_access(child).can_read:
                continue
            visible_entries.append({"name": entry["fileName"], "path": child.native, "type": "directory"})
        parent = root.parent if root.parent != root else None
        if not isinstance(service, ExecutorEditorService) and parent is not None and not parent.is_relative_to(host.cwd):
            parent = None
        return {"directoryPath": root.native, "pathUri": root.uri,
            "parentPath": parent.native if parent is not None else None,
            "platform": "win32" if root.convention == "windows" else host.platform_os,
            "entries": visible_entries}


async def _priority_exclusions(host: FileSearchHost, root: ExecutorPath, folders: list[str]) -> list[list[str]]:
    convention = PureWindowsPath if root.convention == "windows" else PurePosixPath
    relative = []
    for folder in folders:
        if not folder.startswith("file:") and not convention(folder).is_absolute():
            continue
        path = host.resolve(folder)
        if path != root and path.is_relative_to(root):
            relative.append(path.relative_to(root).as_posix())
    relative = list(dict.fromkeys(relative))
    priorities = [path for path in relative if not any(path != other and path.startswith(other + "/") for other in relative)]
    if not priorities:
        return [[]]
    ancestors = {"": None}
    for path in priorities:
        parts = path.split("/")
        ancestors.update({"/".join(parts[:index]): None for index in range(1, len(parts))})
    try:
        async def ordinary_paths(ancestor):
            entries = await host.environment.filesystem.read_directory(root.joinpath(ancestor).uri, sandbox=host.sandbox)
            paths = [f"{ancestor}/{entry['fileName']}" if ancestor else entry["fileName"] for entry in entries]
            return [path for path in paths if not any(priority == path or priority.startswith(path + "/") for priority in priorities)]
        ordinary = [path for paths in await asyncio.gather(*(ordinary_paths(ancestor) for ancestor in ancestors)) for path in paths]
        if not ordinary or any(sum(_utf16_length(_glob_literal(path)) + 12 for path in group) > 24_000
                for group in (ordinary, priorities)):
            return [[]]
        # These are exclusions: ordinary paths are excluded first, giving priorities the first pass.
        return [ordinary, priorities]
    except Exception:
        # uE explicitly drops prioritization when directory enumeration fails.
        logger.warning("File search priority enumeration failed; searching the root in native order", exc_info=True)
        return [[]]


def _parse_rg_match_line(line: str, root: ExecutorPath, display_root: str) -> dict | None:
    stripped = line.strip()
    if not stripped:
        return None
    try:
        event = json.loads(stripped)
    except json.JSONDecodeError:
        return None
    try:
        data = _RgMatch.model_validate(event).data
    except ValidationError:
        return None  # Native safeParse excludes begin/end/summary and non-text paths.
    return file_search_line(data, root, display_root)


async def _matching_lines(host: FileSearchHost, args: list[str], root: ExecutorPath, display_root: str,
        remaining: int):
    process = await host.start(args, root)
    pending, stderr, cursor, output_bytes, count = "", bytearray(), 0, 0, 0
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    try:
        async with asyncio.timeout(30):
            while True:
                result = await process.read(after_seq=cursor, max_bytes=64 * 1024, wait_ms=1000)
                if result.failure:
                    raise ExecutorProtocolError(result.failure)
                for chunk in result.chunks:
                    output_bytes += len(chunk.chunk)
                    if output_bytes > FILE_SEARCH_OUTPUT_LIMIT:
                        raise OSError(f"File search output exceeded {FILE_SEARCH_OUTPUT_LIMIT} bytes")
                    if chunk.stream == "stderr":
                        stderr.extend(chunk.chunk)
                        continue
                    lines = (pending + decoder.decode(chunk.chunk)).split("\n")
                    pending = lines.pop()
                    for line in lines:
                        match = _parse_rg_match_line(line, root, display_root)
                        if match is None:
                            continue
                        count += 1
                        if count == remaining:
                            await process.terminate()
                        yield match
                        if count == remaining:
                            return
                cursor = result.next_seq - 1
                if result.closed:
                    trailing = pending + decoder.decode(b"", final=True)
                    pending = ""
                    if trailing:
                        for line in trailing.split("\n"):
                            match = _parse_rg_match_line(line, root, display_root)
                            if match is None:
                                continue
                            count += 1
                            yield match
                            if count == remaining:
                                return
                    if result.exit_code not in (0, 1):
                        error = stderr.decode("utf-8", errors="replace")
                        code = "invalid-file-mask" if result.exit_code == 2 and re.match(r"^(?:rg: )?error parsing glob ", error) else "search-failed"
                        raise FileSearchError(code, error.strip() or f"ripgrep exited with {result.exit_code}")
                    return
    finally:
        await host.close_process(process)


async def stream_file_content_search(service, request: WorkspaceFileContentSearchRequest,
        roots: list[ExecutorPath], remote_ripgrep):
    limited, count = False, 0
    try:
        masks = split_file_search_masks(request.fileMask)
        if masks is None:
            raise FileSearchError("invalid-file-mask", "The file type pattern is incomplete")
        async with await FileSearchHost.capture(service) as host:
            if not host.is_local and host.platform_os == "windows":
                raise FileSearchError("unsupported-host", "File content search is not supported on this Windows host")
            executable = shutil.which("rg") if host.is_local else await remote_ripgrep.resolve(host, roots)
            if executable is None:
                raise FileSearchError("missing-ripgrep", "The selected computer has no ripgrep executable")
            base_args = file_search_arguments(executable, masks)
            for root, display_root in zip(roots, request.roots):
                for exclusions in await _priority_exclusions(host, root, request.priorityFolders or []):
                    args = [*base_args, *(argument for path in exclusions for argument in ("--glob", f"!/{_glob_literal(path)}")),
                        "--", request.query, "."]
                    async with aclosing(_matching_lines(host, args, root, display_root, FILE_SEARCH_LIMIT - count)) as matches:
                        async for match in matches:
                            count += 1
                            limited = count == FILE_SEARCH_LIMIT
                            yield {"type": "match", "match": match}
                            if limited:
                                break
                    if limited:
                        break
                if limited:
                    break
    except FileSearchError as error:
        logger.warning("File content search failed (%s): %s", error.code, error)
        yield {"type": "error", "code": error.code}
        return
    except Exception:
        logger.exception("File content search failed on the original execution owner")
        yield {"type": "error", "code": "search-failed"}
        return
    yield {"type": "done", "limited": limited}
