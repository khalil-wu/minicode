"""Patch verification and mutation against the same captured filesystem."""
from __future__ import annotations

from dataclasses import dataclass

from backend.environments.errors import ExecutorError
from backend.atomic_io import preserve_text_line_endings, normalize_text_newlines
from backend.tools.apply_patch_parser import ApplyPatchError, ChangeKind, apply_update_hunks, parse_patch
from backend.tools.file_tools_common import _emit_write_diff
from backend.permissions.review import build_structured_diff_payload, generate_unified_diff
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.executor_service import ExecutorWorkspaceService, record_executor_file_hash, text_hash


@dataclass(frozen=True)
class ExecutorChange:
    kind: ChangeKind
    path: ExecutorPath
    destination: ExecutorPath
    old: str | None
    new: str | None
    overwritten_move_content: str | None = None
    exact: bool = True


async def _load_executor_virtual_file(
    service: ExecutorWorkspaceService,
    path: ExecutorPath,
    virtual_files: dict[str, dict],
    expected: dict[str, str],
) -> dict:
    existing = virtual_files.get(path.uri)
    if existing is not None:
        return existing
    meta = await service.metadata(path)
    if meta is None:
        state = {"exists": False, "text": None, "is_binary": False}
        expected.setdefault(path.uri, "missing")
    else:
        raw = await service.read_bytes(path)
        try:
            text = normalize_text_newlines(raw.decode("utf-8"))
            state = {"exists": True, "text": text, "is_binary": False}
            expected.setdefault(path.uri, text_hash(text))
        except UnicodeDecodeError:
            import hashlib
            state = {"exists": True, "text": "", "is_binary": True}
            expected.setdefault(path.uri, "bytes:" + hashlib.sha256(raw).hexdigest())
    virtual_files[path.uri] = state
    return state


async def plan_executor_patch(service: ExecutorWorkspaceService, patch: str) -> tuple[list[ExecutorChange], dict[str, str]]:
    plans: list[ExecutorChange] = []
    expected: dict[str, str] = {}
    virtual_files: dict[str, dict] = {}
    for change in parse_patch(patch):
        if change.environment_id is not None and change.environment_id != service.scope.environment_id:
            raise ApplyPatchError(
                f"Patch targets environment '{change.environment_id}', "
                f"but active environment is '{service.scope.environment_id}'."
            )
        path = service.resolve(change.path)
        destination = service.resolve(change.move_to) if change.move_to else path
        src_state = await _load_executor_virtual_file(service, path, virtual_files, expected)
        overwritten_move_content: str | None = None
        exact = True
        if change.kind is ChangeKind.ADD:
            old = None if not src_state["exists"] else ("" if src_state["is_binary"] else src_state["text"])
            exact = not (src_state["exists"] and src_state["is_binary"])
            new = change.new_content or ""
            virtual_files[path.uri] = {"exists": True, "text": new, "is_binary": False}
        elif change.kind is ChangeKind.DELETE:
            if not src_state["exists"]:
                raise ApplyPatchError(f"Delete File '{change.path}': file does not exist.")
            old = "" if src_state["is_binary"] else src_state["text"]
            exact = not src_state["is_binary"]
            new = None
            virtual_files[path.uri] = {"exists": False, "text": None, "is_binary": False}
        else:
            if not src_state["exists"]:
                raise ApplyPatchError(f"Update File '{change.path}': file does not exist.")
            if src_state["is_binary"]:
                raise ApplyPatchError(f"Update File '{change.path}': cannot read binary or non-UTF-8 file.")
            old = src_state["text"]
            new = apply_update_hunks(old, change.hunks, change.path) if change.hunks else old
            if destination != path:
                dest_state = await _load_executor_virtual_file(service, destination, virtual_files, expected)
                if dest_state["exists"]:
                    overwritten_move_content = "" if dest_state["is_binary"] else dest_state["text"]
                virtual_files[path.uri] = {"exists": False, "text": None, "is_binary": False}
            virtual_files[destination.uri] = {"exists": True, "text": new, "is_binary": False}
        plans.append(
            ExecutorChange(
                change.kind,
                path,
                destination,
                old,
                new,
                overwritten_move_content=overwritten_move_content,
                exact=exact,
            )
        )
    return plans, expected


def executor_changes_diff(service: ExecutorWorkspaceService, plans: list[ExecutorChange]) -> dict | None:
    files, additions, deletions = [], 0, 0
    for plan in plans:
        source_display = service.display(plan.path)
        display = service.display(plan.destination)
        is_rename = plan.destination != plan.path
        status = "added" if plan.old is None else "deleted" if plan.new is None else "renamed" if is_rename else "modified"
        patch = generate_unified_diff(
            display,
            plan.old or "",
            plan.new or "",
            old_file_path=source_display if is_rename else None,
        )
        if is_rename and not patch.strip():
            patch = f"--- a/{source_display}\n+++ b/{display}\n"
        payload = build_structured_diff_payload(display, patch, status=status,
            old_path=source_display if is_rename else None,
            size_bytes=len((plan.new or "").encode("utf-8")))
        if payload["format"] == "structured":
            entry = payload["files"][0]
            entry.update(environment_id=service.scope.environment_id, path_uri=plan.destination.uri,
                         old_path_uri=plan.path.uri)
            files.append(entry)
            additions += entry["additions"]
            deletions += entry["deletions"]
    return {"format": "structured", "stats": {"files_count": len(files), "additions": additions, "deletions": deletions},
            "files": files} if files else None


async def emit_executor_change(service: ExecutorWorkspaceService, plan: ExecutorChange) -> None:
    await _emit_write_diff(service.context, file_path=plan.path.uri, old_content=plan.old, new_content=plan.new,
        display_path=service.display(plan.destination), old_display_path=service.display(plan.path),
        old_executor_uri=plan.path.uri, new_executor_uri=plan.destination.uri,
        overwritten_new_content=plan.overwritten_move_content)


async def execute_executor_patch(tool, args: dict, context):
    async with ExecutorWorkspaceService(context) as service:
        committed = []
        try:
            plans, current = await plan_executor_patch(service, args["patch"])
            reviewed = args.get("_expected_hashes", current)
            if reviewed != current:
                raise ApplyPatchError("File changed on executor after review. Re-read and retry.")
            async with service.mutate([path for plan in plans for path in (plan.path, plan.destination)]):
                # Re-verify through the original attachment inside the same
                # mutation queue. Approval never authorizes a later snapshot.
                plans, current = await plan_executor_patch(service, args["patch"])
                if reviewed != current:
                    raise ApplyPatchError("File changed on executor after review. Re-read and retry.")
                for plan in plans:
                    if plan.new is None:
                        await service.remove(plan.path)
                        record_executor_file_hash(context, plan.path.uri, None)
                    else:
                        original = await service.read_bytes(plan.path) if plan.old is not None else None
                        written = preserve_text_line_endings(plan.new, original) if original is not None else plan.new
                        await service.write_bytes(plan.destination, written.encode("utf-8"))
                        record_executor_file_hash(context, plan.destination.uri, text_hash(plan.new))
                        if plan.destination != plan.path:
                            # A completed destination remains evidence even if
                            # removing the original fails. Never roll it back.
                            committed.append(ExecutorChange(ChangeKind.ADD, plan.destination, plan.destination, None, plan.new))
                            await service.remove(plan.path)
                            record_executor_file_hash(context, plan.path.uri, None)
                            committed.pop()
                    committed.append(plan)
        except (OSError, ValueError, ExecutorError) as error:
            # This owner records every completed mutation before reporting an
            # error; cancellation is deliberately not caught as an Exception.
            result = tool._error_result(tool._partial_apply_message(str(error), [service.display(plan.destination) for plan in committed]))
            if committed:
                result.status = "partial"
                result.user_summary = "补丁仅部分完成，已写入的改动已列出。"
            for plan in committed:
                await emit_executor_change(service, plan)
            result.runtime_metadata["committed_diff"] = executor_changes_diff(service, committed)
            return result
        for plan in committed:
            await emit_executor_change(service, plan)
        payload = executor_changes_diff(service, committed)
        additions = payload["stats"]["additions"] if payload else 0
        deletions = payload["stats"]["deletions"] if payload else 0
        result = tool._success_result(f"Applied patch to {len(committed)} file(s): +{additions} -{deletions}.\n" +
            "\n".join(f"  {plan.kind.value[0].upper()} {service.display(plan.destination)}" for plan in committed))
        result.runtime_metadata["committed_diff"] = payload
        return result
