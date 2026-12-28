from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
import os
import shutil
import stat
from typing import Any

from backend.agent.message import AgentEvent
from backend.conversations.models import (
    DEFAULT_CONVERSATION_PERMISSION_MODE,
    ConversationType,
    normalize_conversation_type,
    normalize_conversation_agent_mode,
)
from backend.conversations.public_projection import project_public_conversation, project_public_transcript
from backend.services.runtime_control_service import CommandOutcome
from backend.services.git_settings_service import generated_branch_name, validate_git_branch_name
from backend.ws.utils import normalize_permission_mode


@dataclass(frozen=True)
class ConversationCreateRequest:
    conversation_id: str | None
    title: str
    conversation_type: ConversationType
    memory_mode: str | None
    permission_mode: str
    agent_mode: str
    workspace_root: str
    git_isolated: bool
    activate: bool
    source_conversation_id: str = ""
    execution_cwd: str = ""
    projectless_base: str = ""
    initial_prompt: str = ""
    sidebar_section_id: str | None = None
    base_branch: str | None = None
    include_uncommitted: bool = False
    environment_name: str | None = None
    ephemeral: bool = False
    use_memories: bool | None = None
    workspace_required_error: AgentEvent | None = None
    error_event: AgentEvent | None = None


@dataclass(frozen=True)
class ConversationTruncateRequest:
    conversation_id: str
    message_id: str
    error: CommandOutcome | None = None



@dataclass(frozen=True)
class ConversationRenameRequest:
    conversation_id: str
    title: str


@dataclass(frozen=True)
class ConversationArchiveRequest:
    conversation_id: str
    archive_navigation: str | None


@dataclass(frozen=True)
class ConversationDeleteRequest:
    conversation_id: str
    cleanup_worktree: bool
    force_cleanup: bool
    client_resource_cleanup: bool = False
    storage_review: dict[str, Any] | None = None
    require_archived: bool = False


@dataclass(frozen=True)
class ConversationClearRequest:
    conversation_id: str
    preserve_plan: bool = False
    plan_content: str = ""


@dataclass(frozen=True)
class ConversationMemoryModeRequest:
    conversation_id: str
    memory_mode: str


@dataclass(frozen=True)
class IsolatedWorktreeCreationResult:
    created: bool
    conversation_id: str
    workspace_root: str = ""
    git_branch: str = ""
    worktree_path: str = ""
    setup_failed: bool = False
    error_event: AgentEvent | None = None
    notice_event: AgentEvent | None = None


_WORKTREE_INCLUDE_PROTECTED_NAMES: frozenset[str] = frozenset({
    ".git",
    ".minicode",
    ".codex",
    ".agents",
    ".aws",
    ".ssh",
    ".mcp.json",
    ".gitconfig",
    ".gitmodules",
})


def _worktree_include_is_link(path: Path) -> bool:
    metadata = path.lstat()
    return (
        stat.S_ISLNK(metadata.st_mode)
        or os.name == "nt" and metadata.st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT
    )


def _worktree_include_is_protected(relative: Path) -> bool:
    return any(part.lower() in _WORKTREE_INCLUDE_PROTECTED_NAMES for part in relative.parts)


def _worktree_include_has_link_component(root: Path, relative: Path) -> bool:
    """Return True if any existing component along ``root / relative`` is a symlink or junction."""
    current = root
    for part in relative.parts:
        current = current / part
        try:
            if _worktree_include_is_link(current):
                return True
        except FileNotFoundError:
            continue
        except OSError:
            return True
    return False


def _git_run_include_query(source_root: Path, *args: str, stdin_bytes: bytes | None = None) -> tuple[int, bytes]:
    import subprocess
    from backend.runtime_env import sanitized_git_env, worktree_safe_git_prefix

    env = sanitized_git_env(source_root)
    env["LC_ALL"] = "C"
    env["LC_MESSAGES"] = "C"
    env["LANGUAGE"] = "C"
    result = subprocess.run(
        [*worktree_safe_git_prefix(), *args],
        cwd=source_root,
        env=env,
        input=stdin_bytes,
        stdin=subprocess.DEVNULL if stdin_bytes is None else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=15,
        check=False,
    )
    return result.returncode, result.stdout or b""


def _is_git_worktree_source(source_root: Path) -> bool:
    try:
        rc, out = _git_run_include_query(source_root, "rev-parse", "--is-inside-work-tree")
        return rc == 0 and out.strip() == b"true"
    except (OSError, Exception):
        return False


def _copy_single_include_entry(
    source_root: Path,
    worktree_root: Path,
    relative: Path,
    label: str,
    copied: list[str],
    skipped: list[str],
) -> None:
    if relative.is_absolute() or ".." in relative.parts or not relative.parts:
        skipped.append(label)
        return
    if _worktree_include_is_protected(relative):
        skipped.append(label)
        return
    if _worktree_include_has_link_component(source_root, relative) or _worktree_include_has_link_component(
        worktree_root, relative
    ):
        skipped.append(label)
        return
    source = source_root / relative
    destination = worktree_root / relative
    if destination.exists() or destination.is_symlink():
        skipped.append(label)
        return
    try:
        if _worktree_include_is_link(source):
            skipped.append(label)
            return
        resolved_source_root = source_root.resolve()
        resolved_worktree_root = worktree_root.resolve()
        resolved_source = source.resolve()
        resolved_destination_parent = destination.parent.resolve(strict=False)
        try:
            resolved_source.relative_to(resolved_source_root)
            resolved_destination_parent.relative_to(resolved_worktree_root)
        except ValueError:
            skipped.append(label)
            return
        if source.is_dir():
            linked_or_protected = False

            def omit_unsafe(directory: str, names: list[str]) -> list[str]:
                nonlocal linked_or_protected
                omitted = [
                    name
                    for name in names
                    if name.lower() in _WORKTREE_INCLUDE_PROTECTED_NAMES
                    or _worktree_include_is_link(Path(directory) / name)
                ]
                linked_or_protected = linked_or_protected or bool(omitted)
                return omitted

            # copytree invokes this before descending: a Windows junction or
            # nested protected directory must never be followed. Preserve the
            # whole-entry refusal when unsafe nested entries are encountered.
            shutil.copytree(source, destination, symlinks=True, ignore=omit_unsafe)
            if linked_or_protected:
                shutil.rmtree(destination)
                skipped.append(label)
                return
        elif source.is_file():
            destination.parent.mkdir(parents=True, exist_ok=True)
            if _worktree_include_has_link_component(worktree_root, relative):
                skipped.append(label)
                return
            shutil.copy2(source, destination, follow_symlinks=False)
        else:
            skipped.append(label)
            return
        copied.append(label)
    except OSError:
        skipped.append(label)


def copy_worktree_includes(source_root: Path, worktree_root: Path) -> tuple[list[str], list[str]]:
    """Copy explicitly allowlisted ignored runtime files into a new worktree.

    Follows Codex's ``.worktreeinclude`` semantics inside Git repositories:
    matches ``.gitignore``-style patterns strictly restricted to Git-ignored
    untracked files (via ``git ls-files --others --ignored --exclude-from``
    piped into ``git check-ignore``), plus untracked ``AGENTS.override.md``
    files. Protected metadata directories, ancestor/target symbolic links,
    traversal segments, and existing targets are always refused.
    """

    include_file = source_root / ".worktreeinclude"
    has_include_file = include_file.is_file() and not include_file.is_symlink()
    copied: list[str] = []
    skipped: list[str] = []

    if _is_git_worktree_source(source_root):
        candidates: list[str] = []
        seen: set[str] = set()
        if has_include_file:
            try:
                rc_ls, ls_out = _git_run_include_query(
                    source_root,
                    "ls-files",
                    "--others",
                    "--ignored",
                    "--exclude-from=.worktreeinclude",
                    "-z",
                )
            except (OSError, Exception):
                return [], [".worktreeinclude (unreadable)"]
            if rc_ls == 0 and ls_out:
                rc_ig, ig_out = _git_run_include_query(
                    source_root,
                    "check-ignore",
                    "--stdin",
                    "-z",
                    stdin_bytes=ls_out,
                )
                if rc_ig in {0, 1} and ig_out:
                    for raw_entry in ig_out.split(b"\x00"):
                        if not raw_entry:
                            continue
                        rel_str = raw_entry.decode("utf-8", errors="surrogateescape").replace("\\", "/")
                        if rel_str and rel_str not in seen:
                            seen.add(rel_str)
                            candidates.append(rel_str)
            elif rc_ls != 0:
                skipped.append(".worktreeinclude (unreadable)")

        # Codex parity: also sync untracked AGENTS.override.md files into the new worktree.
        try:
            rc_ov, ov_out = _git_run_include_query(
                source_root,
                "ls-files",
                "--others",
                "-z",
                "--",
                "AGENTS.override.md",
                "**/AGENTS.override.md",
            )
            if rc_ov == 0 and ov_out:
                for raw_entry in ov_out.split(b"\x00"):
                    if not raw_entry:
                        continue
                    rel_str = raw_entry.decode("utf-8", errors="surrogateescape").replace("\\", "/")
                    if rel_str and rel_str not in seen:
                        seen.add(rel_str)
                        candidates.append(rel_str)
        except (OSError, Exception):
            pass

        for rel_str in candidates:
            _copy_single_include_entry(source_root, worktree_root, Path(rel_str), rel_str, copied, skipped)
        return copied, skipped

    if not has_include_file:
        override = source_root / "AGENTS.override.md"
        if override.is_file() and not override.is_symlink():
            _copy_single_include_entry(
                source_root, worktree_root, Path("AGENTS.override.md"), "AGENTS.override.md", copied, skipped
            )
        return copied, skipped

    try:
        entries = include_file.read_text(encoding="utf-8").splitlines()
    except OSError:
        return [], [".worktreeinclude (unreadable)"]

    has_glob = lambda text: any(ch in text for ch in ("*", "?", "["))
    for line in entries:
        value = line.strip().replace("\\", "/")
        if not value or value.startswith("#") or value.startswith("!"):
            continue
        relative = Path(value)
        if relative.is_absolute() or ".." in relative.parts:
            skipped.append(value)
            continue
        if has_glob(value):
            matches = sorted(source_root.glob(value))
            if not matches:
                skipped.append(value)
                continue
            for match in matches:
                try:
                    rel_match = match.relative_to(source_root)
                except ValueError:
                    continue
                _copy_single_include_entry(
                    source_root, worktree_root, rel_match, rel_match.as_posix(), copied, skipped
                )
        else:
            _copy_single_include_entry(source_root, worktree_root, relative, value, copied, skipped)

    override = source_root / "AGENTS.override.md"
    if override.is_file() and not override.is_symlink() and "AGENTS.override.md" not in copied:
        _copy_single_include_entry(
            source_root, worktree_root, Path("AGENTS.override.md"), "AGENTS.override.md", copied, skipped
        )
    return copied, skipped


def parse_conversation_rename_request(data: dict[str, Any]) -> ConversationRenameRequest:
    return ConversationRenameRequest(
        conversation_id=str(data.get("conversation_id", "")),
        title=str(data.get("title", "")),
    )


def parse_conversation_archive_request(data: dict[str, Any]) -> ConversationArchiveRequest:
    navigation = data.get("archive_navigation")
    if navigation not in {None, "home"}:
        raise ValueError("archive_navigation must be home when supplied")
    return ConversationArchiveRequest(str(data.get("conversation_id") or "").strip(), navigation)


def build_blank_conversation_switched_payload(runtime_snapshot: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "conversation.switched", "conversation_id": None, "conversation": None,
        "is_hydrating": False, "session": runtime_snapshot,
        "snapshot_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }


def parse_request_flag(data: dict[str, Any], name: str) -> bool:
    value = data.get(name, False)
    if not isinstance(value, bool):
        raise ValueError(f"{name} must be a boolean")
    return value


def parse_conversation_delete_request(data: dict[str, Any]) -> ConversationDeleteRequest:
    storage_review = data.get("storage_review")
    if storage_review is not None and not isinstance(storage_review, dict):
        raise ValueError("storage_review must be an object")
    return ConversationDeleteRequest(
        conversation_id=str(data.get("conversation_id") or "").strip(),
        cleanup_worktree=parse_request_flag(data, "cleanup_worktree"),
        force_cleanup=parse_request_flag(data, "force"),
        client_resource_cleanup=parse_request_flag(data, "client_resource_cleanup"),
        storage_review=deepcopy(storage_review),
        require_archived=parse_request_flag(data, "require_archived"),
    )


def parse_conversation_clear_request(data: dict[str, Any], *, active_conversation_id: str = "") -> ConversationClearRequest:
    return ConversationClearRequest(
        conversation_id=str(data.get("conversation_id") or active_conversation_id or "").strip(),
        preserve_plan=parse_request_flag(data, "preserve_plan"),
        plan_content=str(data.get("plan_content") or ""),
    )


def parse_conversation_memory_mode_request(data: dict[str, Any], *, active_conversation_id: str = "") -> ConversationMemoryModeRequest:
    return ConversationMemoryModeRequest(
        conversation_id=str(data.get("conversation_id") or active_conversation_id or ""),
        memory_mode=str(data.get("memory_mode") or "").strip().lower(),
    )


def build_conversation_clear_outcome() -> CommandOutcome:
    return CommandOutcome("clear", "Conversation history cleared.")


def build_worktree_cleanup_outcome(cleanup: dict[str, Any]) -> CommandOutcome:
    return CommandOutcome(
        "conversation.worktree.cleanup",
        str(cleanup.get("message") or cleanup.get("error") or "Worktree cleanup finished"),
        level="success" if cleanup.get("removed") else "warning",
        data=cleanup,
    )


def build_worktree_cleanup_force_required_outcome(cleanup: dict[str, Any]) -> CommandOutcome:
    return CommandOutcome(
        "conversation.worktree.cleanup",
        str(cleanup.get("error") or "Worktree has local changes; force is required"),
        level="warning",
        data=cleanup,
    )


def parse_conversation_create_request(data: dict[str, Any]) -> ConversationCreateRequest:
    git_isolated = parse_request_flag(data, "git_isolated")
    include_uncommitted = parse_request_flag(data, "include_uncommitted")
    raw_conversation_type = data.get("conversation_type")
    if raw_conversation_type is None and parse_request_flag(data, "side_chat"):
        raw_conversation_type = "side_chat"
    conversation_type = normalize_conversation_type(raw_conversation_type)
    requested_memory_mode = str(data.get("memory_mode") or "").strip().lower()
    memory_mode = (
        requested_memory_mode
        if requested_memory_mode in {"enabled", "disabled"}
        else ("disabled" if conversation_type == "side_chat" else None)
    )
    activate = conversation_type == "main" and data.get("activate") is not False
    workspace_root = str(data.get("workspace_root") or "").strip()
    raw_permission_mode = data.get("permission_mode")
    permission_mode_error: AgentEvent | None = None
    if raw_permission_mode is None or (
        isinstance(raw_permission_mode, str)
        and not raw_permission_mode.strip()
    ):
        permission_mode = DEFAULT_CONVERSATION_PERMISSION_MODE
    else:
        permission_mode = normalize_permission_mode(str(raw_permission_mode))
        if permission_mode is None:
            permission_mode = DEFAULT_CONVERSATION_PERMISSION_MODE
            permission_mode_error = AgentEvent.error(
                "Invalid permission mode. Use one of: plan, confirm, auto, bypass.",
                recoverable=True,
                error_type="validation",
                error_code="invalid_permission_mode",
            )
    workspace_required_error = None
    if git_isolated and not workspace_root:
        workspace_required_error = AgentEvent.error(
            "Open a workspace folder before creating an isolated Git session.",
            recoverable=True,
            error_type="workspace",
            error_code="workspace_required",
        )
    raw_base_branch = data.get("base_branch")
    base_branch: str | None = None
    if raw_base_branch is not None:
        if not isinstance(raw_base_branch, str):
            permission_mode_error = permission_mode_error or AgentEvent.error(
                "Invalid base_branch: must be a string.",
                recoverable=True,
                error_type="validation",
                error_code="invalid_base_branch",
            )
        else:
            cleaned_base = raw_base_branch.strip()
            if cleaned_base:
                base_branch_error = validate_git_branch_name(cleaned_base)
                if base_branch_error:
                    permission_mode_error = permission_mode_error or AgentEvent.error(
                        f"Invalid Git base branch '{cleaned_base}': {base_branch_error}",
                        recoverable=True,
                        error_type="validation",
                        error_code="invalid_base_branch",
                    )
                else:
                    base_branch = cleaned_base
    raw_ephemeral = data.get("ephemeral", False)
    ephemeral = False
    if not isinstance(raw_ephemeral, bool):
        permission_mode_error = permission_mode_error or AgentEvent.error(
            "Invalid ephemeral flag: must be a boolean.",
            recoverable=True,
            error_type="validation",
            error_code="invalid_ephemeral",
        )
    else:
        ephemeral = raw_ephemeral
    raw_use_memories = data.get("use_memories")
    use_memories: bool | None = None
    if raw_use_memories is not None:
        if not isinstance(raw_use_memories, bool):
            permission_mode_error = permission_mode_error or AgentEvent.error(
                "Invalid use_memories flag: must be a boolean.",
                recoverable=True,
                error_type="validation",
                error_code="invalid_use_memories",
            )
        else:
            use_memories = raw_use_memories
    if ephemeral:
        memory_mode = "disabled"
        use_memories = False
    raw_environment_name = data.get("environment_name")
    environment_name: str | None = None
    if raw_environment_name is not None:
        if not isinstance(raw_environment_name, str):
            permission_mode_error = permission_mode_error or AgentEvent.error(
                "Invalid environment_name: must be a string.",
                recoverable=True,
                error_type="validation",
                error_code="invalid_environment_name",
            )
        else:
            cleaned_env_name = raw_environment_name.strip()
            if cleaned_env_name:
                environment_name = cleaned_env_name
    return ConversationCreateRequest(
        conversation_id=str(data.get("conversation_id") or "").strip() or None,
        title=str(data.get("title") or "New chat"),
        conversation_type=conversation_type,
        memory_mode=memory_mode,
        permission_mode=permission_mode,
        agent_mode=normalize_conversation_agent_mode(data.get("agent_mode", "build")),
        workspace_root=workspace_root,
        source_conversation_id=str(data.get("source_conversation_id") or "").strip(),
        execution_cwd=str(data.get("execution_cwd") or "").strip(),
        projectless_base=str(data.get("projectless_base") or "").strip(),
        initial_prompt=str(data.get("initial_prompt") or ""),
        sidebar_section_id=data.get("sidebar_section_id"),
        base_branch=base_branch,
        include_uncommitted=include_uncommitted,
        environment_name=environment_name,
        ephemeral=ephemeral,
        use_memories=use_memories,
        git_isolated=git_isolated,
        activate=activate,
        workspace_required_error=workspace_required_error,
        error_event=permission_mode_error,
    )


def build_conversation_switched_payload(
    conversation: Any,
    *,
    is_hydrating: bool,
    runtime_snapshot: dict[str, Any],
    artifact_store: Any | None = None,
    authoritative_empty: bool = False,
) -> dict[str, Any]:
    projected = project_public_conversation(conversation, transcript_limit=80)
    if artifact_store is not None:
        projected = restore_tool_artifact_sources(projected, artifact_store)
    payload: dict[str, Any] = {
        "type": "conversation.switched",
        "conversation_id": conversation.id,
        "conversation": projected,
        "is_hydrating": bool(is_hydrating),
        "session": runtime_snapshot,
        "snapshot_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
    }
    if authoritative_empty:
        payload["authoritative_empty"] = True
    return payload


def build_side_chat_created_data(conversation: Any, source_conversation_id: str) -> dict[str, Any]:
    start = conversation.parent_message_index + 1 if conversation.parent_message_index is not None else 0
    return {
        "source_conversation_id": source_conversation_id,
        "parent_conversation_id": conversation.parent_conversation_id,
        "parent_message_index": conversation.parent_message_index,
        "ephemeral": conversation.ephemeral,
        "archived": conversation.archived,
        "side_chat_transcript": project_public_transcript(conversation.transcript[start:]),
    }


def restore_tool_artifact_sources(
    payload: dict[str, Any],
    artifact_store: Any,
    *,
    conversation_id: str | None = None,
    workspace_root: str | None = None,
) -> dict[str, Any]:
    """Read old image provenance without mutating the stored conversation."""
    resolved_conversation_id = str(
        conversation_id if conversation_id is not None else (payload.get("id") or payload.get("conversation_id") or "")
    )
    resolved_workspace_root = str(
        workspace_root if workspace_root is not None else (payload.get("execution_cwd") or payload.get("workspace_root") or "")
    )
    transcript = []
    for message in payload.get("transcript", []):
        artifacts = []
        for artifact in message.get("artifacts", []):
            artifact_id = artifact.get("artifactId")
            if (
                artifact_id
                and resolved_conversation_id
                and not artifact.get("source")
                and (artifact.get("kind") == "image" or str(artifact.get("mediaType") or "").startswith("image/"))
            ):
                meta = artifact_store.get_meta(
                    artifact_id,
                    conversation_id=resolved_conversation_id,
                    workspace_root=resolved_workspace_root,
                )
                if meta is not None:
                    if meta.source == "generated_image":
                        artifact = {**artifact, "source": "image_generation"}
                    elif meta.source == "tool_exec.image" or meta.source.startswith(("browser_control.", "mcp__")):
                        artifact = {**artifact, "source": "tool", "operation": meta.source.split(".", 1)[0]}
            artifacts.append(artifact)
        transcript.append({**message, "artifacts": artifacts} if "artifacts" in message else message)
    return {**payload, "transcript": transcript}


def parse_conversation_truncate_request(
    data: dict[str, Any],
    *,
    active_conversation_id: str = "",
) -> ConversationTruncateRequest:
    conversation_id = str(data.get("conversation_id") or active_conversation_id or "").strip()
    message_id = str(
        data.get("truncate_before_message_id")
        or data.get("retry_from_message_id")
        or data.get("message_id")
        or ""
    ).strip()
    if not conversation_id or not message_id:
        return ConversationTruncateRequest(
            conversation_id,
            message_id,
            CommandOutcome(
                "conversation.truncate",
                "Missing conversation_id or truncate_before_message_id.",
                level="warning",
            ),
        )
    return ConversationTruncateRequest(conversation_id, message_id)


def build_conversation_truncated_outcome(
    conversation: Any,
    *,
    message_id: str,
) -> CommandOutcome:
    return CommandOutcome(
        "conversation.truncate",
        "Conversation rewound to the recalled message.",
        data={
            "conversation_id": conversation.id,
            "message_id": message_id,
            "message_count": len(conversation.transcript or []),
        },
    )


def build_conversation_truncate_failed_outcome(
    *,
    conversation_id: str,
    message_id: str,
) -> CommandOutcome:
    return CommandOutcome(
        "conversation.truncate",
        f"Could not truncate before message '{message_id}'.",
        level="error",
        data={"conversation_id": conversation_id, "message_id": message_id},
    )


def choose_conversation_activation_target(
    conversation_repo: Any, preferred_id: str | None = None, *, conversations: list[Any] | None = None,
) -> Any | None:
    clean_preferred_id = str(preferred_id or "").strip()
    if clean_preferred_id:
        candidate = conversation_repo.get_conversation_summary(clean_preferred_id)
        if (
            candidate is not None
            and not getattr(candidate, "archived", False)
            and normalize_conversation_type(getattr(candidate, "conversation_type", None)) == "main"
        ):
            return candidate
        return None

    if conversations is None:
        from backend.conversations.models import ConversationSummary

        conversation_repo.directory.ensure_current()
        available = [ConversationSummary.from_dict(item) for item in conversation_repo.directory.page(
            {"limit": 1, "conversation_type": "main", "use_state_db_only": True})["data"]]
    else:
        available = [item for item in conversations if not item.archived and item.conversation_type == "main"]
    if not available:
        return None
    return available[0]


def _carry_uncommitted_changes(source_root: Path, worktree_root: Path) -> tuple[bool, int, str]:
    """Copy tracked uncommitted diffs and safe untracked files into a new worktree without mutating source_root."""
    applied_diff = False
    copied_untracked: list[str] = []
    skipped_untracked: list[str] = []
    warning = ""

    if not _is_git_worktree_source(source_root):
        return False, 0, ""

    try:
        rc_head, _ = _git_run_include_query(source_root, "rev-parse", "--verify", "HEAD")
        if rc_head == 0:
            rc_diff, diff_bytes = _git_run_include_query(source_root, "diff", "--binary", "HEAD")
            if rc_diff == 0 and diff_bytes:
                rc_apply, _ = _git_run_include_query(
                    worktree_root,
                    "apply",
                    "--3way",
                    "--whitespace=nowarn",
                    "-",
                    stdin_bytes=diff_bytes,
                )
                if rc_apply != 0:
                    rc_apply, _ = _git_run_include_query(
                        worktree_root,
                        "apply",
                        "--whitespace=nowarn",
                        "-",
                        stdin_bytes=diff_bytes,
                    )
                if rc_apply == 0:
                    applied_diff = True
                else:
                    warning = " Some uncommitted tracked changes could not be applied cleanly onto the selected base branch."
    except (OSError, Exception):
        warning = " Could not carry over uncommitted tracked changes."

    try:
        rc_untracked, untracked_out = _git_run_include_query(
            source_root,
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
        )
        if rc_untracked == 0 and untracked_out:
            for raw_entry in untracked_out.split(b"\x00"):
                if not raw_entry:
                    continue
                rel_str = raw_entry.decode("utf-8", errors="surrogateescape").replace("\\", "/")
                if rel_str:
                    _copy_single_include_entry(
                        source_root,
                        worktree_root,
                        Path(rel_str),
                        rel_str,
                        copied_untracked,
                        skipped_untracked,
                    )
    except (OSError, Exception):
        pass

    return applied_diff, len(copied_untracked), warning


def create_isolated_worktree_binding(
    conversation: Any,
    *,
    current_workspace_root: Path | None,
    main_worktree_root: Any,
    worktree_manager_factory: Any | None = None,
    branch: str | None = None,
    new_branch: bool = True,
    base_branch: str | None = None,
    include_uncommitted: bool = False,
    environment_name: str | None = None,
) -> IsolatedWorktreeCreationResult:
    from backend.workspace.worktree import WorktreeManager, isolated_worktree_root

    conversation_id = str(getattr(conversation, "id", "") or "")
    raw_base_source = str(getattr(conversation, "workspace_root", "") or "").strip()
    base_source = (
        Path(raw_base_source).expanduser().resolve()
        if raw_base_source
        else current_workspace_root
    )
    if base_source is None:
        return IsolatedWorktreeCreationResult(
            created=False,
            conversation_id=conversation_id,
            error_event=AgentEvent.error(
                "Open a workspace folder before creating an isolated Git session.",
                recoverable=True,
                error_type="workspace",
                error_code="workspace_required",
            ),
        )
    base_root = main_worktree_root(base_source)
    try:
        manager_factory = worktree_manager_factory or WorktreeManager
        manager = manager_factory(base_root)
    except Exception as exc:
        return IsolatedWorktreeCreationResult(
            created=False,
            conversation_id=conversation_id,
            error_event=AgentEvent.error(f"Git isolation unavailable for this workspace: {exc}", recoverable=True),
        )

    worktree_root = isolated_worktree_root(base_root)
    worktree_path = worktree_root / conversation_id
    branch = branch if branch is not None else generated_branch_name(conversation_id)
    branch_error = validate_git_branch_name(branch)
    if branch_error:
        return IsolatedWorktreeCreationResult(
            created=False,
            conversation_id=conversation_id,
            error_event=AgentEvent.error(f"Invalid Git branch name '{branch}': {branch_error}", recoverable=True),
        )
    clean_base_branch = str(base_branch or "").strip() or None
    if clean_base_branch is not None:
        base_error = validate_git_branch_name(clean_base_branch)
        if base_error:
            return IsolatedWorktreeCreationResult(
                created=False,
                conversation_id=conversation_id,
                error_event=AgentEvent.error(f"Invalid Git base branch '{clean_base_branch}': {base_error}", recoverable=True),
            )
    try:
        worktree_root.mkdir(parents=True, exist_ok=True)
        create_kwargs: dict[str, Any] = {
            "branch": branch,
            "new_branch": new_branch,
            "run_environment": False,
        }
        import inspect

        try:
            sig = inspect.signature(manager.create_worktree)
            if "owner_thread_id" in sig.parameters and conversation_id:
                create_kwargs["owner_thread_id"] = conversation_id
            if "commit" in sig.parameters and clean_base_branch is not None:
                create_kwargs["commit"] = clean_base_branch
        except (TypeError, ValueError):
            pass
        created = manager.create_worktree(worktree_path, **create_kwargs)
    except Exception as exc:
        return IsolatedWorktreeCreationResult(
            created=False,
            conversation_id=conversation_id,
            error_event=AgentEvent.error(f"Failed to create isolated Git worktree: {exc}", recoverable=True),
        )

    if not created:
        return IsolatedWorktreeCreationResult(
            created=False,
            conversation_id=conversation_id,
            error_event=AgentEvent.error("Failed to create isolated Git worktree", recoverable=True),
        )

    copied, skipped = copy_worktree_includes(base_root, worktree_path)
    carried_diff = False
    carried_untracked = 0
    carried_warning = ""
    if include_uncommitted:
        carried_diff, carried_untracked, carried_warning = _carry_uncommitted_changes(base_source, worktree_path)
    try:
        env_kwargs: dict[str, Any] = {"source_root": base_source}
        if environment_name:
            try:
                if "environment_name" in inspect.signature(manager.run_environment).parameters:
                    env_kwargs["environment_name"] = environment_name
            except (TypeError, ValueError):
                pass
        environment_output = manager.run_environment(worktree_path, "setup", **env_kwargs)
    except (RuntimeError, OSError, ValueError) as error:
        return IsolatedWorktreeCreationResult(
            created=False,
            conversation_id=conversation_id,
            workspace_root=str(worktree_path),
            git_branch=branch,
            worktree_path=str(worktree_path),
            setup_failed=True,
            error_event=AgentEvent.error(f"The worktree was retained at {worktree_path}. {error}", recoverable=True),
        )
    include_note = ""
    if copied:
        include_note = f" Copied {len(copied)} managed local file(s) from .worktreeinclude."
    if skipped:
        include_note += f" Skipped {len(skipped)} unsafe or existing include entry(s)."
    if include_uncommitted:
        if carried_diff or carried_untracked:
            parts: list[str] = []
            if carried_diff:
                parts.append("tracked edits")
            if carried_untracked:
                parts.append(f"{carried_untracked} untracked file(s)")
            include_note += f" Carried over uncommitted {' and '.join(parts)}."
        if carried_warning:
            include_note += carried_warning
    if environment_output:
        include_note += "\n" + environment_output

    return IsolatedWorktreeCreationResult(
        created=True,
        conversation_id=conversation_id,
        workspace_root=str(worktree_path),
        git_branch=branch,
        worktree_path=str(worktree_path),
        notice_event=AgentEvent(
            type="system_notice",
            data={
                "content": (
                    "Created an isolated workspace for this session. "
                    "Edits in this session are separated from your main checkout until you review or merge them."
                    + include_note
                )
            },
        ),
    )


def cleanup_isolated_worktree(
    conversation: Any,
    *,
    force: bool = False,
    check_only: bool = False,
    current_workspace_root: Path | None,
    main_worktree_root: Any,
    is_path_within: Any,
    worktree_has_local_changes: Any,
    worktree_manager_factory: Any | None = None,
) -> dict[str, Any]:
    from backend.workspace.worktree import WorktreeManager, isolated_worktree_root

    # Check the raw value before resolving: Path("").resolve() yields the
    # process CWD, so an unbound conversation looked like it owned the current
    # working directory and the "not bound" guard below never fired.
    raw_worktree_path = str(getattr(conversation, "worktree_path", "") or "").strip()
    conversation_id = getattr(conversation, "id", "")
    if not getattr(conversation, "git_isolated", False):
        return {
            "removed": False,
            "conversation_id": conversation_id,
            "path": raw_worktree_path,
            "error": "Conversation is not bound to an isolated worktree",
        }
    if not raw_worktree_path:
        # It claims isolation but never got a path, so there is provably no
        # worktree to leave behind. Reporting failure here blocked deletion
        # forever for a record written by a failed creation.
        return {
            "removed": True,
            "conversation_id": conversation_id,
            "path": "",
            "detail": "Isolated worktree was never created; nothing to remove.",
        }
    worktree_path = Path(raw_worktree_path).resolve()
    if not worktree_path.exists():
        # The checkout is gone, so its repository comes from the managed
        # worktree registry that created it; only the legacy
        # <repo>/.minicode/worktrees/<id> layout encodes the owner in the path.
        from backend.services.worktree_settings_service import (
            managed_worktree_record,
            unregister_managed_worktree,
        )

        record = managed_worktree_record(worktree_path)
        if record is not None:
            base_root = Path(record["repo_root"])
        elif (len(worktree_path.parents) >= 3 and worktree_path.parent.name == "worktrees"
                and worktree_path.parents[1].name == ".minicode"):
            base_root = worktree_path.parents[2]
        else:
            return {
                "removed": False,
                "conversation_id": conversation_id,
                "path": str(worktree_path),
                "error": "The missing worktree is not a registered MiniCode-managed worktree; its repository is unknown",
            }
        if not check_only:
            if base_root.exists():
                try:
                    _git_run_include_query(base_root, "worktree", "prune")
                except (OSError, Exception):
                    pass
            try:
                unregister_managed_worktree(worktree_path)
            except Exception:
                pass
        return {
            "removed": True,
            "conversation_id": conversation_id,
            "path": str(worktree_path),
            "branch": str(getattr(conversation, "git_branch", "") or ""),
            "head": "",
            "workspace_root": str(base_root),
            "message": "Isolated worktree already removed",
        }
    if current_workspace_root is not None and worktree_path == current_workspace_root.resolve():
        return {
            "removed": False,
            "conversation_id": conversation_id,
            "path": str(worktree_path),
            "error": "Cannot remove the active workspace worktree",
        }

    base_root = main_worktree_root(worktree_path)
    from backend.services.worktree_settings_service import is_managed_worktree_path
    if not is_managed_worktree_path(worktree_path, base_root):
        return {
            "removed": False,
            "conversation_id": conversation_id,
            "path": str(worktree_path),
            "error": "Only MiniCode-managed worktrees can be removed",
        }

    from backend.sandbox.runner import SandboxUnavailableError
    import subprocess

    try:
        dirty = worktree_has_local_changes(worktree_path)
    except (OSError, subprocess.SubprocessError, SandboxUnavailableError) as exc:
        return {"removed": False, "conversation_id": conversation_id, "path": str(worktree_path),
                "error": f"Could not inspect worktree: {exc}"}
    if dirty and not force:
        return {
            "removed": False,
            "conversation_id": conversation_id,
            "path": str(worktree_path),
            "needs_force": True,
            "error": "Worktree has local changes; confirm force cleanup to remove it",
        }

    if check_only:
        return {"ready": True, "conversation_id": conversation_id, "path": str(worktree_path)}
    try:
        manager_factory = worktree_manager_factory or WorktreeManager
        manager = manager_factory(base_root)
        removal = manager.safe_remove_worktree(
            worktree_path,
            force=force,
            conversation_id=conversation_id,
            branch=str(getattr(conversation, "git_branch", "") or ""),
        )
    except Exception as exc:
        return {"removed": False, "conversation_id": conversation_id, "path": str(worktree_path), "error": str(exc)}

    if removal.needs_force:
        return {
            "removed": False,
            "conversation_id": conversation_id,
            "path": str(worktree_path),
            "needs_force": True,
            "error": removal.error,
        }

    result: dict[str, Any] = {
        "removed": removal.removed,
        "conversation_id": conversation_id,
        "path": str(worktree_path),
        "branch": getattr(conversation, "git_branch", ""),
        "head": str(removal.head or ""),
        "workspace_root": str(base_root),
        "message": "Removed isolated worktree" if removal.removed else (removal.error or "git worktree remove failed"),
    }
    if not removal.removed and removal.error:
        result["error"] = removal.error
    if removal.snapshot is not None:
        result["snapshot_id"] = removal.snapshot.id
        result["snapshot_ref"] = removal.snapshot.snapshot_ref
        if removal.removed:
            result["message"] = "Removed isolated worktree (snapshot saved; recoverable)"
    return result
