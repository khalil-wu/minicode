"""TypeScript ``tsserver`` stdio client implementing the editor LSP contract.

Provides real semantic navigation (definition, typeDefinition, implementation,
references with declaration/write/call/read classification, hover, documentSymbol,
documentHighlight, rename, and projectInfo unconfigured detection) using the
official TypeScript ``tsserver`` process without writing unsaved buffers to disk.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from pathlib import Path
from typing import Any

from backend.lsp.client import (
    _MAX_LSP_FRAME_BYTES,
    _MAX_LSP_HEADER_BYTES,
    LSPTransportClosed,
    _uri_to_path,
)

logger = logging.getLogger(__name__)

_INFERRED_PROJECT_RE = re.compile(r"^/dev/null/inferredProject\d+\*$")
_CALL_SUFFIX_RE = re.compile(r"^\s*(?:<[^>()]*>\s*)?\(")
_STOP_TIMEOUT_SECONDS = 2.0


def _script_kind_for_document(path: str, language: str | None = None) -> str:
    lang = (language or "").strip().lower()
    suffix = Path(path).suffix.lower()
    if lang == "typescriptreact" or suffix == ".tsx":
        return "TSX"
    if lang == "javascriptreact" or suffix == ".jsx":
        return "JSX"
    if lang == "javascript" or suffix in {".js", ".mjs", ".cjs"}:
        return "JS"
    return "TS"


def _ts_span_to_lsp_range(
    start: dict[str, Any] | None,
    end: dict[str, Any] | None,
) -> dict[str, dict[str, int]]:
    s_line = max(0, int((start or {}).get("line", 1)) - 1)
    s_char = max(0, int((start or {}).get("offset", 1)) - 1)
    e_line = max(0, int((end or start or {}).get("line", s_line + 1)) - 1)
    e_char = max(0, int((end or start or {}).get("offset", s_char + 1)) - 1)
    return {
        "start": {"line": s_line, "character": s_char},
        "end": {"line": e_line, "character": e_char},
    }


def classify_tsserver_reference_type(ref: dict[str, Any]) -> str:
    """Classify a tsserver reference entry into declaration/write/call/read."""
    if ref.get("isDefinition") is True:
        return "declaration"
    if ref.get("isWriteAccess") is True:
        return "write"
    line_text = ref.get("lineText")
    end = ref.get("end")
    start = ref.get("start")
    if (
        isinstance(line_text, str)
        and isinstance(end, dict)
        and isinstance(start, dict)
        and int(start.get("line", 0)) == int(end.get("line", 0))
    ):
        end_col = max(0, int(end.get("offset", 1)) - 1)
        if end_col <= len(line_text) and _CALL_SUFFIX_RE.match(line_text[end_col:]):
            return "call"
    return "read"


def map_tsserver_references_to_lsp(
    refs: Any,
    *,
    include_declaration: bool = True,
) -> list[dict[str, Any]]:
    """Convert tsserver ``references`` body.refs into LSP locations with referenceType."""
    if not isinstance(refs, list):
        return []
    locations: list[dict[str, Any]] = []
    for ref in refs:
        if not isinstance(ref, dict):
            continue
        file_path = ref.get("file")
        if not isinstance(file_path, str) or not file_path:
            continue
        if not include_declaration and ref.get("isDefinition") is True:
            continue
        try:
            uri = Path(file_path).resolve().as_uri()
        except OSError:
            uri = Path(file_path).as_uri()
        entry: dict[str, Any] = {
            "uri": uri,
            "range": _ts_span_to_lsp_range(ref.get("start"), ref.get("end")),
            "referenceType": classify_tsserver_reference_type(ref),
        }
        line_text = ref.get("lineText")
        if isinstance(line_text, str):
            entry["lineText"] = line_text
        locations.append(entry)
    return locations


def is_tsserver_project_unconfigured(body: Any) -> bool:
    if not isinstance(body, dict):
        return False
    config_file = body.get("configFileName")
    return isinstance(config_file, str) and bool(_INFERRED_PROJECT_RE.match(config_file))


def _convert_navtree_item(item: dict[str, Any]) -> dict[str, Any] | None:
    name = item.get("text")
    spans = item.get("spans")
    if not isinstance(name, str) or not name or not isinstance(spans, list) or not spans:
        return None
    primary_span = spans[0] if isinstance(spans[0], dict) else {}
    full_range = _ts_span_to_lsp_range(primary_span.get("start"), primary_span.get("end"))
    name_span = item.get("nameSpan") if isinstance(item.get("nameSpan"), dict) else primary_span
    selection_range = _ts_span_to_lsp_range(name_span.get("start"), name_span.get("end"))
    kind_name = str(item.get("kind") or "").lower()
    kind_map = {
        "module": 2,
        "namespace": 3,
        "class": 5,
        "method": 6,
        "property": 7,
        "getter": 7,
        "setter": 7,
        "constructor": 9,
        "enum": 10,
        "interface": 11,
        "function": 12,
        "var": 13,
        "let": 13,
        "const": 14,
        "type": 26,
    }
    children: list[dict[str, Any]] = []
    for child in item.get("childItems") or []:
        if isinstance(child, dict):
            converted = _convert_navtree_item(child)
            if converted is not None:
                children.append(converted)
    symbol: dict[str, Any] = {
        "name": name,
        "kind": kind_map.get(kind_name, 13),
        "range": full_range,
        "selectionRange": selection_range,
    }
    if children:
        symbol["children"] = children
    return symbol


class TSServerClient:
    """Async stdio client for Microsoft TypeScript ``tsserver``."""

    def __init__(
        self,
        command: str,
        args: list[str],
        workspace_root: str,
        *,
        server_name: str = "tsserver",
        sandbox_runner: Any = None,
        initialization_options: dict[str, Any] | None = None,
    ) -> None:
        self.command = command
        self.args = list(args)
        self.workspace_root = str(Path(workspace_root).resolve())
        self.server_name = server_name
        self._sandbox_runner = sandbox_runner
        self._initialization_options = initialization_options
        self._process: asyncio.subprocess.Process | None = None
        self._reader_task: asyncio.Task[None] | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._write_lock = asyncio.Lock()
        self._seq = 0
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._opened_files: dict[str, tuple[int, str]] = {}
        self._opened_kinds: dict[str, str] = {}
        self.diagnostics: dict[str, dict[str, Any]] = {}
        self.diagnostics_changed = asyncio.Event()
        self.settings: dict[str, Any] = {}
        self.capabilities: dict[str, Any] = {
            "definitionProvider": True,
            "typeDefinitionProvider": True,
            "implementationProvider": True,
            "referencesProvider": True,
            "hoverProvider": True,
            "documentSymbolProvider": True,
            "documentHighlightProvider": True,
            "renameProvider": True,
        }

    def is_running(self) -> bool:
        return self._process is not None and self._process.returncode is None

    @staticmethod
    def _path_to_uri(path: str) -> str:
        if path.startswith("file://"):
            return path
        return Path(path).resolve().as_uri()

    @staticmethod
    def _normalize_path(path: str) -> str:
        if path.startswith("file://"):
            path = _uri_to_path(path)
        try:
            return str(Path(path).resolve())
        except OSError:
            return os.path.abspath(path)

    async def start(self) -> None:
        if self.is_running():
            return
        argv = [self.command, *self.args]
        if self._sandbox_runner is not None:
            self._process = await self._sandbox_runner.spawn_interactive(
                argv,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=self.workspace_root,
            )
        else:
            self._process = await asyncio.create_subprocess_exec(
                *argv,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                cwd=self.workspace_root,
            )
        self._reader_task = asyncio.create_task(self._read_stdout(), name=f"{self.server_name}-stdout")
        self._stderr_task = asyncio.create_task(self._drain_stderr(), name=f"{self.server_name}-stderr")
        try:
            await self._command(
                "configure",
                {
                    "hostInfo": "MiniCode",
                    "preferences": {
                        "includeInlayParameterNameHints": "none",
                    },
                },
                timeout=15.0,
            )
        except Exception:
            await self.stop()
            raise

    async def stop(self) -> None:
        proc = self._process
        self._process = None
        if proc is not None and proc.returncode is None and proc.stdin is not None:
            try:
                self._seq += 1
                payload = json.dumps({"seq": self._seq, "type": "request", "command": "exit"}) + "\n"
                proc.stdin.write(payload.encode("utf-8"))
                await asyncio.wait_for(proc.stdin.drain(), timeout=0.5)
            except (OSError, TimeoutError, RuntimeError):
                logger.debug("tsserver exit command write skipped during stop", exc_info=True)
        for task in (self._reader_task, self._stderr_task):
            if task is not None and not task.done():
                task.cancel()
        tasks = [task for task in (self._reader_task, self._stderr_task) if task is not None]
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        self._reader_task = None
        self._stderr_task = None
        if proc is not None and proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=0.5)
            except TimeoutError:
                if self._sandbox_runner is not None:
                    await self._sandbox_runner.terminate(proc)
                else:
                    proc.terminate()
                    try:
                        await asyncio.wait_for(proc.wait(), timeout=_STOP_TIMEOUT_SECONDS)
                    except TimeoutError:
                        proc.kill()
                        await proc.wait()
        if self._sandbox_runner is not None:
            try:
                await self._sandbox_runner.cleanup()
            except (OSError, RuntimeError):
                logger.debug("tsserver sandbox cleanup error ignored during stop", exc_info=True)
        self._fail_pending(LSPTransportClosed("tsserver stopped"))
        self._opened_files.clear()
        self._opened_kinds.clear()

    def _fail_pending(self, exc: BaseException) -> None:
        pending = list(self._pending.values())
        self._pending.clear()
        for fut in pending:
            if not fut.done():
                fut.set_exception(exc)

    async def _drain_stderr(self) -> None:
        proc = self._process
        if proc is None or proc.stderr is None:
            return
        try:
            while True:
                chunk = await proc.stderr.read(4096)
                if not chunk:
                    break
        except asyncio.CancelledError:
            raise
        except (OSError, RuntimeError):
            logger.debug("tsserver stderr drain ended", exc_info=True)

    async def _read_stdout(self) -> None:
        proc = self._process
        if proc is None or proc.stdout is None:
            return
        stdout = proc.stdout
        try:
            while True:
                headers: dict[str, str] = {}
                header_bytes = 0
                while True:
                    line = await stdout.readline()
                    if not line:
                        return
                    header_bytes += len(line)
                    if header_bytes > _MAX_LSP_HEADER_BYTES:
                        raise LSPTransportClosed("tsserver header exceeded size limit")
                    if line in (b"\r\n", b"\n"):
                        break
                    decoded = line.decode("ascii", errors="replace")
                    if ":" in decoded:
                        key, value = decoded.split(":", 1)
                        headers[key.strip().lower()] = value.strip()
                content_length_raw = headers.get("content-length")
                if not content_length_raw:
                    continue
                content_length = int(content_length_raw)
                if content_length < 0 or content_length > _MAX_LSP_FRAME_BYTES:
                    raise LSPTransportClosed(f"Invalid tsserver Content-Length: {content_length}")
                body_bytes = await stdout.readexactly(content_length)
                try:
                    message = json.loads(body_bytes.decode("utf-8"))
                except (UnicodeDecodeError, ValueError):
                    continue
                if not isinstance(message, dict):
                    continue
                if message.get("type") == "response":
                    req_seq = message.get("request_seq")
                    if isinstance(req_seq, int):
                        fut = self._pending.pop(req_seq, None)
                        if fut is not None and not fut.done():
                            fut.set_result(message)
        except asyncio.CancelledError:
            raise
        except (OSError, ValueError, asyncio.IncompleteReadError, LSPTransportClosed, RuntimeError) as exc:
            self._fail_pending(LSPTransportClosed(f"tsserver stdout error: {exc}"))
        finally:
            self._fail_pending(LSPTransportClosed("tsserver stdout closed"))

    async def _command(
        self,
        command: str,
        arguments: dict[str, Any] | None = None,
        *,
        expect_response: bool = True,
        timeout: float = 20.0,
    ) -> dict[str, Any] | None:
        proc = self._process
        if proc is None or proc.returncode is not None or proc.stdin is None:
            raise LSPTransportClosed("tsserver process is not running")
        self._seq += 1
        seq = self._seq
        request: dict[str, Any] = {
            "seq": seq,
            "type": "request",
            "command": command,
        }
        if arguments is not None:
            request["arguments"] = arguments
        future: asyncio.Future[dict[str, Any]] | None = None
        if expect_response:
            loop = asyncio.get_running_loop()
            future = loop.create_future()
            self._pending[seq] = future
        wire = (json.dumps(request, ensure_ascii=False) + "\n").encode("utf-8")
        try:
            async with self._write_lock:
                proc.stdin.write(wire)
                await proc.stdin.drain()
        except Exception as exc:
            self._pending.pop(seq, None)
            raise LSPTransportClosed(f"Failed to write to tsserver: {exc}") from exc
        if not expect_response or future is None:
            return None
        try:
            return await asyncio.wait_for(future, timeout=timeout)
        except BaseException:
            self._pending.pop(seq, None)
            raise

    async def _send_notification(self, method: str, params: dict[str, Any]) -> None:
        # EditorLanguageServers sends workspace/didChangeConfiguration on startup;
        # tsserver already configured itself in start().
        _ = (method, params)

    async def _sync_file(self, path: str, content: str, language: str | None = None) -> bool:
        norm = self._normalize_path(path)
        script_kind = _script_kind_for_document(norm, language)
        existing = self._opened_files.get(path)
        if existing is not None and existing[1] == content and self._opened_kinds.get(path) == script_kind:
            return False
        next_version = 1 if existing is None else existing[0] + 1
        if existing is None:
            await self._command(
                "open",
                {
                    "file": norm,
                    "fileContent": content,
                    "scriptKindName": script_kind,
                    "projectRootPath": self.workspace_root,
                },
                expect_response=False,
            )
        else:
            await self._command(
                "updateOpen",
                {
                    "changedFiles": [],
                    "closedFiles": [],
                    "openFiles": [
                        {
                            "file": norm,
                            "fileContent": content,
                            "scriptKindName": script_kind,
                            "projectRootPath": self.workspace_root,
                        }
                    ],
                },
                expect_response=True,
                timeout=10.0,
            )
        self._opened_files[path] = (next_version, content)
        self._opened_kinds[path] = script_kind
        return True

    async def refresh_open_file(self, path: str, content: str, language: str | None = None) -> None:
        norm = self._normalize_path(path)
        script_kind = _script_kind_for_document(norm, language)
        existing = self._opened_files.get(path)
        next_version = 1 if existing is None else existing[0] + 1
        await self._command(
            "updateOpen",
            {
                "changedFiles": [],
                "closedFiles": [],
                "openFiles": [
                    {
                        "file": norm,
                        "fileContent": content,
                        "scriptKindName": script_kind,
                        "projectRootPath": self.workspace_root,
                    }
                ],
            },
            expect_response=True,
            timeout=10.0,
        )
        self._opened_files[path] = (next_version, content)
        self._opened_kinds[path] = script_kind

    async def close_file(self, path: str) -> None:
        if path not in self._opened_files:
            return
        norm = self._normalize_path(path)
        self._opened_files.pop(path, None)
        self._opened_kinds.pop(path, None)
        try:
            await self._command("close", {"file": norm}, expect_response=False)
        except LSPTransportClosed:
            pass

    async def notify_watched_files(self, events: list[tuple[str, int]]) -> None:
        if not events or not self.is_running():
            return
        try:
            await self._command("reloadProjects", None, expect_response=True, timeout=5.0)
        except (OSError, TimeoutError, LSPTransportClosed, RuntimeError):
            logger.debug("tsserver reloadProjects failed", exc_info=True)

    async def get_references_status(self, path: str) -> str:
        norm = self._normalize_path(path)
        try:
            response = await self._command(
                "projectInfo",
                {"file": norm, "needFileNameList": False},
                expect_response=True,
                timeout=1.0,
            )
        except (OSError, TimeoutError, LSPTransportClosed, RuntimeError):
            return "success"
        if not response or not response.get("success"):
            return "success"
        return "unconfigured" if is_tsserver_project_unconfigured(response.get("body")) else "success"

    def _file_pos_args(self, params: dict[str, Any]) -> dict[str, Any]:
        uri = ((params.get("textDocument") or {}).get("uri")) or ""
        position = params.get("position") or {}
        norm = self._normalize_path(uri)
        return {
            "file": norm,
            "line": int(position.get("line", 0)) + 1,
            "offset": int(position.get("character", 0)) + 1,
        }

    def _spans_to_locations(self, items: Any) -> list[dict[str, Any]]:
        if not isinstance(items, list):
            return []
        locations: list[dict[str, Any]] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            file_path = item.get("file")
            if not isinstance(file_path, str) or not file_path:
                continue
            try:
                uri = Path(file_path).resolve().as_uri()
            except OSError:
                uri = Path(file_path).as_uri()
            locations.append(
                {
                    "uri": uri,
                    "range": _ts_span_to_lsp_range(item.get("start"), item.get("end")),
                }
            )
        return locations

    async def _send_request(self, method: str, params: dict[str, Any], timeout: float = 20.0) -> Any:
        if method == "textDocument/definition":
            resp = await self._command("definitionAndBoundSpan", self._file_pos_args(params), timeout=timeout)
            if not resp or not resp.get("success"):
                return []
            body = resp.get("body")
            if isinstance(body, dict):
                return self._spans_to_locations(body.get("definitions"))
            return self._spans_to_locations(body)

        if method == "textDocument/typeDefinition":
            resp = await self._command("typeDefinition", self._file_pos_args(params), timeout=timeout)
            if not resp or not resp.get("success"):
                return []
            return self._spans_to_locations(resp.get("body"))

        if method == "textDocument/implementation":
            resp = await self._command("implementation", self._file_pos_args(params), timeout=timeout)
            if not resp or not resp.get("success"):
                return []
            return self._spans_to_locations(resp.get("body"))

        if method == "textDocument/references":
            resp = await self._command("references", self._file_pos_args(params), timeout=timeout)
            if not resp or not resp.get("success"):
                return []
            body = resp.get("body")
            refs = body.get("refs") if isinstance(body, dict) else None
            include_decl = bool((params.get("context") or {}).get("includeDeclaration", True))
            return map_tsserver_references_to_lsp(refs, include_declaration=include_decl)

        if method == "textDocument/hover":
            resp = await self._command("quickinfo", self._file_pos_args(params), timeout=timeout)
            if not resp or not resp.get("success"):
                return None
            body = resp.get("body")
            if not isinstance(body, dict):
                return None
            display = str(body.get("displayString") or "").strip()
            docs = str(body.get("documentation") or "").strip()
            parts: list[str] = []
            if display:
                parts.append(f"```ts\n{display}\n```")
            if docs:
                parts.append(docs)
            if not parts:
                return None
            return {
                "contents": {"kind": "markdown", "value": "\n\n".join(parts)},
                "range": _ts_span_to_lsp_range(body.get("start"), body.get("end")),
            }

        if method == "textDocument/documentSymbol":
            uri = ((params.get("textDocument") or {}).get("uri")) or ""
            resp = await self._command("navtree", {"file": self._normalize_path(uri)}, timeout=timeout)
            if not resp or not resp.get("success"):
                return []
            body = resp.get("body")
            if not isinstance(body, dict):
                return []
            symbols: list[dict[str, Any]] = []
            for child in body.get("childItems") or []:
                if isinstance(child, dict):
                    converted = _convert_navtree_item(child)
                    if converted is not None:
                        symbols.append(converted)
            return symbols

        if method == "textDocument/documentHighlight":
            args = self._file_pos_args(params)
            args["filesToSearch"] = [args["file"]]
            resp = await self._command("documentHighlights", args, timeout=timeout)
            if not resp or not resp.get("success"):
                return []
            highlights: list[dict[str, Any]] = []
            for entry in resp.get("body") or []:
                if not isinstance(entry, dict):
                    continue
                for span in entry.get("highlightSpans") or []:
                    if not isinstance(span, dict):
                        continue
                    kind_str = str(span.get("kind") or "")
                    kind_num = 3 if kind_str == "writtenReference" else 2
                    highlights.append(
                        {
                            "range": _ts_span_to_lsp_range(span.get("start"), span.get("end")),
                            "kind": kind_num,
                        }
                    )
            return highlights

        if method == "textDocument/rename":
            args = self._file_pos_args(params)
            args["findInComments"] = False
            args["findInStrings"] = False
            resp = await self._command("rename", args, timeout=timeout)
            if not resp or not resp.get("success"):
                return {}
            body = resp.get("body")
            if not isinstance(body, dict):
                return {}
            info = body.get("info")
            if isinstance(info, dict) and not info.get("canRename", True):
                return {}
            new_name = str(params.get("newName") or "")
            changes: dict[str, list[dict[str, Any]]] = {}
            for group in body.get("locs") or []:
                if not isinstance(group, dict):
                    continue
                file_path = group.get("file")
                if not isinstance(file_path, str) or not file_path:
                    continue
                uri = Path(file_path).resolve().as_uri()
                edits = changes.setdefault(uri, [])
                for loc in group.get("locs") or []:
                    if not isinstance(loc, dict):
                        continue
                    edits.append(
                        {
                            "range": _ts_span_to_lsp_range(loc.get("start"), loc.get("end")),
                            "newText": new_name,
                        }
                    )
            return {"changes": changes}

        return None
