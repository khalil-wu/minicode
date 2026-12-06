"""
LSP-enhanced code navigation tools.

These tools wrap the lightweight LSP client to provide precise, language-server-
backed code navigation. When a language server is available for the target file's
language, the LSP is used for precise results. When no server is available, the
tools fail with an actionable install hint; the existing AST tools remain
available separately for symbol-name search.

Tools provided:
  - lsp_go_to_definition: Jump to symbol definition using LSP
  - lsp_find_references: Find all references to a symbol using LSP
  - lsp_hover: Get hover/type information for a symbol using LSP
  - lsp_document_symbols: List all symbols in a document using LSP

These augment (not replace) the existing ast_tools.py GoToDefinition / FindReferences
tools.
"""

from __future__ import annotations

import asyncio
import logging
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

from backend.lsp.client import LSPLocation, _language_id_for_extension, get_lsp_manager
from backend.permissions.context import ToolExecutionContext
from backend.sandbox.policy import SandboxPolicy, sandbox_policy_for_permission_context
from backend.services.code_navigation_settings import check_code_navigation_enabled
from backend.tools.base import (
    BaseTool,
    PermissionLevel,
    ToolResult,
    ToolSchema,
)
from backend.tools.contracts import ToolSpec
from backend.tools.path_resolution import (
    PathTraversalError,
    _is_bypass_mode,
    _is_declared_readable_path,
    _resolve_path,
)

logger = logging.getLogger(__name__)

_MAX_LOCATIONS = 30
_MAX_HOVER_CHARS = 4_000
_MAX_SYMBOLS = 100


class LSPGoToDefinitionTool(BaseTool):
    """Jump to a symbol's definition using a language server."""

    name = "lsp_go_to_definition"
    description = (
        "Use a Language Server (pyright, tsserver, gopls, etc.) to find the precise "
        "definition location of a symbol at the given file:line:character. "
        "More accurate than AST-based go_to_definition when a language server is installed."
    )
    permission = PermissionLevel.AUTO
    read_only = True
    workspace_path_fields = ("file_path", "workspace_root")
    open_world = False
    result_kind = "code"
    activity_kind = "genericTool"
    display_label = "LSP Go to Definition"
    max_result_chars = 8_000

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            capability="code.lsp.definition",
            toolset="code",
            exposure="deferred",
            required_args=("file_path", "line", "character"),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Source file path, absolute or relative to the current workspace.",
                    },
                    "line": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "Line number. Interpreted as 0-based unless line_base is 1.",
                    },
                    "character": {
                        "type": "integer",
                        "minimum": 0,
                        "description": "0-based UTF-16 code-unit offset in the line (an emoji may use two units).",
                    },
                    "line_base": {
                        "type": "integer",
                        "enum": [0, 1],
                        "description": "Set to 1 when passing a human/editor 1-based line number. Defaults to 0.",
                    },
                    "workspace_root": {
                        "type": "string",
                        "description": "Workspace root for the language server. Defaults to the current conversation's workspace.",
                    },
                },
                "required": ["file_path", "line", "character"],
            },
        )

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        file_path = str(args.get("file_path") or "").strip()
        if not file_path:
            return self._error_result("Missing file_path")

        position, error = _parse_position(args)
        if error:
            return self._error_result(error)
        line, character = position
        try:
            file_path = str(_resolve_path(file_path, context))
            workspace_root = str(_resolve_path(str(args.get("workspace_root") or "."), context))
        except PathTraversalError as exc:
            return self._error_result(str(exc))

        disabled_result = await _check_code_navigation_policy(file_path, workspace_root)
        if disabled_result is not None:
            return disabled_result

        manager = get_lsp_manager()
        sandbox_policy = _lsp_request_policy(workspace_root, context)
        if not manager.is_available(file_path, workspace_root, sandbox_policy=sandbox_policy):
            return ToolResult(
                content=f"No language server available for {Path(file_path).suffix} files. "
                        f"Install pyright (pip install pyright), typescript-language-server (npm i -g typescript-language-server), "
                        f"gopls, rust-analyzer, or clangd as needed.",
                is_error=True,
                display_summary="LSP not available",
            )

        client = await manager.get_client(file_path, workspace_root, sandbox_policy=sandbox_policy)
        if client is None:
            return ToolResult(
                content="Failed to start language server.",
                is_error=True,
                display_summary="LSP failed to start",
            )

        try:
            locations = await client.definition(file_path, line, character)
        except Exception as exc:
            logger.debug("LSP definition failed: %s", exc)
            return self._error_result(f"LSP definition failed: {exc}")

        locations = _filter_lsp_locations(locations, workspace_root, context)
        if not locations:
            return ToolResult(
                content="No definition found at the given position.",
                display_summary="No definition found",
            )

        return ToolResult(
            content=_format_locations("Definition", locations[:_MAX_LOCATIONS], len(locations)),
            display_summary=f"Definition: {_short_path(locations[0])}" if locations else "",
        )


class LSPFindReferencesTool(BaseTool):
    """Find all references to a symbol using a language server."""

    name = "lsp_find_references"
    description = (
        "Use a Language Server to find all references to the symbol at the given "
        "file:line:character position. Returns a list of file:line:char locations. "
        "More accurate than AST-based find_references."
    )
    permission = PermissionLevel.AUTO
    read_only = True
    workspace_path_fields = ("file_path", "workspace_root")
    open_world = False
    result_kind = "code"
    activity_kind = "genericTool"
    display_label = "LSP Find References"
    max_result_chars = 12_000

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            capability="code.lsp.references",
            toolset="code",
            exposure="deferred",
            required_args=("file_path", "line", "character"),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Source file path, absolute or relative to the current workspace."},
                    "line": {"type": "integer", "minimum": 0, "description": "Line number. Interpreted as 0-based unless line_base is 1."},
                    "character": {"type": "integer", "minimum": 0, "description": "0-based UTF-16 code-unit offset (an emoji may use two units)."},
                    "line_base": {
                        "type": "integer",
                        "enum": [0, 1],
                        "description": "Set to 1 when passing a human/editor 1-based line number. Defaults to 0.",
                    },
                    "workspace_root": {"type": "string", "description": "Workspace root. Defaults to the current conversation's workspace."},
                },
                "required": ["file_path", "line", "character"],
            },
        )

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        file_path = str(args.get("file_path") or "").strip()
        if not file_path:
            return self._error_result("Missing file_path")

        position, error = _parse_position(args)
        if error:
            return self._error_result(error)
        line, character = position
        try:
            file_path = str(_resolve_path(file_path, context))
            workspace_root = str(_resolve_path(str(args.get("workspace_root") or "."), context))
        except PathTraversalError as exc:
            return self._error_result(str(exc))

        disabled_result = await _check_code_navigation_policy(file_path, workspace_root)
        if disabled_result is not None:
            return disabled_result

        manager = get_lsp_manager()
        sandbox_policy = _lsp_request_policy(workspace_root, context)
        if not manager.is_available(file_path, workspace_root, sandbox_policy=sandbox_policy):
            return ToolResult(
                content=f"No language server available for {Path(file_path).suffix} files.",
                is_error=True,
                display_summary="LSP not available",
            )

        client = await manager.get_client(file_path, workspace_root, sandbox_policy=sandbox_policy)
        if client is None:
            return ToolResult(
                content="Failed to start language server.",
                is_error=True,
                display_summary="LSP failed to start",
            )

        try:
            locations = await client.references(file_path, line, character)
        except Exception as exc:
            logger.debug("LSP references failed: %s", exc)
            return self._error_result(f"LSP references failed: {exc}")

        locations = _filter_lsp_locations(locations, workspace_root, context)
        if not locations:
            return ToolResult(
                content="No references found at the given position.",
                display_summary="No references found",
            )

        return ToolResult(
            content=_format_locations("References", locations[:_MAX_LOCATIONS], len(locations)),
            display_summary=f"References: {len(locations)} found",
        )


class LSPHoverTool(BaseTool):
    """Get hover/type information for a symbol using a language server."""

    name = "lsp_hover"
    description = (
        "Use a Language Server to get hover information (type signature, documentation) "
        "for the symbol at the given file:line:character position."
    )
    permission = PermissionLevel.AUTO
    read_only = True
    workspace_path_fields = ("file_path", "workspace_root")
    open_world = False
    result_kind = "code"
    activity_kind = "genericTool"
    display_label = "LSP Hover"
    max_result_chars = 6_000

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            capability="code.lsp.hover",
            toolset="code",
            exposure="deferred",
            required_args=("file_path", "line", "character"),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Source file path, absolute or relative to the current workspace."},
                    "line": {"type": "integer", "minimum": 0, "description": "Line number. Interpreted as 0-based unless line_base is 1."},
                    "character": {"type": "integer", "minimum": 0, "description": "0-based UTF-16 code-unit offset (an emoji may use two units)."},
                    "line_base": {
                        "type": "integer",
                        "enum": [0, 1],
                        "description": "Set to 1 when passing a human/editor 1-based line number. Defaults to 0.",
                    },
                    "workspace_root": {"type": "string", "description": "Workspace root. Defaults to the current conversation's workspace."},
                },
                "required": ["file_path", "line", "character"],
            },
        )

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        file_path = str(args.get("file_path") or "").strip()
        if not file_path:
            return self._error_result("Missing file_path")

        position, error = _parse_position(args)
        if error:
            return self._error_result(error)
        line, character = position
        try:
            file_path = str(_resolve_path(file_path, context))
            workspace_root = str(_resolve_path(str(args.get("workspace_root") or "."), context))
        except PathTraversalError as exc:
            return self._error_result(str(exc))

        disabled_result = await _check_code_navigation_policy(file_path, workspace_root)
        if disabled_result is not None:
            return disabled_result

        manager = get_lsp_manager()
        sandbox_policy = _lsp_request_policy(workspace_root, context)
        if not manager.is_available(file_path, workspace_root, sandbox_policy=sandbox_policy):
            return ToolResult(
                content=f"No language server available for {Path(file_path).suffix} files.",
                is_error=True,
                display_summary="LSP not available",
            )

        client = await manager.get_client(file_path, workspace_root, sandbox_policy=sandbox_policy)
        if client is None:
            return ToolResult(
                content="Failed to start language server.",
                is_error=True,
                display_summary="LSP failed to start",
            )

        try:
            hover = await client.hover(file_path, line, character)
        except Exception as exc:
            logger.debug("LSP hover failed: %s", exc)
            return self._error_result(f"LSP hover failed: {exc}")

        if not hover or not hover.contents:
            return ToolResult(
                content="No hover information available at the given position.",
                display_summary="No hover info",
            )

        contents = hover.contents
        truncated = len(contents) > _MAX_HOVER_CHARS
        if truncated:
            contents = contents[:_MAX_HOVER_CHARS]
        body = f"Hover at {file_path}:{line + 1}:{character + 1}:\n\n{contents}"
        if truncated:
            body += f"\n\n[Hover text truncated at {_MAX_HOVER_CHARS} characters.]"
        return ToolResult(
            content=body,
            display_summary="Hover info",
        )


class LSPDocumentSymbolsTool(BaseTool):
    """List all symbols in a document using a language server."""

    name = "lsp_document_symbols"
    description = (
        "Use a Language Server to list all symbols (functions, classes, variables) "
        "in a source file. Returns a structured outline with names, kinds, and line numbers."
    )
    permission = PermissionLevel.AUTO
    read_only = True
    workspace_path_fields = ("file_path", "workspace_root")
    open_world = False
    result_kind = "code"
    activity_kind = "genericTool"
    display_label = "LSP Document Symbols"
    max_result_chars = 10_000

    def get_spec(self) -> ToolSpec:
        return ToolSpec(
            name=self.name,
            capability="code.lsp.symbols",
            toolset="code",
            exposure="deferred",
            required_args=("file_path",),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Source file path, absolute or relative to the current workspace."},
                    "workspace_root": {"type": "string", "description": "Workspace root. Defaults to the current conversation's workspace."},
                },
                "required": ["file_path"],
            },
        )

    async def execute(
        self,
        args: dict[str, Any],
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        file_path = str(args.get("file_path") or "").strip()
        if not file_path:
            return self._error_result("Missing file_path")

        try:
            file_path = str(_resolve_path(file_path, context))
            workspace_root = str(_resolve_path(str(args.get("workspace_root") or "."), context))
        except PathTraversalError as exc:
            return self._error_result(str(exc))

        disabled_result = await _check_code_navigation_policy(file_path, workspace_root)
        if disabled_result is not None:
            return disabled_result

        manager = get_lsp_manager()
        sandbox_policy = _lsp_request_policy(workspace_root, context)
        if not manager.is_available(file_path, workspace_root, sandbox_policy=sandbox_policy):
            return ToolResult(
                content=f"No language server available for {Path(file_path).suffix} files.",
                is_error=True,
                display_summary="LSP not available",
            )

        client = await manager.get_client(file_path, workspace_root, sandbox_policy=sandbox_policy)
        if client is None:
            return ToolResult(
                content="Failed to start language server.",
                is_error=True,
                display_summary="LSP failed to start",
            )

        try:
            symbols = await client.document_symbols(file_path)
        except Exception as exc:
            logger.debug("LSP document symbols failed: %s", exc)
            return self._error_result(f"LSP document symbols failed: {exc}")

        if not symbols:
            return ToolResult(
                content="No symbols found in the document.",
                display_summary="No symbols",
            )

        lines = [f"Document symbols for {file_path}:", ""]
        for sym in symbols[:_MAX_SYMBOLS]:
            lines.append(f"  {_symbol_kind_name(sym.kind)} {sym.name}  (line {sym.line + 1})")
            children = sym.children[:10]
            for child in children:
                lines.append(f"    {_symbol_kind_name(child.kind)} {child.name}  (line {child.line + 1})")
            if len(sym.children) > len(children):
                lines.append(f"    ({len(sym.children) - len(children)} further member(s) not listed)")
        if len(symbols) > _MAX_SYMBOLS:
            lines.append("")
            lines.append(
                f"Showing the first {_MAX_SYMBOLS} of {len(symbols)} top-level symbols."
            )

        return ToolResult(
            content="\n".join(lines),
            display_summary=f"Symbols: {len(symbols)} top-level",
        )


# ── Helpers ─────────────────────────────────────────────────────────

def _language_for_file(file_path: str) -> str:
    ext = Path(file_path).suffix.lstrip(".").lower()
    lang = _language_id_for_extension(ext)
    if lang == "typescriptreact":
        return "typescript"
    if lang == "javascriptreact":
        return "javascript"
    return lang


async def _check_code_navigation_policy(file_path: str, workspace_root: str) -> ToolResult | None:
    language = _language_for_file(file_path)
    enabled, reason = await asyncio.to_thread(
        check_code_navigation_enabled,
        workspace_root,
        language,
    )
    if not enabled:
        return ToolResult(
            content=f"Code navigation is disabled ({reason or 'disabled'}) for {language} in {workspace_root}.",
            is_error=True,
            display_summary="Code navigation disabled",
        )
    return None


def _filter_lsp_locations(
    locations: list[LSPLocation],
    workspace_root: str,
    context: ToolExecutionContext | None,
) -> list[LSPLocation]:
    """Filter out locations outside the workspace boundary or denied by PermissionChecker."""
    if not locations:
        return []
    bypass = _is_bypass_mode(context)
    resolved_root = Path(workspace_root).expanduser().resolve()
    checker = getattr(context, "permission_checker", None) if context is not None else None
    permission = getattr(context, "permission", None) if context is not None else None
    filtered: list[LSPLocation] = []
    for loc in locations:
        raw_file = str(loc.file or "").strip()
        if not raw_file:
            continue
        parsed = urlparse(raw_file)
        if parsed.scheme and parsed.scheme != "file" and not (len(parsed.scheme) == 1 and raw_file[1:2] == ":"):
            continue
        try:
            resolved = Path(raw_file).resolve()
        except OSError:
            continue
        if not bypass:
            try:
                resolved.relative_to(resolved_root)
            except ValueError:
                if not _is_declared_readable_path(resolved, context):
                    continue
        if checker is not None and not checker.is_path_allowed(str(resolved), context=permission):
            continue
        filtered.append(loc)
    return filtered


def _lsp_request_policy(
    workspace_root: str,
    context: ToolExecutionContext | None,
) -> SandboxPolicy | None:
    if context is None:
        return None
    if context.sandbox_policy is not None:
        return context.sandbox_policy
    return sandbox_policy_for_permission_context(Path(workspace_root), context.permission)


_SYMBOL_KINDS = {
    1: "File", 2: "Module", 3: "Namespace", 4: "Package", 5: "Class",
    6: "Method", 7: "Property", 8: "Field", 9: "Constructor", 10: "Enum",
    11: "Interface", 12: "Function", 13: "Variable", 14: "Constant",
    15: "String", 16: "Number", 17: "Boolean", 18: "Array", 19: "Object",
    20: "Key", 21: "Null", 22: "EnumMember", 23: "Struct", 24: "Event",
    25: "Operator", 26: "TypeParameter",
}


def _symbol_kind_name(kind: int) -> str:
    return _SYMBOL_KINDS.get(kind, "Symbol")


def _parse_position(args: dict[str, Any]) -> tuple[tuple[int, int], str]:
    try:
        line = int(args.get("line"))
        character = int(args.get("character"))
    except (TypeError, ValueError):
        return (0, 0), "line and character must be integers"
    if line < 0 or character < 0:
        return (0, 0), "line and character must be non-negative"

    try:
        line_base = int(args.get("line_base", 0))
    except (TypeError, ValueError):
        return (0, 0), "line_base must be 0 or 1"
    if line_base not in {0, 1}:
        return (0, 0), "line_base must be 0 or 1"
    if line_base == 1:
        if line < 1:
            return (0, 0), "line must be at least 1 when line_base is 1"
        line -= 1
    return (line, character), ""


def _format_locations(title: str, locations: list[LSPLocation], total: int) -> str:
    shown = len(locations)
    header = (
        f"{title} ({shown} of {total} location(s)):"
        if total > shown
        else f"{title} ({total} location(s)):"
    )
    lines = [header, ""]
    for i, loc in enumerate(locations, 1):
        lines.append(f"{i}. {loc.to_display()}")
    if total > shown:
        lines.append("")
        lines.append(f"{total - shown} further location(s) are not listed.")
    return "\n".join(lines)


def _short_path(loc: LSPLocation) -> str:
    path = Path(loc.file)
    return f"{path.name}:{loc.line + 1}"
