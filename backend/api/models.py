"""Pydantic request/response models shared across route modules."""

from __future__ import annotations

import time
from copy import deepcopy
from typing import Any, ClassVar, Literal

from pydantic import BaseModel, Field


class ChatRequest(BaseModel):
    """Chat request payload."""
    message: str = Field(min_length=1)
    # Durable owner used by the REST admission fence. An empty value keeps
    # simple anonymous calls independent from conversation-scoped turns.
    conversation_id: str = Field(default="", min_length=0)
    # Caller-owned iteration bound. Omitting the field inherits the configured
    # server value; zero explicitly means no host iteration ceiling.
    max_iterations: int | None = Field(default=None, ge=0)


class ToolCallRecord(BaseModel):
    """Tool call record payload (REST projection of backend.agent.state.ToolCallRecord)."""

    tool_name: str
    tool_call_id: str = ""
    tool_input: dict[str, Any] = Field(default_factory=dict)
    tool_output: str | None = None
    artifact_id: str | None = None
    artifact_kind: str | None = None
    artifact_media_type: str | None = None
    artifact_bytes: int | None = None
    status: str = "success"
    error_kind: str | None = None
    user_summary: str | None = None
    developer_detail: str | None = None
    recoverable: bool = True
    projection: str | None = None
    model_observation: str | None = None
    delegations: list[dict[str, Any]] = Field(default_factory=list)
    command_actions: list[dict[str, str]] = Field(default_factory=list)
    terminal_interactions: list[dict[str, Any]] = Field(default_factory=list)
    stdout_preview: str | None = None
    stderr_preview: str | None = None
    exit_code: int | None = None
    recipient_id: str | None = None
    recipient_ids: list[str] = Field(default_factory=list)

    # Internal evidence/diagnostics that stay out of the REST surface. The
    # drift-guard test pins this set against the internal dataclass fields.
    NOT_PROJECTED_FIELDS: ClassVar[frozenset[str]] = frozenset({
        "source_url",
        "extraction_status",
        "content_preview",
        "evidence_type",
        "provider",
        "provider_error_type",
        "turn_id",
        "iteration_id",
        "request_digest",
        "cleanup_receipt",
        # Background-command bookkeeping. The renderer reads command state from
        # the terminal/notice event stream, and the only consumers of these are
        # internal: the post-compaction command restore reads record.command_id
        # and record.output_cursor to rebuild the model's next_cursor.
        "command_id",
        "output_cursor",
        # How the call was sourced (direct, nested, code mode, …). Provenance
        # for the runtime, not part of the transcript contract.
        "call_source",
        # Completed event snapshot used for internal replay/reconciliation.
        # REST exposes the call identity and curated fields, not this payload.
        "result_payload",
        # Host-only wrapper marker. Private model evidence never enters REST.
        "private_model_only",
    })

    @classmethod
    def from_internal(cls, record: Any) -> "ToolCallRecord":
        from backend.conversations.public_projection import project_public_tool_call

        return cls(
            tool_name=record.tool_name,
            tool_call_id=record.tool_call_id,
            tool_input=deepcopy(record.tool_input),
            tool_output=record.tool_output,
            artifact_id=record.artifact_id,
            artifact_kind=record.artifact_kind,
            artifact_media_type=record.artifact_media_type,
            artifact_bytes=record.artifact_bytes,
            status=str(record.status),
            error_kind=record.error_kind,
            user_summary=record.user_summary,
            developer_detail=record.developer_detail,
            recoverable=record.recoverable,
            projection=record.projection,
            model_observation=record.model_observation,
            delegations=project_public_tool_call({"delegations": record.delegations})["delegations"],
            command_actions=project_public_tool_call({"command_actions": record.command_actions}).get("commandActions", []),
            terminal_interactions=project_public_tool_call(
                {"terminal_interactions": record.terminal_interactions}
            ).get("terminalInteractions", []),
            stdout_preview=record.stdout_preview,
            stderr_preview=record.stderr_preview,
            exit_code=record.exit_code,
            recipient_id=record.recipient_id,
            recipient_ids=list(record.recipient_ids),
        )


class ChatResponse(BaseModel):
    """Chat response payload."""
    reply: str
    stopped_reason: str
    status: Literal["completed", "partial", "cancelled", "failed"] = "completed"
    errors: list[str] = Field(default_factory=list)
    iterations: int
    tool_calls: list[ToolCallRecord] = Field(default_factory=list)
    lifecycle_cleanup_receipts: dict[str, dict[str, Any]] = Field(default_factory=dict)
    lifecycle_cleanup_pending_count: int = 0


class UploadResponse(BaseModel):
    """Uploaded document metadata for the active session."""

    conversation_id: str
    file_name: str
    doc_id: str
    artifact_id: str
    attachment: dict[str, Any]


class OpenAISettingsPayload(BaseModel):
    profile_id: str = ""
    display_name: str = Field(default="", max_length=256)
    api_key: str = Field(default="", repr=False)
    headers: dict[str, str] = Field(default_factory=dict, repr=False)
    auth_header: bool = False
    base_url: str = ""
    model: str = ""
    small_fast_model: str = ""
    available_models: list[str] = Field(default_factory=list)
    models_source: str = ""
    model_metadata: dict[str, dict[str, Any]] = Field(default_factory=dict)
    model_labels: dict[str, str] = Field(default_factory=dict)
    reasoning_effort: str = ""
    responses_reasoning_summary: str = "off"
    max_tokens: int = Field(default=0, ge=0)
    wire_api: str = "responses"
    proxy_mode: Literal["inherit", "direct"] = "inherit"
    prompt_cache_retention: str = ""
    reasoning_effort_levels: list[str] = Field(default_factory=list)
    image_mode: Literal["disabled", "inherit", "custom"] = "inherit"
    image_api_key: str = Field(default="", repr=False)
    image_base_url: str = ""
    image_model: str = ""
    image_size: str = "1024x1024"
    image_quality: str = ""


class AnthropicSettingsPayload(BaseModel):
    profile_id: str = ""
    display_name: str = Field(default="", max_length=256)
    api_key: str = Field(default="", repr=False)
    headers: dict[str, str] = Field(default_factory=dict, repr=False)
    auth_header: bool = False
    base_url: str = ""
    model: str = ""
    small_fast_model: str = ""
    available_models: list[str] = Field(default_factory=list)
    models_source: str = ""
    model_metadata: dict[str, dict[str, Any]] = Field(default_factory=dict)
    model_labels: dict[str, str] = Field(default_factory=dict)
    reasoning_effort: str = ""
    reasoning_effort_levels: list[str] = Field(default_factory=list)
    max_tokens: int = Field(default=8000, ge=0)
    thinking_budget: int = Field(default=0, ge=0)
    proxy_mode: Literal["inherit", "direct"] = "inherit"
    image_mode: Literal["disabled", "inherit", "custom"] = "inherit"
    image_api_key: str = Field(default="", repr=False)
    image_base_url: str = ""
    image_model: str = ""
    image_size: str = "1024x1024"
    image_quality: str = ""


class CustomSettingsPayload(BaseModel):
    profile_id: str = ""
    aws: dict[str, Any] | None = Field(default=None, repr=False)
    display_name: str = Field(default="", max_length=256)
    api_key: str = Field(default="", repr=False)
    headers: dict[str, str] = Field(default_factory=dict, repr=False)
    auth_header: bool = False
    base_url: str = ""
    model: str = ""
    small_fast_model: str = ""
    available_models: list[str] = Field(default_factory=list)
    models_source: str = ""
    model_metadata: dict[str, dict[str, Any]] = Field(default_factory=dict)
    model_labels: dict[str, str] = Field(default_factory=dict)
    reasoning_effort: str = ""
    responses_reasoning_summary: str = "off"
    max_tokens: int = Field(default=0, ge=0)
    thinking_budget: int = Field(default=0, ge=0)
    wire_api: str = "chat"
    proxy_mode: Literal["inherit", "direct"] = "inherit"
    prompt_cache_retention: str = ""
    reasoning_effort_levels: list[str] = Field(default_factory=list)
    image_mode: Literal["disabled", "inherit", "custom"] = "inherit"
    image_api_key: str = Field(default="", repr=False)
    image_base_url: str = ""
    image_model: str = ""
    image_size: str = "1024x1024"
    image_quality: str = ""


class OSSSettingsPayload(BaseModel):
    display_name: str = Field(default="", max_length=256)
    api_key: str = Field(default="", repr=False)
    headers: dict[str, str] = Field(default_factory=dict, repr=False)
    base_url: str = ""
    model: str = ""
    available_models: list[str] = Field(default_factory=list)
    models_source: str = ""
    model_metadata: dict[str, dict[str, Any]] = Field(default_factory=dict)
    model_labels: dict[str, str] = Field(default_factory=dict)
    reasoning_effort: str = ""
    wire_api: str = "responses"
    proxy_mode: Literal["inherit", "direct"] = "inherit"


class GCPSettingsPayload(BaseModel):
    display_name: str = Field(default="", max_length=256)
    project_id: str = ""
    location: str = ""
    base_url: str = ""
    model: str = ""
    available_models: list[str] = Field(default_factory=list)
    auth_mode: Literal["adc", "command", "credentials_file"] = "adc"
    credentials_path: str = Field(default="", repr=False)
    reasoning_effort: str = ""
    proxy_mode: Literal["inherit", "direct"] = "inherit"
    headers: dict[str, str] = Field(default_factory=dict, repr=False)


class OSSModelPrepareRequest(BaseModel):
    provider: Literal["ollama", "lmstudio"] = "ollama"
    model: str = ""
    pull_if_missing: bool = False
    preload: bool = False


class LLMSettingsUpdateRequest(BaseModel):
    provider: str = "custom"
    profile_id: str = ""
    profile_mode: Literal["create", "edit", "activate"] | None = None
    openai: OpenAISettingsPayload = Field(default_factory=OpenAISettingsPayload)
    anthropic: AnthropicSettingsPayload = Field(default_factory=AnthropicSettingsPayload)
    custom: CustomSettingsPayload = Field(default_factory=CustomSettingsPayload)
    gcp: GCPSettingsPayload = Field(default_factory=GCPSettingsPayload)
    ollama: OSSSettingsPayload = Field(default_factory=OSSSettingsPayload)
    lmstudio: OSSSettingsPayload = Field(default_factory=OSSSettingsPayload)
    confirm_sensitive_change: bool = False
    validation_mode: Literal["create", "edit"] | None = None


class LLMProviderHistoryDeleteRequest(BaseModel):
    provider: str = "custom"
    replacement_profile_id: str | None = None
    provider_id: str = ""
    profile_id: str = ""
    base_url: str = ""
    model: str = ""
    wire_api: str = ""
    clear_api_key: bool = True
    confirm_sensitive_change: bool = False


class MCPConfigUpdateRequest(BaseModel):
    content: str = Field(min_length=1)
    reload: bool = True
    confirm_sensitive_change: bool = False


class FeatureFlagsUpdateRequest(BaseModel):
    flags: dict[str, bool | None] = Field(default_factory=dict)


class PersonalizationUpdateRequest(BaseModel):
    instructions: str = ""


class SkillInstallRequest(BaseModel):
    skill_name: str = Field(min_length=1)


class SkillImportRequest(BaseModel):
    source_path: str = Field(min_length=1)
    expected_revision: str | None = Field(default=None, pattern="^[0-9a-f]{64}$")


class PluginStateUpdateRequest(BaseModel):
    enabled: bool
    workspace_root: str | None = None


class PluginImportRequest(BaseModel):
    source_path: str = Field(min_length=1)
    overwrite: bool = False
    marketplace: str = Field(default="local", min_length=1)


class PluginValidateRequest(BaseModel):
    source_path: str = Field(min_length=1)


class PluginPackageRequest(BaseModel):
    source_path: str = Field(min_length=1)
    output_dir: str | None = None


class PluginMarketplaceRequest(BaseModel):
    name: str = ""
    source: dict[str, Any] | str
    ref_name: str | None = None
    sparse_paths: list[str] | None = None
    workspace_root: str | None = None


class PluginMarketplaceRefreshRequest(BaseModel):
    name: str = Field(min_length=1)


class PluginInstallRequest(BaseModel):
    source_path: str = ""
    overwrite: bool = False
    marketplace: str = Field(default="local", min_length=1)
    plugin_name: str | None = Field(default=None, min_length=1)
    refresh_marketplace: bool = True
    workspace_root: str | None = None


class LLMModelsRefreshResponse(BaseModel):
    provider: str
    provider_id: str
    models: list[str] = Field(default_factory=list)
    selected_model: str = ""
    proxy_mode: Literal["inherit", "direct"] = "inherit"
    source: str = "preset"
    source_message: str = ""
    cache_status: str | None = None
    status_code: int | None = None
    failure_kind: str = ""
    retryable: bool = False
    message: str = ""
    hint: str = ""
    model_metadata: dict[str, dict[str, Any]] = Field(default_factory=dict)
    reasoning_effort_levels: list[str] = Field(default_factory=list)
    configured_reasoning_effort: str = ""
    effective_reasoning_effort: str = ""
    reasoning_effort_supported: bool = False
    context_window: int = 0
    context_window_source: str = ""
    context_window_verified: bool = False
    max_context_window: int = 0
    max_context_window_source: str = ""
    max_context_window_verified: bool = False
    max_output_tokens: int = 0
    max_output_tokens_source: str = ""
    max_output_tokens_verified: bool = False
    default_reasoning_effort: str = ""
    default_reasoning_summary: str = ""
    generated_at: float = Field(default_factory=time.time)


class GoalImageAttachmentInput(BaseModel):
    artifact_id: str | None = None
    filename: str | None = None
    media_type: str | None = None
    data_url: str | None = None
    url: str | None = None
    contents_base64: str | None = None


class GoalPastedTextAttachmentInput(BaseModel):
    artifact_id: str | None = None
    filename: str | None = None
    contents_base64: str | None = None
    content: str | None = None


class GoalMaterializeRequest(BaseModel):
    session_id: str = Field(min_length=1)
    conversation_id: str = Field(min_length=1)
    objective: str = ""
    image_attachments: list[GoalImageAttachmentInput] = Field(default_factory=list)
    pasted_text_attachments: list[GoalPastedTextAttachmentInput] = Field(default_factory=list)


class GoalMaterializeResponse(BaseModel):
    objective: str
    attachment_directory: str | None = None


class GoalResolveRequest(BaseModel):
    session_id: str = Field(min_length=1)
    conversation_id: str = Field(min_length=1)
    objective: str = Field(min_length=1)


class GoalResolveResponse(BaseModel):
    objective: str
    materialized: bool = False
    path: str | None = None


class GoalCleanupRequest(BaseModel):
    session_id: str = Field(min_length=1)
    conversation_id: str = Field(min_length=1)
    attachment_directory: str = Field(min_length=1)


class GoalCleanupResponse(BaseModel):
    removed: bool
