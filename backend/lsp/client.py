"""
Lightweight Language Server Protocol (LSP) client.

Provides a minimal LSP client that can communicate with any language server
(pyright, typescript-language-server, gopls, rust-analyzer, etc.) via stdio.

The client is intentionally non-conformant to the full LSP spec — it implements
only the subset needed for agent-driven code navigation:
  - initialize / shutdown
  - textDocument/didOpen (lazy, per-file)
  - textDocument/definition
  - textDocument/references
  - textDocument/hover
  - textDocument/documentSymbol

Design goals:
  - Zero hard dependencies (the `lsprotocol` package is optional).
  - Clients cached by workspace root and launch authority across tool calls.
  - Explicit errors for unavailable or disconnected servers; stale clients
    are cleaned up before the next use starts a replacement.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import time
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote, unquote, urlparse

from backend.runtime_env import sanitized_subprocess_env
from backend.sandbox.policy import ResolvedSandboxPolicy, SandboxPolicy
from backend.sandbox.runner import SandboxRunner, SandboxUnavailableError

logger = logging.getLogger(__name__)
_SHUTDOWN_EXIT_TIMEOUT_SECONDS = 2.0
_SHUTDOWN_REQUEST_TIMEOUT_SECONDS = 3.0
_MAX_LSP_FRAME_BYTES = 16 * 1024 * 1024
_MAX_LSP_HEADER_BYTES = 64 * 1024
_MAX_OPEN_FILES_PER_CLIENT = 64
_MAX_LSP_CLIENTS = 8
_LSP_CLIENT_IDLE_TTL_SECONDS = 600.0

# ── Language server commands by file extension ──────────────────────

_LANGUAGE_SERVERS: dict[str, str] = {
    "py": "pyright-langserver",
    "pyi": "pyright-langserver",
    "yaml": "yaml-language-server",
    "yml": "yaml-language-server",
    "ts": "typescript-language-server",
    "tsx": "typescript-language-server",
    "js": "typescript-language-server",
    "jsx": "typescript-language-server",
    "go": "gopls",
    "rs": "rust-analyzer",
    "java": "jdtls",
    "kt": "kotlin-language-server",
    "kts": "kotlin-language-server",
    "swift": "sourcekit-lsp",
    "tex": "texlab",
    "latex": "texlab",
    "c": "clangd",
    "cpp": "clangd",
    "h": "clangd",
    "hpp": "clangd",
    "rb": "solargraph",
    "cs": "OmniSharp",
}

_SERVER_TO_LANGUAGES: dict[str, set[str]] = {
    "pyright-langserver": {"python"},
    "yaml-language-server": {"yaml"},
    "typescript-language-server": {"typescript", "javascript"},
    "gopls": {"go"},
    "rust-analyzer": {"rust"},
    "jdtls": {"java"},
    "kotlin-language-server": {"kotlin"},
    "sourcekit-lsp": {"swift"},
    "texlab": {"latex"},
    "clangd": {"c", "cpp"},
    "solargraph": {"ruby"},
    "OmniSharp": {"csharp"},
}

# Common args for servers that need them
_SERVER_ARGS: dict[str, list[str]] = {
    "pyright-langserver": ["--stdio"],
    "yaml-language-server": ["--stdio"],
    "typescript-language-server": ["--stdio"],
    "gopls": ["serve"],
    "rust-analyzer": [],
    "kotlin-language-server": [],
    "sourcekit-lsp": [],
    "texlab": [],
    "clangd": ["--use-dirty-headers"],
}

@dataclass
class LSPLocation:
    """A single location returned by definition/references."""

    file: str
    line: int  # 0-based
    character: int  # 0-based
    end_line: int = 0
    end_character: int = 0

    def to_display(self) -> str:
        return f"{self.file}:{self.line + 1}:{self.character + 1}"


@dataclass
class LSPHover:
    """Hover information for a symbol."""

    contents: str
    range_start_line: int = 0
    range_end_line: int = 0


@dataclass
class LSPSymbol:
    """Document symbol."""

    name: str
    kind: int
    line: int
    character: int
    end_line: int = 0
    end_character: int = 0
    children: list["LSPSymbol"] = field(default_factory=list)


class LSPTransportClosed(RuntimeError):
    """The client no longer owns a writable server transport."""


class LSPClient:
    """Minimal stdio-based LSP client for a single language server."""

    def __init__(
        self,
        command: str,
        args: list[str],
        workspace_root: str,
        *,
        server_name: str | None = None,
        sandbox_runner: SandboxRunner | None = None,
        initialization_options: dict[str, Any] | None = None,
        max_open_files: int | None = None,
    ) -> None:
        self._command = command
        self._args = args
        self._workspace_root = workspace_root
        self._server_name = server_name or Path(command).name
        self._initialization_options = initialization_options
        self._max_open_files = max_open_files
        self._sandbox_runner = sandbox_runner or _lsp_sandbox_runner(workspace_root)
        self._process: asyncio.subprocess.Process | None = None
        self._stdin: asyncio.StreamWriter | None = None
        self._stdout: asyncio.StreamReader | None = None
        self._next_id = 1
        self._pending: dict[int, asyncio.Future[Any]] = {}
        self._initialized = False
        self._opened_files: dict[str, tuple[int, str]] = {}
        self._file_versions: dict[str, int] = {}
        self._file_model_versions: dict[str, int | None] = {}
        self._reader_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._lock = asyncio.Lock()
        self._write_lock = asyncio.Lock()
        self._server_request_lock = asyncio.Lock()
        self._server_request_tasks: set[asyncio.Task[Any]] = set()
        self.startup_cleanup_pending = False
        self.capabilities: dict[str, Any] = {}
        self.settings: dict[str, Any] = {}
        self.diagnostics: dict[str, dict[str, Any]] = {}
        self.diagnostics_changed = asyncio.Event()
        self._apply_edit_handler: Callable[[dict[str, Any]], Any] | None = None

    def set_apply_edit_handler(
        self, handler: Callable[[dict[str, Any]], Any] | None
    ) -> Callable[[dict[str, Any]], Any] | None:
        previous = self._apply_edit_handler
        self._apply_edit_handler = handler
        return previous

    def is_running(self) -> bool:
        return (
            self._initialized
            and self._process is not None
            and self._process.returncode is None
            and self._reader_task is not None
            and not self._reader_task.done()
        )

    async def start(self) -> None:
        if self._process is not None and self._process.returncode is None:
            if self._reader_task is not None and not self._reader_task.done():
                return
            # The server kept its process handle after the protocol reader
            # reached EOF.  Terminate that stale process before replacing it;
            # otherwise a direct ``start()`` call leaks the old server.
            try:
                if not await self._sandbox_runner.terminate(self._process):
                    raise RuntimeError("Language server termination is unconfirmed; retaining its process")
            except ProcessLookupError:
                pass
            for task_attr in ("_reader_task", "_stderr_task"):
                task = getattr(self, task_attr)
                if task is None or task.done():
                    continue
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
                setattr(self, task_attr, None)
        self._process = None
        self._stdin = None
        self._stdout = None
        self._initialized = False
        self._opened_files.clear()
        self._file_versions.clear()
        self._file_model_versions.clear()
        self.diagnostics.clear()
        try:
            try:
                self._process = await self._sandbox_runner.spawn_interactive(
                    [self._command, *self._args],
                    container_argv=[self._server_name, *self._args],
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=self._workspace_root,
                )
                self._stdin = self._process.stdin
                self._stdout = self._process.stdout
            except FileNotFoundError:
                raise RuntimeError(f"Language server not found: {self._command}")
            except SandboxUnavailableError as exc:
                raise RuntimeError(f"Language server sandbox unavailable: {exc}") from exc
            except OSError as exc:
                raise RuntimeError(f"Failed to start language server: {exc}")

            self._reader_task = asyncio.create_task(self._read_loop())
            self._stderr_task = asyncio.create_task(self._drain_stderr())
            await self._initialize()
        except BaseException:
            self.startup_cleanup_pending = True
            try:
                await self.stop()
            except (RuntimeError, OSError):
                logger.warning("LSP startup cleanup remains owned by its runner", exc_info=True)
            raise

    async def stop(self) -> None:
        # Graceful LSP shutdown requires the protocol reader to deliver the
        # response.  If stdout already reached EOF, the process handle can
        # still report ``returncode is None`` while no task remains to settle
        # the shutdown future; sending a request then waits for the full
        # request timeout.  Skip directly to owned-process termination for
        # that stale lifecycle state.
        if self.is_running():
            try:
                for file_path in list(self._opened_files):
                    await self.close_file(file_path)
                await self._send_request("shutdown", {}, timeout=_SHUTDOWN_REQUEST_TIMEOUT_SECONDS)
                await self._send_notification("exit", {})
                # exit is a notification, so flushing it does not mean the
                # server has read it. Give the protocol peer its normal exit
                # before asking the existing runner to terminate its process.
                await asyncio.wait_for(self._process.wait(), timeout=_SHUTDOWN_EXIT_TIMEOUT_SECONDS)
            except Exception:
                logger.warning("LSP graceful shutdown failed; terminating the owned process", exc_info=True)
        # A failed spawn may retain resources before it returns a process to
        # this client. The runner owns that launch attempt in either case.
        if not await self._sandbox_runner.cleanup():
            raise RuntimeError("Language server termination is unconfirmed; retaining its process")
        for task_attr in ("_reader_task", "_stderr_task"):
            task = getattr(self, task_attr)
            if not task:
                continue
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            setattr(self, task_attr, None)
        for req_task in list(self._server_request_tasks):
            req_task.cancel()
        if self._server_request_tasks:
            await asyncio.gather(*list(self._server_request_tasks), return_exceptions=True)
            self._server_request_tasks.clear()
        for future in self._pending.values():
            if not future.done():
                future.cancel()
        self._pending.clear()
        self._process = None
        self._stdin = None
        self._stdout = None
        self._initialized = False
        self._opened_files.clear()
        self._file_versions.clear()
        self._file_model_versions.clear()
        self.diagnostics.clear()
        self.diagnostics_changed.set()
        self.startup_cleanup_pending = False

    async def _initialize(self) -> None:
        result = await self._send_request("initialize", {
            "processId": self._client_process_id(),
            "rootUri": self._path_to_uri(self._workspace_root),
            **({"initializationOptions": self._initialization_options} if self._initialization_options is not None else {}),
            "capabilities": {
                "textDocument": {
                    "definition": {"dynamicRegistration": False},
                    "typeDefinition": {"dynamicRegistration": False},
                    "implementation": {"dynamicRegistration": False},
                    "references": {"dynamicRegistration": False},
                    "documentHighlight": {"dynamicRegistration": False},
                    "hover": {"dynamicRegistration": False},
                    "inlayHint": {"dynamicRegistration": False},
                    "semanticTokens": {
                        "dynamicRegistration": False,
                        "requests": {"range": False, "full": {"delta": False}},
                        "tokenTypes": [
                            "namespace", "type", "class", "enum", "interface", "struct",
                            "typeParameter", "parameter", "variable", "property", "enumMember",
                            "event", "function", "method", "macro", "keyword", "modifier",
                            "comment", "string", "number", "regexp", "operator", "decorator",
                        ],
                        "tokenModifiers": [
                            "declaration", "definition", "readonly", "static", "deprecated",
                            "abstract", "async", "modification", "documentation", "defaultLibrary",
                        ],
                        "formats": ["relative"],
                        "overlappingTokenSupport": False,
                        "multilineTokenSupport": False,
                    },
                    "documentSymbol": {"dynamicRegistration": False, "hierarchicalDocumentSymbolSupport": True},
                    "codeAction": {
                        "dynamicRegistration": False,
                        "isPreferredSupport": True,
                        "disabledSupport": True,
                        "dataSupport": True,
                        "resolveSupport": {"properties": ["edit", "command"]},
                        "codeActionLiteralSupport": {
                            "codeActionKind": {
                                "valueSet": [
                                    "",
                                    "quickfix",
                                    "refactor",
                                    "refactor.extract",
                                    "refactor.inline",
                                    "refactor.rewrite",
                                    "source",
                                    "source.organizeImports",
                                    "source.fixAll",
                                ]
                            }
                        },
                    },
                    "completion": {"completionItem": {"snippetSupport": True}},
                    "signatureHelp": {},
                    "publishDiagnostics": {"versionSupport": True},
                    "synchronization": {
                        "didOpen": True,
                        "didChange": True,
                        "didClose": True,
                    },
                },
                "workspace": {
                    "applyEdit": True,
                    "workspaceEdit": {
                        "documentChanges": True,
                        "resourceOperations": ["create", "rename", "delete"],
                        "failureHandling": "undo",
                    },
                    "executeCommand": {"dynamicRegistration": False},
                    "symbol": {"dynamicRegistration": False},
                    "didChangeWatchedFiles": {"dynamicRegistration": False},
                },
            },
            "workspaceFolders": [
                {"uri": self._path_to_uri(self._workspace_root), "name": self._workspace_name()}
            ],
        })
        self.capabilities = result.get("capabilities", {})
        await self._send_notification("initialized", {})
        self._initialized = True

    async def _ensure_file_open(self, file_path: str) -> None:
        async with self._lock:
            await self._sync_file(file_path)

    async def _sync_file(
        self,
        file_path: str,
        content: str | None = None,
        language_id: str | None = None,
        *,
        model_version: int | None = None,
    ) -> bool:
        abs_path = self._normalize_file_path(file_path)
        if content is None:
            content = await self._read_source_file(abs_path)
        content_hash = __import__("hashlib").sha256(content.encode("utf-8")).hexdigest()
        opened = self._opened_files.get(abs_path)
        if opened is not None:
            _opened_version, previous_hash = opened
            previous_model_version = self._file_model_versions.get(abs_path)
            if previous_hash == content_hash and (
                model_version is None or model_version == previous_model_version
            ):
                return False
            self.diagnostics.pop(self._file_key(abs_path), None)
            version = max(
                int(model_version) if model_version is not None else 0,
                self._file_versions.get(abs_path, 0) + 1,
            )
            self._file_versions[abs_path] = version
            self._file_model_versions[abs_path] = model_version
            self._opened_files[abs_path] = (version, content_hash)
            try:
                await self._send_notification("textDocument/didChange", {
                    "textDocument": {"uri": self._path_to_uri(abs_path), "version": version},
                    "contentChanges": [{"text": content}],
                })
            except (OSError, LSPTransportClosed):
                self._opened_files[abs_path] = opened
                if previous_model_version is None:
                    self._file_model_versions.pop(abs_path, None)
                else:
                    self._file_model_versions[abs_path] = previous_model_version
                self.diagnostics.pop(self._file_key(abs_path), None)
                raise
            return True
        lang_id = language_id or _language_id_for_extension(Path(abs_path).suffix.lstrip("."))
        if (
            self._max_open_files is not None
            and self._max_open_files > 0
            and len(self._opened_files) >= self._max_open_files
        ):
            evict_path = next(iter(self._opened_files))
            try:
                await self._send_notification("textDocument/didClose", {
                    "textDocument": {"uri": self._path_to_uri(evict_path)},
                })
            except (OSError, LSPTransportClosed):
                pass
            self._opened_files.pop(evict_path, None)
            self._file_model_versions.pop(evict_path, None)
            self.diagnostics.pop(self._file_key(evict_path), None)
        version = max(
            int(model_version) if model_version is not None else 0,
            self._file_versions.get(abs_path, 0) + 1,
        )
        self._file_versions[abs_path] = version
        self._file_model_versions[abs_path] = model_version
        self._opened_files[abs_path] = (version, content_hash)
        try:
            await self._send_notification("textDocument/didOpen", {
                "textDocument": {
                    "uri": self._path_to_uri(abs_path),
                    "languageId": lang_id,
                    "version": version,
                    "text": content,
                }
            })
        except (OSError, LSPTransportClosed):
            self._opened_files.pop(abs_path, None)
            self._file_model_versions.pop(abs_path, None)
            self.diagnostics.pop(self._file_key(abs_path), None)
            raise
        return True

    async def refresh_open_file(
        self,
        file_path: str,
        content: str | None = None,
        language_id: str | None = None,
    ) -> None:
        """Re-publish an unchanged open buffer so the LSP invalidates stale dependency types."""
        del language_id
        abs_path = self._normalize_file_path(file_path)
        opened = self._opened_files.get(abs_path)
        if opened is None:
            return
        if content is None:
            content = await self._read_source_file(abs_path)
        content_hash = __import__("hashlib").sha256(content.encode("utf-8")).hexdigest()
        self.diagnostics.pop(self._file_key(abs_path), None)
        version = self._file_versions.get(abs_path, 0) + 1
        self._file_versions[abs_path] = version
        self._opened_files[abs_path] = (version, content_hash)
        try:
            await self._send_notification("textDocument/didChange", {
                "textDocument": {"uri": self._path_to_uri(abs_path), "version": version},
                "contentChanges": [{"text": content}],
            })
        except (OSError, LSPTransportClosed):
            self._opened_files[abs_path] = opened
            self.diagnostics.pop(self._file_key(abs_path), None)
            raise

    async def notify_watched_files(self, changes: list[tuple[str, int]]) -> None:
        """Notify a running server that watched files changed outside open buffers."""
        if not changes or not self.is_running():
            return
        payload = [
            {"uri": self._path_to_uri(self._normalize_file_path(file_path)), "type": int(change_type)}
            for file_path, change_type in changes
        ]
        await self._send_notification("workspace/didChangeWatchedFiles", {"changes": payload})

    async def close_file(self, file_path: str) -> None:
        """Notify the server that a tracked document is no longer active."""
        async with self._lock:
            abs_path = self._normalize_file_path(file_path)
            if abs_path not in self._opened_files:
                return
            await self._send_notification("textDocument/didClose", {
                "textDocument": {"uri": self._path_to_uri(abs_path)},
            })
            self._opened_files.pop(abs_path, None)
            self._file_model_versions.pop(abs_path, None)
            self.diagnostics.pop(self._file_key(abs_path), None)
            self.diagnostics_changed.set()

    async def definition(self, file_path: str, line: int, character: int) -> list[LSPLocation]:
        await self._ensure_file_open(file_path)
        result = await self._send_request("textDocument/definition", {
            "textDocument": {"uri": self._path_to_uri(str(Path(file_path).resolve()))},
            "position": {"line": line, "character": character},
        })
        return _parse_locations(result, path_mapper=self._sandbox_runner.map_path_from_sandbox)

    async def references(self, file_path: str, line: int, character: int) -> list[LSPLocation]:
        await self._ensure_file_open(file_path)
        result = await self._send_request("textDocument/references", {
            "textDocument": {"uri": self._path_to_uri(str(Path(file_path).resolve()))},
            "position": {"line": line, "character": character},
            "context": {"includeDeclaration": True},
        })
        return _parse_locations(result, path_mapper=self._sandbox_runner.map_path_from_sandbox)

    async def hover(self, file_path: str, line: int, character: int) -> LSPHover | None:
        await self._ensure_file_open(file_path)
        result = await self._send_request("textDocument/hover", {
            "textDocument": {"uri": self._path_to_uri(str(Path(file_path).resolve()))},
            "position": {"line": line, "character": character},
        })
        if not isinstance(result, dict):
            return None
        contents = result.get("contents")
        text = ""
        if isinstance(contents, str):
            text = contents
        elif isinstance(contents, list):
            text = "\n".join(
                c if isinstance(c, str) else str(c.get("value", "")) if isinstance(c, dict) else ""
                for c in contents
            )
        elif isinstance(contents, dict):
            text = str(contents.get("value", ""))
        rng = result.get("range") or {}
        start = rng.get("start", {}) if isinstance(rng, dict) else {}
        end = rng.get("end", {}) if isinstance(rng, dict) else {}
        return LSPHover(
            contents=text.strip(),
            range_start_line=start.get("line", 0),
            range_end_line=end.get("line", 0),
        )

    async def document_symbols(self, file_path: str) -> list[LSPSymbol]:
        await self._ensure_file_open(file_path)
        result = await self._send_request("textDocument/documentSymbol", {
            "textDocument": {"uri": self._path_to_uri(str(Path(file_path).resolve()))},
        })
        if not isinstance(result, list):
            return []
        symbols: list[LSPSymbol] = []
        for item in result:
            if not isinstance(item, dict):
                continue
            try:
                symbols.append(_parse_symbol(item))
            except ValueError:
                logger.debug("Skipping malformed LSP document symbol")
        return symbols

    async def _send_request(
        self,
        method: str,
        params: dict[str, Any],
        *,
        timeout: float = 30.0,
    ) -> Any:
        if not self._stdin or not self._process or self._process.returncode is not None:
            raise LSPTransportClosed("LSP client not running")
        msg_id = self._next_id
        self._next_id += 1
        message = {"jsonrpc": "2.0", "id": msg_id, "method": method, "params": params}
        future: asyncio.Future[Any] = asyncio.get_event_loop().create_future()
        self._pending[msg_id] = future
        try:
            await self._write_message(message)
            return await asyncio.wait_for(future, timeout=timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
            self._pending.pop(msg_id, None)
            try:
                await self._send_notification("$/cancelRequest", {"id": msg_id})
            except (OSError, LSPTransportClosed):
                # Preserve the caller's cancellation when the transport closed.
                logger.debug("LSP request cancellation reached a closed transport", exc_info=True)
            if isinstance(exc, asyncio.TimeoutError):
                raise RuntimeError(f"LSP request timed out: {method}") from exc
            raise
        except BaseException:
            self._pending.pop(msg_id, None)
            raise

    async def _send_notification(self, method: str, params: dict[str, Any]) -> None:
        if not self._stdin or not self._process or self._process.returncode is not None:
            raise LSPTransportClosed("LSP client not running")
        message = {"jsonrpc": "2.0", "method": method, "params": params}
        await self._write_message(message)

    async def _write_message(self, message: dict[str, Any]) -> None:
        body = json.dumps(message).encode("utf-8")
        header = f"Content-Length: {len(body)}\r\n\r\n".encode("ascii")
        async with self._write_lock:
            if not self._stdin:
                raise LSPTransportClosed("LSP client not running")
            try:
                self._stdin.write(header + body)
                await self._stdin.drain()
            except OSError:
                self._initialized = False
                raise

    async def _dispatch_server_request(self, message: dict[str, Any]) -> None:
        async with self._server_request_lock:
            await self._respond_to_server_request(message)

    async def _respond_to_server_request(self, message: dict[str, Any]) -> None:
        response: dict[str, Any] = {"jsonrpc": "2.0", "id": message["id"]}
        if message.get("method") == "workspace/configuration":
            response["result"] = []
            raw_params = message.get("params")
            raw_items = raw_params.get("items") if isinstance(raw_params, dict) else None
            for item in (raw_items if isinstance(raw_items, list) else ()):
                value: Any = self.settings
                section = item.get("section") if isinstance(item, dict) else None
                if isinstance(section, str) and section:
                    for part in section.split("."):
                        value = value.get(part) if isinstance(value, dict) else None
                response["result"].append(value)
        elif message["method"] == "workspace/applyEdit":
            handler = self._apply_edit_handler
            if handler is None:
                response["result"] = {
                    "applied": False,
                    "failureReason": "Client does not accept workspace/applyEdit in this session",
                }
            else:
                try:
                    raw = handler(message.get("params") or {})
                    if asyncio.iscoroutine(raw) or isinstance(raw, asyncio.Future):
                        raw = await raw
                    if isinstance(raw, dict):
                        applied = bool(raw.get("applied", False))
                        payload: dict[str, Any] = {"applied": applied}
                        if not applied and isinstance(raw.get("failureReason"), str) and raw["failureReason"]:
                            payload["failureReason"] = raw["failureReason"]
                        response["result"] = payload
                    else:
                        response["result"] = {"applied": bool(raw)}
                except Exception as exc:
                    response["result"] = {"applied": False, "failureReason": str(exc)}
        else:
            response["error"] = {"code": -32601, "message": f"Unsupported client method: {message['method']}"}
        await self._write_message(response)

    async def _read_loop(self) -> None:
        buffer = bytearray()
        try:
            while True:
                chunk = await self._stdout.read(4096)  # type: ignore[union-attr]
                if not chunk:
                    break
                buffer.extend(chunk)
                while True:
                    sep_idx = buffer.find(b"\r\n\r\n")
                    if sep_idx < 0:
                        if len(buffer) > _MAX_LSP_HEADER_BYTES:
                            # Discard non-protocol stdout preamble before the
                            # latest Content-Length marker to avoid unbounded OOM.
                            marker = buffer.rfind(b"Content-Length:")
                            if marker > 0:
                                del buffer[:marker]
                            else:
                                logger.warning("LSP stdout exceeded header buffer limit without frame delimiter; closing reader")
                                return
                        break
                    header_end = sep_idx + 4
                    header = bytes(buffer[:sep_idx]).decode("utf-8", errors="replace")
                    content_length: int | None = None
                    for line in header.split("\r\n"):
                        if line.lower().startswith("content-length:"):
                            raw_len = line.split(":", 1)[1].strip()
                            try:
                                content_length = int(raw_len)
                            except ValueError:
                                content_length = None
                    if content_length is None or content_length <= 0:
                        logger.debug("Skipping malformed LSP header with invalid Content-Length: %r", header[:200])
                        del buffer[:header_end]
                        continue
                    if content_length > _MAX_LSP_FRAME_BYTES:
                        logger.warning(
                            "LSP frame Content-Length %d exceeds maximum %d bytes; closing reader",
                            content_length,
                            _MAX_LSP_FRAME_BYTES,
                        )
                        return
                    if len(buffer) < header_end + content_length:
                        break
                    body = bytes(buffer[header_end : header_end + content_length])
                    del buffer[: header_end + content_length]
                    try:
                        message = json.loads(body.decode("utf-8"))
                    except (UnicodeDecodeError, json.JSONDecodeError):
                        continue
                    if not isinstance(message, dict):
                        continue
                    msg_id = message.get("id")
                    # Each peer owns its request IDs; an inbound request can
                    # legitimately share an ID with one of our pending queries.
                    if "method" in message:
                        if msg_id is not None:
                            req_task = asyncio.create_task(self._dispatch_server_request(message))
                            self._server_request_tasks.add(req_task)
                            req_task.add_done_callback(self._server_request_tasks.discard)
                        elif message.get("method") == "textDocument/publishDiagnostics":
                            params = message.get("params")
                            if not isinstance(params, dict):
                                continue
                            uri = params.get("uri")
                            if not isinstance(uri, str) or not uri:
                                continue
                            path_key = self._file_key(self._file_path_from_uri(uri))
                            opened = next((state for path, state in self._opened_files.items() if self._file_key(path) == path_key), None)
                            if opened is not None and params.get("version", opened[0]) == opened[0]:
                                self.diagnostics[path_key] = params
                                self.diagnostics_changed.set()
                        continue
                    if msg_id is not None and msg_id in self._pending:
                        future = self._pending.pop(msg_id)
                        if not future.done():
                            if "error" in message:
                                error = message.get("error") if isinstance(message.get("error"), dict) else {}
                                future.set_exception(
                                    RuntimeError(str(error.get("message") or error or "LSP request failed"))
                                )
                            else:
                                future.set_result(message.get("result"))
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.debug("LSP read loop error: %s", exc)
        finally:
            for req_task in list(self._server_request_tasks):
                req_task.cancel()
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(RuntimeError("Language server connection closed"))
            self._pending.clear()

    async def _drain_stderr(self) -> None:
        """Drain language-server stderr so verbose logs cannot block stdio."""
        stderr = self._process.stderr if self._process else None
        if stderr is None:
            return
        while True:
            try:
                chunk = await stderr.read(4096)
                if not chunk:
                    break
                logger.debug("LSP stderr %s: %s", self._command, chunk.decode("utf-8", errors="replace").rstrip())
            except asyncio.CancelledError:
                break
            except Exception as exc:
                logger.debug("LSP stderr drain error: %s", exc)
                break

    def _path_to_uri(self, path: str) -> str:
        mapped = self._sandbox_runner.map_path_to_sandbox(path)
        if mapped.startswith("/"):
            return "file://" + quote(mapped, safe="/")
        return _path_to_uri(mapped)

    def _normalize_file_path(self, path: str) -> str:
        return str(Path(path).resolve())

    def _file_key(self, path: str):
        return os.path.normcase(path)

    def _file_path_from_uri(self, uri: str) -> str:
        parsed = urlparse(uri)
        if parsed.scheme and parsed.scheme != "file":
            return uri
        return self._normalize_file_path(_uri_to_path(uri, path_mapper=self._sandbox_runner.map_path_from_sandbox))

    async def _read_source_file(self, path: str) -> str:
        try:
            return await asyncio.to_thread(Path(path).read_text, encoding="utf-8", errors="replace")
        except OSError as exc:
            raise RuntimeError(f"Unable to read source file for LSP: {path}") from exc

    def _client_process_id(self):
        return os.getpid()

    def _workspace_name(self):
        return Path(self._workspace_root).name


class LSPManager:
    """Manages clients per workspace, language server and launch authority."""

    def __init__(
        self,
        *,
        max_clients: int = _MAX_LSP_CLIENTS,
        idle_ttl_seconds: float = _LSP_CLIENT_IDLE_TTL_SECONDS,
    ) -> None:
        self._clients: dict[tuple[str, str, ResolvedSandboxPolicy, str], LSPClient] = {}
        self._last_used: dict[tuple[str, str, ResolvedSandboxPolicy, str], float] = {}
        self._max_clients = max(1, int(max_clients))
        self._idle_ttl_seconds = max(0.0, float(idle_ttl_seconds))
        self._lock = asyncio.Lock()

    def server_for_file(self, file_path: str) -> str | None:
        ext = Path(file_path).suffix.lstrip(".").lower()
        return _LANGUAGE_SERVERS.get(ext)

    def language_for_file(self, file_path: str) -> str:
        ext = Path(file_path).suffix.lstrip(".").lower()
        lang = _language_id_for_extension(ext)
        if lang == "typescriptreact":
            return "typescript"
        if lang == "javascriptreact":
            return "javascript"
        return lang

    async def _evict_idle_and_lru_locked(self, *, keep_key: Any = None) -> None:
        now = time.monotonic()
        if self._idle_ttl_seconds > 0:
            expired_keys = [
                k for k in list(self._clients)
                if k != keep_key and (now - self._last_used.get(k, now)) > self._idle_ttl_seconds
            ]
            for expired_key in expired_keys:
                client = self._clients.pop(expired_key, None)
                self._last_used.pop(expired_key, None)
                if client is not None:
                    try:
                        await client.stop()
                    except (RuntimeError, OSError):
                        logger.debug("Failed to stop idle LSP client %s", expired_key[:2], exc_info=True)
        while len(self._clients) >= self._max_clients:
            candidates = [k for k in self._clients if k != keep_key]
            if not candidates:
                break
            lru_key = min(candidates, key=lambda k: self._last_used.get(k, 0.0))
            client = self._clients.pop(lru_key, None)
            self._last_used.pop(lru_key, None)
            if client is not None:
                try:
                    await client.stop()
                except (RuntimeError, OSError):
                    logger.debug("Failed to stop LRU LSP client %s", lru_key[:2], exc_info=True)

    def is_available(
        self, file_path: str, workspace_root: str, *,
        sandbox_policy: SandboxPolicy | None = None,
    ) -> bool:
        server = self.server_for_file(file_path)
        if not server:
            return False
        workspace_root = str(Path(workspace_root).expanduser().resolve())
        executable = _resolve_server_executable(server, workspace_root)
        if executable is None:
            return False
        return _lsp_sandbox_runner(workspace_root, sandbox_policy).capability().available

    async def get_client(
        self, file_path: str, workspace_root: str, *,
        sandbox_policy: SandboxPolicy | None = None,
    ) -> LSPClient | None:
        server = self.server_for_file(file_path)
        if not server:
            return None
        workspace_root = str(Path(workspace_root).expanduser().resolve())
        executable = _resolve_server_executable(server, workspace_root)
        if executable is None:
            return None
        runner = _lsp_sandbox_runner(workspace_root, sandbox_policy)
        policy = runner._policy
        key = (
            workspace_root, server, policy.resolve(cwd=workspace_root),
            json.dumps({
                "environment": vars(policy.shell_environment_policy),
                "overrides": policy.env_overrides,
            }, sort_keys=True),
        )
        async with self._lock:
            client = self._clients.get(key)
            if client is not None and not client.is_running():
                await client.stop()
                client = None
                self._clients.pop(key, None)
                self._last_used.pop(key, None)
            if client is None:
                await self._evict_idle_and_lru_locked(keep_key=key)
                args = _SERVER_ARGS.get(server, [])
                if not runner.capability().available:
                    logger.warning(
                        "LSP sandbox unavailable for %s: %s",
                        server,
                        runner.capability().reason,
                    )
                    return None
                client = LSPClient(
                    executable,
                    args,
                    workspace_root,
                    server_name=server,
                    sandbox_runner=runner,
                )
                client._max_open_files = _MAX_OPEN_FILES_PER_CLIENT
                self._clients[key] = client
                self._last_used[key] = time.monotonic()
                try:
                    await client.start()
                except (RuntimeError, asyncio.CancelledError) as exc:
                    logger.debug("LSP start failed for %s: %s", server, exc)
                    if not client.startup_cleanup_pending:
                        self._clients.pop(key, None)
                        self._last_used.pop(key, None)
                    if isinstance(exc, asyncio.CancelledError):
                        raise
                    return None
            else:
                self._last_used[key] = time.monotonic()
            return client

    async def stop_matching(
        self,
        *,
        workspace_root: str | None = None,
        languages: set[str] | None = None,
    ) -> int:
        """Stop active agent LSP clients matching workspace_root and/or language set."""
        target_root = str(Path(workspace_root).expanduser().resolve()) if workspace_root else None
        normalized_langs = {lang.strip().lower() for lang in languages} if languages is not None else None
        stopped = 0
        async with self._lock:
            for key, client in list(self._clients.items()):
                client_root, server_name = key[0], key[1]
                if normalized_langs is not None:
                    server_langs = _SERVER_TO_LANGUAGES.get(server_name, set())
                    if not (server_langs & normalized_langs):
                        continue
                if target_root is not None:
                    try:
                        cand = Path(os.path.normcase(str(Path(client_root).resolve())))
                        root = Path(os.path.normcase(target_root))
                        if cand != root and not cand.is_relative_to(root):
                            continue
                    except (OSError, ValueError):
                        if os.path.normcase(client_root) != os.path.normcase(target_root):
                            continue
                try:
                    await client.stop()
                except (RuntimeError, OSError):
                    logger.debug("Failed to stop agent LSP client %s", key[:2], exc_info=True)
                else:
                    self._clients.pop(key, None)
                    self._last_used.pop(key, None)
                    stopped += 1
        return stopped

    async def close_file(self, file_path: str, workspace_root: str) -> None:
        server = self.server_for_file(file_path)
        if not server:
            return
        workspace_root = str(Path(workspace_root).expanduser().resolve())
        for key, client in list(self._clients.items()):
            if key[:2] == (workspace_root, server) and client.is_running():
                await client.close_file(file_path)

    async def shutdown_all(self) -> None:
        async with self._lock:
            failures = []
            for key, client in list(self._clients.items()):
                try:
                    await client.stop()
                except (RuntimeError, OSError) as exc:
                    failures.append(str(exc))
                else:
                    self._clients.pop(key, None)
                    self._last_used.pop(key, None)
            if failures:
                raise RuntimeError("Language servers remain owned after failed shutdown: " + "; ".join(failures))


# ── Helpers ─────────────────────────────────────────────────────────

def _is_within_path(candidate: Path, root: Path) -> bool:
    try:
        candidate.relative_to(root)
        return True
    except ValueError:
        return False


def _resolve_server_executable(server: str, workspace_root: str) -> str | None:
    """Resolve from absolute non-workspace PATH entries only."""
    workspace = Path(workspace_root).expanduser().resolve()
    raw_path = str(sanitized_subprocess_env().get("PATH") or "")
    safe_entries: list[str] = []
    for raw_entry in raw_path.split(os.pathsep):
        entry = raw_entry.strip().strip('"')
        if not entry:
            continue
        candidate = Path(entry).expanduser()
        if not candidate.is_absolute():
            continue
        try:
            resolved_entry = candidate.resolve()
        except OSError:
            continue
        if _is_within_path(resolved_entry, workspace):
            continue
        safe_entries.append(str(resolved_entry))
    executable = shutil.which(server, path=os.pathsep.join(safe_entries))
    if not executable:
        return None
    try:
        resolved = Path(executable).resolve(strict=True)
    except OSError:
        return None
    if _is_within_path(resolved, workspace):
        return None
    return str(resolved)


def _lsp_sandbox_runner(
    workspace_root: str, sandbox_policy: SandboxPolicy | None = None,
) -> SandboxRunner:
    if sandbox_policy is not None:
        return SandboxRunner(replace(sandbox_policy, timeout=0))
    workspace = Path(workspace_root).expanduser().resolve()
    return SandboxRunner(
        SandboxPolicy(
            workspace_root=workspace,
            writable_roots=(),
            readable_roots=(),
            allow_network=False,
            timeout=0,
        )
    )

def _path_to_uri(path: str) -> str:
    return Path(path).resolve().as_uri()


def _uri_to_path(uri: str, *, path_mapper: Callable[[str], str] | None = None) -> str:
    parsed = urlparse(uri)
    if parsed.scheme and parsed.scheme != "file":
        return uri
    path = unquote(parsed.path if parsed.scheme else uri)
    if parsed.scheme == "file" and parsed.netloc and parsed.netloc.lower() != "localhost":
        path = f"//{parsed.netloc}{path}"
    if path_mapper is not None:
        path = path_mapper(path)
    if os.name == "nt" and path.startswith("/") and len(path) >= 3 and path[2] == ":":
        path = path[1:]
    return path.replace("/", os.sep) if os.name == "nt" else path


def _parse_locations(
    result: Any,
    *,
    path_mapper: Callable[[str], str] | None = None,
) -> list[LSPLocation]:
    if not result:
        return []
    if isinstance(result, dict):
        result = [result]
    if not isinstance(result, list):
        return []
    locations: list[LSPLocation] = []
    for item in result:
        if not isinstance(item, dict):
            continue
        # Definition may return either Location or LocationLink.
        uri = str(item.get("uri") or item.get("targetUri") or "")
        if not uri:
            continue
        rng = item.get("range") or item.get("targetSelectionRange") or item.get("targetRange") or {}
        start = (
            rng.get("start", {})
            if isinstance(rng, dict) and isinstance(rng.get("start", {}), dict)
            else {}
        )
        end = (
            rng.get("end", {})
            if isinstance(rng, dict) and isinstance(rng.get("end", {}), dict)
            else {}
        )
        line = _lsp_position_component(start, "line")
        character = _lsp_position_component(start, "character")
        end_line = _lsp_position_component(end, "line")
        end_character = _lsp_position_component(end, "character")
        if None in {line, character, end_line, end_character}:
            continue
        locations.append(LSPLocation(
            file=_uri_to_path(uri, path_mapper=path_mapper),
            line=line,
            character=character,
            end_line=end_line,
            end_character=end_character,
        ))
    return locations


def _parse_symbol(item: dict[str, Any]) -> LSPSymbol:
    location = item.get("location")
    location_range = location.get("range") if isinstance(location, dict) else None
    rng = location_range or item.get("range") or {}
    start = (
        rng.get("start", {})
        if isinstance(rng, dict) and isinstance(rng.get("start", {}), dict)
        else {}
    )
    end = (
        rng.get("end", {})
        if isinstance(rng, dict) and isinstance(rng.get("end", {}), dict)
        else {}
    )
    line = _lsp_position_component(start, "line")
    character = _lsp_position_component(start, "character")
    end_line = _lsp_position_component(end, "line")
    end_character = _lsp_position_component(end, "character")
    kind = item.get("kind", 0)
    if (
        line is None
        or character is None
        or end_line is None
        or end_character is None
        or isinstance(kind, bool)
        or not isinstance(kind, int)
        or kind < 0
        or kind > 9_007_199_254_740_991
    ):
        raise ValueError("malformed LSP symbol")
    children: list[LSPSymbol] = []
    raw_children = item.get("children")
    if isinstance(raw_children, list):
        for child in raw_children:
            if not isinstance(child, dict):
                continue
            try:
                children.append(_parse_symbol(child))
            except (ValueError, TypeError):
                logger.debug("Skipping malformed nested LSP symbol")
    return LSPSymbol(
        name=str(item.get("name") or ""),
        kind=kind,
        line=line,
        character=character,
        end_line=end_line,
        end_character=end_character,
        children=children,
    )


def _lsp_position_component(value: Any, field: str) -> int | None:
    if not isinstance(value, dict):
        return None
    if field not in value:
        return 0
    component = value[field]
    if isinstance(component, bool) or not isinstance(component, int) or component < 0:
        return None
    if component > 9_007_199_254_740_991:
        return None
    return component


def _language_id_for_extension(ext: str) -> str:
    mapping = {
        "py": "python", "pyi": "python",
        "ts": "typescript", "tsx": "typescriptreact",
        "js": "javascript", "jsx": "javascriptreact",
        "go": "go", "rs": "rust", "java": "java",
        "kt": "kotlin", "kts": "kotlin",
        "swift": "swift",
        "tex": "latex", "latex": "latex",
        "c": "c", "cpp": "cpp", "h": "c", "hpp": "cpp",
        "rb": "ruby", "cs": "csharp",
        "yaml": "yaml", "yml": "yaml",
    }
    return mapping.get(ext.lower(), "plaintext")


# Global singleton
_lsp_manager: LSPManager | None = None


def get_lsp_manager() -> LSPManager:
    global _lsp_manager
    if _lsp_manager is None:
        _lsp_manager = LSPManager()
    return _lsp_manager
