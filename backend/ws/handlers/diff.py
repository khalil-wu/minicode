from __future__ import annotations

from typing import Any, TYPE_CHECKING
from contextlib import asynccontextmanager

from backend.ws.command_results import emit_command_error
from backend.ws.command_scope import CommandScope, resolve_command_scope

if TYPE_CHECKING:
    from backend.ws.handler import WebSocketSession


async def _send_scoped_event(
    session: "WebSocketSession",
    scope: CommandScope,
    event: Any,
    identity: dict[str, Any] | None = None,
) -> None:
    event.data.update(identity or {})
    scope.apply(event.data)
    await session.send_event(event)


async def _emit_git_error(
    session: "WebSocketSession",
    command: str,
    error: BaseException,
    *,
    scope: CommandScope | None = None,
    identity: dict[str, Any] | None = None,
    extra: dict[str, Any] | None = None,
) -> None:
    details: dict[str, Any] = {"error_type": "git_command", **(extra or {}), **(identity or {})}
    if scope is not None:
        scope.apply(details)
    for source, target in (
        ("exit_code", "exit_code"),
        ("stderr", "stderr"),
        ("cleanup_pending", "cleanup_pending"),
        ("cleanup_reason", "cleanup_reason"),
    ):
        value = getattr(error, source, None)
        if value not in (None, ""):
            details[target] = value
    await emit_command_error(session, command, error, data=details)


async def _send_git_action_result(
    session: "WebSocketSession", scope: CommandScope, event: Any, identity: dict[str, Any],
) -> None:
    await _send_scoped_event(session, scope, event, identity)
    await session.emit_command_result(
        event.type, "", level="success", data=scope.apply({"ok": True, **identity}),
    )


def _resolve_git_scope(session, data, *, require_conversation=False):
    explicit_conv = str(
        data.get("owner_conversation_id")
        or data.get("ownerConversationId")
        or data.get("conversation_id")
        or ""
    ).strip()
    has_explicit_workspace = any(
        str(data.get(key) or "").strip()
        for key in ("execution_cwd", "workspace_root", "workspace")
    )
    standalone = (
        not require_conversation
        and not explicit_conv
        and has_explicit_workspace
        and str(data.get("snapshot_generation") or "").strip() == "standalone"
    )
    return resolve_command_scope(
        session,
        data,
        require_conversation=require_conversation,
        require_workspace=True,
        allow_executor_uri=True,
        allow_standalone_workspace=standalone,
    )


@asynccontextmanager
async def _git_execution(session, scope, data, identity):
    from backend.services.workspace_api_service import capture_workspace_execution
    from backend.workspace.executor_editor import ExecutorEditorService
    from backend.workspace.executor_paths import ExecutorPath

    environment_id = data.get("environment_id")
    if environment_id is not None:
        identity["environment_id"] = environment_id
    # Standalone workspace Git operations intentionally carry no conversation
    # owner; never call capture_workspace_execution("") which 404s when
    # session.environment_manager is initialized in production.
    if not scope.conversation_id and environment_id is None and not scope.workspace_root.startswith("file:"):
        from pathlib import Path
        from backend.workspace.trust import is_workspace_trusted

        local_root = Path(scope.workspace_root).expanduser().resolve()
        if not local_root.is_dir():
            raise ValueError("Workspace folder does not exist.")
        if not is_workspace_trusted(local_root):
            raise PermissionError("Workspace folder is not trusted")
        yield None
        return
    async with capture_workspace_execution(session, scope.conversation_id, environment_id=environment_id) as context:
        if context is None:
            if scope.workspace_root.startswith("file:"):
                raise ValueError("No usable execution environment is attached to this workspace URI")
            from pathlib import Path
            from backend.workspace.trust import is_workspace_trusted

            local_root = Path(scope.workspace_root).expanduser().resolve()
            if not is_workspace_trusted(local_root):
                raise PermissionError("Workspace folder is not trusted")
            yield None
            return
        async with ExecutorEditorService(context, application_config=session.config) as service:
            identity.update(service.identity())
            identity["cwd_uri"] = service.cwd.uri
            for root in (scope.workspace_root if scope.workspace_root.startswith("file:") else "", data.get("cwd_uri")):
                if root and ExecutorPath.parse(root) != service.cwd:
                    raise ValueError("Command workspace does not match its captured execution owner")
            if not context.turn_environment.is_remote:
                from backend.workspace.trust import is_workspace_trusted

                if not is_workspace_trusted(service.cwd.to_local_path()):
                    raise PermissionError("Workspace folder is not trusted")
            yield service


async def handle_diff_git_working_tree(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.diff.git_integration import (StructuredDiff, get_working_tree_diff, get_uncommitted_diff, get_untracked_files,
        get_untracked_file_diffs, get_comparison_diff, is_git_worktree)
    from backend.diff.comparison import ComparisonUnavailable, branch_comparison, commit_comparison
    from backend.diff.review import commit_snapshot, create_pending_snapshot, prepare_snapshot, repository_state
    from backend.services.diff_service import working_tree_diff_event

    try:
        scope = _resolve_git_scope(session, data)
        source = data.get("source", "unstaged")
        if source not in {"unstaged", "uncommitted", "branch", "commit"}:
            raise ValueError("Unknown working-tree review source")
        if source == "commit" and not data.get("commit_sha"):
            raise ValueError("Commit review requires commit_sha")
    except ValueError as exc:
        await emit_command_error(session, "diff.git_working_tree", exc)
        return True
    identity: dict[str, Any] = {}
    hide_whitespace = data.get("hide_whitespace", False)
    snapshot = create_pending_snapshot(source, hide_whitespace)
    status, reason = "success", None
    try:
        async with _git_execution(session, scope, data, identity) as service:
            is_git_repo = await is_git_worktree(scope.workspace_root, service=service)
            state = await repository_state(scope.workspace_root, service) if is_git_repo else None
            result = StructuredDiff()
            if is_git_repo:
                try:
                    if source == "branch":
                        snapshot.comparison = await branch_comparison(scope.workspace_root, service,
                            base_branch=data.get("base_branch"), merge_base_sha=data.get("merge_base_sha"))
                        result = await get_comparison_diff(scope.workspace_root, [snapshot.comparison["merge_base_sha"]],
                            service=service, hide_whitespace=hide_whitespace, worktree=True)
                    elif source == "commit":
                        snapshot.comparison = await commit_comparison(scope.workspace_root, service, data["commit_sha"])
                        result = await get_comparison_diff(scope.workspace_root,
                            [snapshot.comparison["parent_sha"], snapshot.comparison["commit_sha"]],
                            service=service, hide_whitespace=hide_whitespace)
                    else:
                        read_diff = get_uncommitted_diff if source == "uncommitted" else get_working_tree_diff
                        result = await read_diff(scope.workspace_root, service=service, hide_whitespace=hide_whitespace)
                except ComparisonUnavailable as unavailable:
                    status, reason = "expected", unavailable.reason
            untracked = await get_untracked_files(scope.workspace_root, service=service) if is_git_repo and source != "commit" and status == "success" else []
            untracked_files = await get_untracked_file_diffs(scope.workspace_root, untracked, service=service) if untracked else []
            if source in {"uncommitted", "branch"}:
                # Source i3/t3 combines metadata by path with the real
                # untracked version last; it never shows a second deletion
                # row for the same recreated, now-untracked path.
                untracked_paths = set(untracked)
                result.files = [file for file in result.files if file.path not in untracked_paths or file.status == "U"]
                result.total_additions = sum(file.additions for file in result.files)
                result.total_deletions = sum(file.deletions for file in result.files)
            await prepare_snapshot(snapshot, scope.workspace_root, service, result, untracked_files, repo_state=state)
            commit_snapshot(session, scope.conversation_id, snapshot)
    except Exception as exc:
        await _emit_git_error(session, "diff.git_working_tree", exc, scope=scope, identity=identity)
        return True
    await _send_scoped_event(session, scope, working_tree_diff_event(result, untracked=untracked, is_git_repo=is_git_repo,
        untracked_files=untracked_files, hide_whitespace=hide_whitespace, snapshot_generation=snapshot.generation,
        source=source, status=status, reason=reason, comparison=snapshot.comparison), identity)
    return True


async def handle_diff_git_staged(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.diff.git_integration import StructuredDiff, get_staged_diff, is_git_worktree
    from backend.services.diff_service import staged_diff_event
    from backend.diff.review import commit_snapshot, create_pending_snapshot, prepare_snapshot, repository_state

    try:
        scope = _resolve_git_scope(session, data)
    except ValueError as exc:
        await emit_command_error(session, "diff.git_staged", exc)
        return True
    identity: dict[str, Any] = {}
    hide_whitespace = data.get("hide_whitespace", False)
    snapshot = create_pending_snapshot("staged", hide_whitespace)
    try:
        async with _git_execution(session, scope, data, identity) as service:
            is_git_repo = await is_git_worktree(scope.workspace_root, service=service)
            state = await repository_state(scope.workspace_root, service) if is_git_repo else None
            result = await get_staged_diff(scope.workspace_root, service=service,
                hide_whitespace=hide_whitespace) if is_git_repo else StructuredDiff()
            await prepare_snapshot(snapshot, scope.workspace_root, service, result, [], repo_state=state)
            commit_snapshot(session, scope.conversation_id, snapshot)
    except Exception as exc:
        await _emit_git_error(session, "diff.git_staged", exc, scope=scope, identity=identity)
        return True
    await _send_scoped_event(session, scope, staged_diff_event(result, is_git_repo=is_git_repo,
        hide_whitespace=hide_whitespace, snapshot_generation=snapshot.generation), identity)
    return True


async def handle_diff_git_stage_file(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_stage_file", action="stage")


async def handle_diff_git_unstage_file(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_unstage_file", action="unstage")


async def handle_diff_git_stage_all(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_stage_all", action="stage", all_files=True)


async def handle_diff_git_unstage_all(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_unstage_all", action="unstage", all_files=True)


async def handle_diff_git_stage_hunk(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_stage_hunk", action="stage", hunk_mode=True)


async def handle_diff_git_unstage_hunk(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_unstage_hunk", action="unstage", hunk_mode=True)


async def handle_diff_git_revert_file(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_revert_file", action="revert")


async def handle_diff_git_revert_hunk(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_revert_hunk", action="revert", hunk_mode=True)


async def handle_diff_git_revert_all(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_git_review_action(session, data, command="diff.git_revert_all", action="revert", all_files=True)


async def _handle_git_review_action(session, data, *, command, action, all_files=False, hunk_mode=False):
    from backend.diff.git_integration import (
        StructuredDiff,
        get_staged_diff,
        get_untracked_file_diffs,
        get_untracked_files,
        get_working_tree_diff,
        is_git_worktree,
    )
    from backend.diff.review import (
        StaleGitSnapshot,
        apply_action,
        commit_snapshot,
        create_pending_snapshot,
        current_snapshot,
        prepare_snapshot,
        repository_state,
    )
    from backend.services.diff_service import git_all_action_event, git_file_action_event

    scope = None
    identity: dict[str, Any] = {}
    source, generation = data.get("source"), data.get("snapshot_generation")
    hunk_index: int | None = None
    hunk_header: str | None = None
    try:
        scope = _resolve_git_scope(session, data, require_conversation=False)
        path = None if all_files else session.validate_git_relative_path(str(data.get("path", "")))
        if hunk_mode:
            raw_hunk_index = data.get("hunk_index")
            if isinstance(raw_hunk_index, bool) or not isinstance(raw_hunk_index, int) or raw_hunk_index < 0:
                raise ValueError("Git hunk action requires a valid non-negative hunk_index")
            hunk_index = raw_hunk_index
            raw_hunk_header = data.get("hunk_header")
            if raw_hunk_header is not None:
                if not isinstance(raw_hunk_header, str) or not raw_hunk_header:
                    raise ValueError("Git hunk action requires a non-empty hunk_header string when provided")
                hunk_header = raw_hunk_header
        if action == "revert" and data.get("confirmed") is not True:
            raise ValueError("Reverting discards the displayed changes. Re-send with confirmed=true to proceed.")
        if source not in {"staged", "unstaged"}:
            raise ValueError("Git actions require an explicit staged or unstaged review source")
        is_standalone_workspace = not scope.conversation_id and generation in (None, "", "standalone")
        if not is_standalone_workspace and (not isinstance(generation, str) or not generation):
            raise ValueError("Git actions require the displayed snapshot_generation")
        snapshot_owner = scope.conversation_id or f"workspace:{scope.workspace_root}"
        snapshot = None if is_standalone_workspace else current_snapshot(session, snapshot_owner, source, generation)
        if not is_standalone_workspace and snapshot is None and not scope.conversation_id:
            snapshot = current_snapshot(session, "", source, generation)
        async with _git_execution(session, scope, data, identity) as service:
            if is_standalone_workspace:
                is_git_repo = await is_git_worktree(scope.workspace_root, service=service)
                if not is_git_repo:
                    raise ValueError("Workspace is not a Git repository")
                state = await repository_state(scope.workspace_root, service)
                hide_whitespace = bool(data.get("hide_whitespace", False))
                snapshot = create_pending_snapshot(source, hide_whitespace)
                if source == "staged":
                    diff_result = await get_staged_diff(scope.workspace_root, service=service, hide_whitespace=hide_whitespace)
                    untracked_files = []
                else:
                    diff_result = await get_working_tree_diff(scope.workspace_root, service=service, hide_whitespace=hide_whitespace)
                    untracked = await get_untracked_files(scope.workspace_root, service=service)
                    untracked_files = await get_untracked_file_diffs(scope.workspace_root, untracked, service=service) if untracked else []
                await prepare_snapshot(snapshot, scope.workspace_root, service, diff_result, untracked_files, repo_state=state)
                commit_snapshot(session, snapshot_owner, snapshot)
                generation = snapshot.generation
            elif snapshot is None:
                raise StaleGitSnapshot()
            result = await apply_action(
                session,
                snapshot_owner if is_standalone_workspace else scope.conversation_id,
                snapshot,
                scope.workspace_root,
                service,
                action=action,
                paths=None if all_files else [path],
                hunk_index=hunk_index,
                hunk_header=hunk_header,
            )
    except Exception as error:
        if scope is not None:
            identity["conversation_id"] = scope.conversation_id
        applied_targets = getattr(error, "applied_targets", [])
        status = "partial-success" if applied_targets else "stale-snapshot" if isinstance(error, StaleGitSnapshot) else "error"
        await _emit_git_error(session, command, error, scope=scope, identity=identity,
            extra={"status": status, "ok": False, "source": source, "snapshot_generation": generation,
                "applied_targets": applied_targets})
        return True
    identity["conversation_id"] = scope.conversation_id
    details = {**result, "source": source, "snapshot_generation": generation}
    if hunk_index is not None:
        details["hunk_index"] = hunk_index
    if result["status"] in {"success", "partial-success"}:
        event = git_all_action_event(command, ok=result["ok"]) if all_files else git_file_action_event(command, path=path, ok=result["ok"])
        event.data.update(details)
        await _send_scoped_event(session, scope, event, identity)
    await session.emit_command_result(command, result.get("message", ""), level="success" if result["ok"] else "error",
        data=scope.apply({**identity, **details}))
    return True


async def _handle_turn_patch_command(
    session: "WebSocketSession",
    data: dict[str, Any],
    *,
    command: str,
    reverse: bool,
) -> bool:
    from backend.diff.git_integration import apply_turn_patch_with_diagnostics

    scope = None
    identity: dict[str, Any] = {}
    try:
        scope = _resolve_git_scope(session, data, require_conversation=True)
        patch = data.get("patch")
        if not isinstance(patch, str) or not patch.strip():
            raise ValueError(
                "The displayed patch is required to undo this edit"
                if reverse
                else "The displayed patch is required to reapply this edit"
            )
        if data.get("confirmed") is not True:
            raise ValueError(
                "Confirm undoing the displayed edit before applying its reverse patch"
                if reverse
                else "Confirm reapplying the displayed edit before applying its patch"
            )
        async with _git_execution(session, scope, data, identity) as service:
            outcome = await apply_turn_patch_with_diagnostics(
                scope.workspace_root,
                patch,
                reverse=reverse,
                allow_partial=bool(data.get("allow_partial", False)),
                service=service,
            )
    except Exception as exc:
        await _emit_git_error(session, command, exc, scope=scope, identity=identity)
        return True
    if not outcome.get("ok"):
        err_msg = outcome.get("message") or ("Failed to revert displayed patch." if reverse else "Failed to reapply displayed patch.")
        extra = {
            "status": outcome.get("status", "conflict"),
            "ok": False,
            "applied": outcome.get("applied", []),
            "applicable": outcome.get("applicable", []),
            "partial_available": bool(outcome.get("partial_available", False)),
            "skipped": outcome.get("skipped", []),
            "conflicts": outcome.get("conflicts", []),
        }
        if outcome.get("exit_code") is not None:
            extra["exit_code"] = outcome["exit_code"]
        if outcome.get("stderr"):
            extra["stderr"] = outcome["stderr"]
        await emit_command_error(session, command, RuntimeError(err_msg), data=scope.apply({**identity, **extra}))
        return True
    await session.emit_command_result(
        command,
        "Displayed changes reverted." if reverse else "Displayed changes reapplied.",
        level="success",
        data=scope.apply({
            **identity,
            "status": "success",
            "ok": True,
            "applied": outcome.get("applied", []),
            "skipped": outcome.get("skipped", []),
            "conflicts": [],
        }),
    )
    return True


async def handle_diff_git_revert_patch(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_turn_patch_command(session, data, command="diff.git_revert_patch", reverse=True)


async def handle_diff_git_reapply_patch(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    return await _handle_turn_patch_command(session, data, command="diff.git_reapply_patch", reverse=False)


async def handle_diff_git_file_contents(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.diff.review import MAX_CONTENT_BYTES, StaleGitSnapshot, current_snapshot, file_contents

    scope = None
    identity: dict[str, Any] = {}
    try:
        scope = _resolve_git_scope(session, data, require_conversation=True)
        source, generation = data.get("source"), data.get("snapshot_generation")
        if source not in {"unstaged", "staged", "uncommitted", "branch", "commit"} or not isinstance(generation, str):
            raise ValueError("Git contents require source and snapshot_generation")
        requests = data.get("requests")
        if not isinstance(requests, list) or len(requests) > 4 or any(not isinstance(item, dict) for item in requests):
            raise ValueError("Git contents requests must be a list of at most four request objects")
        snapshot = current_snapshot(session, scope.conversation_id, source, generation)
        async with _git_execution(session, scope, data, identity) as service:
            try:
                if snapshot is None:
                    raise StaleGitSnapshot()
                results = await file_contents(session, scope.conversation_id, snapshot, scope.workspace_root, service, requests,
                    max_object_bytes=data.get("max_object_bytes", MAX_CONTENT_BYTES))
                status = "success"
            except StaleGitSnapshot:
                status = "stale-snapshot"
                results = [
                    {
                        "type": "error",
                        "path": item.get("path", "") if isinstance(item, dict) else "",
                        "side": item.get("side", "") if isinstance(item, dict) else "",
                        "error": {"type": "stale-snapshot"},
                    }
                    for item in requests
                ]
        await session.emit_command_result("diff.git_file_contents", "", level="success",
            data=scope.apply({**identity, "status": status, "source": source,
                "snapshot_generation": generation, "results": results}))
    except Exception as exc:
        await _emit_git_error(session, "diff.git_file_contents", exc, scope=scope, identity=identity)
    return True


async def handle_diff_git_review_options(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.diff.comparison import review_options
    from backend.diff.git_integration import is_git_worktree

    scope = None
    identity: dict[str, Any] = {}
    try:
        scope = _resolve_git_scope(session, data, require_conversation=True)
        async with _git_execution(session, scope, data, identity) as service:
            is_git_repo = await is_git_worktree(scope.workspace_root, service=service)
            options = await review_options(scope.workspace_root, service, base_branch=data.get("base_branch")) if is_git_repo else {
                "current_branch": None, "default_base_branch": None, "branches": [], "merge_base_sha": None,
                "commits": [], "comparison_status": "expected", "reason": "repository_unavailable"}
        await session.emit_command_result("diff.git_review_options", "", level="success",
            data=scope.apply({**identity, "status": "success", "is_git_repo": is_git_repo, **options}))
    except Exception as error:
        await _emit_git_error(session, "diff.git_review_options", error, scope=scope, identity=identity)
    return True


async def handle_diff_git_review_patch(session: "WebSocketSession", data: dict[str, Any]) -> bool:
    from backend.diff.review_patch import review_patch

    scope = None
    identity: dict[str, Any] = {}
    try:
        scope = _resolve_git_scope(session, data, require_conversation=True)
        source = data["source"]
        if source not in {"branch", "commit", "unstaged", "staged", "uncommitted"}:
            raise ValueError("Unknown Git review source")
        if source == "commit" and not data.get("commit_sha"):
            raise ValueError("Commit review requires commit_sha")
        async with _git_execution(session, scope, data, identity) as service:
            patch = await review_patch(scope.workspace_root, source, service=service,
                base_branch=data.get("base_branch"), commit_sha=data.get("commit_sha"))
        await session.emit_command_result("diff.git_review_patch", "", level="success",
            data=scope.apply({**identity, "unified_diff": patch}))
    except Exception as error:
        await _emit_git_error(session, "diff.git_review_patch", error, scope=scope, identity=identity)
    return True


HANDLERS: dict[str, Any] = {
    "diff.git_working_tree": handle_diff_git_working_tree,
    "diff.git_staged": handle_diff_git_staged,
    "diff.git_stage_file": handle_diff_git_stage_file,
    "diff.git_unstage_file": handle_diff_git_unstage_file,
    "diff.git_stage_hunk": handle_diff_git_stage_hunk,
    "diff.git_unstage_hunk": handle_diff_git_unstage_hunk,
    "diff.git_stage_all": handle_diff_git_stage_all,
    "diff.git_unstage_all": handle_diff_git_unstage_all,
    "diff.git_revert_file": handle_diff_git_revert_file,
    "diff.git_revert_hunk": handle_diff_git_revert_hunk,
    "diff.git_revert_all": handle_diff_git_revert_all,
    "diff.git_revert_patch": handle_diff_git_revert_patch,
    "diff.git_reapply_patch": handle_diff_git_reapply_patch,
    "diff.git_file_contents": handle_diff_git_file_contents,
    "diff.git_review_options": handle_diff_git_review_options,
    "diff.git_review_patch": handle_diff_git_review_patch,
}
