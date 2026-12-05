"""
AST 轻量代码分析工具（newplan.md §4. Phase 4 — 实验组）。

  不直接挂载重型 Language Server（如 tsserver / pyright），
  转而提供基于 AST/正则的轻量代码跳转与引用分析：

  - go_to_definition:  在工作区内查找名称的定义位置（函数/类/变量）
  - find_references:   在工作区内查找名称的所有引用出现位置

  支持语言：
    - Python: 使用内置 ast 模块精确解析
    - JS/TS/Go/Rust/Java: 优先使用 tree-sitter AST 分析，
      若 tree-sitter 未安装则回退至正则模式匹配

  安装 tree-sitter（可选，推荐）:
    pip install tree-sitter tree-sitter-javascript tree-sitter-typescript \\
                tree-sitter-go tree-sitter-rust tree-sitter-java

  权限：AUTO（只读操作，无副作用）。
"""

from __future__ import annotations

import ast
import logging
import re
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import regex as _regex

from backend.async_cleanup import to_thread_cancel_safe
from backend.permissions.context import ToolExecutionContext
from backend.security.sensitive_files import is_protected_write_path
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.path_resolution import PathTraversalError, _is_bypass_mode, _resolve_path
from backend.tools.search_support import search_path_permission
from backend.workspace.fuzzy_search import iter_search_paths
from backend.tools.tree_sitter_parser import (
    find_definitions as _ts_find_definitions,
    find_references as _ts_find_references,
    language_for_extension as _ts_language_for_ext,
)

logger = logging.getLogger(__name__)

# ── 可搜索的文件扩展名 ────────────────────────────────────────────
_SEARCHABLE_EXTENSIONS = {
    ".py", ".pyi",
    ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".go", ".rs", ".java", ".kt", ".swift", ".c", ".cpp", ".h", ".hpp",
    ".rb", ".php", ".cs",
}

_IGNORED_DIRS = {
    "__pycache__", "node_modules", ".git", ".venv", "venv", "dist", "build", ".next",
    "target", "vendor", "out", "coverage", ".tox", ".mypy_cache", ".pytest_cache",
    ".ruff_cache", ".gradle",
}
_MAX_FILE_BYTES = 1_048_576  # 1 MiB cap per source file
_AST_SEARCH_DEADLINE_SECONDS = 15.0
_REGEX_TIMEOUT_SECONDS = 0.5
_MAX_DEFINITIONS = 20

# ── 每语言定义模式（正则，无跨行灾难性回溯） ─────────────────────
_DEFINITION_PATTERNS: dict[str, list[tuple[str, int]]] = {
    "py":   [(r"^[ \t]*(?:async[ \t]+)?def[ \t]+({name})[ \t]*[\(:]", _regex.M),
             (r"^[ \t]*class[ \t]+({name})[ \t]*[\(:]", _regex.M),
             (r"^[ \t]*({name})[ \t]*=[ \t]*", _regex.M)],
    "ts":   [(r"\b(?:function|class|const|let|var|interface|type|enum)[ \t]+({name})\b", 0),
             (r"\bexport[ \t]+(?:default[ \t]+)?(?:function|class|const|let|var)[ \t]+({name})\b", 0)],
    "js":   [(r"\b(?:function|class|const|let|var)[ \t]+({name})\b", 0),
             (r"\bexport[ \t]+(?:default[ \t]+)?(?:function|class|const|let|var)[ \t]+({name})\b", 0)],
    "go":   [(r"^[ \t]*func\b[^\n]*?\b({name})[ \t]*[\(\[]", _regex.M),
             (r"\btype[ \t]+({name})[ \t]+(?:struct|interface)\b", 0),
             (r"\b(?:var|const)[ \t]+(?:[A-Za-z_]\w*[ \t]*,[ \t]*)*({name})\b", 0)],
    "rs":   [(r"\bfn[ \t]+({name})[ \t]*[\(<]", 0),
             (r"\b(?:struct|enum|trait|impl)[ \t]+({name})\b", 0),
             (r"\b(?:const|static(?:[ \t]+mut)?)[ \t]+({name})[ \t]*:", 0)],
    "java": [(r"\b(?:class|interface|enum|record|void|public|private|protected|static)[ \t]+({name})[ \t]*[\(<{]", 0)],
    "kt":   [(r"\b(?:fun|class|object|interface|val|var)[ \t]+({name})\b", 0)],
    "c":    [(r"^[ \t]*(?:[A-Za-z_]\w*[ \t]*\*?[ \t]+){1,6}({name})[ \t]*\(", _regex.M),
             (r"^[ \t]*typedef[ \t]+[^\n;]*?\b({name})[ \t]*;", _regex.M)],
    "cpp":  [(r"^[ \t]*(?:[A-Za-z_]\w*(?:::[A-Za-z_]\w*)?[ \t]*[*&]?[ \t]+){1,6}({name})[ \t]*\(", _regex.M),
             (r"\b(?:class|struct|enum|namespace)[ \t]+({name})\b", 0)],
    "rb":   [(r"\bdef[ \t]+({name})\b", 0),
             (r"\bclass[ \t]+({name})\b", 0)],
}

# TS / TSX / JS / JSX 共用相同模式
for _ext in ("tsx", "jsx", "mjs", "cjs"):
    _DEFINITION_PATTERNS[_ext] = _DEFINITION_PATTERNS["ts"] if _ext in ("tsx",) else _DEFINITION_PATTERNS["js"]


def _iter_source_files(
    root: Path,
    context: ToolExecutionContext | None = None,
    *,
    allowed_extensions: set[str] | None = None,
) -> Iterator[Path]:
    """惰性遍历工作区可搜索文件，遵守 .gitignore 并排除构建/依赖目录。"""
    is_allowed = search_path_permission(context)
    exts = allowed_extensions if allowed_extensions is not None else _SEARCHABLE_EXTENSIONS
    for item, is_dir in iter_search_paths(
        root,
        include_hidden=False,
        ignore_dirs=_IGNORED_DIRS,
        ignore_rules="all",
    ):
        if is_dir or item.suffix.lower() not in exts:
            continue
        if is_allowed is not None and not is_allowed(item):
            continue
        if is_allowed is None and is_protected_write_path(item.relative_to(root)):
            continue
        yield item


def _read_safe(
    path: Path,
    *,
    max_bytes: int = _MAX_FILE_BYTES,
    errors_out: list[OSError] | None = None,
) -> str | None:
    try:
        if path.is_symlink():
            return None
        st = path.stat()
        if st.st_size > max_bytes:
            return None
        text = path.read_text(encoding="utf-8", errors="ignore")
    except (FileNotFoundError, IsADirectoryError, NotADirectoryError):
        return None
    except OSError as exc:
        if errors_out is not None:
            errors_out.append(exc)
        return None
    if len(text) > max_bytes or "\x00" in text[:8192]:
        return None
    return text


def _line_of_pos(content: str, pos: int) -> int:
    """将字符偏移转换为行号（1-indexed）。"""
    return content.count("\n", 0, pos) + 1


# ── Python AST 精确定义提取 ─────────────────────────────────────
def _python_ast_definitions(content: str, name: str) -> list[int]:
    """用 Python AST 精确查找 def / class / assignment 定义行号。"""
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return []

    lines: list[int] = []
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if node.name == name:
                lines.append(node.lineno)
        elif isinstance(node, ast.Assign):
            if any(name in _python_binding_names(target) for target in node.targets):
                lines.append(node.lineno)
        elif isinstance(node, (ast.AnnAssign,)):
            if isinstance(node.target, ast.Name) and node.target.id == name:
                lines.append(node.lineno)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                canonical = alias.asname or alias.name.split(".", 1)[0]
                if canonical == name:
                    lines.append(node.lineno)
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                canonical = alias.asname or alias.name
                if canonical == name:
                    lines.append(node.lineno)
    return lines


def _python_binding_names(target: ast.expr) -> list[str]:
    if isinstance(target, ast.Name):
        return [target.id]
    if isinstance(target, (ast.Tuple, ast.List)):
        return [name for child in target.elts for name in _python_binding_names(child)]
    if isinstance(target, ast.Starred):
        return _python_binding_names(target.value)
    return []


def _regex_definitions(content: str, name: str, ext: str) -> list[int]:
    """对非 Python 文件用带超时保护的正则模式匹配定义，返回行号列表。"""
    patterns = _DEFINITION_PATTERNS.get(ext, [])
    matched: set[int] = set()
    escaped = _regex.escape(name)
    for pattern_text, flags in patterns:
        compiled = _regex.compile(pattern_text.replace("{name}", escaped), flags | _regex.MULTILINE)
        try:
            for m in compiled.finditer(content, timeout=_REGEX_TIMEOUT_SECONDS):
                matched.add(_line_of_pos(content, m.start()))
        except TimeoutError:
            logger.debug("AST regex definition match timed out on ext=%s symbol=%s", ext, name)
            continue
    if ext == "go":
        # Grouped var/const specs omit the keyword on each declaration line.
        declaration = _regex.compile(r"^[ \t]*(?:[A-Za-z_]\w*[ \t]*,[ \t]*)*" + escaped + r"\b", _regex.M)
        try:
            for group in _regex.finditer(
                r"\b(?:var|const)[ \t]*\((.*?)^[ \t]*\)",
                content,
                _regex.S | _regex.M,
                timeout=_REGEX_TIMEOUT_SECONDS,
            ):
                for match in declaration.finditer(group[1], timeout=_REGEX_TIMEOUT_SECONDS):
                    matched.add(_line_of_pos(content, group.start(1) + match.start()))
        except TimeoutError:
            pass
    return sorted(matched)


def _definition_lines_for_content(content: str, name: str, ext: str) -> list[int]:
    if ext in {"py", "pyi"}:
        return _python_ast_definitions(content, name)
    ts_lang = _ts_language_for_ext(ext)
    if ts_lang is not None:
        ts_results = _ts_find_definitions(content, name, ts_lang)
        if ts_results is not None:
            return [lineno for lineno, _ in ts_results]
    return _regex_definitions(content, name, ext)


def _find_definitions_in_content(display_path: str, content: str, name: str, ext: str) -> list[dict[str, Any]]:
    line_nums = _definition_lines_for_content(content, name, ext)
    if not line_nums:
        return []
    results = []
    source_lines = content.splitlines()
    for lineno in line_nums:
        snippet = source_lines[lineno - 1].strip() if 0 < lineno <= len(source_lines) else ""
        results.append({
            "file": display_path,
            "line": lineno,
            "snippet": snippet[:200],
        })
    return results


def _find_definitions_in_file(
    path: Path,
    name: str,
    *,
    errors_out: list[OSError] | None = None,
) -> list[dict[str, Any]]:
    content = _read_safe(path, errors_out=errors_out)
    if content is None:
        return []
    return _find_definitions_in_content(str(path), content, name, path.suffix.lower().lstrip("."))


# ── 引用查找（通用正则词边界匹配 / tree-sitter 精确匹配） ──────────
def _find_references_in_content(
    display_path: str,
    content: str,
    name: str,
    ext: str,
    include_defs: bool,
) -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []
    # For non-Python files, try tree-sitter AST-based reference finding
    if ext not in {"py", "pyi"}:
        ts_lang = _ts_language_for_ext(ext)
        if ts_lang is not None:
            ts_refs = _ts_find_references(content, name, ts_lang, include_definitions=include_defs)
            if ts_refs is not None:
                for lineno, line_text in ts_refs:
                    results.append({
                        "file": display_path,
                        "line": lineno,
                        "snippet": line_text.strip()[:200],
                    })
                return results

    # Reuse already-loaded content instead of reading/parsing the file twice.
    definition_lines = (
        set(_definition_lines_for_content(content, name, ext))
        if not include_defs
        else set()
    )
    pattern = re.compile(r"\b" + re.escape(name) + r"\b")
    source_lines = content.splitlines()

    for lineno, line in enumerate(source_lines, 1):
        if lineno not in definition_lines and pattern.search(line):
            results.append({
                "file": display_path,
                "line": lineno,
                "snippet": line.strip()[:200],
            })

    return results


def _find_references_in_file(
    path: Path,
    name: str,
    include_defs: bool,
    *,
    errors_out: list[OSError] | None = None,
) -> list[dict[str, Any]]:
    content = _read_safe(path, errors_out=errors_out)
    if content is None:
        return []
    return _find_references_in_content(
        str(path),
        content,
        name,
        path.suffix.lower().lstrip("."),
        include_defs,
    )


async def _executor_collect_matches(
    context: ToolExecutionContext,
    directory: str,
    file_extensions: list[str],
    *,
    matcher,
    max_items: int,
) -> tuple[str, list[dict[str, Any]], int, bool, bool]:
    """Run AST symbol lookup through ExecutorWorkspaceService on remote executors."""
    from backend.workspace.executor_service import ExecutorWorkspaceService

    allowed_exts = (
        {(e if e.startswith(".") else f".{e}").lower() for e in file_extensions}
        if file_extensions
        else _SEARCHABLE_EXTENSIONS
    )
    deadline = time.monotonic() + _AST_SEARCH_DEADLINE_SECONDS
    matches: list[dict[str, Any]] = []
    files_searched = 0
    timed_out = False
    stopped_early = False
    async with ExecutorWorkspaceService(context) as service:
        root = service.resolve(directory or ".")
        root_display = service.display(root)
        pending = [root]
        while pending:
            if time.monotonic() >= deadline:
                timed_out = True
                break
            current = pending.pop()
            try:
                entries = await service.read_dir(current)
            except Exception:
                continue
            for entry in entries:
                if time.monotonic() >= deadline:
                    timed_out = True
                    break
                name = str(getattr(entry, "name", "") or "")
                if not name or name.startswith(".") or getattr(entry, "is_symlink", False):
                    continue
                child = current.join(name)
                if getattr(entry, "is_dir", False):
                    if name.casefold() not in _IGNORED_DIRS:
                        pending.append(child)
                    continue
                ext = Path(name).suffix.lower()
                if ext not in allowed_exts:
                    continue
                size = getattr(entry, "size", None)
                if isinstance(size, int) and size > _MAX_FILE_BYTES:
                    continue
                try:
                    raw = await service.read_bytes(child)
                except Exception:
                    continue
                if len(raw) > _MAX_FILE_BYTES or b"\x00" in raw[:8192]:
                    continue
                content = raw.decode("utf-8", errors="ignore")
                display = service.display(child)
                files_searched += 1
                matches.extend(matcher(display, content, ext.lstrip(".")))
                if len(matches) >= max_items:
                    stopped_early = True
                    break
            if stopped_early or timed_out:
                break
    return root_display, matches[:max_items], files_searched, stopped_early, timed_out


def _resolve_workspace(context: ToolExecutionContext | None, directory: str) -> Path:
    return _resolve_path(directory or ".", context, allow_workspace_escape=_is_bypass_mode(context), allow_declared_read_root=True)


# ════════════════════════════════════════════════════════════════
# GoToDefinitionTool
# ════════════════════════════════════════════════════════════════
class GoToDefinitionTool(BaseTool):
    requires_execution_environment = True
    """
    在工作区中查找符号（函数/类/变量）的定义位置。

    Python 文件使用 AST 精确解析；JS/TS/Go/Rust/Java 优先使用
    tree-sitter AST 分析，回退至正则模式匹配。
    权限: AUTO（只读）。
    """

    name = "go_to_definition"
    result_kind = "code"
    activity_kind = "workspaceSearch"
    display_label = "Go to definition"
    read_only = True
    description = (
        "Locate where a function, class, or variable is defined in the workspace.\n\n"
        "WHEN TO USE:\n"
        "- You see a name referenced in code and need to find its origin.\n"
        "- You want to understand what a function does by reading its implementation.\n"
        "- You need to navigate to a symbol before modifying it.\n\n"
        "WHEN NOT TO USE:\n"
        "- The symbol is from an external library not in the workspace (use web_fetch or web_search for its docs).\n"
        "- You need all usages, not the definition (use find_references instead).\n"
        "- You are searching for free-text, not a symbol name (use grep_files instead).\n\n"
        "Analysis method:\n"
        "- Python: precise AST parsing (ast module).\n"
        "- JS/TS/Go/Rust/Java: tree-sitter AST when that grammar is installed.\n"
        "- Other languages or unavailable grammars: approximate regex matching, which can include comments or strings.\n\n"
        "Returns file paths, line numbers, and code snippets. "
        "Example: go_to_definition(name='run_agent_loop')."
    )
    permission = PermissionLevel.AUTO
    workspace_path_fields = ("directory",)
    allow_workspace_root_path = True

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "required": ["name"],
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "要查找定义的符号名称（函数名、类名或变量名）",
                    },
                    "directory": {
                        "type": "string",
                        "description": "搜索的根目录，默认为工作区根目录",
                    },
                    "file_extensions": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "限定文件扩展名，如 ['.py', '.ts']，默认搜索所有支持的语言",
                    },
                },
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.workspace.executor_service import uses_executor_io

        if uses_executor_io(context):
            symbol_name = str(args.get("name") or "").strip()
            if not symbol_name:
                return self._error_result("缺少 name 参数")
            directory = str(args.get("directory") or "")
            file_extensions: list[str] = args.get("file_extensions", [])
            try:
                root_display, definitions, files_searched, stopped_early, timed_out = await _executor_collect_matches(
                    context,
                    directory,
                    file_extensions,
                    matcher=lambda disp, text, ext: _find_definitions_in_content(disp, text, symbol_name, ext),
                    max_items=_MAX_DEFINITIONS,
                )
            except Exception as exc:
                return self._error_result(str(exc))
            if not definitions:
                suffix = "（搜索超时，可能未遍历全部文件）" if timed_out else ""
                return self._success_result(
                    f"在 {root_display} 中未找到符号 '{symbol_name}' 的定义{suffix}。\n"
                    "提示：检查名称拼写，或使用 grep_files 进行宽松搜索。"
                )
            header = f"符号 '{symbol_name}' 的定义（共 {len(definitions)} 处"
            if stopped_early or timed_out:
                reason = "超时" if timed_out else "达到上限"
                header += f"，搜索了 {files_searched} 个文件后{reason}，可能还有更多"
            lines = [header + "）：\n"]
            for i, d in enumerate(definitions, 1):
                lines.append(f"[{i}] {d['file']}:{d['line']}")
                lines.append(f"    {d['snippet']}")
                lines.append("")
            return self._success_result("\n".join(lines).strip())
        return await to_thread_cancel_safe(self._execute, args, context)

    def _execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        symbol_name = args.get("name", "").strip()
        directory = args.get("directory", "")
        file_extensions: list[str] = args.get("file_extensions", [])

        if not symbol_name:
            return self._error_result("缺少 name 参数")

        try:
            root = _resolve_workspace(context, directory)
        except PathTraversalError as exc:
            return self._error_result(str(exc))
        if not root.is_dir():
            return self._error_result(f"目录不存在: {directory}")

        allowed_exts = (
            {(e if e.startswith(".") else f".{e}").lower() for e in file_extensions}
            if file_extensions
            else None
        )
        deadline = time.monotonic() + _AST_SEARCH_DEADLINE_SECONDS
        definitions: list[dict[str, Any]] = []
        read_errors: list[OSError] = []
        files_searched = 0
        stopped_early = False
        timed_out = False
        for path in _iter_source_files(root, context, allowed_extensions=allowed_exts):
            if time.monotonic() >= deadline:
                timed_out = True
                break
            err_before = len(read_errors)
            defs = _find_definitions_in_file(path, symbol_name, errors_out=read_errors)
            if len(read_errors) == err_before:
                files_searched += 1
            definitions.extend(defs)
            if len(definitions) >= _MAX_DEFINITIONS:
                stopped_early = True
                break
        if not definitions and files_searched == 0 and read_errors:
            raise read_errors[0]
        definitions = definitions[:_MAX_DEFINITIONS]

        if not definitions:
            suffix = "（搜索超时，可能未遍历全部文件）" if timed_out else ""
            return self._success_result(
                f"在 {root} 中未找到符号 '{symbol_name}' 的定义{suffix}。\n"
                "提示：检查名称拼写，或使用 grep_files 进行宽松搜索。"
            )

        header = f"符号 '{symbol_name}' 的定义（共 {len(definitions)} 处"
        if stopped_early or timed_out:
            reason = "超时" if timed_out else "达到上限"
            header += f"，搜索了 {files_searched} 个文件后{reason}，可能还有更多"
        lines = [header + "）：\n"]
        for i, d in enumerate(definitions, 1):
            rel = Path(d["file"]).relative_to(root) if Path(d["file"]).is_relative_to(root) else Path(d["file"])
            lines.append(f"[{i}] {rel}:{d['line']}")
            lines.append(f"    {d['snippet']}")
            lines.append("")

        return self._success_result("\n".join(lines).strip())


# ════════════════════════════════════════════════════════════════
# FindReferencesTool
# ════════════════════════════════════════════════════════════════
class FindReferencesTool(BaseTool):
    requires_execution_environment = True
    """
    在工作区中查找符号名称的所有引用位置。

    JS/TS/Go/Rust/Java 优先使用 tree-sitter AST 精确匹配标识符节点；
    其余情况使用词边界正则匹配（\\b name \\b），避免误匹配子字符串。
    返回出现该名称的文件路径、行号和代码片段。
    权限: AUTO（只读）。
    """

    name = "find_references"
    result_kind = "code"
    activity_kind = "workspaceSearch"
    display_label = "Find references"
    read_only = True
    description = (
        "Find all places where a function, class, or variable name is used in the workspace.\n\n"
        "WHEN TO USE:\n"
        "- You need to rename a symbol and want to find every occurrence first.\n"
        "- You want to understand the call sites or usage patterns of a symbol.\n"
        "- You are assessing the blast radius of changing a function's signature.\n\n"
        "WHEN NOT TO USE:\n"
        "- You need the definition, not usages (use go_to_definition instead).\n"
        "- You are searching for a string literal or pattern, not a symbol (use grep_files).\n"
        "- The symbol is too common (e.g. 'id', 'name') and will produce excessive results.\n\n"
        "Analysis method:\n"
        "- JS/TS/Go/Rust/Java: tree-sitter identifier matching when that grammar is installed.\n"
        "- Other languages or unavailable grammars: approximate word-boundary regex matching, including comments or strings.\n"
        "- include_definitions=false excludes declaration identifiers with AST; regex excludes their entire lines.\n\n"
        "Returns file paths, line numbers, and code snippets (max 60). "
        "Example: find_references(name='ReadFileTool')."
    )
    permission = PermissionLevel.AUTO
    workspace_path_fields = ("directory",)
    allow_workspace_root_path = True

    MAX_REFS = 60

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "required": ["name"],
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "要查找引用的符号名称",
                    },
                    "directory": {
                        "type": "string",
                        "description": "搜索的根目录，默认为工作区根目录",
                    },
                    "file_extensions": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "限定文件扩展名，默认搜索所有支持语言",
                    },
                    "include_definitions": {
                        "type": "boolean",
                        "description": "是否包含定义位置本身，默认 true",
                    },
                },
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.workspace.executor_service import uses_executor_io

        if uses_executor_io(context):
            symbol_name = str(args.get("name") or "").strip()
            if not symbol_name:
                return self._error_result("缺少 name 参数")
            directory = str(args.get("directory") or "")
            file_extensions: list[str] = args.get("file_extensions", [])
            include_definitions: bool = args.get("include_definitions", True)
            try:
                root_display, display, files_searched, stopped_early, timed_out = await _executor_collect_matches(
                    context,
                    directory,
                    file_extensions,
                    matcher=lambda disp, text, ext: _find_references_in_content(
                        disp, text, symbol_name, ext, include_definitions
                    ),
                    max_items=self.MAX_REFS,
                )
            except Exception as exc:
                return self._error_result(str(exc))
            if not display:
                suffix = "（搜索超时）" if timed_out else ""
                return self._success_result(
                    f"在 {root_display} 中搜索了 {files_searched} 个文件，"
                    f"未找到符号 '{symbol_name}' 的引用{suffix}。"
                )
            truncated = stopped_early or timed_out or len(display) >= self.MAX_REFS
            lines = [f"符号 '{symbol_name}' 的引用（{len(display)} 处，搜索了 {files_searched} 个文件）{' [已截断]' if truncated else ''}：\n"]
            for i, ref in enumerate(display, 1):
                lines.append(f"[{i}] {ref['file']}:{ref['line']}")
                lines.append(f"    {ref['snippet']}")
                lines.append("")
            return self._success_result("\n".join(lines).strip())
        return await to_thread_cancel_safe(self._execute, args, context)

    def _execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        symbol_name = args.get("name", "").strip()
        directory = args.get("directory", "")
        file_extensions: list[str] = args.get("file_extensions", [])
        include_definitions: bool = args.get("include_definitions", True)

        if not symbol_name:
            return self._error_result("缺少 name 参数")

        try:
            root = _resolve_workspace(context, directory)
        except PathTraversalError as exc:
            return self._error_result(str(exc))
        if not root.is_dir():
            return self._error_result(f"目录不存在: {directory}")

        allowed_exts = (
            {(e if e.startswith(".") else f".{e}").lower() for e in file_extensions}
            if file_extensions
            else None
        )
        deadline = time.monotonic() + _AST_SEARCH_DEADLINE_SECONDS
        all_refs: list[dict[str, Any]] = []
        read_errors: list[OSError] = []
        files_searched = 0
        timed_out = False
        for path in _iter_source_files(root, context, allowed_extensions=allowed_exts):
            if time.monotonic() >= deadline:
                timed_out = True
                break
            err_before = len(read_errors)
            refs = _find_references_in_file(path, symbol_name, include_definitions, errors_out=read_errors)
            if len(read_errors) == err_before:
                files_searched += 1
            all_refs.extend(refs)
            if len(all_refs) >= self.MAX_REFS:
                break
        if not all_refs and files_searched == 0 and read_errors:
            raise read_errors[0]

        if not all_refs:
            suffix = "（搜索超时）" if timed_out else ""
            return self._success_result(
                f"在 {root} 中搜索了 {files_searched} 个文件，"
                f"未找到符号 '{symbol_name}' 的引用{suffix}。"
            )

        truncated = len(all_refs) >= self.MAX_REFS or timed_out
        display = all_refs[:self.MAX_REFS]

        lines = [f"符号 '{symbol_name}' 的引用（{len(display)} 处，搜索了 {files_searched} 个文件）{' [已截断]' if truncated else ''}：\n"]
        for i, ref in enumerate(display, 1):
            try:
                rel = Path(ref["file"]).relative_to(root)
            except ValueError:
                rel = Path(ref["file"])
            lines.append(f"[{i}] {rel}:{ref['line']}")
            lines.append(f"    {ref['snippet']}")
            lines.append("")

        return self._success_result("\n".join(lines).strip())
