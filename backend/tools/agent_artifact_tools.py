from __future__ import annotations

import os
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from backend.artifact.store import ArtifactStore
from backend.attachments.store import AttachmentStore
from backend.async_cleanup import to_thread_cancel_safe
from backend.media_types import media_type_for_path
from backend.permissions.context import ToolExecutionContext
from backend.security.sensitive_files import _is_dangerous_path
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema, artifact_owner_workspace_root


_SENSITIVE_DELIVERABLE_DIRS = frozenset({
    ".git", ".ssh", ".aws", ".gnupg", ".kube", ".minicode", ".codex", ".agents",
})


def _is_sensitive_deliverable_path(path: Path | PurePosixPath | PureWindowsPath, workspace_root: Path | None = None) -> bool:
    parts = [part.casefold() for part in path.parts if part not in {"", "/", "\\"}]
    if any(part in _SENSITIVE_DELIVERABLE_DIRS for part in parts):
        return True
    if isinstance(path, Path) and workspace_root is not None:
        try:
            rel = path.relative_to(workspace_root)
            if _is_dangerous_path(rel):
                return True
        except ValueError:
            pass
    if parts:
        tail = PurePosixPath(*parts[-2:]) if len(parts) >= 2 else PurePosixPath(parts[-1])
        if _is_dangerous_path(tail):
            return True
    return False


PRESENTABLE_FILE_EXTENSIONS = frozenset({
    ".7z", ".aac", ".avif", ".bmp", ".csv", ".doc", ".docx", ".epub",
    ".flac", ".gif", ".htm", ".html", ".ico", ".jpeg", ".jpg", ".json",
    ".m4a", ".md", ".mov", ".mp3", ".mp4", ".odp", ".ods", ".odt", ".ogg",
    ".pdf", ".png", ".ppt", ".pptx", ".rtf", ".svg", ".tar", ".tif",
    ".tiff", ".tsv", ".txt", ".wav", ".webm", ".webp", ".xls", ".xlsx",
    ".xml", ".yaml", ".yml", ".zip",
})


def _known_output_roots(context: ToolExecutionContext | None) -> list[Path]:
    roots: list[Path] = []
    if context is not None and context.workspace_root:
        roots.append(Path(context.workspace_root).resolve())
    for name in ("MINICODE_DESKTOP_DIR", "MINICODE_DOCUMENTS_DIR", "MINICODE_DOWNLOADS_DIR"):
        value = str(os.environ.get(name) or "").strip()
        if value:
            roots.append(Path(value).resolve())
    return roots


def _is_within(path: Path, root: Path) -> bool:
    try:
        return os.path.commonpath([os.path.normcase(str(path)), os.path.normcase(str(root))]) == os.path.normcase(str(root))
    except ValueError:
        return False


class PresentFileTool(BaseTool):
    """Validate and register a generated user-facing file for final delivery."""

    name = "present_file"
    read_only = True
    requires_execution_environment = True
    result_kind = "generic"
    activity_kind = "genericTool"
    display_label = "Present file"
    description = (
        "Register a completed user-facing document or media deliverable after verifying it exists. "
        "Call this for final artifacts such as DOCX, PDF, XLSX, PPTX, images, self-contained HTML "
        "pages, text, or archives; "
        "never call it for temporary helper scripts, source code, or intermediate build files."
    )
    permission = PermissionLevel.AUTO
    workspace_path_fields = ("file_path",)

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="artifact.present",
            toolset="artifact",
            exposure="core",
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
                        "description": "Absolute path to the final generated deliverable.",
                    },
                    "label": {
                        "type": "string",
                        "description": "Optional concise display name; defaults to the file name.",
                    },
                },
                "required": ["file_path"],
            },
            strict=True,
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.workspace.executor_service import uses_executor_io

        if uses_executor_io(context):
            return await self._execute_executor(args, context)
        return await to_thread_cancel_safe(self._execute, args, context)

    async def _execute_executor(self, args: dict[str, Any], context: ToolExecutionContext) -> ToolResult:
        from backend.workspace.executor_paths import ExecutorPath
        from backend.workspace.executor_service import ExecutorWorkspaceService

        raw_path = str(args.get("file_path") or "").strip()
        if not raw_path:
            return self._error_result("Missing file_path argument")
        try:
            async with ExecutorWorkspaceService(context) as service:
                resolved = service.resolve(raw_path)
                if not service.scope.resolve_access(resolved.uri).can_read:
                    return ToolResult(
                        content=f"Deliverable read permission denied by sandbox policy: {resolved.native}",
                        is_error=True,
                        status="blocked",
                        display_summary="Deliverable path is denied",
                        result_kind="generic",
                    )
                try:
                    canonical = service.resolve(
                        await service.filesystem.canonicalize(resolved.uri, sandbox=service.sandbox)
                    )
                except FileNotFoundError:
                    return self._error_result(f"Deliverable does not exist: {resolved.native}")
                except PermissionError:
                    return ToolResult(
                        content=f"Deliverable read permission denied by sandbox policy: {resolved.native}",
                        is_error=True,
                        status="blocked",
                        display_summary="Deliverable path is denied",
                        result_kind="generic",
                    )
                if not service.scope.resolve_access(canonical.uri).can_read:
                    return ToolResult(
                        content=f"Deliverable read permission denied by sandbox policy: {canonical.native}",
                        is_error=True,
                        status="blocked",
                        display_summary="Deliverable path is denied",
                        result_kind="generic",
                    )
                approved_roots: list[ExecutorPath] = [service.cwd]
                for root_uri in getattr(service.scope, "workspace_root_uris", ()) or ():
                    try:
                        approved_roots.append(service.resolve(root_uri))
                    except ValueError:
                        pass
                if not service.context.turn_environment.is_remote:
                    for host_root in _known_output_roots(context):
                        try:
                            approved_roots.append(service.resolve(str(host_root)))
                        except ValueError:
                            pass
                if not any(canonical.is_relative_to(root) for root in approved_roots):
                    return ToolResult(
                        content=(
                            "The deliverable is outside the active workspace and approved output folders. "
                            "Move it to an approved output folder first."
                        ),
                        is_error=True,
                        status="blocked",
                        display_summary="Deliverable path is not approved",
                        result_kind="generic",
                    )
                if _is_sensitive_deliverable_path(resolved.pure) or _is_sensitive_deliverable_path(canonical.pure):
                    return ToolResult(
                        content=f"Refusing to present sensitive or protected file: {canonical.native}",
                        is_error=True,
                        status="blocked",
                        display_summary="Deliverable path is protected",
                        result_kind="generic",
                    )
                if canonical.suffix.lower() not in PRESENTABLE_FILE_EXTENSIONS:
                    return ToolResult(
                        content=(
                            f"'{canonical.name}' is not a supported user-facing deliverable type. "
                            "Do not present source files or executable scripts."
                        ),
                        is_error=True,
                        status="blocked",
                        display_summary="Unsupported deliverable type",
                        result_kind="generic",
                    )
                meta = await service.metadata(canonical)
                if meta is None:
                    return self._error_result(f"Deliverable does not exist: {canonical.native}")
                if not meta.get("isFile"):
                    return self._error_result(f"Deliverable is not a regular file: {canonical.native}")
                label = str(args.get("label") or canonical.name).strip() or canonical.name
                display_path = canonical.uri if service.context.turn_environment.is_remote else canonical.native
                markdown_path = display_path.replace("\\", "/") if not display_path.startswith("file:") else display_path
                mime_type = media_type_for_path(canonical.name)
                output_file = {
                    "path": display_path,
                    "name": label,
                    "size": int(meta.get("size") or 0),
                    "mime_type": mime_type,
                    "is_image": mime_type.startswith("image/"),
                    "purpose": "output",
                }
                return ToolResult(
                    content=f"Verified deliverable: [{label}](<{markdown_path}>)",
                    display_summary=f"Ready: {label}",
                    result_kind="generic",
                    output_files=[output_file],
                )
        except Exception as exc:
            return self._error_result(f"Unable to verify deliverable `{raw_path}`: {exc}")

    def _execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        raw_path = str(args.get("file_path") or "").strip()
        if not raw_path:
            return self._error_result("Missing file_path argument")
        candidate = Path(raw_path).expanduser()
        if not candidate.is_absolute():
            if context is None or not context.workspace_root:
                return self._error_result("file_path must be absolute when no workspace is active")
            candidate = Path(context.workspace_root) / candidate
        resolved = candidate.resolve()
        workspace_root = Path(context.workspace_root).resolve() if (context is not None and context.workspace_root) else None
        if not any(_is_within(resolved, root) for root in _known_output_roots(context)):
            return ToolResult(
                content=(
                    "The deliverable is outside the active workspace and the host-resolved "
                    "Desktop/Documents/Downloads folders. Move it to an approved output folder first."
                ),
                is_error=True,
                status="blocked",
                display_summary="Deliverable path is not approved",
                result_kind="generic",
            )
        if _is_sensitive_deliverable_path(candidate, workspace_root=workspace_root) or _is_sensitive_deliverable_path(
            resolved, workspace_root=workspace_root
        ):
            return ToolResult(
                content=f"Refusing to present sensitive or protected file: {resolved}",
                is_error=True,
                status="blocked",
                display_summary="Deliverable path is protected",
                result_kind="generic",
            )
        if context is not None:
            policy = context.sandbox_policy
            if policy is None and workspace_root is not None and context.permission is not None:
                from backend.sandbox.policy import sandbox_policy_for_permission_context

                policy = sandbox_policy_for_permission_context(workspace_root, context.permission)
            if policy is not None:
                resolved_policy = policy.resolve(cwd=workspace_root or resolved.parent)
                if not resolved_policy.resolve_access(resolved).can_read:
                    return ToolResult(
                        content=f"Deliverable read permission denied by sandbox policy: {resolved}",
                        is_error=True,
                        status="blocked",
                        display_summary="Deliverable path is denied",
                        result_kind="generic",
                    )
        if resolved.suffix.lower() not in PRESENTABLE_FILE_EXTENSIONS:
            return ToolResult(
                content=(
                    f"'{resolved.name}' is not a supported user-facing deliverable type. "
                    "Do not present source files or executable scripts."
                ),
                is_error=True,
                status="blocked",
                display_summary="Unsupported deliverable type",
                result_kind="generic",
            )
        try:
            stat = resolved.stat()
        except OSError as exc:
            return self._error_result(f"Deliverable does not exist: {resolved} ({exc})")
        if not resolved.is_file():
            return self._error_result(f"Deliverable is not a regular file: {resolved}")

        label = str(args.get("label") or resolved.name).strip() or resolved.name
        markdown_path = resolved.as_posix()
        mime_type = media_type_for_path(resolved)
        output_file = {
            "path": str(resolved),
            "name": label,
            "size": int(stat.st_size),
            "mime_type": mime_type,
            "is_image": mime_type.startswith("image/"),
            "purpose": "output",
        }
        return ToolResult(
            content=f"Verified deliverable: [{label}](<{markdown_path}>)",
            display_summary=f"Ready: {label}",
            result_kind="generic",
            output_files=[output_file],
        )


def artifact_content_preview(content: str, *, max_chars: int = 1600) -> str:
    text = str(content or "").strip()
    if len(text) <= max_chars:
        return text
    head = text[: max_chars - 80].rstrip()
    return f"{head}\n... [{len(text) - len(head)} chars omitted; expand/open artifact for full content] ..."


class ReadArtifactTool(BaseTool):
    """Read full content from an artifact created by a previous tool."""

    name = "read_artifact"
    read_only = True
    result_kind = "file"
    activity_kind = "fileRead"
    display_label = "Read"
    description = (
        "Read complete artifact content when a previous tool returned an artifact_id. "
        "It also accepts a bare MiniCode persisted-result cache filename shown by a tool. "
        "Only use references that appeared in this conversation."
    )
    permission = PermissionLevel.AUTO

    def model_description(self) -> str:
        return "Read full content by artifact_id or a shown MiniCode persisted-result cache filename."

    def __init__(
        self,
        artifact_store: ArtifactStore,
        *,
        attachment_store: AttachmentStore | None = None,
    ) -> None:
        self._artifact_store = artifact_store
        self._attachment_store = attachment_store

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="artifact.read",
            toolset="artifact",
            exposure="core",
            required_args=("artifact_id",),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "artifact_id": {
                        "type": "string",
                        "description": (
                            "Artifact identifier such as 'art_a1b2c3d4', or a bare persisted "
                            "MiniCode result filename explicitly shown by a tool."
                        ),
                    },
                    "offset": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional 1-indexed first line to return. Use to page through an artifact larger than one result.",
                    },
                    "limit": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional number of lines to return starting at offset.",
                    },
                },
                "required": ["artifact_id"],
            },
        )

    def model_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.model_description(),
            parameters={
                "type": "object",
                "properties": {
                    "artifact_id": {"type": "string", "description": "Exact artifact_id returned by a previous tool result."},
                    "offset": {
                        "type": "integer",
                        "minimum": 1,
                        "description": "Optional 1-indexed first line; page through artifacts too large for one result.",
                    },
                    "limit": {"type": "integer", "minimum": 1, "description": "Optional line count from offset."},
                },
                "required": ["artifact_id"],
            },
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        return await to_thread_cancel_safe(self._execute, args, context)

    def _execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        artifact_id = str(args.get("artifact_id", "") or "").strip()
        if not artifact_id:
            return self._error_result("Missing artifact_id argument")

        conversation_id = str(getattr(context, "conversation_id", "") or "") if context else ""
        workspace_root = artifact_owner_workspace_root(context)
        payload = None
        if self._attachment_store is not None:
            payload = self._attachment_store.find_payload(
                artifact_id,
                conversation_id=conversation_id,
                workspace_root=workspace_root,
            )
            if payload is not None:
                payload_meta = payload.get("metadata")
                if isinstance(payload_meta, dict) and payload_meta.get("draft") is True:
                    return self._error_result(f"Artifact not found: {artifact_id}")
        if payload is not None:
            artifact_id = payload["artifact_id"]
            content = str(payload.get("content") or "")
            attachment = payload.get("metadata", {}).get("attachment", {})
            legacy_pdf_error = (
                attachment.get("media_type") == "application/pdf"
                and "parse_error" not in attachment
                and self._is_parse_error(content)
            )
            if attachment.get("parse_error") or legacy_pdf_error:
                reparsed = self._try_reparse(
                    payload,
                    conversation_id=conversation_id,
                    workspace_root=workspace_root,
                )
                if reparsed is not None:
                    content = reparsed
        else:
            content = self._artifact_store.get(
                artifact_id,
                conversation_id=conversation_id,
                workspace_root=workspace_root,
            )

        # Large tool outputs predate the ArtifactStore path and are persisted in
        # MiniCode's read-only tool-result cache. Models sometimes pass the
        # explicitly shown cache filename to read_artifact; resolve only a bare
        # filename inside that trusted directory so the two result-reference
        # mechanisms interoperate without opening an arbitrary-file read path.
        if content is None:
            content = self._read_persisted_tool_result(
                artifact_id,
                conversation_id=conversation_id,
                workspace_root=workspace_root,
            )

        if content is None:
            return self._error_result(
                f"Artifact '{artifact_id}' does not exist in this conversation and workspace."
            )

        if payload is None:
            meta = self._artifact_store.get_meta(artifact_id, conversation_id=conversation_id, workspace_root=workspace_root)
            if meta is not None and meta.type == "audio":
                return ToolResult(content=f"Audio artifact {artifact_id} ({meta.media_type}), available for playback; not transcribed.",
                    artifact_id=artifact_id, artifact_kind="file", artifact_media_type=meta.media_type,
                    audios=[{"media_type": meta.media_type, "data": content}] if context is not None and context.result_sink is not None else [])

        try:
            sliced, window = self._slice_lines(content, args)
        except ValueError as exc:
            return self._error_result(str(exc))
        result_kind, evidence_type, source_url = (
            self._web_artifact_provenance(meta) if payload is None else (None, None, None)
        )
        return ToolResult(
            content=sliced,
            display_summary=f"Read artifact {artifact_id}{window}",
            result_kind=result_kind,
            evidence_type=evidence_type,
            source_url=source_url,
        )

    @staticmethod
    def _web_artifact_provenance(meta: Any) -> tuple[str | None, str | None, str | None]:
        """Preserve external web provenance when reading a web artifact back."""
        if meta is None:
            return None, None, None
        source = str(getattr(meta, "source", "") or "").strip()
        artifact_type = str(getattr(meta, "type", "") or "").strip()
        if source.startswith("web_fetch(") and source.endswith(")"):
            inner = source[len("web_fetch("):-1].strip()
            source_url = inner if inner.startswith(("http://", "https://")) else None
            return "web", "fetched", source_url
        if source.startswith("web_search(") and source.endswith(")"):
            return "search", "candidate", None
        if artifact_type == "web_content":
            return "web", "fetched", None
        return None, None, None

    @staticmethod
    def _slice_lines(content: str, args: dict[str, Any]) -> tuple[str, str]:
        """Return the requested line window, plus a label for the UI summary."""

        offset = args.get("offset")
        limit = args.get("limit")
        if offset is None and limit is None:
            return content, ""

        if offset is not None:
            if isinstance(offset, bool) or not isinstance(offset, int) or offset < 1:
                raise ValueError("offset must be an integer >= 1")
        if limit is not None:
            if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
                raise ValueError("limit must be an integer >= 1")

        lines = content.splitlines()
        start = (offset - 1) if offset is not None else 0
        if start >= len(lines):
            return (
                f"[artifact has {len(lines)} lines; offset {offset} is past the end]",
                f" (offset {offset} past end)",
            )
        end = min(len(lines), start + limit) if limit is not None else len(lines)
        body = "\n".join(lines[start:end])
        header = f"[artifact lines {start + 1}-{end} of {len(lines)}]"
        return f"{header}\n{body}", f" lines {start + 1}-{end}"

    @staticmethod
    def _read_persisted_tool_result(
        reference: str,
        *,
        conversation_id: str = "",
        workspace_root: str = "",
    ) -> str | None:
        from pathlib import Path

        from backend.agent.tool_result_persistence import (
            TOOL_RESULT_DATA_DIR,
            is_tool_result_path,
        )

        raw = Path(reference)
        if raw.name != reference or raw.name in {"", ".", ".."}:
            return None
        candidate = TOOL_RESULT_DATA_DIR / raw.name
        if not is_tool_result_path(
            candidate,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
        ):
            return None
        try:
            return candidate.read_text(encoding="utf-8")
        except OSError:
            return None

    @staticmethod
    def _is_parse_error(content: str) -> bool:
        text = (content or "").strip().lower()
        return text.startswith(("错误:", "error:", "parse error:", "pdf parse failed"))

    def _try_reparse(
        self,
        payload: dict[str, Any],
        *,
        conversation_id: str = "",
        workspace_root: str = "",
    ) -> str | None:
        import base64
        import binascii
        from backend.documents.service import parse_document_preview

        metadata = payload["metadata"]
        attachment = metadata.get("attachment", {})
        native_data = str(
            attachment.get("data", "") or payload.get("native_data") or ""
        )
        file_name = attachment.get("file_name", "")
        if not native_data or not file_name:
            return None

        try:
            raw_bytes = base64.b64decode(native_data, validate=True)
            parsed = parse_document_preview(file_name, raw_bytes)
        except (binascii.Error, ValueError):
            return None
        if parsed.get("parse_error"):
            return None
        return self._attachment_store.update_extraction(
            payload["artifact_id"], parsed,
            conversation_id=conversation_id,
            workspace_root=workspace_root,
        )
