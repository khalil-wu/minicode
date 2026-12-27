from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict, dataclass, field, fields
from datetime import UTC, datetime
import html
import re
from typing import Any, Literal

from backend.config_requirements import normalize_string_array
from backend.permissions.patterns import normalize_tool_patterns as normalize_permission_deny_rules
from backend.conversations.read_state import initial_read_state
from backend.conversations.rollout_lineage import normalize_history_base


ConversationMemoryMode = Literal["enabled", "disabled", "polluted"]
ConversationCompactionState = Literal["clean", "compacted", "retrieved"]
ConversationType = Literal["main", "side_chat"]
ConversationAgentMode = Literal["build", "plan", "review", "explore"]
ConversationPermissionMode = Literal[
    "plan", "confirm", "bypass", "auto"
]
ConversationPermissionRuleLevel = Literal["auto", "confirm", "diff", "deny"]
DEFAULT_CONVERSATION_PERMISSION_MODE: ConversationPermissionMode = "confirm"
DEFAULT_CONVERSATION_TYPE: ConversationType = "main"
CONVERSATION_ID_PATTERN = re.compile(
    r"^(?:conv|side|local)_[A-Za-z0-9_-]{6,80}$|^(?:conv|side)-[A-Za-z0-9_-]{6,80}$"
)


def inherited_execution_cwd(payload: dict[str, Any]) -> str:
    """Recover a recorded execution directory without changing project membership."""
    directory = str(payload.get("execution_cwd") or payload.get("worktree_path") or payload.get("workspace_root") or "").strip()
    if directory:
        return directory
    snapshot = payload.get("context_snapshot") or {}
    if snapshot.get("execution_cwd"):
        return str(snapshot["execution_cwd"])
    # runtime_context is the provider history's trusted provenance field. A
    # user-written <cwd> in ordinary content is not execution ownership.
    for message in reversed(snapshot.get("history", [])):
        context = str(message.get("runtime_context") or "")
        environment = re.search(r"<environment_context>([\s\S]*?)</environment_context>", context)
        if environment is not None:
            cwd = re.search(r"<cwd>([\s\S]*?)</cwd>", environment[1])
            if cwd is not None and cwd[1].strip():
                return html.unescape(cwd[1]).strip()
    return ""


def normalize_conversation_agent_mode(value: Any) -> ConversationAgentMode:
    if value not in {"build", "plan", "review", "explore"}:
        raise ValueError("Invalid agent mode. Use build, plan, review, or explore.")
    return value


def normalize_conversation_type(value: Any) -> ConversationType:
    conversation_type = str(value or "").strip().lower().replace("-", "_")
    if conversation_type == "side_chat":
        return "side_chat"
    return DEFAULT_CONVERSATION_TYPE


def normalize_memory_mode(
    value: Any,
    *,
    conversation_type: ConversationType | str = DEFAULT_CONVERSATION_TYPE,
    polluted: bool = False,
) -> ConversationMemoryMode:
    """Normalize the single MiniCode memory generation mode."""

    if polluted:
        return "polluted"
    mode = str(value or "").strip().lower()
    if mode in {"enabled", "disabled", "polluted"}:
        return mode  # type: ignore[return-value]
    if normalize_conversation_type(conversation_type) == "side_chat":
        return "disabled"
    return "enabled"


def normalize_permission_mode(value: Any) -> ConversationPermissionMode:
    # The token table lives with the permission checker so the conversation
    # boundary and the policy boundary cannot drift apart (same delegation as
    # backend.ws.utils); the ValueError contract is preserved.
    from backend.permissions.checker import normalize_permission_mode_token

    return normalize_permission_mode_token(value)


def _normalize_previous_permission_mode(value: Any) -> ConversationPermissionMode | str:
    if not str(value or "").strip():
        return ""
    mode = normalize_permission_mode(value)
    return "" if mode == "plan" else mode


def normalize_permission_rule_level(value: Any) -> ConversationPermissionRuleLevel | None:
    raw = str(getattr(value, "value", value) or "").strip().lower()
    aliases = {
        "diff_review": "diff",
        "diffreview": "diff",
        "always_deny": "deny",
        "block": "deny",
    }
    level = aliases.get(raw, raw)
    if level in {"auto", "confirm", "diff", "deny"}:
        return level
    return None


def normalize_permission_overrides(value: Any) -> dict[str, ConversationPermissionRuleLevel]:
    if not isinstance(value, dict):
        return {}

    normalized: dict[str, ConversationPermissionRuleLevel] = {}
    for raw_pattern, raw_level in value.items():
        pattern = str(raw_pattern or "").strip()
        if not pattern:
            continue
        level = normalize_permission_rule_level(raw_level)
        if level is None:
            continue
        normalized[pattern] = level
    return normalized


def _normalize_string_list(value: Any) -> list[str]:
    return normalize_string_array(
        value,
        field_name="memory_pollution_sources",
        source="conversation record",
        lowercase=True,
    )


def _normalize_revision(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    try:
        revision = int(value or 0)
    except (TypeError, ValueError):
        return 0
    return max(0, revision)


def _normalize_committed_compaction_commands(
    raw: Any,
    *,
    limit: int = 64,
) -> dict[str, dict[str, Any]]:
    if not isinstance(raw, dict):
        return {}
    normalized: dict[str, dict[str, Any]] = {}
    for key, value in raw.items():
        command_id = str(key or "").strip()
        if not command_id or not isinstance(value, dict):
            continue
        normalized[command_id] = deepcopy(value)
    while len(normalized) > limit:
        normalized.pop(next(iter(normalized)))
    return normalized


def utc_now_iso() -> str:
    return datetime.now(UTC).isoformat()


@dataclass
class ConversationSummary:
    id: str
    title: str
    created_at: str
    updated_at: str
    revision: int = 0
    content_revision: int = 0
    content_updated_at: str = ""
    model_selection: dict[str, str] = field(default_factory=dict)
    agent_mode: ConversationAgentMode = "build"
    agent_mode_revision: int = 0
    conversation_type: ConversationType = DEFAULT_CONVERSATION_TYPE
    thread_source: str = "user"
    ephemeral: bool = False
    memory_mode: ConversationMemoryMode = "enabled"
    memory_polluted: bool = False
    memory_pollution_sources: list[str] = field(default_factory=list)
    permission_mode: ConversationPermissionMode = DEFAULT_CONVERSATION_PERMISSION_MODE
    permission_mode_revision: int = 0
    permission_previous_mode: ConversationPermissionMode | str = ""
    permission_deny_rules: list[str] = field(default_factory=list)
    permission_overrides: dict[str, ConversationPermissionRuleLevel] = field(default_factory=dict)
    app_server_policy: dict[str, Any] = field(default_factory=dict)
    summary: str = ""
    first_user_text: str = ""
    compaction_state: ConversationCompactionState = "clean"
    message_count: int = 0
    archived: bool = False
    archived_at: str = ""
    pinned: bool = False
    pinned_at: str = ""
    has_unread_turn: bool = False
    read_state: dict[str, Any] = field(default_factory=dict)
    project_id: str | None = None
    resource_references: list[dict[str, Any]] = field(default_factory=list)
    workspace_root: str = ""
    execution_cwd: str = ""
    workspace_binding_revision: int = 0
    projectless_output_dir: str = ""
    projectless_browser_root: str = ""
    visualization_directory_uri: str = ""
    git_branch: str = ""
    git_sha: str = ""
    git_origin_url: str = ""
    worktree_path: str = ""
    worktree_repo_root: str = ""
    git_isolated: bool = False
    goal: dict[str, Any] = field(default_factory=dict)
    parent_conversation_id: str = ""
    attached_to_thread_id: str = ""
    parent_message_index: int | None = None
    fork_id: str = ""
    branch_kind: str = ""
    history_base: dict[str, Any] | None = None
    merged_into_conversation_id: str = ""
    merged_at: str = ""
    cli_version: str = ""
    originator: str = ""
    agent_nickname: str = ""
    agent_role: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "ConversationSummary":
        conversation_type = normalize_conversation_type(payload.get("conversation_type"))
        memory_polluted = bool(
            payload.get("memory_polluted")
            or payload.get("memory_pollution_sources")
            or payload.get("memory_generation_mode") == "polluted"
        )
        raw_app_policy = payload.get("app_server_policy")
        if not isinstance(raw_app_policy, dict):
            raw_snapshot = payload.get("context_snapshot")
            raw_app_policy = raw_snapshot.get("app_server_policy") if isinstance(raw_snapshot, dict) else None
        return cls(
            id=str(payload["id"]),
            title=str(payload.get("title") or "New chat"),
            created_at=str(payload.get("created_at") or utc_now_iso()),
            updated_at=str(payload.get("updated_at") or utc_now_iso()),
            revision=_normalize_revision(payload.get("revision")),
            content_revision=_normalize_revision(payload.get("content_revision", payload.get("revision"))),
            content_updated_at=str(payload.get("content_updated_at") or payload.get("updated_at") or ""),
            model_selection={key: str(value) for key, value in (payload.get("model_selection") or {}).items() if key in {"provider", "model", "reasoning_effort", "selection_mode", "service_tier", "personality"}},
            agent_mode=normalize_conversation_agent_mode(payload.get("agent_mode", "build")),
            agent_mode_revision=_normalize_revision(payload.get("agent_mode_revision")),
            conversation_type=conversation_type,
            thread_source=payload.get("thread_source", "user"),
            ephemeral=bool(payload.get("ephemeral", False)),
            memory_mode=normalize_memory_mode(
                payload.get("memory_generation_mode", payload.get("memory_mode")),
                conversation_type=conversation_type,
                polluted=memory_polluted,
            ),
            memory_polluted=memory_polluted,
            memory_pollution_sources=_normalize_string_list(
                payload.get("memory_pollution_sources")
            ),
            permission_mode=normalize_permission_mode(
                payload.get("permission_mode", DEFAULT_CONVERSATION_PERMISSION_MODE)
            ),
            permission_mode_revision=_normalize_revision(payload.get("permission_mode_revision")),
            permission_previous_mode=_normalize_previous_permission_mode(payload.get("permission_previous_mode")),
            permission_deny_rules=normalize_permission_deny_rules(payload.get("permission_deny_rules", [])),
            permission_overrides=normalize_permission_overrides(payload.get("permission_overrides", {})),
            app_server_policy=deepcopy(raw_app_policy) if isinstance(raw_app_policy, dict) else {},
            summary=str(payload.get("summary") or ""),
            first_user_text=str(payload.get("first_user_text") or ""),
            compaction_state=payload.get("compaction_state", "clean"),
            message_count=int(payload.get("message_count") or 0),
            archived=bool(payload.get("archived") or False),
            archived_at=str(payload.get("archived_at") or ""),
            pinned=bool(payload.get("pinned", False)),
            pinned_at=str(payload.get("pinned_at") or ""),
            has_unread_turn=bool(payload.get("has_unread_turn", False)),
            read_state=deepcopy(payload.get("read_state") or initial_read_state(str(payload["id"]), bool(payload.get("has_unread_turn")))),
            project_id=payload.get("project_id"),
            resource_references=deepcopy(payload.get("resource_references", [])),
            workspace_root=str(payload.get("workspace_root") or ""),
            execution_cwd=inherited_execution_cwd(payload),
            workspace_binding_revision=_normalize_revision(payload.get("workspace_binding_revision")),
            projectless_output_dir=str(payload.get("projectless_output_dir") or ""),
            projectless_browser_root=str(payload.get("projectless_browser_root") or ""),
            visualization_directory_uri=str(payload.get("visualization_directory_uri") or ""),
            git_branch=str(payload.get("git_branch") or ""),
            git_sha=str(payload.get("git_sha") or ""),
            git_origin_url=str(payload.get("git_origin_url") or ""),
            worktree_path=str(payload.get("worktree_path") or ""),
            worktree_repo_root=str(payload.get("worktree_repo_root") or ""),
            git_isolated=bool(payload.get("git_isolated") or False),
            goal=dict(payload.get("goal") or {}),
            parent_conversation_id=str(payload.get("parent_conversation_id") or ""),
            attached_to_thread_id=str(payload.get("attached_to_thread_id") or ""),
            parent_message_index=(
                int(payload["parent_message_index"])
                if payload.get("parent_message_index") is not None
                else None
            ),
            fork_id=str(payload.get("fork_id") or ""),
            branch_kind=str(payload.get("branch_kind") or ""),
            history_base=normalize_history_base(payload.get("history_base")),
            merged_into_conversation_id=str(payload.get("merged_into_conversation_id") or ""),
            merged_at=str(payload.get("merged_at") or ""),
            cli_version=str(payload.get("cli_version") or ""),
            originator=str(payload.get("originator") or ""),
            agent_nickname=str(payload.get("agent_nickname") or ""),
            agent_role=str(payload.get("agent_role") or ""),
        )


@dataclass
class ConversationRecord:
    id: str
    title: str
    created_at: str = field(default_factory=utc_now_iso)
    updated_at: str = field(default_factory=utc_now_iso)
    revision: int = 0
    content_revision: int = 0
    content_updated_at: str = ""
    model_selection: dict[str, str] = field(default_factory=dict)
    agent_mode: ConversationAgentMode = "build"
    agent_mode_revision: int = 0
    creation_command_id: str = ""
    conversation_type: ConversationType = DEFAULT_CONVERSATION_TYPE
    thread_source: str = "user"
    ephemeral: bool = False
    memory_mode: ConversationMemoryMode = "enabled"
    memory_polluted: bool = False
    memory_pollution_sources: list[str] = field(default_factory=list)
    permission_mode: ConversationPermissionMode = DEFAULT_CONVERSATION_PERMISSION_MODE
    permission_mode_revision: int = 0
    permission_previous_mode: ConversationPermissionMode | str = ""
    permission_deny_rules: list[str] = field(default_factory=list)
    permission_overrides: dict[str, ConversationPermissionRuleLevel] = field(default_factory=dict)
    summary: str = ""
    first_user_text: str = ""
    compaction_state: ConversationCompactionState = "clean"
    compaction_summary: str = ""
    committed_compaction_commands: dict[str, dict[str, Any]] = field(default_factory=dict)
    message_count: int = 0
    transcript: list[dict[str, Any]] = field(default_factory=list)
    context_snapshot: dict[str, Any] = field(default_factory=dict)
    worktree_registrations: list[dict[str, str]] = field(default_factory=list)
    resource_references: list[dict[str, Any]] = field(default_factory=list)
    archived: bool = False
    archived_at: str = ""
    pinned: bool = False
    pinned_at: str = ""
    has_unread_turn: bool = False
    read_state: dict[str, Any] = field(default_factory=dict)
    last_published_turn: str = ""
    project_id: str | None = None
    workspace_root: str = ""
    execution_cwd: str = ""
    workspace_binding_revision: int = 0
    projectless_output_dir: str = ""
    projectless_browser_root: str = ""
    visualization_directory_uri: str = ""
    git_branch: str = ""
    git_sha: str = ""
    git_origin_url: str = ""
    worktree_path: str = ""
    worktree_repo_root: str = ""
    git_isolated: bool = False
    goal: dict[str, Any] = field(default_factory=dict)
    parent_conversation_id: str = ""
    attached_to_thread_id: str = ""
    parent_message_index: int | None = None
    fork_id: str = ""
    branch_kind: str = ""
    history_base: dict[str, Any] | None = None
    merged_into_conversation_id: str = ""
    merged_at: str = ""
    cli_version: str = ""
    originator: str = ""
    agent_nickname: str = ""
    agent_role: str = ""

    def to_summary(self) -> ConversationSummary:
        return ConversationSummary(
            id=self.id,
            title=self.title,
            created_at=self.created_at,
            updated_at=self.updated_at,
            revision=self.revision,
            content_revision=self.content_revision,
            content_updated_at=self.content_updated_at,
            model_selection=dict(self.model_selection),
            agent_mode=self.agent_mode,
            agent_mode_revision=self.agent_mode_revision,
            conversation_type=self.conversation_type,
            thread_source=self.thread_source,
            ephemeral=self.ephemeral,
            memory_mode=self.memory_mode,
            memory_polluted=self.memory_polluted,
            memory_pollution_sources=list(self.memory_pollution_sources),
            permission_mode=self.permission_mode,
            permission_mode_revision=self.permission_mode_revision,
            permission_previous_mode=self.permission_previous_mode,
            permission_deny_rules=list(self.permission_deny_rules),
            permission_overrides=dict(self.permission_overrides),
            app_server_policy=(
                deepcopy(self.context_snapshot["app_server_policy"])
                if isinstance(self.context_snapshot, dict) and isinstance(self.context_snapshot.get("app_server_policy"), dict)
                else {}
            ),
            summary=self.summary,
            first_user_text=self.first_user_text,
            compaction_state=self.compaction_state,
            message_count=self.message_count or len(self.transcript),
            archived=self.archived,
            archived_at=self.archived_at,
            pinned=self.pinned,
            pinned_at=self.pinned_at,
            has_unread_turn=self.has_unread_turn,
            read_state=deepcopy(self.read_state),
            project_id=self.project_id,
            resource_references=deepcopy(self.resource_references),
            workspace_root=self.workspace_root,
            execution_cwd=self.execution_cwd,
            workspace_binding_revision=self.workspace_binding_revision,
            projectless_output_dir=self.projectless_output_dir,
            projectless_browser_root=self.projectless_browser_root,
            visualization_directory_uri=self.visualization_directory_uri,
            git_branch=self.git_branch,
            git_sha=self.git_sha,
            git_origin_url=self.git_origin_url,
            worktree_path=self.worktree_path,
            worktree_repo_root=self.worktree_repo_root,
            git_isolated=self.git_isolated,
            goal=dict(self.goal or {}),
            parent_conversation_id=self.parent_conversation_id,
            attached_to_thread_id=self.attached_to_thread_id,
            parent_message_index=self.parent_message_index,
            fork_id=self.fork_id,
            branch_kind=self.branch_kind,
            history_base=deepcopy(self.history_base) if isinstance(self.history_base, dict) else None,
            merged_into_conversation_id=self.merged_into_conversation_id,
            merged_at=self.merged_at,
            cli_version=self.cli_version,
            originator=self.originator,
            agent_nickname=self.agent_nickname,
            agent_role=self.agent_role,
        )

    def to_meta_dict(self) -> dict[str, Any]:
        payload = {
            item.name: deepcopy(getattr(self, item.name))
            for item in fields(self)
            if item.name not in {"transcript", "context_snapshot", "read_state", "last_published_turn"}
        }
        payload["message_count"] = self.message_count or len(self.transcript)
        raw_app_policy = (
            self.context_snapshot.get("app_server_policy")
            if isinstance(self.context_snapshot, dict)
            else None
        )
        if isinstance(raw_app_policy, dict) and raw_app_policy:
            payload["app_server_policy"] = deepcopy(raw_app_policy)
        payload["encoding_version"] = "utf-8-v1"  # Mark all new writes as UTF-8
        return payload

    def to_dict(self) -> dict[str, Any]:
        self.message_count = self.message_count or len(self.transcript)
        return asdict(self)

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "ConversationRecord":
        transcript = list(payload.get("transcript") or [])
        conversation_type = normalize_conversation_type(payload.get("conversation_type"))
        memory_polluted = bool(
            payload.get("memory_polluted")
            or payload.get("memory_pollution_sources")
            or payload.get("memory_generation_mode") == "polluted"
        )
        return cls(
            id=str(payload["id"]),
            title=str(payload.get("title") or "New chat"),
            creation_command_id=str(payload.get("creation_command_id") or ""),
            created_at=str(payload.get("created_at") or utc_now_iso()),
            updated_at=str(payload.get("updated_at") or utc_now_iso()),
            revision=_normalize_revision(payload.get("revision")),
            content_revision=_normalize_revision(payload.get("content_revision", payload.get("revision"))),
            content_updated_at=str(payload.get("content_updated_at") or payload.get("updated_at") or payload.get("created_at") or ""),
            model_selection={
                key: str(value)
                for key, value in (payload.get("model_selection") or {}).items()
                if key in {"provider", "model", "reasoning_effort", "selection_mode", "service_tier", "personality"}
            },
            agent_mode=normalize_conversation_agent_mode(payload.get("agent_mode", "build")),
            agent_mode_revision=_normalize_revision(payload.get("agent_mode_revision")),
            conversation_type=conversation_type,
            thread_source=payload.get("thread_source", "user"),
            ephemeral=bool(payload.get("ephemeral", False)),
            memory_mode=normalize_memory_mode(
                payload.get("memory_generation_mode", payload.get("memory_mode")),
                conversation_type=conversation_type,
                polluted=memory_polluted,
            ),
            memory_polluted=memory_polluted,
            memory_pollution_sources=_normalize_string_list(
                payload.get("memory_pollution_sources")
            ),
            permission_mode=normalize_permission_mode(
                payload.get("permission_mode", DEFAULT_CONVERSATION_PERMISSION_MODE)
            ),
            permission_mode_revision=_normalize_revision(payload.get("permission_mode_revision")),
            permission_previous_mode=_normalize_previous_permission_mode(payload.get("permission_previous_mode", "")),
            permission_deny_rules=normalize_permission_deny_rules(payload.get("permission_deny_rules", [])),
            permission_overrides=normalize_permission_overrides(payload.get("permission_overrides", {})),
            summary=str(payload.get("summary") or ""),
            first_user_text=str(payload.get("first_user_text") or ""),
            compaction_state=payload.get("compaction_state", "clean"),
            compaction_summary=str(payload.get("compaction_summary") or ""),
            committed_compaction_commands=_normalize_committed_compaction_commands(
                payload.get("committed_compaction_commands")
            ),
            message_count=int(payload.get("message_count") or len(transcript)),
            transcript=transcript,
            context_snapshot=dict(payload.get("context_snapshot") or {}),
            worktree_registrations=[dict(entry) for entry in payload.get("worktree_registrations", [])],
            resource_references=deepcopy(payload.get("resource_references", [])),
            archived=bool(payload.get("archived") or False),
            archived_at=str(payload.get("archived_at") or ""),
            pinned=bool(payload.get("pinned", False)),
            pinned_at=str(payload.get("pinned_at") or ""),
            has_unread_turn=bool(payload.get("has_unread_turn", False)),
            read_state=deepcopy(payload.get("read_state") or initial_read_state(str(payload["id"]), bool(payload.get("has_unread_turn")))),
            last_published_turn=payload.get("last_published_turn", ""),
            project_id=payload.get("project_id"),
            workspace_root=str(payload.get("workspace_root") or ""),
            execution_cwd=inherited_execution_cwd(payload),
            workspace_binding_revision=_normalize_revision(payload.get("workspace_binding_revision")),
            projectless_output_dir=str(payload.get("projectless_output_dir") or ""),
            projectless_browser_root=str(payload.get("projectless_browser_root") or ""),
            visualization_directory_uri=str(payload.get("visualization_directory_uri") or ""),
            git_branch=str(payload.get("git_branch") or ""),
            git_sha=str(payload.get("git_sha") or ""),
            git_origin_url=str(payload.get("git_origin_url") or ""),
            worktree_path=str(payload.get("worktree_path") or ""),
            worktree_repo_root=str(payload.get("worktree_repo_root") or ""),
            git_isolated=bool(payload.get("git_isolated") or False),
            goal=dict(payload.get("goal") or {}),
            parent_conversation_id=str(payload.get("parent_conversation_id") or ""),
            attached_to_thread_id=str(payload.get("attached_to_thread_id") or ""),
            parent_message_index=(
                int(payload["parent_message_index"])
                if payload.get("parent_message_index") is not None
                else None
            ),
            fork_id=str(payload.get("fork_id") or ""),
            branch_kind=str(payload.get("branch_kind") or ""),
            history_base=normalize_history_base(payload.get("history_base")),
            merged_into_conversation_id=str(payload.get("merged_into_conversation_id") or ""),
            merged_at=str(payload.get("merged_at") or ""),
            cli_version=str(payload.get("cli_version") or ""),
            originator=str(payload.get("originator") or ""),
            agent_nickname=str(payload.get("agent_nickname") or ""),
            agent_role=str(payload.get("agent_role") or ""),
        )
