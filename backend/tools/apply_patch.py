"""ApplyPatchTool — MiniCode multi-file patch tool.

Applies multi-file patch envelope: one tool call can add, update,
delete, and rename multiple files atomically-per-file. This is MiniCode's core
editing primitive; models trained on its grammar emit patches in this exact
format. See apply_patch_parser.py for the envelope spec.

Reuses the same path resolution, sensitive/protected-file guards, atomic write,
and diff-preview machinery as write_file/edit_file so security and UI behaviour
stay consistent across all file-mutating tools.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from backend.atomic_io import (
    atomic_write_bytes,
    file_mutation_locks,
    run_blocking_io,
)
from backend.permissions.context import ToolExecutionContext
from backend.permissions.grants import current_granted_permissions, permission_profile_allows_path
from backend.security.sensitive_files import is_protected_write_path
from backend.tools.apply_patch_parser import (
    ApplyPatchError,
    ChangeKind,
    FileChange,
    apply_update_hunks,
    parse_patch,
    parse_patch_preview,
    patch_target_paths,
)
from backend.tools.base import BaseTool, PermissionLevel, ToolResult, ToolSchema
from backend.tools.path_resolution import PathTraversalError, _is_bypass_mode, _resolve_path
from backend.workspace.file_state_cache import get_global_file_cache

from backend.tools.file_tools_common import (
    _emit_write_diff,
    _generate_limited_unified_diff,
    _workspace_display_path,
    content_hash,
    record_file_hash,
    invalidate_workspace_file_caches,
)


# Matches the parser envelope, including a move with no content changes.
APPLY_PATCH_GRAMMAR = r'''start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?
hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line*
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF (change_move change? | change)
filename: /[^\r\n]+/
add_line: "+" LINE_TEXT? LF
change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /[^\r\n]+/) LF
change_line: ("+" | "-" | " ") LINE_TEXT? LF
eof_line: "*** End of File" LF
LINE_TEXT: /[^\r\n]+/
%import common.LF
'''


class ApplyPatchTool(BaseTool):
    requires_execution_environment = True
    """Apply a MiniCode-style patch envelope across one or more files."""

    name = "apply_patch"
    mutates_workspace = True
    result_kind = "edit"
    activity_kind = "fileChange"
    display_label = "Apply patch"
    search_hint = "patch diff apply_patch edit multi-file rename"
    stream_partial_string_preview = True
    description = (
        "Apply a MiniCode patch envelope to add, update, delete, or rename files in one call. "
        "Prefer for multi-file edits/renames; use edit_file for one targeted replacement and write_file for whole new files.\n\n"
        "patch must be one string starting with '*** Begin Patch' and ending with '*** End Patch'. "
        "Use hunks like '*** Add File:', '*** Update File:', optional '*** Move to:', and '*** Delete File:'. "
        "In update hunks, prefix context with space, removals with '-', additions with '+'. "
        "Read files first so context/removal lines match exactly. Put the patch in the JSON patch string; "
        "do not put JSON or Markdown fences inside that string."
    )
    permission = PermissionLevel.DIFF_REVIEW

    def is_capability_available(self, context=None) -> bool:
        return context is None or context.mode != "plan"

    def check_permission(self, args=None, context=None):
        if context is None or (context.workspace_root is None and context.environment_scope is None):
            return None
        paths = self.get_workspace_paths(args)
        if paths and all(permission_profile_allows_path(
            context.additional_permissions, path,
            cwd=context.workspace_root, workspace_root=context.workspace_root,
            environment_scope=context.environment_scope, write=True,
        ) for path in paths):
            return PermissionLevel.CONFIRM if context.strict_auto_review else PermissionLevel.AUTO
        return None

    @staticmethod
    def _resolve_patch_path(raw_path: str, context: ToolExecutionContext | None, bypass_mode: bool) -> Path:
        scope = context.permission.environment_scope if context is not None else None
        granted_write = context is not None and (context.workspace_root is not None or scope is not None) and permission_profile_allows_path(
            current_granted_permissions(context), raw_path,
            cwd=context.workspace_root, workspace_root=context.workspace_root,
            environment_scope=scope, write=True,
        )
        return _resolve_path(raw_path, context, allow_workspace_escape=bypass_mode or granted_write)

    def get_workspace_paths(self, args: dict[str, Any] | None = None) -> list[str]:
        """Expose every add/update/delete/move path to the central checker."""
        patch = str((args or {}).get("patch") or "")
        if not patch.strip():
            return []
        try:
            return patch_target_paths(patch)
        except Exception:
            return []

    def model_description(self) -> str:
        return (
            "Apply a patch to add, update, delete, or rename workspace files. "
            "Pass the entire patch as the JSON patch string, with actual newlines. "
            "The string starts with *** Begin Patch and ends with *** End Patch. "
            "Use *** Add File: path (every content line starts with +), "
            "*** Delete File: path, or *** Update File: path followed by @@ hunks. "
            "Update hunk lines start with a space for context, - for removals, + for additions. "
            "An optional *** Move to: new-path follows an Update File header. "
            "Read existing files first so context matches. Do not put Markdown fences inside the patch. "
            "Edits are atomic per file; on partial failure re-read the reported changed files before retrying.\n"
            "Example patch string:\n*** Begin Patch\n*** Update File: src/main.py\n@@\n-print('old')\n+print('new')\n*** End Patch"
        )

    def model_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.model_description(),
            parameters={
                "type": "object",
                "properties": {
                    "patch": {
                        "type": "string",
                        "description": "Complete *** Begin Patch ... *** End Patch envelope with actual newlines; not a unified diff.",
                    },
                },
                "required": ["patch"],
            },
            strict=True,
            freeform={
                "input_field": "patch",
                "description": (
                    "Apply a patch to add, update, delete, or rename workspace files. "
                    "Send the raw *** Begin Patch ... *** End Patch envelope with actual newlines. "
                    "Do not wrap it in JSON or Markdown fences. Read existing files first so context matches. "
                    "Edits are atomic per file; on partial failure re-read the reported changed files before retrying."
                ),
                "format": {"type": "grammar", "syntax": "lark", "definition": APPLY_PATCH_GRAMMAR},
            },
        )

    def get_spec(self):
        from backend.tools.contracts import ToolSpec

        return ToolSpec(
            name=self.name,
            capability="workspace.edit",
            required_args=("patch",),
        )

    def get_schema(self) -> ToolSchema:
        return ToolSchema(
            name=self.name,
            description=self.description,
            parameters={
                "type": "object",
                "properties": {
                    "patch": {
                        "type": "string",
                        "description": "Full patch envelope as one string.",
                    },
                },
                "required": ["patch"],
            },
            strict=True,
        )

    def validate_input(self, args: dict[str, Any] | None = None) -> str:
        args = args or {}
        patch = args.get("patch")
        if not isinstance(patch, str) or not patch.strip():
            return "apply_patch requires a non-empty 'patch' string."
        return ""

    def streamed_input_preview(
        self,
        args: dict[str, Any],
        context: Any | None = None,
        prior: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        patch = args.get("patch")
        if not isinstance(patch, str) or not patch:
            return {}
        files = parse_patch_preview(patch)
        if not files:
            return {}
        prior_state = prior if isinstance(prior, dict) else {}
        raw_baselines = prior_state.get("_delete_baselines")
        baselines: dict[str, int] = dict(raw_baselines) if isinstance(raw_baselines, dict) else {}
        diff_files: list[dict[str, Any]] = []
        for item in files:
            minus = item.minus
            if item.status == "deleted" and minus == 0:
                cached = baselines.get(item.path)
                if cached is None and context is not None:
                    try:
                        resolved = _resolve_path(item.path, context)
                        cached = len(resolved.read_text(encoding="utf-8", errors="replace").splitlines()) if resolved.is_file() else 0
                    except (PathTraversalError, OSError, UnicodeDecodeError):
                        cached = 0
                    baselines[item.path] = cached
                if isinstance(cached, int):
                    minus = cached
            entry: dict[str, Any] = {
                "path": item.path,
                "plus": item.plus,
                "minus": minus,
                "status": item.status,
            }
            if item.old_path:
                entry["old_path"] = item.old_path
            diff_files.append(entry)
        preview: dict[str, Any] = {
            "diff": {
                "plus": sum(int(entry["plus"]) for entry in diff_files),
                "minus": sum(int(entry["minus"]) for entry in diff_files),
                "files": diff_files,
            },
        }
        if baselines:
            preview["_delete_baselines"] = baselines
        return preview

    @staticmethod
    def _partial_apply_message(reason: str, committed_paths: list[str]) -> str:
        """Build an error message that names files already written before the
        failure, so the model knows the workspace is partially patched (apply_patch
        is atomic per-file, not across files)."""
        base = f"{reason} (apply_patch is atomic per-file, not across files)."
        if committed_paths:
            listing = ", ".join(committed_paths)
            return f"{base} The following file(s) were ALREADY written before the failure: {listing}. Re-read them to see the real workspace state before retrying."
        return base

    async def execute(self, args: dict[str, Any], context: ToolExecutionContext | None = None) -> ToolResult:
        from backend.workspace.executor_service import uses_executor_io
        if uses_executor_io(context):
            from backend.workspace.executor_patch_io import execute_executor_patch
            return await execute_executor_patch(self, args, context)
        patch_text = args.get("patch", "")
        if not isinstance(patch_text, str) or not patch_text.strip():
            return self._error_result("Missing patch argument")

        plans_or_error = self.plan_changes(patch_text, context)
        if isinstance(plans_or_error, str):
            return self._error_result(plans_or_error)
        plans = plans_or_error
        expected_hashes = args.get("_expected_hashes")
        if not isinstance(expected_hashes, dict):
            expected_hashes = self._snapshot_expected_hashes(plans)
            args["_expected_hashes"] = expected_hashes
        stale_error = self._review_snapshot_error(plans, expected_hashes)
        if stale_error:
            return self._error_result(stale_error)

        # Commit each validated file, then publish the exact on-disk diff.
        cache = get_global_file_cache()
        summary_lines: list[str] = []
        total_add = 0
        total_del = 0
        committed_changes: list[_ChangePlan] = []
        mutation_paths = [
            path
            for plan in plans
            for path in (plan.path, plan.move_to_path)
            if path is not None
        ]
        failure_reason = ""
        try:
            # Acquire every source/destination in canonical order, then repeat
            # the review check and perform all synchronous per-file commits.
            # This is MiniCode's same-file mutation queue generalized to a MiniCode
            # multi-file patch; unrelated files remain parallel and overlapping
            # patches cannot interleave or deadlock.
            def commit_patch():
                nonlocal total_add, total_del
                with file_mutation_locks(mutation_paths):
                    stale_error = self._review_snapshot_error(plans, expected_hashes)
                    if stale_error:
                        raise ApplyPatchError(stale_error)
                    for plan in plans:
                        adds, dels = self._commit_plan(plan, cache, context, committed_changes)
                        total_add += adds
                        total_del += dels
                        summary_lines.append(plan.summary(adds, dels))

            await run_blocking_io(commit_patch)
        except (PermissionError, OSError) as exc:
            failure_reason = (
                f"No permission to write: {exc}"
                if isinstance(exc, PermissionError)
                else f"I/O error while writing: {exc}"
            )
        except ApplyPatchError as exc:
            failure_reason = str(exc)
        finally:
            invalidate_workspace_file_caches(
                changed_paths=tuple(path for plan in committed_changes for path in (plan.path, plan.move_to_path) if path is not None),
                file_tree_changed=any(
                    plan.kind in {ChangeKind.ADD, ChangeKind.DELETE} or plan.move_to_path is not None
                    or plan.path.name == ".gitignore"
                    for plan in committed_changes
                )
            )
            # Every entry is a completed disk operation, including a move's
            # destination write when removing its source failed.
            for plan in committed_changes:
                await self._emit_plan_diff(plan, context)
        committed_diff = _plans_diff_payload(committed_changes)
        if failure_reason:
            result = self._error_result(self._partial_apply_message(
                failure_reason, [plan.display_path for plan in committed_changes],
            ))
            if committed_changes:
                result.status = "partial"
                result.user_summary = "补丁仅部分完成，已写入的改动已列出。"
                result.model_observation = result.developer_detail
            result.runtime_metadata["committed_diff"] = committed_diff
            return result
        header = (
            f"Applied patch to {len(plans)} file(s): +{total_add} -{total_del}."
        )
        result = self._success_result("\n".join([header, *summary_lines]))
        result.runtime_metadata["committed_diff"] = committed_diff
        return result

    def plan_changes(
        self,
        patch_text: str,
        context: ToolExecutionContext | None = None,
    ) -> "list[_ChangePlan] | str":
        try:
            changes = parse_patch(patch_text)
        except ApplyPatchError as exc:
            return str(exc)

        bypass_mode = _is_bypass_mode(context)
        plans: list[_ChangePlan] = []
        virtual_files: dict[str, dict[str, Any]] = {}
        for change in changes:
            plan_or_error = self._plan_change(change, context, bypass_mode, virtual_files)
            if isinstance(plan_or_error, str):
                return plan_or_error
            plans.append(plan_or_error)
        return plans

    @staticmethod
    def _load_virtual_file(path: Path, virtual_files: dict[str, dict[str, Any]]) -> dict[str, Any]:
        key = _path_snapshot_key(path)
        existing = virtual_files.get(key)
        if existing is not None:
            return existing
        if not path.exists():
            state = {"exists": False, "text": "", "is_binary": False}
        else:
            try:
                text = path.read_bytes().decode("utf-8")
                state = {"exists": True, "text": text, "is_binary": False}
            except UnicodeDecodeError:
                state = {"exists": True, "text": "", "is_binary": True}
        virtual_files[key] = state
        return state

    # --- planning -----------------------------------------------------------

    def _plan_change(
        self,
        change: FileChange,
        context: ToolExecutionContext | None,
        bypass_mode: bool,
        virtual_files: dict[str, dict[str, Any]],
    ) -> "_ChangePlan | str":
        if change.environment_id is not None and context is not None and context.environment_id:
            if change.environment_id != context.environment_id:
                return (
                    f"Patch targets environment '{change.environment_id}', "
                    f"but active environment is '{context.environment_id}'."
                )
        try:
            path = self._resolve_patch_path(change.path, context, bypass_mode)
        except PathTraversalError as exc:
            return str(exc)

        guard = self._guard_path(change.path, path, context)
        if guard:
            return guard

        src_key = _path_snapshot_key(path)
        src_state = self._load_virtual_file(path, virtual_files)

        if change.kind == ChangeKind.ADD:
            new_content = change.new_content or ""
            overwritten_content = (
                src_state["text"]
                if src_state["exists"] and not src_state["is_binary"]
                else ("" if src_state["exists"] else None)
            )
            old_content = src_state["text"] if src_state["exists"] and not src_state["is_binary"] else ""
            exact = not (src_state["exists"] and src_state["is_binary"])
            virtual_files[src_key] = {"exists": True, "text": new_content, "is_binary": False}
            return _ChangePlan(
                kind=ChangeKind.ADD,
                raw_path=change.path,
                path=path,
                old_content=old_content,
                new_content=new_content,
                display_path=_workspace_display_path(path, change.path, context),
                overwritten_content=overwritten_content,
                exact=exact,
            )

        if change.kind == ChangeKind.DELETE:
            if not src_state["exists"]:
                return f"Delete File '{change.path}': file does not exist."
            old_content = "" if src_state["is_binary"] else src_state["text"]
            exact = not src_state["is_binary"]
            virtual_files[src_key] = {"exists": False, "text": "", "is_binary": False}
            return _ChangePlan(
                kind=ChangeKind.DELETE,
                raw_path=change.path,
                path=path,
                old_content=old_content,
                new_content="",
                display_path=_workspace_display_path(path, change.path, context),
                exact=exact,
            )

        # Update (possibly with rename).
        if not src_state["exists"]:
            return f"Update File '{change.path}': file does not exist."
        if src_state["is_binary"]:
            return f"Update File '{change.path}': cannot read binary or non-UTF-8 file."
        old_content = src_state["text"]

        try:
            if change.hunks:
                new_content = apply_update_hunks(
                    old_content, change.hunks, change.path,
                )
            else:
                # A pure rename must not manufacture a trailing newline or
                # normalize mixed line endings in the original file.
                new_content = old_content
        except ApplyPatchError as exc:
            return str(exc)

        dest_path = path
        dest_raw = change.path
        overwritten_move_content: str | None = None
        if change.move_to:
            try:
                dest_path = self._resolve_patch_path(change.move_to, context, bypass_mode)
            except PathTraversalError as exc:
                return str(exc)
            move_guard = self._guard_path(change.move_to, dest_path, context)
            if move_guard:
                return move_guard
            if dest_path != path:
                dest_state = self._load_virtual_file(dest_path, virtual_files)
                if dest_state["exists"]:
                    overwritten_move_content = "" if dest_state["is_binary"] else dest_state["text"]
            dest_raw = change.move_to

        dest_key = _path_snapshot_key(dest_path)
        if dest_key != src_key:
            virtual_files[src_key] = {"exists": False, "text": "", "is_binary": False}
        virtual_files[dest_key] = {"exists": True, "text": new_content, "is_binary": False}

        return _ChangePlan(
            kind=ChangeKind.UPDATE,
            raw_path=change.path,
            path=path,
            old_content=old_content,
            new_content=new_content,
            display_path=_workspace_display_path(dest_path, dest_raw, context),
            move_to_path=dest_path if change.move_to else None,
            overwritten_move_content=overwritten_move_content,
        )

    @staticmethod
    def _review_snapshot_error(plans: list["_ChangePlan"], expected_hashes: Any) -> str:
        if not isinstance(expected_hashes, dict):
            return ""
        for plan in plans:
            for path in filter(None, (plan.path, plan.move_to_path)):
                key = _path_snapshot_key(path)
                if key not in expected_hashes:
                    return f"File review snapshot is missing for: {plan.raw_path}. Re-read and retry."
                expected = str(expected_hashes.get(key) or "")
                if expected != _path_snapshot_hash(path):
                    return f"File changed on disk after review: {plan.raw_path}. Re-read and retry."
        return ""

    @staticmethod
    def _snapshot_expected_hashes(
        plans: list["_ChangePlan"],
    ) -> dict[str, str]:
        """Bind approval to the exact initial disk contents before applying any patch hunks."""
        expected: dict[str, str] = {}
        for plan in plans:
            for path in filter(None, (plan.path, plan.move_to_path)):
                key = _path_snapshot_key(path)
                if key not in expected:
                    expected[key] = _path_snapshot_hash(path)
        return expected

    def _guard_path(self, raw_path: str, path: Path, context: ToolExecutionContext | None) -> str:
        # Protected paths stay guarded even in bypass mode, so this deliberately
        # takes no bypass flag.
        if is_protected_write_path(path, state_roots=context.permission.protected_state_roots if context else ()):
            return (
                f"Refusing to modify protected path: {raw_path}. "
                "Repository and agent configuration files must be edited manually."
            )
        return ""

    # --- commit + projection ------------------------------------------------

    async def _emit_plan_diff(self, plan: "_ChangePlan", context: ToolExecutionContext | None) -> None:
        old_content = (
            plan.overwritten_content
            if plan.kind == ChangeKind.ADD
            else plan.old_content
        )
        new_content = None if plan.kind == ChangeKind.DELETE else plan.new_content
        await _emit_write_diff(
            context,
            file_path=plan.raw_path,
            old_content=old_content,
            new_content=new_content,
            display_path=plan.display_path,
            old_display_path=_workspace_display_path(plan.path, plan.raw_path, context),
            overwritten_new_content=plan.overwritten_move_content,
        )

    def _commit_plan(
        self, plan: "_ChangePlan", cache: Any, context: ToolExecutionContext | None,
        committed_changes: list["_ChangePlan"],
    ) -> tuple[int, int]:
        if plan.kind == ChangeKind.DELETE:
            try:
                plan.path.unlink()
            except FileNotFoundError:
                pass
            record_file_hash(context, plan.path, None)
            cache.invalidate(plan.path)
            committed_changes.append(plan)
            _, adds, dels = self._diff_stats(plan.old_content, "")
            return adds, dels

        if plan.kind == ChangeKind.ADD:
            plan.path.parent.mkdir(parents=True, exist_ok=True)

        target = plan.move_to_path or plan.path
        if plan.move_to_path is not None:
            plan.move_to_path.parent.mkdir(parents=True, exist_ok=True)
        atomic_write_bytes(target, plan.new_content.encode("utf-8"))
        record_file_hash(context, target, content_hash(plan.new_content))
        cache.invalidate(plan.path)
        if plan.move_to_path is not None and plan.move_to_path != plan.path:
            destination_change = _ChangePlan(
                kind=ChangeKind.ADD, raw_path=plan.display_path, path=target,
                old_content="", new_content=plan.new_content, display_path=plan.display_path,
            )
            committed_changes.append(destination_change)
            cache.invalidate(target)
            # Rename: remove the original after writing the destination.
            try:
                plan.path.unlink()
            except FileNotFoundError:
                pass
            cache.invalidate(plan.move_to_path)
            record_file_hash(context, plan.path, None)
            committed_changes[-1] = plan
        else:
            committed_changes.append(plan)
        _, adds, dels = self._diff_stats(plan.old_content, plan.new_content)
        return adds, dels

    @staticmethod
    def _diff_stats(old_content: str, new_content: str) -> tuple[str, int, int]:
        patch, additions, deletions, _ = _generate_limited_unified_diff(
            old_content,
            new_content,
            "file",
            max_chars=0,
        )
        return patch, additions, deletions


class _ChangePlan:
    """A validated, ready-to-write change resolved against the filesystem."""

    __slots__ = (
        "kind",
        "raw_path",
        "path",
        "old_content",
        "new_content",
        "display_path",
        "move_to_path",
        "overwritten_content",
        "overwritten_move_content",
        "exact",
    )

    def __init__(
        self,
        *,
        kind: ChangeKind,
        raw_path: str,
        path: Path,
        old_content: str,
        new_content: str,
        display_path: str,
        move_to_path: Path | None = None,
        overwritten_content: str | None = None,
        overwritten_move_content: str | None = None,
        exact: bool = True,
    ) -> None:
        self.kind = kind
        self.raw_path = raw_path
        self.path = path
        self.old_content = old_content
        self.new_content = new_content
        self.display_path = display_path
        self.move_to_path = move_to_path
        self.overwritten_content = overwritten_content
        self.overwritten_move_content = overwritten_move_content
        self.exact = exact

    def summary(self, adds: int, dels: int) -> str:
        if self.kind == ChangeKind.ADD:
            return f"  A {self.display_path} (+{adds})"
        if self.kind == ChangeKind.DELETE:
            return f"  D {self.raw_path} (-{dels})"
        if self.move_to_path is not None:
            return f"  R {self.raw_path} -> {self.display_path} (+{adds} -{dels})"
        return f"  M {self.display_path} (+{adds} -{dels})"


def build_apply_patch_diff_payload(
    patch_text: str,
    context: ToolExecutionContext | None = None,
    *,
    expected_hashes: dict[str, str] | None = None,
) -> dict[str, Any] | None:
    plans = ApplyPatchTool().plan_changes(patch_text, context)
    if isinstance(plans, str):
        return None
    if expected_hashes is not None:
        expected_hashes.update(ApplyPatchTool._snapshot_expected_hashes(plans))

    return _plans_diff_payload(plans)


def _plans_diff_payload(plans: list[_ChangePlan]) -> dict[str, Any] | None:
    from backend.permissions.review import build_structured_diff_payload, generate_unified_diff

    files: list[dict[str, Any]] = []
    additions = 0
    deletions = 0
    for plan in plans:
        status = (
            "added" if plan.kind == ChangeKind.ADD
            else "deleted" if plan.kind == ChangeKind.DELETE
            else "renamed" if plan.move_to_path is not None
            else "modified"
        )
        patch = generate_unified_diff(
            plan.display_path,
            plan.old_content,
            plan.new_content,
            old_file_path=plan.raw_path if plan.move_to_path is not None else None,
        )
        if plan.move_to_path is not None and not patch.strip():
            patch = f"--- a/{plan.raw_path}\n+++ b/{plan.display_path}\n"
        payload = build_structured_diff_payload(
            plan.display_path,
            patch,
            status=status,
            old_path=plan.raw_path if plan.move_to_path is not None else None,
            size_bytes=len(plan.new_content.encode("utf-8")),
        )
        if payload.get("format") != "structured":
            continue
        entry = payload["files"][0]
        files.append(entry)
        additions += int(entry.get("additions") or 0)
        deletions += int(entry.get("deletions") or 0)
    if not files:
        return None
    return {
        "format": "structured",
        "stats": {
            "files_count": len(files),
            "additions": additions,
            "deletions": deletions,
        },
        "files": files,
    }


def _path_snapshot_hash(path: Path) -> str:
    if not path.exists():
        return "missing"
    try:
        # Compare the same normalized text representation returned by
        # read_file. Hashing raw bytes here makes every CRLF file look stale on
        # Windows even when it has not changed since the explicit read.
        return content_hash(path.read_text(encoding="utf-8"))
    except UnicodeDecodeError:
        import hashlib
        try:
            return "bytes:" + hashlib.sha256(path.read_bytes()).hexdigest()
        except OSError:
            return "unreadable"
    except OSError:
        return "unreadable"


def _path_snapshot_key(path: Path) -> str:
    """Stable lexical key for a path already resolved by the tool boundary.

    Do not call ``resolve`` again here: a missing reviewed destination may be
    replaced by a symlink before commit, which would otherwise change the map
    key and erase the evidence that the path was reviewed as missing.
    """
    # The path was already resolved at the tool boundary. Keep the lexical leaf
    # stable so a newly inserted symlink cannot change the reviewed map key.
    return os.path.normcase(os.path.normpath(str(path.absolute())))
