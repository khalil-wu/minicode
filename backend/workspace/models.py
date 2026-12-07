from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_serializer


class WorkspaceExecutionIdentity(BaseModel):
    environment_id: str | None = None
    path_uri: str | None = None
    conversation_id: str | None = None
    session_id: str | None = None

    @model_serializer(mode="wrap")
    def serialize_identity(self, handler):
        payload = handler(self)
        for name in ("environment_id", "path_uri", "conversation_id", "session_id", "read_only", "encoding", "byte_hash"):
            if payload.get(name) is None:
                payload.pop(name, None)
        return payload


class WorkspaceTreeEntry(WorkspaceExecutionIdentity):
    name: str
    path: str
    is_dir: bool
    size_bytes: int | None = None
    modified_at: str
    has_children: bool = False


class WorkspaceTreeResponse(WorkspaceExecutionIdentity):
    workspace_root: str
    requested_path: str
    entries: list[WorkspaceTreeEntry] = Field(default_factory=list)


class WorkspaceSearchResultResponse(WorkspaceExecutionIdentity):
    path: str
    name: str
    score: float
    matched_indices: list[int] = Field(default_factory=list)
    kind: str = "file"


class WorkspaceSearchResponse(WorkspaceExecutionIdentity):
    query: str
    results: list[WorkspaceSearchResultResponse] = Field(default_factory=list)
    empty_reason: str | None = None


class WorkspaceFileResponse(WorkspaceExecutionIdentity):
    read_only: bool | None = None
    workspace_root: str
    path: str
    name: str
    content: str
    content_hash: str
    encoding: str | None = None
    byte_hash: str | None = None
    size_bytes: int
    modified_at: str
    language_hint: str


ProjectIndexFileKind = Literal["source", "config", "package", "declaration"]


class WorkspaceProjectIndexFile(WorkspaceFileResponse):
    kind: ProjectIndexFileKind


class WorkspaceProjectIndexIssue(BaseModel):
    path: str
    status_code: int
    message: str


class WorkspaceProjectIndexResponse(WorkspaceExecutionIdentity):
    workspace_root: str
    files: list[WorkspaceProjectIndexFile]
    dependency_paths: list[str] | None = None
    revision: int | None = None
    index_instance_id: str | None = None
    base_revision: int | None = None
    removed_paths: list[str] = Field(default_factory=list)
    complete: bool
    issues: list[WorkspaceProjectIndexIssue]


class WorkspaceFileUpdateRequest(BaseModel):
    path: str = Field(min_length=1)
    content: str


class WorkspaceFileCompareWriteRequest(BaseModel):
    path: str = Field(min_length=1)
    expected_hash: str = ""
    content: str
    encoding: str | None = None
    source_encoding: str | None = None
    expected_byte_hash: str | None = None


class WorkspaceDirectoryCreateRequest(BaseModel):
    path: str = Field(min_length=1)


class WorkspacePathRenameRequest(BaseModel):
    path: str = Field(min_length=1)
    new_path: str = Field(min_length=1)


class WorkspacePathCopyRequest(BaseModel):
    path: str = Field(min_length=1)
    new_path: str = Field(min_length=1)


class WorkspacePathResponse(WorkspaceExecutionIdentity):
    workspace_root: str
    path: str
    name: str
    is_dir: bool
    size_bytes: int | None = None
    modified_at: str | None = None


class WorkspaceDeleteResponse(WorkspaceExecutionIdentity):
    workspace_root: str
    path: str
    deleted: bool = True
    is_dir: bool


class WorkspaceGitWorktreeEntryResponse(WorkspaceExecutionIdentity):
    path: str
    branch: str
    commit: str
    is_main: bool = False
    is_current: bool = False
    is_detached: bool = False
    is_isolated: bool = False
    can_remove: bool = False


class WorkspaceGitWorktreeResponse(WorkspaceExecutionIdentity):
    is_git_repo: bool | None = None
    is_worktree: bool = False
    current_path: str = ""
    main_repo_path: str | None = None
    current_branch: str | None = None
    common_git_dir: str | None = None
    worktree_count: int = 0
    worktrees: list[WorkspaceGitWorktreeEntryResponse] = Field(default_factory=list)
    error: str | None = None


class WorkspaceGitWorktreeSwitchRequest(BaseModel):
    path: str = Field(min_length=1)


class WorkspaceGitWorktreeRemoveResponse(BaseModel):
    removed: bool
    path: str
    branch: str = ""
    snapshot_id: str | None = None
    snapshot_ref: str | None = None
    error: str | None = None


class WorktreeSnapshotEntryResponse(BaseModel):
    id: str
    conversation_id: str = ""
    branch: str = ""
    original_path: str = ""
    snapshot_sha: str = ""
    snapshot_ref: str = ""
    label: str = ""
    created_at: str = ""


class WorkspaceGitWorktreeSnapshotsResponse(BaseModel):
    snapshots: list[WorktreeSnapshotEntryResponse] = Field(default_factory=list)
    error: str | None = None


class WorkspaceGitWorktreeRestoreRequest(BaseModel):
    snapshot_id: str = Field(min_length=1)
    dest: str | None = None


class WorkspaceGitWorktreeRestoreResponse(BaseModel):
    restored: bool
    snapshot_id: str
    path: str = ""
    branch: str = ""
    error: str | None = None


class ProjectImportRequest(BaseModel):
    """项目导入请求"""
    path: str = Field(min_length=1, description="项目根目录路径")


class ProjectImportResponse(BaseModel):
    """项目导入响应"""
    success: bool
    project: dict = Field(default_factory=dict, description="项目元数据")
    summary: str = Field(default="", description="项目摘要（用于 system prompt）")
    file_count: int = Field(default=0, description="文件数量")


class WorkspaceMetadata(BaseModel):
    """工作区元信息（产品级）"""
    path: str
    name: str
    project_type: str | None = None  # python, node, rust, go, etc.
    is_git_repo: bool = False
    is_worktree: bool = False
    main_repo_path: str | None = None
    current_branch: str | None = None
    last_accessed: str | None = None  # ISO 8601 timestamp


class FileTreeNode(BaseModel):
    """文件树节点（产品级）"""
    name: str
    path: str
    type: str  # "file" | "directory"
    size: int | None = None
    modified: str | None = None  # ISO 8601 timestamp
    git_status: str | None = None  # "modified", "added", "deleted", "untracked", etc.
    children: list["FileTreeNode"] = Field(default_factory=list)
    is_expanded: bool = False


class GitStatus(BaseModel):
    """Git 状态（产品级）"""
    current_branch: str
    is_clean: bool
    ahead: int = 0
    behind: int = 0
    staged: list[str] = Field(default_factory=list)
    modified: list[str] = Field(default_factory=list)
    untracked: list[str] = Field(default_factory=list)
    deleted: list[str] = Field(default_factory=list)
