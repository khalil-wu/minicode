"""WriteFileTool (extracted from file_tools.py)."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from backend.atomic_io import atomic_write_bytes, file_mutation_locks, preserve_text_line_endings, run_blocking_io
from backend.permissions.context import ToolExecutionContext
from backend.security.sensitive_files import is_protected_write_path
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.path_resolution import PathTraversalError, _is_bypass_mode, _resolve_path
from backend.workspace.file_state_cache import get_global_file_cache


from backend.workspace.executor_service import FileChangedOnDiskError
from backend.tools.file_tools_common import (
    _emit_write_diff,
    _generate_limited_unified_diff,
    _path_arg,
    _validate_expected_hash,
    external_change_result,
    _validate_path_arg_type,
    _validate_text_arg,
    _workspace_display_path,
    content_hash,
    record_file_hash,
    invalidate_workspace_file_caches,
)

class WriteFileTool(BaseTool):
    requires_execution_environment = True
    """
    Write a complete text file.

    The harness injects a runtime-owned expected_hash guard for existing files.
    """

    name = "write_file"
    mutates_workspace = True
    result_kind = "edit"
    activity_kind = "fileChange"
    display_label = "Write"
    description = (
        "Create a new UTF-8 text file or replace a whole file. Use edit_file for small targeted changes. "
        "Read existing files first so the harness can inject their read-time guard. "
        "Do not create sibling output copies or unsolicited docs/README files."
    )
    permission = PermissionLevel.DIFF_REVIEW
    workspace_path_fields = ("file_path",)

    def check_permission(self, args=None, context=None):
        if context is not None and context.mode == "plan":
            from backend.agent.plans import is_current_plan_file

            return (
                PermissionLevel.AUTO
                if is_current_plan_file(_path_arg(args or {}), context)
                else PermissionLevel.ALWAYS_DENY
            )
        return None

    def is_capability_available(self, context=None) -> bool:
        if context is not None and context.mode == "plan":
            from backend.agent.plans import current_plan_paths

            plan_paths = current_plan_paths(context)
            if not plan_paths:
                return False
            if context.environment_scope is not None:
                return any(
                    context.environment_scope.resolve_access(str(path)).can_write
                    for path in plan_paths
                )
            return True
        return context is None or super().is_capability_available(context)

    def capability_permission_level(self, context=None):
        if context is not None and context.mode == "plan":
            return PermissionLevel.AUTO
        return self.permission

    def model_description(self) -> str:
        return (
            "Create or replace a whole UTF-8 text file. Read an existing file first."
        )

    def model_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.model_description(),
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {"type": "string", "description": "Absolute or workspace-relative output path."},
                    "content": {"type": "string", "description": "Complete UTF-8 file content, with actual newlines."},
                },
                "required": ["file_path", "content"],
            },
            strict=True,
        )

    def streamed_input_preview(
        self,
        args: dict[str, Any],
        context: Any | None = None,
        prior: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        file_path = args.get("file_path")
        if not isinstance(file_path, str):
            return {}
        preview: dict[str, Any] = {"file_path": file_path}
        content = args.get("content")
        if not isinstance(content, str) or not content:
            return preview
        # A whole-file write replaces the target: the live badge can therefore
        # show real line counts while the content streams in. The pre-edit line
        # count is read once per call and cached in the private prior channel;
        # re-reading the workspace on every provider delta would be wasteful.
        prior_state = prior if isinstance(prior, dict) else {}
        baseline = prior_state.get("_baseline_lines")
        if baseline is None:
            if context is None:
                return preview
            try:
                resolved = _resolve_path(file_path, context)
            except PathTraversalError:
                return preview
            try:
                baseline = (
                    resolved.read_text(encoding="utf-8", errors="replace").count("\n") + 1
                    if resolved.is_file()
                    else 0
                )
            except OSError:
                return preview
        if not isinstance(baseline, int):
            return preview
        preview["diff"] = {"plus": content.count("\n") + 1, "minus": baseline}
        preview["_baseline_lines"] = baseline
        return preview

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="workspace.write",
            required_args=("file_path", "content"),
        )

    def get_schema(self) -> ToolSchema:
        """Host-facing alias retained for direct callers; the model never sees it."""
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "file_path": {
                        "type": "string",
                        "description": "Absolute or workspace-relative output path.",
                    },
                    "content": {
                        "type": "string",
                        "description": "Complete UTF-8 file content.",
                    },
                    "expected_hash": {
                        "type": "string",
                        "description": "Latest content_hash for existing files; empty for new files.",
                    },
                },
                "required": ["file_path", "content"],
            },
            strict=True,
        )

    def get_execution_schema(self) -> ToolSchema:
        parameters = dict(self.model_schema().parameters)
        properties = dict(parameters.get("properties") or {})
        properties["expected_hash"] = {
            "type": "string",
            "description": "Runtime-owned read-time hash; injected by the harness.",
        }
        parameters["properties"] = properties
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters=parameters,
            strict=True,
        )

    def validate_input(self, args: dict[str, Any] | None = None) -> str:
        args = args or {}
        return (
            _validate_path_arg_type(args)
            or _validate_text_arg(args, "content", role="the complete file contents")
        )

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.workspace.executor_service import uses_executor_io
        if uses_executor_io(context):
            from backend.workspace.executor_tool_io import executor_write_file
            return await executor_write_file(self, args, context)
        file_path = _path_arg(args)
        content = args.get("content", "")

        if not file_path:
            return self._error_result("Missing file_path argument")

        bypass_mode = _is_bypass_mode(context)
        from backend.tools.edit_file import _candidate_has_symlink, _plan_trusted_roots, _unresolved_candidate_path

        raw_candidate = _unresolved_candidate_path(file_path, context)
        ws_root_raw = (
            Path(context.workspace_root)
            if context is not None and getattr(context, "workspace_root", None)
            else None
        )
        trusted_roots = _plan_trusted_roots(context, ws_root_raw)
        raw_is_symlink = _candidate_has_symlink(raw_candidate, ws_root_raw, trusted_roots=trusted_roots)
        try:
            path = _resolve_path(
                file_path,
                context,
                allow_workspace_escape=bypass_mode,
                allow_current_plan_file=True,
            )
        except PathTraversalError as exc:
            return self._error_result(str(exc))

        # Protected paths stay guarded even in bypass mode, except an active non-symlink session plan file.
        from backend.agent.plans import is_current_plan_file

        is_plan_path = is_current_plan_file(path, context) or is_current_plan_file(raw_candidate, context)
        if raw_is_symlink and is_plan_path:
            return self._error_result(f"Refusing to write through a plan-file symlink: {file_path}")
        plan_file_target = not raw_is_symlink and is_plan_path
        state_roots = context.permission.protected_state_roots if context else ()
        if not plan_file_target and is_protected_write_path(path, state_roots=state_roots):
            return self._error_result(
                f"Refusing to write protected path: {file_path}. "
                "Repository and agent configuration files must be edited manually."
            )

        try:
            file_existed_before_write = path.exists()
            workspace_root = Path(context.workspace_root).resolve() if context and getattr(context, 'workspace_root', None) else Path.cwd().resolve()
            # Symlink + parent boundary check before write (checked against raw unresolved path!)
            if raw_is_symlink and not bypass_mode:
                try:
                    path.relative_to(workspace_root)
                except ValueError:
                    return self._error_result(f"Refusing to write through symlink that escapes workspace: {file_path}")
            parent_resolved = path.parent.resolve()
            plan_file = plan_file_target
            if not bypass_mode and not plan_file:
                try:
                    parent_resolved.relative_to(workspace_root)
                except ValueError:
                    return self._error_result(f"Parent directory escapes workspace boundary: {file_path}")
            # Validate the resolved parent before creating it. A failed boundary
            # check must not leave a new directory outside the workspace.
            path.parent.mkdir(parents=True, exist_ok=True)
            # Repeat the guard inside the process-wide same-file queue. This
            # prevents two sessions that reviewed the same hash from both
            # committing, and also makes two simultaneous creates deterministic.
            def commit_write():
                with file_mutation_locks([path]):
                    locked_symlink = _candidate_has_symlink(raw_candidate, ws_root_raw, trusted_roots=trusted_roots)
                    locked_plan = is_current_plan_file(path, context) or is_current_plan_file(raw_candidate, context)
                    if locked_symlink and locked_plan:
                        raise ValueError(f"Refusing to write through a plan-file symlink: {file_path}")
                    if not (not locked_symlink and locked_plan) and is_protected_write_path(path, state_roots=state_roots):
                        raise ValueError(
                            f"Refusing to write protected path: {file_path}. "
                            "Repository and agent configuration files must be edited manually."
                        )
                    _validate_expected_hash(path, args.get("expected_hash"))
                    existed = path.exists()
                    raw = path.read_bytes() if existed else None
                    previous = raw.decode("utf-8") if raw is not None else None
                    written = preserve_text_line_endings(content, raw) if raw is not None else content
                    atomic_write_bytes(path, written.encode("utf-8"))
                    record_file_hash(context, path, content_hash(content))
                    get_global_file_cache().invalidate(path)
                    invalidate_workspace_file_caches(
                        changed_paths=(path,), workspace_root=workspace_root,
                        file_tree_changed=not existed or path.name == ".gitignore"
                    )
                    return previous, existed, written

            old_content, file_existed_before_write, written_content = await run_blocking_io(commit_write)
        except UnicodeDecodeError:
            return self._error_result(f"Cannot read binary or non-UTF-8 file: {file_path}")
        except FileChangedOnDiskError as exc:
            return external_change_result(self, exc)
        except ValueError as exc:
            return self._error_result(str(exc))
        except PermissionError:
            return self._error_result(f"No permission to write file: {file_path}")
        except OSError as exc:
            return self._error_result(f"Failed to write file: {exc}")

        if not plan_file:
            await _emit_write_diff(
                context,
                file_path=file_path,
                old_content=old_content,
                new_content=written_content,
                display_path=_workspace_display_path(path, file_path, context),
            )

        total_lines = len(content.split("\n"))
        result_msg = f"Wrote {file_path} ({total_lines} lines, {len(content)} chars). content_hash: {content_hash(content)}"
        if old_content is not None:
            _, additions, deletions, _ = _generate_limited_unified_diff(
                old_content,
                content,
                file_path,
                max_chars=0,
            )
            result_msg += f" Diff stats: +{additions} -{deletions}."
        return self._success_result(result_msg)
