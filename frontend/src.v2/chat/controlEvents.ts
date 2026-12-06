import { useAppStore } from "../stores";
import type {
  ApprovalFileDiffEvent,
  ControlRequestEvent,
  ServerEvent,
} from "../protocol/events";
import type { DiffReviewState, PendingApproval, PendingAskUserOption, PendingDiffReview } from "../stores/types";
import { diffFilePathsEqual } from "./diffReviewState";
import { dirtyEditorFiles } from "../stores/shared-helpers";
import { desktop, desktopNotificationConversationVisible, embeddedBrowserCloseConversation, embeddedBrowserList, isDesktop, ptyKillConversation, ptyList } from "../desktop/runtime";
import { sendPromptResponseCommand } from "../protocol/ws-outbox";
import { pushToast } from "../overlays/ToastContainer";
import { isReplayedEvent } from "../protocol/events";
import { pendingPromptMatchesOwner } from "../lib/pending-prompts";
import { isDotNotificationsEnabled, notifyDotAlert } from "./completionNotifications";

const respondToResourceCleanup = async (event: ControlRequestEvent): Promise<void> => {
  if (event.request.subtype !== "conversation_resources_cleanup") return;
  let response: Record<string, unknown>;
  try {
    const archiving = event.request.operation === "archive";
    if (!isDesktop() && !archiving) throw new Error("桌面资源连接已断开，任务已保留。");
    if (!archiving) {
      const dirty = dirtyEditorFiles(useAppStore.getState(), event.request.workspace_root);
      if (dirty.length) throw new Error(`请先保存未保存的文件，再删除任务：${dirty.join("、")}`);
    }
    if (isDesktop()) {
      await Promise.all([
        archiving ? ptyKillConversation(event.conversation_id, true) : ptyKillConversation(event.conversation_id),
        embeddedBrowserCloseConversation(event.conversation_id),
      ]);
      const [terminals, browsers] = await Promise.all([
        ptyList(event.conversation_id),
        embeddedBrowserList(event.conversation_id),
      ]);
      if (terminals.some((terminal) => terminal.isAlive !== false) || browsers?.length) {
        throw new Error("本地终端或浏览器尚未关闭，任务已保留。");
      }
    }
    response = { action: "approve" };
  } catch (error) {
    response = { action: "reject", guidance: error instanceof Error ? error.message : String(error) };
  }
  await sendPromptResponseCommand({
    type: "control_response",
    request_id: event.request_id,
    conversation_id: event.conversation_id,
    response: { subtype: "success", response },
  });
};

const eventConversationId = (e: ServerEvent): string | undefined => {
  const conversationId = (e as unknown as { conversation_id?: unknown }).conversation_id;
  if (typeof conversationId === "string" && conversationId.trim()) return conversationId.trim();
  return undefined;
};

export interface ConversationAttentionTarget {
  requestId: string;
  turnId?: string;
  kind: "permission" | "question";
}

const attentionTargetByConversation = new Map<string, ConversationAttentionTarget>();

export const rememberConversationAttentionTarget = (
  conversationId: string,
  target: ConversationAttentionTarget,
): void => {
  const cid = conversationId.trim();
  const reqId = target.requestId.trim();
  if (!cid || !reqId) return;
  attentionTargetByConversation.set(cid, { ...target, requestId: reqId });
};

export const latestConversationAttentionTarget = (conversationId: string): ConversationAttentionTarget | undefined =>
  attentionTargetByConversation.get(conversationId.trim());

export const clearConversationAttentionTarget = (conversationId?: string, requestId?: string): void => {
  if (!conversationId) return;
  const cid = conversationId.trim();
  const existing = attentionTargetByConversation.get(cid);
  if (!existing) return;
  if (!requestId || existing.requestId === requestId) {
    attentionTargetByConversation.delete(cid);
  }
};

const notifyControlRequest = (event: ControlRequestEvent, conversationId: string, kind: "permission" | "question", title: string, body: string) => {
  const state = useAppStore.getState();
  const conversationVisible = desktopNotificationConversationVisible(
    conversationId,
    state.conversationId,
    state.settingsOpen || state.modelsOpen,
    state.pendingConversationSwitchId,
  );
  rememberConversationAttentionTarget(conversationId, {
    requestId: event.request_id,
    turnId: event.turn_id,
    kind,
  });
  const target = {
    kind: "conversation" as const,
    conversationId,
    requestId: event.request_id,
    approvalId: event.request_id,
    ...(event.turn_id ? { turnId: event.turn_id } : {}),
    focusPrompt: true,
  };
  const api = desktop();
  if (!api?.notify) return;
  const primaryResult = api.notify({
    kind,
    title,
    body,
    requestId: event.request_id,
    turnId: event.turn_id,
    messageId: event.message_id,
    taskId: event.task_id,
    target: target as unknown as { kind: "conversation"; conversationId: string },
    conversationVisible,
  });
  // Only fall back to kind="dot" when the primary permission/question notification
  // explicitly did not deliver (delivered === false) for a non-visible conversation,
  // and omit colliding top-level requestId so desktop/main.js:1148 does not drop it.
  if (isDotNotificationsEnabled() && !conversationVisible) {
    void Promise.resolve(primaryResult as unknown).then((delivered) => {
      if (delivered === false && isDotNotificationsEnabled()) {
        const latest = useAppStore.getState();
        const stillVisible = desktopNotificationConversationVisible(
          conversationId,
          latest.conversationId,
          latest.settingsOpen || latest.modelsOpen,
          latest.pendingConversationSwitchId,
        );
        if (!stillVisible) {
          notifyDotAlert({
            conversationId,
            title,
            body,
            dotId: `dot-req-${event.request_id}`,
            targetRequestId: event.request_id,
            turnId: event.turn_id,
            messageId: event.message_id,
            taskId: event.task_id,
            conversationVisible: false,
          });
        }
      }
    }).catch(() => {});
  }
};

type ApprovalDiffData =
  | { files?: { path?: string; patch?: string | null; additions?: number; deletions?: number; is_large?: boolean; is_truncated?: boolean }[] }
  | string;

const choiceText = (value: unknown): string => {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
};

const extractChoiceOptions = (value: unknown): PendingAskUserOption[] | undefined => {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const options = value
    .map((item) => {
      if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
        const text = choiceText(item);
        return text ? { label: text, value: text } : null;
      }
      if (!item || typeof item !== "object") return null;
      const choice = item as {
        label?: unknown;
        title?: unknown;
        name?: unknown;
        value?: unknown;
        id?: unknown;
        description?: unknown;
        detail?: unknown;
        help?: unknown;
      };
      const label = [choice.label, choice.title, choice.name, choice.value, choice.id]
        .map(choiceText)
        .find(Boolean) ?? "";
      const optionValue = [choice.value, choice.id, choice.label, choice.title, choice.name]
        .map(choiceText)
        .find(Boolean) ?? "";
      if (!label || !optionValue) return null;
      const description = [choice.description, choice.detail, choice.help]
        .map(choiceText)
        .find((candidate) => Boolean(candidate) && candidate !== label);
      return {
        label,
        value: optionValue,
        ...(description ? { description } : {}),
      };
    })
    .filter((option): option is PendingAskUserOption => {
      if (!option) return false;
      const identity = `${option.label}\u0000${option.value}`;
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
  return options.length > 0 ? options : undefined;
};

const updateReviewFile = (
  review: DiffReviewState | undefined,
  event: ApprovalFileDiffEvent,
  workspaceRoot: unknown = "",
): DiffReviewState | undefined => {
  if (!review || review.requestId !== event.tool_call_id || !event.path || !event.patch) return review;
  const eventOwner = event as ApprovalFileDiffEvent & { conversation_id?: string; turn_id?: string; task_id?: string };
  if (review.conversationId && eventOwner.conversation_id !== review.conversationId) return review;
  if (review.turnId && eventOwner.turn_id !== review.turnId) return review;
  if (review.taskId && eventOwner.task_id !== review.taskId) return review;
  const filePatch = {
    patch: event.patch,
    isLarge: event.is_large,
    isTruncated: event.is_truncated,
  };
  const hasFile = review.files.some((file) => diffFilePathsEqual(file.path, event.path, workspaceRoot));
  const files = hasFile
    ? review.files.map((file) => diffFilePathsEqual(file.path, event.path, workspaceRoot) ? { ...file, ...filePatch } : file)
    : [...review.files, { path: event.path, ...filePatch }];
  return {
    ...review,
    files,
    diff: diffFilePathsEqual(review.selectedPath, event.path, workspaceRoot) ? event.patch : review.diff,
  };
};

const updatePendingReviewFile = (
  pending: PendingDiffReview | null,
  event: ApprovalFileDiffEvent,
  workspaceRoot: unknown = "",
): PendingDiffReview | null => {
  if (!pending || pending.requestId !== event.tool_call_id) return pending;
  const reviewState = updateReviewFile(pending.reviewState, event, workspaceRoot);
  const reviewUpdated = Boolean(reviewState && reviewState !== pending.reviewState);
  return {
    ...pending,
    ...(reviewUpdated ? { reviewState } : {}),
    ...(reviewUpdated && diffFilePathsEqual(reviewState?.selectedPath, event.path, workspaceRoot) ? { diff: event.patch } : {}),
  };
};

export interface DiffReviewApprovalPolicy {
  strictAutoReview?: boolean;
  requiresHumanApproval?: boolean;
  isRetry?: boolean;
  availableDecisions?: PendingApproval["availableDecisions"];
  allowSessionRemember?: boolean;
  requestDigest?: string;
}

const diffReviewPolicyByRequestId = new Map<string, DiffReviewApprovalPolicy>();

export const getDiffReviewApprovalPolicy = (requestId: string): DiffReviewApprovalPolicy | undefined =>
  diffReviewPolicyByRequestId.get(requestId);

export const clearDiffReviewApprovalPolicy = (requestId: string): void => {
  diffReviewPolicyByRequestId.delete(requestId);
};

const applyApprovalRequest = (
  request: {
    requestId: string;
    conversationId?: string;
    turnId?: string;
    messageId?: string;
    taskId?: string;
    toolName: string;
    requestDigest?: string;
    command?: string[];
    displayCommand?: string;
    cwd?: string;
    approvalReason?: string | null;
    proposedExecpolicyAmendment?: string[] | null;
    availableDecisions?: PendingApproval["availableDecisions"];
    networkApprovalContext?: PendingApproval["networkApprovalContext"];
    proposedNetworkPolicyAmendments?: PendingApproval["proposedNetworkPolicyAmendments"];
    args: Record<string, unknown>;
    sourceAgent?: string;
    sourceThread?: string;
    sourceTool?: string;
    networkUnisolated?: boolean;
    strictAutoReview?: boolean;
    requiresHumanApproval?: boolean;
    isRetry?: boolean;
    diff?: unknown;
    expiresAt?: number;
    permissionRequest?: PendingApproval["permissionRequest"];
    stdinAction?: PendingApproval["stdinAction"];
    mcpApproval?: PendingApproval["mcpApproval"];
  },
) => {
  const s = useAppStore.getState();
  const hasDiff = request.diff != null;
  if (!hasDiff) {
    s.setApproval({
      requestId: request.requestId,
      conversationId: request.conversationId,
      turnId: request.turnId,
      messageId: request.messageId,
      taskId: request.taskId,
      toolName: request.toolName,
      requestDigest: request.requestDigest,
      command: request.command,
      displayCommand: request.displayCommand,
      cwd: request.cwd,
      approvalReason: request.approvalReason,
      proposedExecpolicyAmendment: request.proposedExecpolicyAmendment,
      availableDecisions: request.availableDecisions,
      networkApprovalContext: request.networkApprovalContext,
      proposedNetworkPolicyAmendments: request.proposedNetworkPolicyAmendments,
      args: request.args,
      sourceAgent: request.sourceAgent,
      sourceThread: request.sourceThread,
      sourceTool: request.sourceTool,
      networkUnisolated: request.networkUnisolated,
      expiresAt: request.expiresAt,
      permissionRequest: request.permissionRequest,
      stdinAction: request.stdinAction,
      mcpApproval: request.mcpApproval,
    });
    return;
  }

  const diffData = request.diff as ApprovalDiffData;
  let patch: string | undefined;
  let plus = 0;
  let minus = 0;
  let files: {
    path: string;
    patch?: string | null;
    additions?: number;
    deletions?: number;
    isLarge?: boolean;
    isTruncated?: boolean;
  }[] = [];
  if (typeof diffData === "object" && diffData.files) {
    patch = diffData.files.map((file) => file.patch ?? "").filter(Boolean).join("\n");
    for (const file of diffData.files) {
      plus += file.additions ?? 0;
      minus += file.deletions ?? 0;
    }
    files = diffData.files
      .filter((file) => typeof file.path === "string" && file.path.length > 0)
      .map((file) => ({
        path: file.path!,
        patch: file.patch,
        additions: file.additions,
        deletions: file.deletions,
        isLarge: file.is_large,
        isTruncated: file.is_truncated,
      }));
  } else if (typeof diffData === "string") {
    patch = diffData;
  }
  if (patch) {
    s.updateToolCall(
      request.requestId,
      { diff: { plus, minus, patch } },
      request.conversationId,
      undefined,
      request.messageId,
    );
  }
  const reviewState: DiffReviewState = {
    requestId: request.requestId,
    conversationId: request.conversationId,
    turnId: request.turnId,
    messageId: request.messageId,
    taskId: request.taskId,
    toolName: request.toolName,
    sourceAgent: request.sourceAgent,
    sourceThread: request.sourceThread,
    sourceTool: request.sourceTool,
    diff: patch || (typeof request.diff === "string" ? request.diff : JSON.stringify(request.diff, null, 2)),
    files,
    selectedPath: files[0]?.path,
    status: "pending",
    mode: "approval",
    fileDecisions: {},
    lineComments: [],
  };
  if (
    request.strictAutoReview !== undefined
    || request.requiresHumanApproval !== undefined
    || request.isRetry !== undefined
    || request.availableDecisions !== undefined
    || request.mcpApproval !== undefined
    || request.requestDigest !== undefined
  ) {
    diffReviewPolicyByRequestId.set(request.requestId, {
      strictAutoReview: request.strictAutoReview,
      requiresHumanApproval: request.requiresHumanApproval,
      isRetry: request.isRetry,
      availableDecisions: request.availableDecisions,
      allowSessionRemember: request.mcpApproval?.allow_session_remember,
      requestDigest: request.requestDigest,
    });
  } else {
    diffReviewPolicyByRequestId.delete(request.requestId);
  }
  s.setDiffReview({
    requestId: request.requestId,
    conversationId: request.conversationId,
    turnId: request.turnId,
    messageId: request.messageId,
    taskId: request.taskId,
    sourceAgent: request.sourceAgent,
    sourceThread: request.sourceThread,
    sourceTool: request.sourceTool,
    expiresAt: request.expiresAt,
    diff: patch || (typeof request.diff === "string" ? request.diff : JSON.stringify(request.diff, null, 2)),
    filePath: files.length === 1 ? files[0]?.path : files.length > 1 ? `${files.length} files` : undefined,
    reviewState,
    ...(request.strictAutoReview ? { strictAutoReview: true } : {}),
    ...(request.requiresHumanApproval ? { requiresHumanApproval: true } : {}),
    ...(request.isRetry ? { isRetry: true } : {}),
    ...(request.availableDecisions !== undefined ? { availableDecisions: request.availableDecisions } : {}),
    ...(request.requestDigest ? { requestDigest: request.requestDigest } : {}),
  } as PendingDiffReview);
};

export const handleControlEvent = (e: ServerEvent): boolean => {
  const s = useAppStore.getState();
  switch (e.type) {
    case "control_request": {
      const ev = e as ControlRequestEvent;
      const request = ev.request;
      const requestId = ev.request_id;
      const conversationId = eventConversationId(e);
      if (!conversationId) return true;
      if (request.subtype === "conversation_resources_cleanup") {
        void respondToResourceCleanup(ev).catch((error: unknown) => {
          pushToast(error instanceof Error ? error.message : "无法回传任务资源清理结果。", "error", 5000);
        });
        return true;
      }
      if (
        request.subtype === "can_use_tool"
        || (request.subtype as string) === "diff_review"
        || request.subtype === "request_permissions"
        || request.subtype === "write_stdin"
      ) {
        const rawReq = request as unknown as Record<string, unknown>;
        const isCanUseOrDiff = request.subtype === "can_use_tool" || (request.subtype as string) === "diff_review";
        applyApprovalRequest({
          requestId,
          conversationId,
          turnId: ev.turn_id,
          messageId: ev.message_id,
          taskId: ev.task_id,
          toolName: String(rawReq.tool_name || ""),
          args: (rawReq.input as Record<string, unknown>) ?? {},
          sourceAgent: rawReq.source_agent as string | undefined,
          sourceThread: rawReq.source_thread as string | undefined,
          sourceTool: rawReq.source_tool as string | undefined,
          networkUnisolated: rawReq.network_unisolated as boolean | undefined,
          strictAutoReview: rawReq.strict_auto_review === true,
          requiresHumanApproval: rawReq.requires_human_approval === true,
          isRetry: rawReq.is_retry === true,
          expiresAt: ev.expires_at,
          diff: rawReq.diff,
          ...(request.subtype === "request_permissions" ? { permissionRequest: {
            permissions: request.permissions, reason: request.reason, cwd: request.cwd, environmentId: request.environment_id,
          } } : {}),
          ...(request.subtype === "write_stdin" ? { stdinAction: request.stdin_action } : {}),
          ...(isCanUseOrDiff ? {
            mcpApproval: rawReq.mcp_approval as PendingApproval["mcpApproval"],
            command: rawReq.command as string[] | undefined,
            displayCommand: rawReq.display_command as string | undefined,
            cwd: rawReq.cwd as string | undefined,
            approvalReason: rawReq.reason as string | null | undefined,
            requestDigest: rawReq.request_digest as string | undefined,
            proposedExecpolicyAmendment: rawReq.proposed_execpolicy_amendment as string[] | null | undefined,
            availableDecisions: rawReq.available_decisions as PendingApproval["availableDecisions"],
            networkApprovalContext: rawReq.network_approval_context as PendingApproval["networkApprovalContext"],
            proposedNetworkPolicyAmendments: rawReq.proposed_network_policy_amendments as PendingApproval["proposedNetworkPolicyAmendments"],
          } : {}),
        });
        if (!isReplayedEvent(e) && isDesktop()) {
          notifyControlRequest(ev, conversationId, "permission", "MiniCode 请求权限",
            s.conversations.find(conversation => conversation.id === conversationId)?.title || String(rawReq.tool_name || ""));
        }
        return true;
      }
      if (request.subtype === "elicitation") {
        s.setAskUser({
          requestId,
          conversationId,
          turnId: ev.turn_id,
          messageId: ev.message_id,
          taskId: ev.task_id,
          prompt: request.prompt,
          question: request.question,
          inputSchema: request.schema,
          options: extractChoiceOptions(request.options ?? request.choices ?? request.allowed_values),
          elicitation: { mode: request.mode ?? "form", url: request.url, elicitationId: request.elicitation_id,
            serverName: request.mcp_server_name, meta: request._meta },
        });
        if (!isReplayedEvent(e) && isDesktop()) {
          notifyControlRequest(ev, conversationId, "question", "MiniCode 等待回复", request.question || request.prompt || "请回复当前问题。");
        }
        return true;
      }
      if (request.subtype === "request_user_input") {
        s.setAskUser({ requestId, conversationId, turnId: ev.turn_id, messageId: ev.message_id, taskId: ev.task_id,
          question: request.questions[0].question,
          requestUserInput: { toolCallId: request.tool_use_id, questions: request.questions, isBlocking: request.isBlocking } });
        if (!isReplayedEvent(e) && isDesktop()) {
          notifyControlRequest(ev, conversationId, "question", "MiniCode 等待回复", request.questions[0].question);
        }
        return true;
      }
      if (request.subtype === "provider_auth_prompt") {
        s.setAskUser({
          requestId,
          conversationId,
          turnId: ev.turn_id,
          messageId: ev.message_id,
          question: request.prompt,
          provider: request.provider,
          promptType: request.prompt_type,
          placeholder: request.placeholder,
          allowEmpty: request.allow_empty,
          allowCustom: request.allow_custom,
          secret: request.prompt_type === "secret",
          expiresAt: ev.expires_at,
          options: extractChoiceOptions(request.options),
        });
        if (!isReplayedEvent(e) && isDesktop()) {
          notifyControlRequest(ev, conversationId, "question", "MiniCode 等待登录信息", request.provider);
        }
        return true;
      }
      return true;
    }
    case "approval.file_diff": {
      const ev = e as ApprovalFileDiffEvent;
      if (!eventConversationId(e)) return true;
      if (ev.path && ev.patch) {
        useAppStore.setState((state) => ({
          pendingDiffReview: updatePendingReviewFile(state.pendingDiffReview, ev, state.workingDirectory),
          diffReviewQueue: state.diffReviewQueue.map((item) =>
            updatePendingReviewFile(item, ev, state.workingDirectory) ?? item,
          ),
          diffReview: updateReviewFile(state.diffReview ?? undefined, ev, state.workingDirectory) ?? null,
        }));
      }
      return true;
    }
    case "approval.cancelled": {
      const ev = e as unknown as { conversation_id?: string; turn_id?: string; message_id?: string; task_id?: string; request_ids?: string[]; reason?: string };
      const conversationId = eventConversationId(e);
      // Cancellation is a conversation-owned terminal event.  An unowned
      // legacy payload must not clear every prompt in the renderer, because a
      // reconnect can deliver it after the user has switched conversations.
      if (!conversationId) return true;
      const requestIds = Array.isArray(ev.request_ids) ? ev.request_ids.filter(Boolean) : [];
      if (requestIds.length === 0) return true;
      if (isDesktop()) for (const requestId of requestIds) void desktop()?.hideNotifications({ conversationId, requestId });
      for (const requestId of requestIds) clearConversationAttentionTarget(conversationId, requestId);
      const requested = new Set(requestIds);
      const owner = { conversationId, ...(ev.turn_id ? { turnId: ev.turn_id } : {}),
        ...(ev.message_id ? { messageId: ev.message_id } : {}), ...(ev.task_id ? { taskId: ev.task_id } : {}) };
      const owns = (prompt: { requestId?: string; conversationId?: string } | null | undefined) =>
        Boolean(prompt)
        && prompt?.conversationId === conversationId
        && requested.has(prompt.requestId ?? "");
      const state = useAppStore.getState();
      const approvalIds = [state.pendingApproval, ...state.approvalQueue]
        .filter(owns)
        .map((prompt) => prompt!.requestId);
      const diffIds = [state.pendingDiffReview, ...state.diffReviewQueue]
        .filter(owns)
        .map((prompt) => prompt!.requestId);
      const askIds = [state.pendingAskUser, ...state.askUserQueue]
        .filter(owns)
        .map((prompt) => prompt!.requestId);
      if (approvalIds.length > 0) s.clearApprovals(approvalIds, owner);
      if (diffIds.length > 0) {
        for (const id of diffIds) diffReviewPolicyByRequestId.delete(id);
        s.clearDiffReviews(diffIds, owner);
      }
      if (askIds.length > 0) s.clearAskUsers(askIds, conversationId, ev.turn_id || ev.message_id || ev.task_id ? owner : undefined);
      useAppStore.setState((current) => ({
        diffReview: owns(current.diffReview) && pendingPromptMatchesOwner(current.diffReview, owner) ? null : current.diffReview,
      }));
      return true;
    }
    default:
      return false;
  }
};
