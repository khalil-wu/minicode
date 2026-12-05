"""ReadFileTool (extracted from file_tools.py)."""
from __future__ import annotations

import os
from io import StringIO
from itertools import islice
from pathlib import Path
from typing import Any

from backend.atomic_io import canonical_path_mapping_key, normalize_text_newlines
from backend.artifact.store import ArtifactStore
from backend.async_cleanup import to_thread_cancel_safe
from backend.permissions.context import ToolExecutionContext
from backend.agent.cache_metrics import args_signature, emit_cache_metric
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.path_resolution import PathTraversalError, _is_bypass_mode, _resolve_path
from backend.workspace.file_state_cache import get_global_file_cache


from backend.tools.file_tools_common import (
    MAX_FILE_READ_BYTES,
    READ_FILE_MAX_BYTES,
    READ_FILE_MAX_LINES,
    _add_line_numbers,
    _count_physical_lines,
    _path_arg,
    _read_text_range,
    content_hash,
)


def _parse_optional_positive_line(raw: Any, field_name: str) -> tuple[int | None, str | None]:
    if raw is None:
        return None, None
    if isinstance(raw, bool):
        return None, f"{field_name} must be a positive integer"
    if isinstance(raw, int):
        val = raw
    elif isinstance(raw, str):
        text = raw.strip()
        if not text:
            return None, f"{field_name} must be a positive integer"
        try:
            val = int(text)
        except ValueError:
            return None, f"{field_name} must be a positive integer"
    else:
        return None, f"{field_name} must be a positive integer"
    if val < 1:
        return None, f"{field_name} must be >= 1"
    return val, None


def _inspect_local_file(path: Path) -> tuple[bool, bool, os.stat_result | None]:
    if not path.exists():
        return False, False, None
    if not path.is_file():
        return True, False, None
    return True, True, path.stat()


def _load_local_text(
    path: Path,
    *,
    file_size: int,
    has_line_range: bool,
    start_line: int,
    end_line: int | None,
    line_offset: int,
) -> tuple[str, str | None, str, bool]:
    """Read local UTF-8 text (or range) off the event loop, returning (content, full_content, full_hash, cache_hit)."""
    if has_line_range and file_size > MAX_FILE_READ_BYTES:
        content = _read_text_range(
            path,
            start_line=start_line,
            end_line=end_line,
            max_bytes=MAX_FILE_READ_BYTES,
        )
        return content, None, "", False

    cache = get_global_file_cache()
    cached_entry = cache.get(path)
    full_content: str | None = None
    if cached_entry is not None:
        full_content = cached_entry.content
    else:
        with path.open("rb") as handle:
            stat_result = os.fstat(handle.fileno())
            raw = handle.read(MAX_FILE_READ_BYTES + 1)
        if len(raw) > MAX_FILE_READ_BYTES:
            raise ValueError(
                f"File is too large; limit is {MAX_FILE_READ_BYTES // 1024 // 1024}MB"
            )
        try:
            full_content = normalize_text_newlines(raw.decode("utf-8"))
        except UnicodeDecodeError:
            if not has_line_range:
                raise
            content = _read_text_range(
                path,
                start_line=start_line,
                end_line=end_line,
                max_bytes=MAX_FILE_READ_BYTES,
            )
            return content, None, "", False
        else:
            cache.put(path, full_content, path.suffix.lstrip("."), stat_result=stat_result)

    full_file_hash = content_hash(full_content)
    content = (
        "".join(islice(StringIO(full_content), line_offset, end_line))
        if has_line_range
        else full_content
    )
    return content, full_content, full_file_hash, (cached_entry is not None)


class ReadFileTool(BaseTool):
    requires_execution_environment = True
    """
    Read text file content.

    Small files are returned inline. Large files are saved as artifacts while
    still returning a usable preview and content hash.
    """

    name = "read_file"
    read_only = True
    result_kind = "file"
    activity_kind = "fileRead"
    display_label = "Read"
    # Self-bounds via the 2000-line/50-KiB contract and artifacts large files;
    # the global backstop would only re-truncate an already-compact preview.
    max_result_chars = None
    description = (
        "Read a text file from the workspace. Returns content with line numbers and a content_hash for safe edits. "
        "Use before modifying files. Supports optional line ranges; focused reads also return a current full-file "
        "content_hash when it can be computed, so a narrow read can be followed by a guarded edit. Large files are "
        "saved as artifacts."
    )
    permission = PermissionLevel.AUTO
    workspace_path_fields = ("file_path",)
    allow_workspace_root_path = True
    allow_tool_result_path = True

    def __init__(self, artifact_store: ArtifactStore) -> None:
        self._artifact_store = artifact_store

    def model_description(self) -> str:
        return (
            "Read a text file with line numbers and content_hash. For large source files, "
            "locate the relevant symbols with grep_files, then read a focused start_line/end_line range. "
            "A focused read supplies the current full-file hash for editing when available. If output is truncated "
            "or persisted, narrow the range or read the saved output; repeating the same unbounded read "
            "returns the same preview."
        )

    def model_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.model_description(),
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Workspace file path."},
                    "start_line": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional first line for a focused range. A focused read still returns a current full-file content_hash when available.",
                    },
                    "end_line": {"type": "integer", "minimum": 1, "description": "Optional inclusive last line."},
                },
                "required": ["file_path"],
            },
            strict=True,
        )

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="workspace.read",
            required_args=("file_path",),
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
                        "description": "Absolute or workspace-relative file path.",
                    },
                    "start_line": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional 1-indexed start line. Focused reads include a current full-file content_hash when available.",
                    },
                    "end_line": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional 1-indexed inclusive end line.",
                    },
                },
                "required": ["file_path"],
            },
            strict=True,
        )

    def _read_pdf_text(self, path: Path, file_path: str, file_size: int) -> ToolResult:
        """Extract text from a PDF via PyMuPDF.

        Page text is capped at a fixed page budget. PDFs aren't editable via
        edit_file, so no content_hash for editing is included.
        """
        try:
            import fitz  # PyMuPDF
        except ImportError:
            return self._error_result(
                f"Cannot read PDF {file_path}: PyMuPDF (fitz) is not installed."
            )
        try:
            doc = fitz.open(path)
        except Exception as exc:
            return self._error_result(f"Failed to open PDF {file_path}: {exc}")
        try:
            page_count = doc.page_count
            max_pages = min(page_count, 20)
            pages: list[str] = []
            for index in range(max_pages):
                text = (doc.load_page(index).get_text("text") or "").rstrip()
                pages.append(f"--- Page {index + 1} ---\n{text}")
            doc.close()
        except Exception as exc:
            doc.close()
            return self._error_result(f"Failed to extract PDF text: {exc}")
        body = "\n\n".join(pages)
        if page_count > max_pages:
            body += f"\n\n... ({page_count - max_pages} more page(s); showing first {max_pages})"
        return self._success_result(
            f"PDF {file_path} ({page_count} page(s), {file_size // 1024}KB):\n\n{body}"
        )

    def _read_image(
        self,
        path: Path,
        file_path: str,
        file_size: int,
        context: ToolExecutionContext | None = None,
    ) -> ToolResult:
        """Return a decoded, model-admitted image as a base64 tool_result block."""
        import base64
        from backend.tools.view_image import (
            VIEW_IMAGE_UNSUPPORTED_MESSAGE,
            context_supports_image_inputs,
            verify_and_classify_image,
        )

        if not context_supports_image_inputs(context):
            return self._error_result(VIEW_IMAGE_UNSUPPORTED_MESSAGE)
        try:
            raw = path.read_bytes()
        except OSError as exc:
            return self._error_result(f"Failed to read image {file_path}: {exc}")
        try:
            media_type = verify_and_classify_image(raw, fallback_path=path)
        except ValueError as exc:
            return self._error_result(f"Failed to read image {file_path}: {exc}")

        return ToolResult(
            content=f"Image {file_path} ({media_type}, {file_size // 1024}KB).",
            images=[
                {
                    "media_type": media_type,
                    "data": base64.b64encode(raw).decode("ascii"),
                }
            ],
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.workspace.executor_service import uses_executor_io
        if uses_executor_io(context):
            from backend.workspace.executor_tool_io import executor_read_file
            return await executor_read_file(self, args, context)
        file_path = _path_arg(args)
        start_line_arg = args.get("start_line")
        end_line_arg = args.get("end_line")
        has_line_range = start_line_arg is not None or end_line_arg is not None
        parsed_start, start_err = _parse_optional_positive_line(start_line_arg, "start_line")
        if start_err is not None:
            return self._error_result(start_err)
        parsed_end, end_err = _parse_optional_positive_line(end_line_arg, "end_line")
        if end_err is not None:
            return self._error_result(end_err)
        start_line = parsed_start if parsed_start is not None else 1
        end_line = parsed_end

        if not file_path:
            return self._error_result("Missing file_path argument")

        try:
            path = _resolve_path(
                file_path,
                context,
                allow_workspace_escape=_is_bypass_mode(context),
                allow_tool_result_root=True,
                allow_declared_read_root=True,
                allow_current_plan_file=True,
            )
        except PathTraversalError as exc:
            return self._error_result(str(exc))

        try:
            exists, is_file, stat_result = await to_thread_cancel_safe(_inspect_local_file, path)
        except OSError as exc:
            return self._error_result(f"Unable to read file metadata: {exc}")

        if not exists:
            return self._error_result(f"File does not exist: {file_path}")

        if not is_file or stat_result is None:
            return self._error_result(f"Not a file: {file_path}")

        # Refuse very large direct reads to avoid memory pressure.
        file_size = stat_result.st_size
        non_text = path.suffix.lower() in {".pdf", ".png", ".jpg", ".jpeg", ".gif", ".webp"}
        if file_size > MAX_FILE_READ_BYTES and (not has_line_range or non_text):
            return self._error_result(
                f"File is too large ({file_size // 1024 // 1024}MB); limit is {MAX_FILE_READ_BYTES // 1024 // 1024}MB"
            )

        # PDF: extract text via PyMuPDF. Binary PDFs cannot be read as UTF-8,
        # so without this read_file errors out.
        if path.suffix.lower() == ".pdf":
            return await to_thread_cancel_safe(self._read_pdf_text, path, file_path, file_size)

        if path.suffix.lower() in {".png", ".jpg", ".jpeg", ".gif", ".webp"}:
            return await to_thread_cancel_safe(self._read_image, path, file_path, file_size, context)

        line_offset = start_line - 1 if has_line_range else 0
        full_file_hash = ""
        full_content: str | None = None
        if has_line_range and end_line is not None and end_line < start_line:
            return self._error_result("end_line must be greater than or equal to start_line")
        try:
            content, full_content, full_file_hash, cache_hit = await to_thread_cancel_safe(
                _load_local_text,
                path,
                file_size=file_size,
                has_line_range=has_line_range,
                start_line=start_line,
                end_line=end_line,
                line_offset=line_offset,
            )
            if full_content is not None:
                await emit_cache_metric(
                    context,
                    cache_layer="read_file.file_state",
                    tool_name=self.name,
                    args_signature_value=args_signature({"file_path": str(path)}),
                    hit=cache_hit,
                    payload_size_bytes=len(full_content.encode("utf-8")),
                )
        except UnicodeDecodeError:
            return self._error_result(
                f"Cannot read binary or non-UTF-8 file: {file_path}. "
                "This tool only supports UTF-8 text files."
            )
        except PermissionError:
            return self._error_result(f"No permission to read file: {file_path}")
        except ValueError as exc:
            return self._error_result(str(exc))
        except OSError as exc:
            return self._error_result(f"Failed to read file: {exc}")

        # Apply MiniCode's bounded line/UTF-8-byte contract before display numbering.
        file_hash = content_hash(content)
        returned_line_count = _count_physical_lines(content)
        returned_start_line = (line_offset + 1) if line_offset else 1
        returned_end_line = returned_start_line + returned_line_count - 1

        write_safe_hash = full_file_hash if has_line_range else ""

        if context is not None and write_safe_hash:
            seen = context.metadata.setdefault("_read_file_hashes", {})
            path_key = canonical_path_mapping_key(seen, path)
            seen.pop(path_key, None)
            seen[path_key] = write_safe_hash

        # Keep the latest full-file hash for optimistic edit guards. Do not
        # replace an explicit read with an "already returned" stub: context
        # compaction may have removed the earlier tool result, and a subagent
        # then has no way to recover the evidence it is asking for. The file
        # state cache already avoids repeat disk I/O.
        if context is not None and not has_line_range:
            seen = context.metadata.setdefault("_read_file_hashes", {})
            path_key = canonical_path_mapping_key(seen, path)
            seen.pop(path_key, None)
            seen[path_key] = file_hash

        hash_label = "range_hash" if has_line_range else "content_hash"
        hash_lines = [f"[{hash_label}: {file_hash}]"]
        if has_line_range and write_safe_hash:
            hash_lines.append(f"[content_hash: {write_safe_hash}; write-safe full-file version]")
        elif has_line_range:
            hash_lines.append("[range only; a write-safe full-file content_hash was unavailable]")

        if returned_line_count == 0:
            if has_line_range:
                if full_content is not None:
                    total_lines = _count_physical_lines(full_content)
                    empty_notice = (
                        f"[No lines in requested range: start_line={returned_start_line} "
                        f"exceeds end of file ({total_lines} lines).]"
                    )
                else:
                    empty_notice = (
                        f"[No lines in requested range: start_line={returned_start_line} "
                        "is beyond end of file.]"
                    )
            else:
                empty_notice = "[Empty file]"
            return self._success_result(f"{empty_notice}\n\n" + "\n".join(hash_lines))

        numbered = _add_line_numbers(content, start_line=returned_start_line)
        from backend.tools.base import truncate_text_head

        truncation = truncate_text_head(
            numbered,
            max_lines=READ_FILE_MAX_LINES,
            max_bytes=READ_FILE_MAX_BYTES,
        )

        if not truncation.truncated:
            return self._success_result(f"{numbered}\n\n" + "\n".join(hash_lines))

        # Preserve the complete file for explicit artifact reads while making
        # the inline result resumable with start_line/end_line.
        artifact_id = await to_thread_cancel_safe(
            self._artifact_store.save,
            content=content,
            source=f"read_file({file_path})",
            type="code" if path.suffix in ('.py', '.js', '.ts', '.tsx', '.jsx', '.go', '.rs') else "text",
        )
        if truncation.first_line_exceeds_limit:
            preview = (
                f"[Line {returned_start_line} exceeds {READ_FILE_MAX_BYTES} byte limit. "
                f"Use read_artifact('{artifact_id}') or a focused start_line/end_line read.]"
            )
        else:
            preview = truncation.content
            end_line = returned_start_line + truncation.output_lines - 1
            next_offset = end_line + 1
            if truncation.truncated_by == "lines":
                preview += (
                    f"\n\n[Showing lines {returned_start_line}-{end_line} of {returned_end_line}. "
                    f"Use start_line={next_offset} to continue.]"
                )
            else:
                preview += (
                    f"\n\n[Showing lines {returned_start_line}-{end_line} of {returned_end_line} "
                    f"({READ_FILE_MAX_BYTES} byte limit). Use start_line={next_offset} to continue.]"
                )
        preview += f"\n\n[Full content available via read_artifact('{artifact_id}').]"
        return self._success_result(
            content=f"{preview}\n\n" + "\n".join(hash_lines),
            artifact_id=artifact_id,
            artifact_preview=preview,
        )

    def streamed_input_preview(
        self,
        args: dict[str, Any],
        context: Any | None = None,
        prior: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return {
            key: args[key]
            for key in ("file_path", "start_line", "end_line")
            if key in args and isinstance(args[key], (str, int))
        }
