import { useEffect, useMemo, useRef, useState } from "react";
import {
  Clock,
  FileCode2,
  FileDiff,
  FolderOpen,
  GitPullRequest,
  Layers,
  MessageSquare,
  X,
} from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { guessLanguageFromPath } from "../lib/monaco-colorize";
import {
  buildWorkspaceTabDescriptors,
  closeWorkspaceTabsOverview,
  type WorkspaceTabKind,
} from "../desktop/workspace-tabs-bridge";
import "./WorkspaceTabsOverview.css";

export type ReviewScopeTag =
  | "branch"
  | "cloud"
  | "commit"
  | "lastTurn"
  | "staged"
  | "uncommitted"
  | "unstaged";

export type PullRequestReviewStatus = "approved" | "changesRequested" | "required" | "pending";

export interface LocalSourcesCounters {
  read: number;
  created: number;
  updated: number;
  searched: number;
  fileAttached: number;
  webMcpCalls: number;
  webPages: number;
}

export interface WorkspaceTabThumbnailItem {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  subtitle?: string;
  active?: boolean;
  shortcutIndex?: number;
  fileMeta?: {
    language: string;
    lineCount: number;
    unsaved: boolean;
  };
  reviewMeta?: {
    scope: ReviewScopeTag;
    changedFiles: number;
  };
  pullRequestMeta?: {
    number: number;
    reviewState: PullRequestReviewStatus;
    branch?: string;
  };
  conversationMeta?: {
    status: "working" | "failed" | "needsInput" | "idle";
    subagentsLoadedCount: number;
    conversationId: string;
  };
  localSourcesMeta?: LocalSourcesCounters;
  automationMeta?: {
    schedule: string;
    modelLabel: string;
    reasoning: string;
    destination: string;
  };
  onOpen: () => void;
}

export interface WorkspaceTabsOverviewProps {
  onClose?: () => void;
  /** Optional injected extra thumbnails (e.g. PRs or automations loaded externally). */
  extraThumbnails?: WorkspaceTabThumbnailItem[];
}

function deriveLocalSourcesCounters(
  messages: ReturnType<typeof useAppStore.getState>["messages"],
  attachmentCount: number,
): LocalSourcesCounters {
  const counters: LocalSourcesCounters = {
    read: 0,
    created: 0,
    updated: 0,
    searched: 0,
    fileAttached: attachmentCount,
    webMcpCalls: 0,
    webPages: 0,
  };
  for (const msg of messages) {
    if (Array.isArray(msg.attachmentRefs)) {
      counters.fileAttached += msg.attachmentRefs.length;
    }
    const blocks = msg.blocks ?? [];
    for (const block of blocks) {
      if (block.type !== "tool_call") continue;
      const name = String(block.record?.name || "").toLowerCase();
      if (name.includes("read") || name === "view_file" || name === "cat") {
        counters.read += 1;
      } else if (name.includes("create") || name.includes("write_to_file")) {
        counters.created += 1;
      } else if (name.includes("edit") || name.includes("patch") || name.includes("update") || name.includes("replace")) {
        counters.updated += 1;
      } else if (name.includes("grep") || name.includes("search") || name.includes("find")) {
        counters.searched += 1;
      } else if (name.includes("mcp") || name.startsWith("codex_app")) {
        counters.webMcpCalls += 1;
      } else if (name.includes("fetch") || name.includes("browser") || name.includes("web")) {
        counters.webPages += 1;
      }
    }
  }
  return counters;
}

function reviewScopeLabel(scope: ReviewScopeTag, isEn: boolean): string {
  switch (scope) {
    case "branch":
      return isEn ? "Branch" : "分支对比";
    case "cloud":
      return isEn ? "Cloud" : "云端审阅";
    case "commit":
      return isEn ? "Commit" : "提交审阅";
    case "lastTurn":
      return isEn ? "Last turn" : "上一回合";
    case "staged":
      return isEn ? "Staged" : "已暂存";
    case "unstaged":
      return isEn ? "Unstaged" : "未暂存";
    case "uncommitted":
    default:
      return isEn ? "Uncommitted" : "未提交改动";
  }
}

function prReviewLabel(status: PullRequestReviewStatus, isEn: boolean): string {
  switch (status) {
    case "approved":
      return isEn ? "Approved" : "已批准";
    case "changesRequested":
      return isEn ? "Changes requested" : "需修改";
    case "required":
      return isEn ? "Review required" : "待审阅";
    case "pending":
    default:
      return isEn ? "No active PR" : "待关联 PR";
  }
}

export function WorkspaceTabsOverview({ onClose, extraThumbnails }: WorkspaceTabsOverviewProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const close = onClose ?? closeWorkspaceTabsOverview;
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(close, true, dialogRef);

  const workspaceFileTabs = useAppStore((s) => s.workspaceFileTabs);
  const openTabs = useAppStore((s) => s.editorTabs);
  const activeTabPath = useAppStore((s) => s.activeTabPath);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const rightStackTab = useAppStore((s) => s.rightStackTab);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const conversationId = useAppStore((s) => s.conversationId);
  const conversations = useAppStore((s) => s.conversations);
  const messages = useAppStore((s) => s.messages);
  const isStreaming = useAppStore((s) => s.isStreaming);
  const subagents = useAppStore((s) => s.subagents);
  const turnDiffs = useAppStore((s) => s.turnDiffs);
  const gitChanges = useAppStore((s) => s.gitChanges);
  const gitReviewRequest = useAppStore((s) => s.gitReviewRequest);
  const attachments = useAppStore((s) => s.attachments);
  const currentModel = useAppStore((s) => s.currentModel);
  const reasoningEffort = useAppStore((s) => s.effortLevel);
  const pendingApproval = useAppStore((s) => s.pendingApproval);
  const pendingAskUser = useAppStore((s) => s.pendingAskUser);
  const conversationStreaming = useAppStore((s) => s.conversationStreaming);

  const [filterKind, setFilterKind] = useState<WorkspaceTabKind | "all">("all");
  const [search, setSearch] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const thumbnails = useMemo<WorkspaceTabThumbnailItem[]>(() => {
    const orderedDescriptors = buildWorkspaceTabDescriptors({
      editorTabs: openTabs,
      workspaceFileTabs,
      activeTabPath,
      rightPanelOpen,
      rightStackTab,
      workingDirectory,
      conversationId,
      conversations,
      messages,
      turnDiffs,
      gitChanges,
    });
    const activeTurnDiff = conversationId ? turnDiffs[conversationId] : undefined;
    const activeConv = conversations.find((c) => c.id === conversationId);
    const counters = deriveLocalSourcesCounters(messages, attachments.length);
    const reviewScope: ReviewScopeTag = gitReviewRequest?.source === "staged"
      ? "staged"
      : gitReviewRequest?.source === "unstaged"
        ? "unstaged"
        : gitReviewRequest?.source === "branch"
          ? "branch"
          : gitReviewRequest?.source === "commit"
            ? "commit"
            : activeTurnDiff
              ? "lastTurn"
              : "uncommitted";

    const items: WorkspaceTabThumbnailItem[] = orderedDescriptors.map((desc) => {
      const onOpen = () => {
        desc.activate();
        close();
      };
      if (desc.kind === "file") {
        const editorTab = desc.editorTabPath ? openTabs.find((t) => t.path === desc.editorTabPath) : undefined;
        const lineCount = editorTab?.content ? editorTab.content.split(/\r?\n/).length : 0;
        const language = editorTab?.language || guessLanguageFromPath(desc.subtitle || desc.title) || "plaintext";
        return {
          id: desc.id,
          kind: "file",
          title: desc.title,
          subtitle: desc.subtitle,
          active: desc.active,
          shortcutIndex: desc.index <= 9 ? desc.index : undefined,
          fileMeta: {
            language,
            lineCount,
            unsaved: editorTab ? editorTab.content !== editorTab.original : false,
          },
          onOpen,
        };
      }
      if (desc.kind === "review") {
        return {
          id: desc.id,
          kind: "review",
          title: isEn ? "Workspace Review" : "工作区代码审阅",
          subtitle: workingDirectory || (isEn ? "Current changes" : "当前工作区改动"),
          active: desc.active,
          shortcutIndex: desc.index <= 9 ? desc.index : undefined,
          reviewMeta: {
            scope: reviewScope,
            changedFiles: desc.changedFilesCount ?? 0,
          },
          onOpen,
        };
      }
      if (desc.kind === "pullRequest") {
        const prNumber = desc.prNumber ?? 0;
        const prReviewDecision = String((activeConv as unknown as { prReviewDecision?: string } | undefined)?.prReviewDecision || "").toLowerCase();
        const reviewState: PullRequestReviewStatus = prNumber <= 0
          ? "pending"
          : prReviewDecision === "approved"
            ? "approved"
            : prReviewDecision === "changes_requested" || prReviewDecision === "changesrequested"
              ? "changesRequested"
              : "required";
        return {
          id: desc.id,
          kind: "pullRequest",
          title: prNumber > 0
            ? (isEn ? `Pull Request #${prNumber}` : `拉取请求 #${prNumber}`)
            : (isEn ? "Pull Requests & Code Review" : "Pull Requests 与代码评审"),
          subtitle: activeConv?.gitBranch || (isEn ? "Open PR review queue" : "打开 PR 评审队列"),
          active: desc.active,
          shortcutIndex: desc.index <= 9 ? desc.index : undefined,
          pullRequestMeta: {
            number: prNumber,
            reviewState,
            branch: activeConv?.gitBranch || undefined,
          },
          onOpen,
        };
      }
      if (desc.kind === "conversation") {
        const cid = desc.conversationId || "";
        const isCurrent = Boolean(cid && cid === conversationId) || (!cid && !conversationId);
        const working = isCurrent ? isStreaming : Boolean(cid && conversationStreaming[cid]);
        const needsInput = isCurrent && Boolean(pendingApproval || pendingAskUser);
        const convStatus: "working" | "failed" | "needsInput" | "idle" = needsInput
          ? "needsInput"
          : working
            ? "working"
            : "idle";
        return {
          id: desc.id,
          kind: "conversation",
          title: cid ? (conversations.find((c) => c.id === cid)?.title || (isEn ? "Untitled chat" : "未命名对话")) : (isEn ? "Active Conversation" : "当前对话"),
          subtitle: desc.subtitle || (isEn ? "Draft thread" : "草稿对话"),
          active: desc.active,
          shortcutIndex: desc.index <= 9 ? desc.index : undefined,
          conversationMeta: {
            status: convStatus,
            subagentsLoadedCount: isCurrent ? subagents.length : 0,
            conversationId: cid,
          },
          onOpen,
        };
      }
      if (desc.kind === "localSources") {
        return {
          id: desc.id,
          kind: "localSources",
          title: isEn ? "Local Sources & Context" : "本地来源与上下文",
          subtitle: isEn ? "Files, search & web/MCP activity" : "文件读写、搜索与 Web/MCP 活动",
          active: desc.active,
          shortcutIndex: desc.index <= 9 ? desc.index : undefined,
          localSourcesMeta: counters,
          onOpen,
        };
      }
      return {
        id: desc.id,
        kind: "automation",
        title: isEn ? "Workspace Automations" : "工作区自动化",
        subtitle: workingDirectory || (isEn ? "Scheduled tasks & automations" : "定时任务与自动化策略"),
        active: desc.active,
        shortcutIndex: desc.index <= 9 ? desc.index : undefined,
        automationMeta: {
          schedule: isEn ? "On demand / Scheduled" : "按需 / 定时调度",
          modelLabel: currentModel || (isEn ? "Default model" : "默认模型"),
          reasoning: reasoningEffort || "medium",
          destination: activeConv?.gitIsolated
            ? (isEn ? "Isolated worktree" : "隔离工作树")
            : (isEn ? "Local workspace" : "本地工作区"),
        },
        onOpen,
      };
    });

    if (extraThumbnails?.length) {
      for (const extra of extraThumbnails) {
        const nextIdx = items.length + 1;
        items.push({
          ...extra,
          shortcutIndex: nextIdx <= 9 ? nextIdx : undefined,
        });
      }
    }

    return items;
  }, [
    activeTabPath,
    attachments.length,
    close,
    conversationId,
    conversationStreaming,
    conversations,
    currentModel,
    extraThumbnails,
    gitChanges,
    gitReviewRequest?.source,
    isEn,
    isStreaming,
    messages,
    openTabs,
    pendingApproval,
    pendingAskUser,
    reasoningEffort,
    rightPanelOpen,
    rightStackTab,
    subagents.length,
    turnDiffs,
    workingDirectory,
    workspaceFileTabs,
  ]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return thumbnails.filter((item) => {
      if (filterKind !== "all" && item.kind !== filterKind) return false;
      if (!q) return true;
      return item.title.toLowerCase().includes(q)
        || (item.subtitle || "").toLowerCase().includes(q)
        || item.kind.toLowerCase().includes(q);
    });
  }, [filterKind, search, thumbnails]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey || event.altKey) && /^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        const target = filtered[idx];
        if (target) {
          event.preventDefault();
          target.onOpen();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [filtered]);

  const filterTabs: Array<{ id: WorkspaceTabKind | "all"; label: string }> = [
    { id: "all", label: isEn ? "All" : "全部" },
    { id: "file", label: isEn ? "File" : "文件" },
    { id: "review", label: isEn ? "Review" : "审阅" },
    { id: "pullRequest", label: isEn ? "Pull Request" : "PR" },
    { id: "conversation", label: isEn ? "Conversation" : "对话" },
    { id: "localSources", label: isEn ? "Local Sources" : "本地来源" },
    { id: "automation", label: isEn ? "Automation" : "自动化" },
  ];

  const renderKindIcon = (kind: WorkspaceTabKind) => {
    switch (kind) {
      case "file":
        return <FileCode2 size={13} aria-hidden="true" />;
      case "review":
        return <FileDiff size={13} aria-hidden="true" />;
      case "pullRequest":
        return <GitPullRequest size={13} aria-hidden="true" />;
      case "conversation":
        return <MessageSquare size={13} aria-hidden="true" />;
      case "localSources":
        return <FolderOpen size={13} aria-hidden="true" />;
      case "automation":
        return <Clock size={13} aria-hidden="true" />;
    }
  };

  const kindLabel = (kind: WorkspaceTabKind) => {
    switch (kind) {
      case "file":
        return isEn ? "File" : "文件";
      case "review":
        return isEn ? "Review" : "审阅";
      case "pullRequest":
        return isEn ? "Pull Request" : "拉取请求";
      case "conversation":
        return isEn ? "Conversation" : "对话";
      case "localSources":
        return isEn ? "Local Sources" : "本地来源";
      case "automation":
        return isEn ? "Automation" : "自动化";
    }
  };

  return (
    <div
      className="mc-wtabs-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="mc-wtabs-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? "Workspace Tabs Overview" : "工作区标签页总览"}
        data-testid="workspace-tabs-overview"
      >
        <div className="mc-wtabs-header">
          <div className="mc-wtabs-title-wrap">
            <Layers size={16} aria-hidden="true" />
            <h2 className="mc-wtabs-title">
              {isEn ? "Workspace Tabs" : "工作区标签页总览"}
            </h2>
            <span className="mc-wtabs-count">{filtered.length}</span>
          </div>
          <div className="mc-wtabs-controls">
            <input
              ref={searchRef}
              type="search"
              className="mc-wtabs-search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder={isEn ? "Filter tabs…" : "筛选标签页…"}
              aria-label={isEn ? "Filter workspace tabs" : "筛选工作区标签页"}
            />
            <button
              type="button"
              className="mc-wtabs-close"
              onClick={close}
              aria-label={isEn ? "Close workspace tabs overview" : "关闭标签页总览"}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div className="mc-wtabs-filters" role="tablist" aria-label={isEn ? "Tab categories" : "标签类型"}>
          {filterTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={filterKind === tab.id}
              data-active={filterKind === tab.id ? "true" : undefined}
              className="mc-wtabs-filter-pill"
              onClick={() => setFilterKind(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {filtered.length === 0 ? (
          <div className="mc-wtabs-empty">
            {isEn ? "No workspace tabs match this filter." : "没有匹配当前筛选条件的工作区标签。"}
          </div>
        ) : (
          <div className="mc-wtabs-grid">
            {filtered.map((item) => (
              <button
                key={item.id}
                type="button"
                className="mc-wtabs-card"
                data-tab-thumbnail-kind={item.kind}
                data-active={item.active ? "true" : undefined}
                onClick={item.onOpen}
              >
                <div className="mc-wtabs-card-head">
                  <span className="mc-wtabs-card-kind">
                    {renderKindIcon(item.kind)}
                    <span>{kindLabel(item.kind)}</span>
                  </span>
                  {item.shortcutIndex && (
                    <span className="mc-wtabs-shortcut-badge" title={`Tab ${item.shortcutIndex}`}>
                      {item.shortcutIndex}
                    </span>
                  )}
                </div>

                <div className="mc-wtabs-card-title" title={item.title}>
                  {item.fileMeta?.unsaved && (
                    <span
                      className="mc-wtabs-unsaved-dot"
                      data-testid="tab-thumbnail-unsaved"
                      title={isEn ? "Unsaved changes" : "未保存更改"}
                    />
                  )}
                  <span>{item.title}</span>
                </div>

                {item.fileMeta && (
                  <div className="mc-wtabs-card-meta">
                    <span className="mc-wtabs-chip">{item.fileMeta.language}</span>
                    <span className="mc-wtabs-chip">
                      {isEn ? `${item.fileMeta.lineCount} lines` : `${item.fileMeta.lineCount} 行`}
                    </span>
                    {item.fileMeta.unsaved && (
                      <span className="mc-wtabs-chip" data-tone="warning">
                        {isEn ? "Unsaved" : "未保存"}
                      </span>
                    )}
                  </div>
                )}

                {item.reviewMeta && (
                  <div className="mc-wtabs-card-meta">
                    <span className="mc-wtabs-chip" data-tone="accent" data-review-scope={item.reviewMeta.scope}>
                      {reviewScopeLabel(item.reviewMeta.scope, isEn)}
                    </span>
                    <span className="mc-wtabs-chip">
                      {isEn
                        ? `${item.reviewMeta.changedFiles} changed files`
                        : `${item.reviewMeta.changedFiles} 个改动文件`}
                    </span>
                  </div>
                )}

                {item.pullRequestMeta && (
                  <div className="mc-wtabs-card-meta">
                    {item.pullRequestMeta.number > 0 && (
                      <span className="mc-wtabs-chip">#{item.pullRequestMeta.number}</span>
                    )}
                    <span
                      className="mc-wtabs-chip"
                      data-pr-review={item.pullRequestMeta.reviewState}
                      data-tone={
                        item.pullRequestMeta.reviewState === "approved"
                          ? "success"
                          : item.pullRequestMeta.reviewState === "changesRequested"
                            ? "danger"
                            : item.pullRequestMeta.reviewState === "required"
                              ? "warning"
                              : undefined
                      }
                    >
                      {prReviewLabel(item.pullRequestMeta.reviewState, isEn)}
                    </span>
                    {item.pullRequestMeta.branch && (
                      <span className="mc-wtabs-chip">{item.pullRequestMeta.branch}</span>
                    )}
                  </div>
                )}

                {item.conversationMeta && (
                  <div className="mc-wtabs-card-meta">
                    <span
                      className="mc-wtabs-chip"
                      data-conversation-status={item.conversationMeta.status}
                      data-tone={
                        item.conversationMeta.status === "working"
                          ? "accent"
                          : item.conversationMeta.status === "failed"
                            ? "danger"
                            : item.conversationMeta.status === "needsInput"
                              ? "warning"
                              : undefined
                      }
                    >
                      {item.conversationMeta.status === "working"
                        ? (isEn ? "Working" : "运行中")
                        : item.conversationMeta.status === "failed"
                          ? (isEn ? "Failed" : "失败")
                          : item.conversationMeta.status === "needsInput"
                            ? (isEn ? "Needs input" : "等待确认")
                            : (isEn ? "Ready" : "就绪")}
                    </span>
                    <span className="mc-wtabs-chip" data-subagents-loaded={item.conversationMeta.subagentsLoadedCount}>
                      {isEn
                        ? `${item.conversationMeta.subagentsLoadedCount} subagents`
                        : `${item.conversationMeta.subagentsLoadedCount} 个子智能体`}
                    </span>
                  </div>
                )}

                {item.localSourcesMeta && (
                  <div className="mc-wtabs-metrics" data-testid="local-sources-metrics">
                    <span className="mc-wtabs-metric-row">
                      <span>{isEn ? "Read" : "读取"}</span>
                      <strong>{item.localSourcesMeta.read}</strong>
                    </span>
                    <span className="mc-wtabs-metric-row">
                      <span>{isEn ? "Created" : "新建"}</span>
                      <strong>{item.localSourcesMeta.created}</strong>
                    </span>
                    <span className="mc-wtabs-metric-row">
                      <span>{isEn ? "Updated" : "更新"}</span>
                      <strong>{item.localSourcesMeta.updated}</strong>
                    </span>
                    <span className="mc-wtabs-metric-row">
                      <span>{isEn ? "Searched" : "搜索"}</span>
                      <strong>{item.localSourcesMeta.searched}</strong>
                    </span>
                    <span className="mc-wtabs-metric-row">
                      <span>{isEn ? "Attached" : "附件"}</span>
                      <strong>{item.localSourcesMeta.fileAttached}</strong>
                    </span>
                    <span className="mc-wtabs-metric-row">
                      <span>{isEn ? "Web/MCP" : "Web/MCP"}</span>
                      <strong>{item.localSourcesMeta.webMcpCalls}</strong>
                    </span>
                    <span className="mc-wtabs-metric-row">
                      <span>{isEn ? "Web pages" : "网页"}</span>
                      <strong>{item.localSourcesMeta.webPages}</strong>
                    </span>
                  </div>
                )}

                {item.automationMeta && (
                  <div className="mc-wtabs-card-meta">
                    <span className="mc-wtabs-chip">{item.automationMeta.schedule}</span>
                    <span className="mc-wtabs-chip">{item.automationMeta.modelLabel}</span>
                    <span className="mc-wtabs-chip">{item.automationMeta.reasoning}</span>
                    <span className="mc-wtabs-chip">{item.automationMeta.destination}</span>
                  </div>
                )}
              </button>
            ))}
          </div>
        )}

        <div className="mc-wtabs-footer">
          <span>{isEn ? "Click a card or press Cmd/Ctrl+1–9 to focus a tab." : "点击卡片或按 Cmd/Ctrl+1–9 快速聚焦对应标签页。"}</span>
          <span>Esc</span>
        </div>
      </div>
    </div>
  );
}
