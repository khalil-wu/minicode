/**
 * Conversation lifecycle event types.
 *
 * Domain subset of the WebSocket protocol for events related to conversation
 * management: context window tracking, budget monitoring, conversation
 * CRUD operations, permission management, goal tracking, and LLM model
 * configuration.
 *
 * Keep in lockstep with backend/ws/events.py.
 */

// ──────────────────────────────────────────────────────────────────
// Server event type strings (conversation domain)
// ──────────────────────────────────────────────────────────────────

import type { ProviderRateLimitSnapshot, RuntimeSessionSnapshot, TokenUsageInfoPayload } from "./streaming-types";
import type { ComposerQuote, MessageContextRef } from "../stores/types";

export type ConversationServerEventType =
  // Context lifecycle
  | "context_usage"
  | "context_compacted"
  | "context_forked"
  | "context_ledger"
  | "context_side_query_result"
  | "budget_update"
  | "budget.warning"
  // Conversation runtime
  | "conversation.hydration.updated"
  | "conversation.compaction.updated"
  | "conversation.summary.updated"
  | "thread/readState/changed"
  | "goal.updated"
  | "conversation.list"
  | "conversation.switched"
  | "user_message.queue.updated"
  // LLM settings
  | "llm.model.updated"
  | "model_rerouted";

// ──────────────────────────────────────────────────────────────────
// Client command type strings (conversation domain)
// ──────────────────────────────────────────────────────────────────

export type ConversationClientCommandType =
  // Chat
  | "user_message"
  | "user_message.queue.cancel"
  | "user_message.queue.steer"
  | "user_message.queue.start"
  | "user_message.queue.update"
  | "user_message.queue.add"
  | "user_message.queue.reorder"
  | "interrupt"
  | "ping"
  // Approval flow
  | "approval.file_diff"
  | "read_artifact"
  // Conversation lifecycle
  | "conversation.create"
  | "conversation.switch"
  | "conversation.list"
  | "conversation.clear"
  | "conversation.truncate"
  | "conversation.delete"
  | "conversation.archive"
  | "conversation.unarchive"
  | "conversation.rename"
  | "conversation.pin.set"
  | "conversation.pin.reorder"
  | "sidebar.sort.set"
  | "sidebar.project.reorder"
  | "sidebar.project.thread.reorder"
  | "sidebar.recent.reorder"
  | "conversation.read_state.set"
  | "thread/readState/update"
  | "conversation.project.set"
  | "conversation.memory_mode.set"
  | "memory.reset"
  | "thread/memory/read"
  | "memory/status"
  | "conversation.permission_mode.set"
  | "conversation.agent_mode.set"
  | "conversation.goal.set"
  | "conversation.worktree.cleanup"
  | "conversation.worktree.handoff.preflight"
  | "conversation.worktree.handoff.execute"
  | "conversation.permission.rules.list"
  | "conversation.permission.rules.add"
  | "conversation.permission.rules.remove"
  | "permissions.content_rule.add"
  | "context.compact"
  | "context.fork"
  | "context.ledger"
  | "context.side_query"
  // LLM
  | "llm.model.set"
  | "turn.settings.update"
  | "llm.config.set";

// ──────────────────────────────────────────────────────────────────
// Server event payload types
// ──────────────────────────────────────────────────────────────────

export interface ContextUsageEvent {
  type: "context_usage";
  conversation_id: string;
  used: number;
  limit: number;
  ledger?: Omit<ContextLedgerEvent, "type" | "conversation_id">;
  rate_limits?: ProviderRateLimitSnapshot | null;
  token_info?: TokenUsageInfoPayload | null;
}

export interface ContextCompactedEvent {
  type: "context_compacted";
  conversation_id: string;
  summary: string;
  before_tokens?: number;
  after_tokens?: number;
  retained_categories?: string[];
  ledger?: Omit<ContextLedgerEvent, "type" | "conversation_id">;
  compaction_item_id?: string;
  context_window_state?: Record<string, unknown>;
}

export interface ContextForkedEvent {
  type: "context_forked";
  conversation_id: string;
  fork_id: string;
  message_index: number;
  context_history_index: number;
  history_length: number;
  estimated_tokens: number;
  parent_conversation_id: string;
  branch_created: boolean;
  branch_activated: boolean;
  message_id?: string;
  created_at?: string;
  status?: string;
  branch_conversation_id?: string;
}

export type ContextLedgerCategoryPayload =
  | "system_runtime"
  | "guidelines"
  | "skills"
  | "files_attachments"
  | "history"
  | "tool_results"
  | "memory"
  | "compaction_summaries";

export interface ContextLedgerEntryPayload {
  category: ContextLedgerCategoryPayload;
  label: string;
  estimated_tokens: number;
  item_count: number;
  source_count: number;
  sources: string[];
}

export interface ContextLedgerEvent {
  type: "context_ledger";
  conversation_id: string;
  schema_version: 1;
  estimated_tokens: number;
  actual_tokens: number;
  compaction_count: number;
  native_attachment_tokens: number;
  native_attachment_count: number;
  entries: ContextLedgerEntryPayload[];
}

export interface ContextSideQueryResultEvent {
  type: "context_side_query_result";
  conversation_id: string;
  query: string;
  result: string;
  focus: string;
}

export interface BudgetUpdateEvent {
  type: "budget_update";
  conversation_id: string;
  used: number;
  total: number;
  breakdown: Record<string, number>;
}

export interface BudgetWarningEvent {
  type: "budget.warning";
  conversation_id: string;
  bucket: string;
  percent: number;
  will_compact: boolean;
}

export interface GoalInfo {
  token_budget?: number | null;
  tokens_used?: number;
  time_used_seconds?: number;
  id?: string;
  text?: string;
  status?: "active" | "paused" | string;
  created_at?: string;
  updated_at?: string;
  source?: string;
}

export interface GoalUpdatedEvent {
  type: "goal.updated";
  conversation_id?: string;
  goal: GoalInfo;
  source?: string;
  updated_at?: string;
  revision?: number;
}

export interface ConversationHydrationUpdatedEvent {
  type: "conversation.hydration.updated";
  conversation_id: string;
  is_hydrating: boolean;
}

export interface ConversationCompactionUpdatedEvent {
  type: "conversation.compaction.updated";
  conversation_id: string;
  state: "compacting" | "compacted" | "failed";
  summary: string;
  compaction_item_id?: string;
}

export interface ConversationSummaryUpdatedEvent {
  type: "conversation.summary.updated";
  conversation_id: string;
  summary: string;
  title: string;
  updated_at: string;
  revision?: number;
  has_unread_turn?: boolean;
  read_state?: ThreadReadState;
  thread_source?: string;
  memory_mode: "enabled" | "disabled" | "polluted";
  memory_polluted: boolean;
  memory_pollution_sources: string[];
}

// ──────────────────────────────────────────────────────────────────
// Client command payloads (conversation domain)
// ──────────────────────────────────────────────────────────────────

export interface ConversationTranscriptMessage {
  id?: unknown;
  role?: unknown;
  content?: unknown;
  thinking?: unknown;
  blocks?: unknown;
  tool_calls?: unknown;
  toolCalls?: unknown;
  artifacts?: unknown;
  attachments?: unknown;
  attachmentRefs?: unknown;
  citations?: unknown;
  usage?: unknown;
  timestamp?: unknown;
  [key: string]: unknown;
}

export interface ConversationSummaryPayload {
  id: string;
  ephemeral?: boolean;
  revision?: number;
  conversation_type?: "main" | "side_chat";
  thread_source?: string;
  title?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  memory_mode?: "enabled" | "disabled" | "polluted" | string | null;
  memory_polluted?: boolean;
  memory_pollution_sources?: string[];
  permission_mode?: string | null;
  agent_mode?: "build" | "plan" | "review" | "explore";
  summary?: string | null;
  compaction_state?: string | null;
  message_count?: number;
  archived?: boolean;
  pinned?: boolean;
  pinned_at?: string;
  has_unread_turn?: boolean;
  read_state?: ThreadReadState;
  project_id?: string | null;
  resource_references?: import("./thread-metadata").ThreadResourceReference[];
  archived_at?: string | null;
  workspace_root?: string | null;
  execution_cwd?: string | null;
  projectless_output_dir?: string | null;
  projectless_browser_root?: string | null;
  git_branch?: string | null;
  worktree_path?: string | null;
  worktree_repo_root?: string | null;
  git_isolated?: boolean;
  goal?: GoalInfo | null;
  parent_conversation_id?: string | null;
  attached_to_thread_id?: string | null;
  parent_message_index?: number | null;
  fork_id?: string | null;
  branch_kind?: string | null;
  merged_into_conversation_id?: string | null;
  merged_at?: string | null;
}

export interface ConversationRecordPayload extends ConversationSummaryPayload {
  transcript_page?: { before_message_id: string; has_more: boolean; total_messages: number };
  permission_deny_rules?: string[];
  permission_overrides?: Record<string, string>;
  compaction_summary?: string | null;
  transcript?: ConversationTranscriptMessage[];
  messages?: ConversationTranscriptMessage[];
  context_snapshot?: Record<string, unknown>;
}

export type SidebarSortMode = "manual" | "updated_at";

export interface SidebarOrderPayload {
  revision: number;
  /** Legacy mirrored chat sort mode; new servers also emit chat_sort_mode. */
  sort_mode: SidebarSortMode;
  chat_sort_mode?: SidebarSortMode;
  project_sort_mode?: SidebarSortMode;
  section_sort_modes?: Record<string, SidebarSortMode>;
  project_order: string[];
  project_thread_orders: Record<string, string[]>;
  recent_thread_ids: string[];
}

export interface ConversationListEvent {
  type: "conversation.list";
  inventory_instance_id?: string;
  inventory_revision?: number;
  partial_inventory?: boolean;
  removed_conversation_ids?: string[];
  directory_page?: { next_cursor: string | null; project_cursors?: Record<string, string | null>; append?: boolean; project_key?: string };
  pinned_conversation_ids?: string[];
  pinned_sort_mode?: "manual" | "updated_at";
  sidebar_order?: SidebarOrderPayload;
  sidebar_sections?: import("./thread-metadata").SidebarSection[];
  conversation_id?: string | null;
  active_conversation_id?: string | null;
  conversations?: ConversationSummaryPayload[];
  active_conversation?: ConversationRecordPayload | null;
  session?: RuntimeSessionSnapshot | null;
  snapshot_at?: string;
}

export interface ConversationSwitchedEvent {
  type: "conversation.switched";
  conversation_id?: string | null;
  conversation?: ConversationRecordPayload | null;
  is_hydrating?: boolean;
  authoritative_empty?: boolean;
  context_pending?: boolean;
  capabilities_pending?: boolean;
  capabilities_deferred?: boolean;
  session?: RuntimeSessionSnapshot | null;
  snapshot_at?: string;
}

export interface LlmModelUpdatedEvent {
  type: "llm.model.updated";
  conversation_id?: string | null;
  model?: string | null;
  current_model?: string | null;
  provider?: string | null;
  provider_id?: string | null;
  base_url?: string | null;
  wire_api?: string | null;
  available_models?: string[];
  models_source?: string;
  model_selection_mode?: "default" | "model";
  default_model_selection?: { provider: string; model: string; reasoning_effort: string; conversation_id: string; working_directory: string } | null;
  available_model_options?: { model: string; reasoning_effort_levels: string[]; default_reasoning_effort: string }[];
  reasoning_effort?: string | null;
  configured_reasoning_effort?: string | null;
  effective_reasoning_effort?: string | null;
  reasoning_effort_supported?: boolean;
  reasoning_effort_levels?: string[];
  context_window?: number;
  context_window_source?: string;
  context_window_verified?: boolean;
  max_context_window?: number;
  max_context_window_source?: string;
  max_context_window_verified?: boolean;
  max_output_tokens?: number;
  max_output_tokens_source?: string;
  max_output_tokens_verified?: boolean;
  default_reasoning_effort?: string;
  default_reasoning_summary?: string;
  service_tier?: string | null;
  personality?: string | null;
  working_directory?: string | null;
}

export interface ModelReroutedEvent {
  type: "model_rerouted";
  conversation_id: string;
  message_id?: string;
  turn_id?: string;
  from_model: string;
  to_model: string;
  reason?: string;
}

export interface UserMessageQueueUpdatedEvent {
  type: "user_message.queue.updated";
  status: "queued" | "dequeued" | "cancelled";
  conversation_id: string;
  message_id: string;
  user_message_id?: string;
  position?: number;
  paused?: boolean;
  reason?: string;
  target_message_id?: string;
  turn_mode?: "follow_up" | "steer";
  input?: { content: string; attachments?: Record<string, unknown>[]; display_content?: string; user_message_format?: "plain" | "markdown"; metadata?: Record<string, unknown>;
    context_refs?: MessageContextRef[]; quoted_message?: ComposerQuote | null; code_review?: import("./code-review-types").CodeReviewScope; async_request_id?: string };
}

export interface UserMessageQueueUpdateCommand {
  type: "user_message.queue.update";
  conversation_id: string;
  message_id: string;
  content: string;
  attachments?: Record<string, unknown>[];
  display_content?: string;
  user_message_format?: "plain" | "markdown";
  context_refs?: MessageContextRef[];
  quoted_message?: ComposerQuote | null;
  code_review?: import("./code-review-types").CodeReviewScope;
  async_request_id?: string;
}

export type UserMessageQueueAddCommand = Omit<UserMessageQueueUpdateCommand, "type"> & {
  type: "user_message.queue.add";
  user_message_id: string;
  replaces_message_id?: string;
};

export interface UserMessageQueueReorderCommand {
  type: "user_message.queue.reorder";
  conversation_id: string;
  message_ids: string[];
}

type AppInputJsonValue = string | number | boolean | null | AppInputJsonValue[] | AppInputJsonObject;
type AppInputJsonObject = { [key: string]: AppInputJsonValue };

/** Native vO.message; the host validates source identity and supported images. */
export interface UntrustedAppMessage {
  source: "mcp_app" | "visualization";
  sourceId: string;
  text: string;
  imageUrls?: string[];
  structuredContent?: AppInputJsonObject;
}

type McpAppContentAnnotations = {
  audience?: ("user" | "assistant")[];
  priority?: number;
  lastModified?: string;
};
type McpAppContentMetadata = { annotations?: McpAppContentAnnotations; _meta?: AppInputJsonObject };
type McpAppModelContextContent = McpAppContentMetadata & (
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string; _meta?: AppInputJsonObject }
      & ({ text: string } | { blob: string }) }
  | { type: "resource_link"; name: string; title?: string; uri: string; description?: string;
      mimeType?: string; size?: number;
      icons?: { src: string; mimeType?: string; sizes?: string[]; theme?: "light" | "dark" }[] }
);

interface McpAppModelContextAttachmentBase {
  kind?: "context" | "message";
  untrusted: boolean;
  server?: string;
  composerAttachmentLayout?: "card" | "pill";
  composerIcon?: { alt?: string; knownAppId?: string | null; logoDarkUrl?: string | null; logoUrl?: string | null };
  composerLabel?: string;
  composerTitle?: string;
  sourceName?: string;
  id: string;
  modelContextUpdateId?: string;
  showInComposer?: boolean;
  structuredContent?: AppInputJsonObject;
  title?: string;
}

/** Native vD/vM: raw text/images or structured MCP content, with host normalization. */
export type McpAppModelContextAttachment = McpAppModelContextAttachmentBase & (
  | { imageAttachments: { src: string }[]; text: string | null; content?: never }
  | { content: McpAppModelContextContent[]; imageAttachments?: never; text?: never }
);

export interface UserMessageCommand {
  async_request_id?: string;
  type: "user_message";
  content: string;
  display_content?: string;
  user_message_format?: "plain" | "markdown";
  context_refs?: MessageContextRef[];
  quoted_message?: ComposerQuote | null;
  conversation_id?: string;
  workspace_root?: string;
  primary_file?: string;
  active_tab_path?: string;
  permission_mode?: "plan" | "confirm" | "bypass" | "auto";
  agent_mode?: "build" | "plan" | "review" | "explore" | "subagent" | string;
  code_review?: import("./code-review-types").CodeReviewScope;
  attachments?: Record<string, unknown>[];
  untrusted_app_message?: UntrustedAppMessage;
  mcp_app_model_context_attachments?: McpAppModelContextAttachment[];
  skills?: { name: string; path: string }[];
  plugins?: { config_name: string; path: string }[];
  assistant_message_id?: string;
  user_message_id?: string;
  retry_from_message_id?: string;
  turn_trigger?: "edit_user_message";
  queue_if_busy?: boolean;
  streaming_behavior?: "follow_up" | "steer";
  expected_turn_id?: string;
}

export interface UserMessageQueueCancelCommand {
  type: "user_message.queue.cancel";
  conversation_id: string;
  message_id: string;
  user_message_id?: string;
  /** The removed input can still be edited, restored, or moved to a side chat. */
  preserve_attachments?: boolean;
}

export interface UserMessageQueueSteerCommand {
  type: "user_message.queue.steer";
  conversation_id: string;
  message_id: string;
  user_message_id?: string;
  expected_turn_id: string;
}

export interface UserMessageQueueStartCommand {
  type: "user_message.queue.start";
  conversation_id: string;
  message_id: string;
  user_message_id?: string;
}

export interface InterruptCommand {
  type: "interrupt";
  conversation_id?: string;
  turn_id?: string;
  message_id?: string;
  task_id?: string;
}

export interface PingCommand {
  type: "ping";
}

export interface ReadArtifactCommand {
  type: "read_artifact";
  artifact_id: string;
  conversation_id: string;
  request_id: string;
  purpose?: "preview" | "attachment";
}

export interface ConversationCreateCommand {
  activate?: boolean;
  sidebar_section_id?: string;
  type: "conversation.create";
  conversation_id?: string;
  title?: string;
  conversation_type?: "main" | "side_chat";
  source_conversation_id?: string;
  git_isolated?: boolean;
  base_branch?: string;
  workspace_root?: string;
  execution_cwd?: string;
  projectless_base?: string;
  initial_prompt?: string;
  official_connection_id?: string;
  official_model?: string;
  official_reasoning_effort?: string;
  permission_mode?: "plan" | "confirm" | "bypass" | "auto";
  agent_mode?: "build" | "plan" | "review" | "explore";
  ephemeral?: boolean;
  memory_mode?: "enabled" | "disabled";
  use_memories?: boolean;
  environment_name?: string;
  include_uncommitted?: boolean;
  remote_host_id?: string;
}

export interface ConversationSwitchCommand {
  type: "conversation.switch";
  conversation_id: string;
  defer_runtime_capabilities?: boolean;
}

export interface ConversationClearCommand {
  type: "conversation.clear";
  conversation_id?: string;
}

export interface ConversationTruncateCommand {
  type: "conversation.truncate";
  conversation_id: string;
  truncate_before_message_id: string;
  retained_message_ids?: string[];
}

/**
 * Fork a conversation from a visible transcript message.
 *
 * `message_id` is the authoritative selector. `message_index` is retained
 * only as a compatibility hint for older clients and test fixtures; the
 * backend resolves the stable id against the persisted transcript before
 * choosing the model-context boundary.
 */
/**
 * Request a manual context compaction for a conversation. The backend
 * handler (`handle_context_compact`) consumes `conversation_id` and the
 * optional `focus` hint, returning a `command.result` for `context.compact`.
 */
export interface ContextCompactCommand {
  type: "context.compact";
  conversation_id?: string;
  focus?: string;
}

export interface ContextForkCommand {
  type: "context.fork";
  conversation_id?: string;
  workspace_root?: string;
  message_id?: string;
  message_index?: number;
  create_branch?: boolean;
  activate?: boolean;
}

export interface ConversationDeleteCommand {
  type: "conversation.delete";
  conversation_id: string;
  cleanup_worktree?: boolean;
  force?: boolean;
  client_resource_cleanup?: boolean;
  storage_review?: Record<string, unknown>;
  require_archived?: boolean;
}

export interface ConversationWorktreeCleanupCommand {
  type: "conversation.worktree.cleanup";
  conversation_id: string;
  force?: boolean;
}

export interface ConversationWorktreeHandoffPreflightCommand {
  type: "conversation.worktree.handoff.preflight";
  conversation_id: string;
  target: "local" | "worktree";
  dirty_action?: "block" | "stash";
  local_branch?: string;
}

export interface ConversationWorktreeHandoffExecuteCommand {
  type: "conversation.worktree.handoff.execute";
  conversation_id: string;
  target: "local" | "worktree";
  fingerprint: string;
  dirty_action?: "block" | "stash";
  local_branch?: string;
}

export interface ConversationArchiveCommand {
  type: "conversation.archive" | "conversation.unarchive";
  conversation_id: string;
  archived?: boolean;
  client_resource_cleanup?: boolean;
  archive_navigation?: "home";
  restore_pin?: boolean;
  before_conversation_id?: string | null;
}

export interface ConversationRenameCommand {
  type: "conversation.rename";
  conversation_id: string;
  title: string;
}

export interface ConversationPinSetCommand {
  type: "conversation.pin.set";
  conversation_id: string;
  pinned: boolean;
  before_conversation_id?: string | null;
  restore_section_id?: string | null;
  before_section_item_key?: string | null;
  previous_section_item_keys?: string[];
}

export interface ConversationPinReorderCommand {
  type: "conversation.pin.reorder";
  moved_conversation_id: string;
  before_conversation_id: string | null;
  visible_conversation_ids: string[];
}

export type SidebarSortSetCommand = {
  type: "sidebar.sort.set";
  mode: "manual" | "updated_at";
} & (
  | { scope: "pinned"; project_thread_seeds?: never; section_id?: never }
  | { scope: "projects"; project_thread_seeds: Record<string, string[]>; section_id?: never }
  | { scope: "chats"; project_thread_seeds?: never; section_id?: never }
  | { scope: "section"; section_id: string; project_thread_seeds?: never }
  | { scope?: never; project_thread_seeds: Record<string, string[]>; section_id?: never }
);

export interface SidebarProjectReorderCommand {
  type: "sidebar.project.reorder";
  moved_project_id: string;
  before_project_id: string | null;
  visible_project_ids: string[];
}

export interface SidebarThreadReorderCommand {
  type: "sidebar.project.thread.reorder" | "sidebar.recent.reorder";
  project_id?: string;
  moved_conversation_id: string;
  before_conversation_id: string | null;
  visible_conversation_ids: string[];
}

export interface ConversationReadStateSetCommand {
  type: "conversation.read_state.set";
  conversation_id: string;
  has_unread_turn: boolean;
  expected_revision: string;
}

export interface ThreadReadState {
  firstUnread: { type: "threadStart" } | { type: "turn"; turnId: string } | null;
  revision: string;
}

export interface ThreadReadStateChangedEvent {
  type: "thread/readState/changed";
  conversation_id: string;
  threadId: string;
  readState: ThreadReadState;
  revision?: number;
}

export interface ThreadReadStateUpdateCommand {
  type: "thread/readState/update";
  threadId: string;
  operation: { type: "read" | "unread" };
  expectedRevision: string;
}

export interface ConversationProjectSetCommand {
  type: "conversation.project.set";
  conversation_id: string;
  project_id: string;
}

export interface ConversationMemoryModeSetCommand {
  type: "conversation.memory_mode.set";
  conversation_id?: string;
  memory_mode: "enabled" | "disabled";
}

export interface ConversationAgentModeSetCommand {
  type: "conversation.agent_mode.set";
  conversation_id: string;
  agent_mode: "build" | "plan" | "review" | "explore";
}

export interface MemoryResetCommand {
  type: "memory.reset";
  confirmed: true;
}

export interface ThreadMemoryReadCommand {
  type: "thread/memory/read";
  threadId: string;
}

export interface MemoryStatusCommand {
  type: "memory/status";
  minConsolidatedThreads?: number;
}

export interface ConversationGoalSetCommand {
  type: "conversation.goal.set";
  conversation_id?: string;
  action?: "set" | "show" | "status" | "inspect" | "pause" | "resume" | "clear" | "delete" | "reset" | string;
  text?: string;
  goal?: string;
  status?: "active" | "paused" | "blocked" | "usage_limited" | "budget_limited" | "complete";
  token_budget?: number | null;
  source?: string;
}

export interface LlmModelSetCommand {
  type: "llm.model.set";
  conversation_id?: string;
  model?: string;
  selection_mode?: "default" | "model";
  reasoning_effort?: string;
}

export interface TurnSettingsUpdateCommand {
  type: "turn.settings.update";
  conversation_id: string;
  turn_id: string;
  model?: string;
  effort?: string;
  service_tier?: string | null;
}

export interface LlmConfigSetCommand {
  type: "llm.config.set";
  conversation_id?: string;
  provider?: string;
  api_key?: string;
  base_url?: string;
  model?: string;
  service_tier?: string | null;
  personality?: string | null;
  [key: string]: unknown;
}
