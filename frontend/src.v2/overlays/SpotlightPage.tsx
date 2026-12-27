import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  Command,
  FileCode2,
  FileSearch,
  FolderOpen,
  Globe,
  History,
  MessageSquare,
  Search,
  Sparkles,
  X,
} from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { getPreviouslyFocusedElement, useFocusTrap } from "../hooks/useFocusTrap";
import { useConversationSearch } from "../hooks/useConversationSearch";
import { currentSearchHost, searchResultCompositeKey, searchResultConversation } from "../protocol/conversation-search";
import { navigateToHostConversation, resolveCatalogHostDisplayName } from "../desktop/threadCatalogSync";
import { currentFileWorkspaceOwner, searchFileWorkspace } from "../protocol/file-workspace";
import { searchWorkspaceText, type WorkspaceSearchFile } from "../protocol/workspace-search";
import { openWorkspaceSourceFile } from "../workspace/openWorkspaceFolder";
import { desktop, fsSearchFiles, isDesktop, pickDirectory } from "../desktop/runtime";
import { browserOwnerId, readBrowserWorkbench, writeBrowserWorkbench, type BrowserWorkbenchTab } from "../stores/browser-workbench";
import { openNewBrowserTab, resumeBrowserTab } from "../chat/openWebInBrowser";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { currentNewConversationOptions } from "../lib/new-conversation";
import {
  isValidSpotlightReturnFocus,
  readFileMaskHistory,
  rememberFileMask,
  UNIFIED_SEARCH_SCOPES,
  useSpotlightStore,
  type UnifiedSearchScope,
} from "./spotlight-store";
import { handoffOverlayReturnFocus } from "./CommandPaletteHandoff";
import "./SpotlightPage.css";

interface SpotlightItem {
  id: string;
  scope: Exclude<UnifiedSearchScope, "all">;
  title: string;
  subtitle?: string;
  badge?: string;
  hostId?: string;
  run: () => void | Promise<void>;
}

const SCOPE_LABELS: Record<UnifiedSearchScope, { zh: string; en: string }> = {
  all: { zh: "全部", en: "All" },
  chats: { zh: "聊天", en: "Chats" },
  actions: { zh: "命令", en: "Actions" },
  files: { zh: "文件", en: "Files" },
  text: { zh: "文本", en: "Text" },
  browser: { zh: "浏览器标签页", en: "Browser tabs" },
  skills: { zh: "技能", en: "Skills" },
};

const isImeComposing = (event: ReactKeyboardEvent<HTMLElement>): boolean =>
  event.nativeEvent.isComposing
  || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
  || event.keyCode === 229
  || event.nativeEvent.keyCode === 229
  || event.key === "Process";

export function SpotlightPage({
  standalone = false,
  onClose,
}: {
  standalone?: boolean;
  onClose?: () => void;
}) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const initialScope = useSpotlightStore((state) => state.initialScope);
  const initialQuery = useSpotlightStore((state) => state.initialQuery);
  const returnFocusTo = useSpotlightStore((state) => state.returnFocusTo);
  const workingDirectory = useAppStore((state) => state.workingDirectory);
  const conversations = useAppStore((state) => state.conversations);
  const conversationId = useAppStore((state) => state.conversationId);
  const availableSkills = useAppStore((state) => state.availableSkills);
  const isConnected = useAppStore((state) => state.isConnected);

  const [scope, setScope] = useState<UnifiedSearchScope>(initialScope);
  const [query, setQuery] = useState(initialQuery);
  const [searchFolder, setSearchFolder] = useState(workingDirectory);
  const [fileMask, setFileMask] = useState("");
  const [maskHistory, setMaskHistory] = useState<string[]>(() => readFileMaskHistory());
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regexMode, setRegexMode] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [fileResults, setFileResults] = useState<Array<{ path: string; name: string }>>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [textResults, setTextResults] = useState<WorkspaceSearchFile[]>([]);
  const [textLoading, setTextLoading] = useState(false);
  const [textError, setTextError] = useState("");
  const [optionsFocused, setOptionsFocused] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const maskInputRef = useRef<HTMLInputElement | null>(null);
  const scopeTabListRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  returnFocusRef.current = !standalone && typeof document !== "undefined"
    ? isValidSpotlightReturnFocus(returnFocusTo)
    : null;
  const dialogRef = useFocusTrap(!standalone, returnFocusRef);
  const inertedWorkbenchChatRef = useRef<HTMLElement | null>(null);
  // Runs synchronously in commit before useFocusTrap's passive cleanup so a
  // stale #workbench-main-chat focus (captured directly or handed off from
  // CommandPalette) cannot be restored when Spotlight closes while workbench
  // owns input.
  useLayoutEffect(() => {
    if (standalone) return;
    return () => {
      const chat = document.getElementById("workbench-main-chat");
      if (chat && chat.dataset.inputSurface === "workbench" && !chat.inert) {
        chat.inert = true;
        inertedWorkbenchChatRef.current = chat;
      }
      if (returnFocusRef.current && !isValidSpotlightReturnFocus(returnFocusRef.current)) {
        returnFocusRef.current = null;
      }
    };
  }, [standalone]);
  // Declared after useFocusTrap so its cleanup runs immediately after
  // useFocusTrap finishes restoring focus.
  useEffect(() => {
    if (standalone) return;
    return () => {
      returnFocusRef.current = null;
      const chat = inertedWorkbenchChatRef.current;
      inertedWorkbenchChatRef.current = null;
      if (!chat || !chat.isConnected || chat.hidden) return;
      const state = useAppStore.getState();
      const overlayStillOpen = state.commandPaletteOpen || state.quickOpenVisible
        || state.shortcutsHelpOpen || state.liveArtifactsOpen || state.taskRunnerOpen
        || state.testExplorerOpen || state.pullRequestsOpen || useSpotlightStore.getState().open;
      if (!overlayStillOpen) chat.inert = false;
    };
  }, [standalone]);

  useEffect(() => {
    setSearchFolder((current) => current || workingDirectory);
  }, [workingDirectory]);

  const effectiveRoot = searchFolder.trim() || workingDirectory.trim();
  const trimmedQuery = query.trim();
  const lowerQuery = trimmedQuery.toLowerCase();

  const chatSearch = useConversationSearch({
    query,
    enabled: scope === "all" || scope === "chats",
    includeCrossHost: true,
  });

  // Live workspace file search
  useEffect(() => {
    if ((scope !== "all" && scope !== "files") || !effectiveRoot) {
      setFileResults([]);
      setFilesLoading(false);
      return;
    }
    if (scope === "all" && !trimmedQuery) {
      setFileResults([]);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setFilesLoading(true);
      const runSearch = async () => {
        try {
          if (isConnected) {
            const owner = currentFileWorkspaceOwner(useAppStore.getState());
            const response = await searchFileWorkspace(
              { ...owner, browserRoot: effectiveRoot },
              trimmedQuery,
              controller.signal,
            );
            return (response.results ?? [])
              .filter((entry) => !entry.is_dir)
              .slice(0, 25)
              .map((entry) => ({
                path: entry.path,
                name: entry.name || entry.path.split(/[/\\]/).pop() || entry.path,
              }));
          }
          const localHits = await fsSearchFiles(effectiveRoot, trimmedQuery, 25);
          return localHits.map((entry) => ({ path: entry.path, name: entry.name }));
        } catch {
          return [];
        }
      };
      void runSearch().then((hits) => {
        if (!cancelled) {
          setFileResults(hits);
          setFilesLoading(false);
        }
      });
    }, 120);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [scope, effectiveRoot, trimmedQuery, isConnected]);

  // Live workspace text search with glob file mask & history
  useEffect(() => {
    if (scope !== "text" || !trimmedQuery || !effectiveRoot) {
      setTextResults([]);
      setTextLoading(false);
      setTextError("");
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setTextLoading(true);
      setTextError("");
      if (fileMask.trim()) {
        setMaskHistory(rememberFileMask(fileMask));
      }
      const owner = currentFileWorkspaceOwner(useAppStore.getState());
      void searchWorkspaceText(
        effectiveRoot,
        {
          query: trimmedQuery,
          regex: regexMode,
          caseSensitive,
          wholeWord: false,
          include: fileMask,
          exclude: "",
        },
        [],
        controller.signal,
        owner.conversationId ? owner : undefined,
      )
        .then((result) => {
          if (!cancelled) {
            setTextResults(result.files ?? []);
            setTextLoading(false);
          }
        })
        .catch((reason) => {
          if (!cancelled && !controller.signal.aborted) {
            setTextResults([]);
            setTextError(reason instanceof Error ? reason.message : String(reason));
            setTextLoading(false);
          }
        });
    }, 160);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [scope, trimmedQuery, effectiveRoot, fileMask, caseSensitive, regexMode]);

  const finishClose = useCallback(() => {
    if (onClose) onClose();
    else useSpotlightStore.getState().closeSpotlight();
  }, [onClose]);

  const browserTabs = useMemo<BrowserWorkbenchTab[]>(() => {
    const state = useAppStore.getState();
    const owner = browserOwnerId(state);
    if (!owner) return [];
    return readBrowserWorkbench(owner)?.tabs ?? [];
  }, [conversationId, scope, query]);

  const actionItems = useMemo<SpotlightItem[]>(() => {
    const list: SpotlightItem[] = [
      {
        id: "action:new-chat",
        scope: "actions",
        title: isEn ? "New chat" : "新建聊天",
        subtitle: isEn ? "Start a new conversation" : "开始新的会话",
        badge: "Mod+N",
        run: () => {
          const opts = currentNewConversationOptions(useAppStore.getState());
          void useAppStore.getState().createConversation({
            ...opts,
            officialAccount: opts.officialAccount ?? undefined,
          });
          finishClose();
        },
      },
      {
        id: "action:settings",
        scope: "actions",
        title: isEn ? "Open settings" : "打开设置",
        subtitle: isEn ? "Configure app, agent, and workspace preferences" : "配置应用、代理与工作区偏好",
        badge: "Mod+,",
        run: () => {
          openSettings("general");
          finishClose();
        },
      },
      {
        id: "action:gateways",
        scope: "actions",
        title: isEn ? "Model Providers & Gateways" : "模型提供商与网关",
        subtitle: isEn ? "Manage Bedrock Runtime/Mantle, Google Cloud Vertex AI, and Custom Gateways" : "管理 Bedrock Runtime/Mantle、Google Cloud Vertex AI 与自定义网关",
        run: () => {
          publishSettingsDeepLink({ section: "general", subpath: "gateways" });
          openSettings("general");
          finishClose();
        },
      },
      {
        id: "action:command-palette",
        scope: "actions",
        title: isEn ? "Open command palette" : "打开命令面板",
        subtitle: isEn ? "Run workspace and editor commands" : "运行工作区与编辑器命令",
        badge: "Mod+K",
        run: () => {
          const validTarget = standalone
            ? null
            : (isValidSpotlightReturnFocus(returnFocusTo)
              ?? isValidSpotlightReturnFocus(getPreviouslyFocusedElement(dialogRef.current)));
          handoffOverlayReturnFocus("commandPalette", validTarget);
          finishClose();
          useAppStore.getState().openCommandPalette("");
        },
      },
      {
        id: "action:new-browser-tab",
        scope: "actions",
        title: isEn ? "New browser tab" : "新建浏览器标签页",
        subtitle: isEn ? "Open the built-in browser panel" : "在右侧栏打开内置浏览器标签页",
        badge: "Mod+T",
        run: () => {
          openNewBrowserTab();
          finishClose();
        },
      },
      {
        id: "action:skills-marketplace",
        scope: "actions",
        title: isEn ? "Browse Skills & Plugins" : "浏览技能与插件市场",
        subtitle: isEn ? "Install or configure workspace skills" : "安装或配置工作区技能与插件",
        run: () => {
          useAppStore.getState().toggleSkillsMarketplace("app", "skills");
          finishClose();
        },
      },
    ];
    if (!lowerQuery) return list;
    return list.filter((item) =>
      `${item.title} ${item.subtitle ?? ""} ${item.badge ?? ""}`.toLowerCase().includes(lowerQuery),
    );
  }, [isEn, lowerQuery, finishClose, standalone, returnFocusTo, dialogRef]);

  const currentHostId = currentSearchHost().hostId;

  const chatItems = useMemo<SpotlightItem[]>(() => {
    const items: SpotlightItem[] = [];
    const seen = new Set<string>();
    const temporaryIds = new Set(conversations.filter(item => item.ephemeral).map(item => item.id));
    for (const hit of chatSearch.results) {
      const targetHostId = hit.host_id?.trim() || currentHostId;
      if (hit.conversation.ephemeral || (targetHostId === currentHostId && temporaryIds.has(hit.conversation.id))) continue;
      const compositeKey = searchResultCompositeKey(hit, currentHostId);
      if (seen.has(compositeKey)) continue;
      seen.add(compositeKey);
      const target = searchResultConversation(hit);
      const isForeignHost = targetHostId !== currentHostId;
      const hostLabel = hit.host_name || resolveCatalogHostDisplayName(targetHostId);
      items.push({
        id: `chat:hit:${targetHostId}:${target.id}:${hit.message_id ?? ""}`,
        scope: "chats",
        title: target.title || target.id,
        subtitle: hit.snippet || target.workspaceRoot || "",
        badge: isForeignHost ? hostLabel : (hit.message_id ? (isEn ? "Match" : "内容匹配") : undefined),
        hostId: targetHostId,
        run: async () => {
          await navigateToHostConversation({
            conversationId: target.id,
            hostId: targetHostId,
            hostName: hostLabel,
            messageId: hit.message_id || undefined,
          });
          finishClose();
        },
      });
    }
    for (const conv of conversations) {
      if (conv.ephemeral) continue;
      const compositeKey = `${currentHostId}:${conv.id}`;
      if (seen.has(compositeKey)) continue;
      const label = conv.title || conv.id;
      if (lowerQuery && !`${label} ${conv.workspaceRoot ?? ""}`.toLowerCase().includes(lowerQuery)) continue;
      seen.add(compositeKey);
      items.push({
        id: `chat:${conv.id}`,
        scope: "chats",
        title: label,
        subtitle: conv.workspaceRoot || (isEn ? "Standalone chat" : "独立聊天"),
        hostId: currentHostId,
        run: async () => {
          await navigateToHostConversation({
            conversationId: conv.id,
            hostId: currentHostId,
          });
          finishClose();
        },
      });
    }
    if (scope === "all") {
      const preview = items.slice(0, 5);
      if (items.length > 5 || chatSearch.hasMore) {
        preview.push({
          id: "chat:view-all",
          scope: "chats",
          title: isEn ? "View all chat results…" : "查看全部聊天结果…",
          subtitle: isEn
            ? `Switch to Chats to browse all ${items.length}${chatSearch.hasMore ? "+" : ""} results`
            : `切换到“聊天”查看全部 ${items.length}${chatSearch.hasMore ? "+" : ""} 条结果`,
          run: () => {
            setScope("chats");
            inputRef.current?.focus();
          },
        });
      }
      return preview;
    }
    return items;
  }, [chatSearch.results, chatSearch.hasMore, conversations, currentHostId, isEn, lowerQuery, scope, finishClose]);

  const fileItems = useMemo<SpotlightItem[]>(() => {
    return fileResults.slice(0, scope === "all" ? 5 : 30).map((hit) => ({
      id: `file:${hit.path}`,
      scope: "files" as const,
      title: hit.name,
      subtitle: hit.path,
      run: () => {
        openWorkspaceSourceFile(hit.path, effectiveRoot);
        finishClose();
      },
    }));
  }, [fileResults, scope, effectiveRoot, finishClose]);

  const textItems = useMemo<SpotlightItem[]>(() => {
    const flattened: SpotlightItem[] = [];
    for (const file of textResults) {
      for (const match of file.matches.slice(0, 5)) {
        flattened.push({
          id: `text:${file.path}:${match.line}:${match.column}`,
          scope: "text",
          title: `${file.path}:${match.line}`,
          subtitle: match.snippet.trim(),
          badge: `L${match.line}`,
          run: () => {
            openWorkspaceSourceFile(file.path, effectiveRoot, match.line);
            finishClose();
          },
        });
      }
      if (flattened.length >= 40) break;
    }
    return flattened;
  }, [textResults, effectiveRoot, finishClose]);

  const browserItems = useMemo<SpotlightItem[]>(() => {
    return browserTabs
      .filter((tab) =>
        !lowerQuery || `${tab.title} ${tab.url}`.toLowerCase().includes(lowerQuery),
      )
      .slice(0, scope === "all" ? 4 : 30)
      .map((tab) => ({
        id: `browser:${tab.id}`,
        scope: "browser" as const,
        title: tab.title || tab.url || (isEn ? "Untitled tab" : "未命名标签页"),
        subtitle: tab.url || tab.draftUrl,
        badge: isEn ? "Tab" : "标签页",
        run: () => {
          const state = useAppStore.getState();
          const owner = browserOwnerId(state);
          if (owner) {
            const saved = readBrowserWorkbench(owner);
            if (saved) {
              writeBrowserWorkbench(owner, { ...saved, activeId: tab.id });
            }
            void desktop()?.embeddedBrowser?.activate({ id: tab.id, conversationId: owner });
          }
          const resumed = resumeBrowserTab(tab.id, tab.url || tab.draftUrl, owner || undefined);
          if (!resumed) {
            state.setRightStackTab("browser");
            if (!state.rightPanelOpen) state.toggleRightPanel();
          }
          finishClose();
        },
      }));
  }, [browserTabs, lowerQuery, scope, isEn, finishClose]);

  const skillItems = useMemo<SpotlightItem[]>(() => {
    return availableSkills
      .filter((skill) =>
        !lowerQuery || `${skill.name} ${skill.description ?? ""}`.toLowerCase().includes(lowerQuery),
      )
      .slice(0, scope === "all" ? 5 : 30)
      .map((skill) => ({
        id: `skill:${skill.name}`,
        scope: "skills" as const,
        title: `$${skill.name}`,
        subtitle: skill.description || skill.path || "",
        badge: isEn ? "Skill" : "技能",
        run: () => {
          const state = useAppStore.getState();
          const prefix = state.draft.trim() ? `${state.draft.trimEnd()} ` : "";
          state.setDraft(`${prefix}$${skill.name} `);
          finishClose();
        },
      }));
  }, [availableSkills, lowerQuery, scope, isEn, finishClose]);

  const items = useMemo<SpotlightItem[]>(() => {
    if (scope === "chats") return chatItems;
    if (scope === "actions") return actionItems;
    if (scope === "files") return fileItems;
    if (scope === "text") return textItems;
    if (scope === "browser") return browserItems;
    if (scope === "skills") return skillItems;
    return [...chatItems, ...actionItems, ...fileItems, ...browserItems, ...skillItems];
  }, [scope, chatItems, actionItems, fileItems, textItems, browserItems, skillItems]);

  const clampedIndex = items.length > 0 ? Math.min(activeIndex, items.length - 1) : 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [scope, query, fileMask]);

  const cycleScope = (direction: 1 | -1) => {
    setScope((current) => {
      const idx = UNIFIED_SEARCH_SCOPES.indexOf(current);
      return UNIFIED_SEARCH_SCOPES[(idx + direction + UNIFIED_SEARCH_SCOPES.length) % UNIFIED_SEARCH_SCOPES.length];
    });
  };

  const handleChooseSearchFolder = async () => {
    if (isDesktop()) {
      const picked = await pickDirectory();
      if (picked) setSearchFolder(picked);
    }
  };

  const handleSurfaceKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (optionsFocused) {
        setOptionsFocused(false);
        inputRef.current?.focus();
        return;
      }
      if (!standalone) finishClose();
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      cycleScope(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === "F6") {
      event.preventDefault();
      event.stopPropagation();
      if (!optionsFocused) {
        setOptionsFocused(true);
        if (scope === "text" && maskInputRef.current) {
          maskInputRef.current.focus();
        } else {
          const activeTab = scopeTabListRef.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]');
          activeTab?.focus();
        }
      } else {
        setOptionsFocused(false);
        inputRef.current?.focus();
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => (items.length ? (Math.min(current, items.length - 1) + 1) % items.length : 0));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => (items.length ? (Math.min(current, items.length - 1) - 1 + items.length) % items.length : 0));
    } else if (event.key === "Enter" && document.activeElement !== maskInputRef.current) {
      if (items[clampedIndex]) {
        event.preventDefault();
        void items[clampedIndex].run();
      }
    }
  };

  const renderScopeIcon = (itemScope: SpotlightItem["scope"]) => {
    if (itemScope === "chats") return <MessageSquare size={14} aria-hidden="true" />;
    if (itemScope === "actions") return <Command size={14} aria-hidden="true" />;
    if (itemScope === "files") return <FileCode2 size={14} aria-hidden="true" />;
    if (itemScope === "text") return <FileSearch size={14} aria-hidden="true" />;
    if (itemScope === "browser") return <Globe size={14} aria-hidden="true" />;
    return <Sparkles size={14} aria-hidden="true" />;
  };

  const content = (
    <div
      ref={standalone ? undefined : dialogRef}
      className={`mc-spotlight-surface${standalone ? " mc-spotlight-standalone" : ""}`}
      role={standalone ? "main" : "dialog"}
      aria-modal={standalone ? undefined : true}
      aria-label={isEn ? "Spotlight Search" : "全局 Spotlight 搜索"}
      tabIndex={-1}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={handleSurfaceKeyDown}
    >
      <div className="mc-spotlight-input-row">
        <Search size={16} aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="mc-spotlight-listbox"
          aria-activedescendant={items[clampedIndex] ? `spotlight-option-${items[clampedIndex].id}` : undefined}
          aria-label={isEn ? "Spotlight search query" : "Spotlight 搜索内容"}
          placeholder={
            scope === "text"
              ? (isEn ? "Search text in files…" : "在文件中全文搜索…")
              : scope === "files"
                ? (isEn ? "Search workspace files…" : "搜索工作区文件…")
                : (isEn ? "Search chats, actions, files, text, browser tabs, skills…" : "搜索聊天、命令、文件、文本、浏览器标签页与技能…")
          }
          value={query}
          autoFocus
          onFocus={() => setOptionsFocused(false)}
          onChange={(event) => setQuery(event.target.value)}
        />
        {query && (
          <button
            type="button"
            className="mc-spotlight-icon-btn"
            aria-label={isEn ? "Clear query" : "清除搜索"}
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>

      <div
        ref={scopeTabListRef}
        className="mc-spotlight-scopes"
        role="tablist"
        aria-label={isEn ? "Search scopes" : "搜索作用域"}
      >
        {UNIFIED_SEARCH_SCOPES.map((tabScope) => {
          const selected = scope === tabScope;
          return (
            <button
              key={tabScope}
              type="button"
              role="tab"
              aria-selected={selected}
              className="mc-spotlight-scope-pill"
              data-active={selected ? "true" : undefined}
              onClick={() => {
                setScope(tabScope);
                inputRef.current?.focus();
              }}
            >
              {isEn ? SCOPE_LABELS[tabScope].en : SCOPE_LABELS[tabScope].zh}
            </button>
          );
        })}
      </div>

      {(scope === "files" || scope === "text") && (
        <div className="mc-spotlight-options-bar" data-testid="spotlight-search-options">
          {scope === "text" && (
            <label className="mc-spotlight-mask-field">
              <span>{isEn ? "File types" : "文件掩码"}</span>
              <input
                ref={maskInputRef}
                type="text"
                aria-label={isEn ? "File types glob filter" : "文件类型掩码"}
                placeholder="*.ts, *.tsx"
                value={fileMask}
                onFocus={() => setOptionsFocused(true)}
                onChange={(event) => setFileMask(event.target.value)}
              />
            </label>
          )}
          {scope === "text" && (
            <>
              <button
                type="button"
                className="mc-spotlight-option-toggle"
                aria-pressed={caseSensitive}
                data-active={caseSensitive ? "true" : undefined}
                onClick={() => setCaseSensitive((value) => !value)}
              >
                Aa
              </button>
              <button
                type="button"
                className="mc-spotlight-option-toggle"
                aria-pressed={regexMode}
                data-active={regexMode ? "true" : undefined}
                onClick={() => setRegexMode((value) => !value)}
              >
                .*
              </button>
            </>
          )}
          <button
            type="button"
            className="mc-spotlight-folder-btn"
            title={effectiveRoot || (isEn ? "Choose a folder to search files" : "选择要搜索的文件夹")}
            onClick={() => { void handleChooseSearchFolder(); }}
          >
            <FolderOpen size={13} aria-hidden="true" />
            <span>{effectiveRoot ? effectiveRoot.split(/[/\\]/).filter(Boolean).pop() || effectiveRoot : (isEn ? "Choose folder" : "选择文件夹")}</span>
          </button>
        </div>
      )}

      {scope === "text" && maskHistory.length > 0 && (
        <div className="mc-spotlight-mask-history" aria-label={isEn ? "Previous file types" : "历史文件掩码"}>
          <History size={12} aria-hidden="true" />
          <span className="mc-spotlight-mask-history-label">{isEn ? "Previous:" : "最近掩码："}</span>
          {maskHistory.map((mask) => (
            <button
              key={mask}
              type="button"
              className="mc-spotlight-mask-chip"
              onClick={() => setFileMask(mask)}
            >
              {mask}
            </button>
          ))}
        </div>
      )}

      <div
        id="mc-spotlight-listbox"
        className="mc-spotlight-results"
        role="listbox"
        aria-label={isEn ? "Spotlight results" : "Spotlight 搜索结果"}
        onScroll={(event) => {
          if (scope !== "chats" || !chatSearch.hasMore || chatSearch.loading || chatSearch.error) return;
          const list = event.currentTarget;
          if (list.scrollHeight - list.scrollTop - list.clientHeight < 80) {
            chatSearch.loadMore();
          }
        }}
      >
        {(() => {
          const scopeLoading = scope === "chats"
            ? chatSearch.loading
            : scope === "files"
              ? filesLoading
              : scope === "text"
                ? textLoading
                : scope === "all"
                  ? (filesLoading || chatSearch.loading)
                  : false;
          const showChatError = (scope === "chats" || scope === "all") && Boolean(chatSearch.error);
          const showTextError = scope === "text" && Boolean(textError);
          const hasScopeError = showChatError || showTextError;
          return (
            <>
              {scopeLoading && items.length === 0 && (
                <div className="mc-spotlight-status" role="status">
                  {isEn ? "Searching…" : "正在搜索…"}
                </div>
              )}
              {showTextError && <div className="mc-spotlight-error" role="alert">{textError}</div>}
              {showChatError && (
                <div
                  className="mc-spotlight-error"
                  role="alert"
                  data-testid="spotlight-chat-search-error"
                  style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, flexWrap: "wrap" }}
                >
                  <span>{chatSearch.error}</span>
                  <button
                    type="button"
                    className="mc-spotlight-option-toggle"
                    data-testid="spotlight-chat-search-retry"
                    onClick={() => chatSearch.retry()}
                  >
                    {isEn ? "Retry" : "重试"}
                  </button>
                </div>
              )}
              {!scopeLoading && !hasScopeError && items.length === 0 && (
                <div className="mc-spotlight-empty">
                  {scope === "text" && !trimmedQuery
                    ? (isEn ? "Type text to search across workspace files (supports glob masks like *.ts)." : "输入关键词以全文检索工作区文件（支持 *.ts 等文件掩码）。")
                    : scope === "browser"
                      ? (isEn ? "No matching browser tabs open." : "当前没有匹配的内置浏览器标签页。")
                      : (isEn ? "No matching results." : "未找到匹配结果。")}
                </div>
              )}
              {items.map((item, idx) => {
                const selected = idx === clampedIndex;
                return (
                  <button
                    key={item.id}
                    id={`spotlight-option-${item.id}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="mc-spotlight-option"
                    data-selected={selected ? "true" : undefined}
                    data-host-id={item.hostId}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => { void item.run(); }}
                  >
                    <span className="mc-spotlight-option-icon">{renderScopeIcon(item.scope)}</span>
                    <span className="mc-spotlight-option-copy">
                      <span className="mc-spotlight-option-title">{item.title}</span>
                      {item.subtitle && <span className="mc-spotlight-option-subtitle">{item.subtitle}</span>}
                    </span>
                    {item.badge && <kbd className="mc-kbd">{item.badge}</kbd>}
                  </button>
                );
              })}
              {scope === "chats" && chatSearch.hasMore && !chatSearch.error && (
                <div style={{ display: "flex", justifyContent: "center", padding: "8px 0" }}>
                  <button
                    type="button"
                    className="mc-spotlight-option-toggle"
                    data-testid="spotlight-chat-load-more"
                    disabled={chatSearch.loading}
                    onClick={() => chatSearch.loadMore()}
                  >
                    {chatSearch.loading
                      ? (isEn ? "Loading more…" : "正在加载更多…")
                      : (isEn ? "Load more" : "加载更多")}
                  </button>
                </div>
              )}
              {scopeLoading && items.length > 0 && !(scope === "chats" && chatSearch.hasMore) && (
                <div className="mc-spotlight-status" role="status">
                  {isEn ? "Searching…" : "正在搜索…"}
                </div>
              )}
            </>
          );
        })()}
      </div>

      <footer className="mc-spotlight-footer" aria-hidden="true">
        <span><kbd className="mc-kbd">Tab</kbd> {isEn ? "Switch scope" : "切换作用域"}</span>
        <span><kbd className="mc-kbd">F6</kbd> {isEn ? "Focus options" : "聚焦选项"}</span>
        <span><kbd className="mc-kbd">↑↓</kbd> {isEn ? "Navigate" : "选择"}</span>
        <span><kbd className="mc-kbd">↵</kbd> {isEn ? "Open" : "打开"}</span>
        {!standalone && <span><kbd className="mc-kbd">Esc</kbd> {isEn ? "Close" : "关闭"}</span>}
      </footer>
    </div>
  );

  if (standalone) {
    return <div className="mc-spotlight-page-host">{content}</div>;
  }

  return (
    <div className="mc-spotlight-backdrop" onClick={finishClose}>
      {content}
    </div>
  );
}
