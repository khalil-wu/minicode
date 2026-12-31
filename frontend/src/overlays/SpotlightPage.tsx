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
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useConversationSearch } from "../hooks/useConversationSearch";
import { currentSearchHost, isSearchableConversation, searchResultCompositeKey, searchResultConversation } from "../protocol/conversation-search";
import { navigateToHostConversation, resolveCatalogHostDisplayName } from "../desktop/thread-catalog-sync";
import { currentFileWorkspaceOwner, searchFileWorkspace } from "../protocol/file-workspace";
import { searchWorkspaceText, type WorkspaceSearchFile } from "../protocol/workspace-search";
import { openWorkspaceSourceFile } from "../workspace/open-workspace-folder";
import { desktop, fsSearchFiles, isDesktop, pickDirectory } from "../desktop/runtime";
import { browserOwnerId, readBrowserWorkbench, writeBrowserWorkbench, type BrowserWorkbenchTab } from "../stores/browser-workbench";
import { openNewBrowserTab, resumeBrowserTab } from "../chat/open-web-in-browser";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { currentNewConversationOptions } from "../lib/new-conversation";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import {
  isValidSpotlightReturnFocus,
  readFileMaskHistory,
  rememberFileMask,
  UNIFIED_SEARCH_SCOPES,
  useSpotlightStore,
  type SpotlightChatDirection,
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
  /** Conversation id for chat results; lets the chat switcher skip the current chat. */
  conversationId?: string;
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
  const { locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const fmt = useCallback(
    (id: string, zh: string, en: string) =>
      formatMessage({ id, defaultMessage: isEn ? en : zh }),
    [formatMessage, isEn],
  );
  const initialScope = useSpotlightStore((state) => state.initialScope);
  const initialQuery = useSpotlightStore((state) => state.initialQuery);
  const initialDirection = useSpotlightStore((state) => state.initialDirection);
  const directionRequest = useSpotlightStore((state) => state.directionRequest);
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
  const [openError, setOpenError] = useState(false);
  const [optionsFocused, setOptionsFocused] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const maskInputRef = useRef<HTMLInputElement | null>(null);
  const scopeTabListRef = useRef<HTMLDivElement | null>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  returnFocusRef.current = !standalone && typeof document !== "undefined"
    ? isValidSpotlightReturnFocus(returnFocusTo)
    : null;
  const dialogRef = useFocusTrap(!standalone, returnFocusRef);
  useWorkbenchFocusGuard(!standalone);
  useLayoutEffect(() => {
    if (standalone) return;
    return () => {
      if (returnFocusRef.current && !isValidSpotlightReturnFocus(returnFocusRef.current)) {
        returnFocusRef.current = null;
      }
    };
  }, [standalone]);
  useEffect(() => {
    if (standalone) return;
    return () => {
      returnFocusRef.current = null;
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
    setOpenError(false);
    if (onClose) onClose();
    else useSpotlightStore.getState().closeSpotlight();
  }, [onClose]);

  const runSpotlightItem = useCallback((item: SpotlightItem) => {
    setOpenError(false);
    try {
      const maybePromise = item.run();
      if (maybePromise && typeof maybePromise.then === "function") {
        void maybePromise.catch(() => {
          setOpenError(true);
        });
      }
    } catch {
      setOpenError(true);
    }
  }, []);

  const getScopeLabel = useCallback((tabScope: UnifiedSearchScope) => {
    switch (tabScope) {
      case "all":
        return fmt("codex.commandMenu.scope.everywhere", SCOPE_LABELS.all.zh, SCOPE_LABELS.all.en);
      case "chats":
        return fmt("codex.commandMenu.scope.chats", SCOPE_LABELS.chats.zh, SCOPE_LABELS.chats.en);
      case "actions":
        return fmt("codex.commandMenu.scope.actions", SCOPE_LABELS.actions.zh, SCOPE_LABELS.actions.en);
      case "files":
        return fmt("codex.commandMenu.scope.files", SCOPE_LABELS.files.zh, SCOPE_LABELS.files.en);
      case "text":
        return fmt("codex.commandMenu.scope.text", SCOPE_LABELS.text.zh, SCOPE_LABELS.text.en);
      case "browser":
        return formatMessage({ id: "codex.commandMenu.browserTabs", defaultMessage: SCOPE_LABELS.browser.en });
      case "skills":
        return fmt("codex.spotlight.scope.skills", SCOPE_LABELS.skills.zh, SCOPE_LABELS.skills.en);
    }
  }, [fmt, formatMessage]);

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
        badge: formatShortcutForDisplay("Mod+N"),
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
        badge: formatShortcutForDisplay("Mod+,"),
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
        badge: formatShortcutForDisplay("Mod+K"),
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
        badge: formatShortcutForDisplay("Mod+T"),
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
    const localConversations = new Map(conversations.map(item => [item.id, item]));
    for (const hit of chatSearch.results) {
      const targetHostId = hit.host_id?.trim() || currentHostId;
      if (!isSearchableConversation(hit.conversation)) continue;
      if (targetHostId === currentHostId) {
        const local = localConversations.get(hit.conversation.id);
        if (local && !isSearchableConversation(local)) continue;
      }
      const compositeKey = searchResultCompositeKey(hit, currentHostId);
      if (seen.has(compositeKey)) continue;
      seen.add(compositeKey);
      const target = searchResultConversation(hit);
      const isForeignHost = targetHostId !== currentHostId;
      const hostLabel = hit.host_name || resolveCatalogHostDisplayName(targetHostId);
      items.push({
        id: `chat:hit:${targetHostId}:${target.id}:${hit.message_id ?? ""}`,
        scope: "chats",
        conversationId: target.id,
        title: target.title || target.id,
        subtitle: hit.snippet || target.workspaceRoot || "",
        badge: isForeignHost ? hostLabel : (hit.message_id ? (isEn ? "Match" : "内容匹配") : undefined),
        hostId: targetHostId,
        run: async () => {
          const result = await navigateToHostConversation({
            conversationId: target.id,
            hostId: targetHostId,
            hostName: hostLabel,
            messageId: hit.message_id || undefined,
          });
          if (!result.ok) {
            setOpenError(true);
            return;
          }
          finishClose();
        },
      });
    }
    for (const conv of conversations) {
      if (!isSearchableConversation(conv)) continue;
      const compositeKey = `${currentHostId}:${conv.id}`;
      if (seen.has(compositeKey)) continue;
      const label = conv.title || conv.id;
      if (lowerQuery && !`${label} ${conv.workspaceRoot ?? ""}`.toLowerCase().includes(lowerQuery)) continue;
      seen.add(compositeKey);
      items.push({
        id: `chat:${conv.id}`,
        scope: "chats",
        conversationId: conv.id,
        title: label,
        subtitle: conv.workspaceRoot || (isEn ? "Standalone chat" : "独立聊天"),
        hostId: currentHostId,
        run: async () => {
          const result = await navigateToHostConversation({
            conversationId: conv.id,
            hostId: currentHostId,
          });
          if (!result.ok) {
            setOpenError(true);
            return;
          }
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
          title: fmt("codex.spotlight.viewAllChats", "查看全部聊天结果…", "View all chat results…"),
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

  const selectDirectionTarget = useCallback((direction: SpotlightChatDirection, list: SpotlightItem[]) => {
    if (list.length === 0) return 0;
    if (direction === "previous") return list.length - 1;
    const firstIsCurrent = Boolean(list[0].conversationId && list[0].conversationId === conversationId);
    return firstIsCurrent && list.length > 1 ? 1 : 0;
  }, [conversationId]);

  // Codex chat-search-command-menu: direction=previous starts on the last chat
  // result; direction=next skips the active chat when it is the first row.
  const pendingDirectionRef = useRef<SpotlightChatDirection | null>(initialDirection);
  const appliedDirectionSequenceRef = useRef<number>(directionRequest?.sequence ?? 0);

  useEffect(() => {
    setActiveIndex(0);
  }, [scope, query, fileMask]);

  useEffect(() => {
    const pending = pendingDirectionRef.current;
    if (!pending || scope !== "chats" || items.length === 0) return;
    pendingDirectionRef.current = null;
    setActiveIndex(selectDirectionTarget(pending, items));
  }, [items, scope, selectDirectionTarget]);

  // Repeated searchChatsPrevious/next while Spotlight is already open cycles the
  // Chats selection (Codex dispatches ArrowUp/ArrowDown on the query input), or
  // switches back to Chats scope first and then applies the direction.
  useEffect(() => {
    const request = directionRequest;
    if (!request || request.sequence === appliedDirectionSequenceRef.current) return;
    appliedDirectionSequenceRef.current = request.sequence;
    if (scope === "chats" && items.length > 0) {
      pendingDirectionRef.current = null;
      setActiveIndex((current) => {
        const index = Math.min(current, items.length - 1);
        return request.direction === "previous"
          ? (index - 1 + items.length) % items.length
          : (index + 1) % items.length;
      });
      return;
    }
    pendingDirectionRef.current = request.direction;
    if (scope !== "chats") {
      setScope("chats");
      inputRef.current?.focus();
    }
  }, [directionRequest, scope, items.length]);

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
      // Codex only turns Tab into scope switching from the command-menu input;
      // focus inside the options bar keeps the native Tab order so mask,
      // case/regex toggles, folder picker and mask history are keyboard reachable.
      const onQueryInput = event.target === inputRef.current || document.activeElement === inputRef.current;
      if (!onQueryInput || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      cycleScope(event.shiftKey ? -1 : 1);
      return;
    }
    if (event.key === "F6") {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      const surface = event.currentTarget;
      const onQueryInput = event.target === inputRef.current || document.activeElement === inputRef.current;
      if (onQueryInput) {
        // Codex Zy28.f: F6 focuses the first enabled control in the search
        // options bar (falling back to the close control); the next F6 returns
        // focus to the query input.
        const optionControl = surface.querySelector<HTMLElement>(
          '[data-search-options] :is(input, button, select, textarea, a[href], [tabindex="0"]):not([disabled]):not([tabindex="-1"])',
        );
        const closeControl = surface.querySelector<HTMLElement>("[data-search-close]");
        const target = optionControl ?? closeControl;
        if (target) {
          setOptionsFocused(true);
          target.focus();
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
        runSpotlightItem(items[clampedIndex]);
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

  const searchPlaceholder = scope === "text"
    ? fmt("codex.spotlight.textSearchPlaceholder", "在文件中全文搜索…", "Search text in files…")
    : scope === "files"
      ? fmt("codex.commandMenu.fileSearchPlaceholder", "搜索工作区文件…", "Search files")
      : scope === "chats"
        ? fmt("codex.commandMenu.chatSearchPlaceholder", "搜索聊天…", "Search chats")
        : scope === "actions"
          ? fmt("codex.commandMenu.actionSearchPlaceholder", "搜索命令…", "Search actions")
          : fmt("codex.commandMenu.desktopSearchPlaceholder", "搜索聊天、命令、文件、文本、浏览器标签页与技能…", "Search");

  const content = (
    <div
      className={`command-menu-dialog global-command-menu-dialog unified-search-dialog mc-spotlight-dialog-frame${standalone ? " mc-spotlight-dialog-standalone" : ""}`}
      onClick={(event) => event.stopPropagation()}
    >
      <div className="mc-spotlight-motion" data-open="true">
        <div
          ref={standalone ? undefined : dialogRef}
          className={`mc-spotlight-surface unified-search-surface${standalone ? " mc-spotlight-standalone" : ""}`}
          data-command-menu-variant={standalone ? "standalone" : undefined}
          data-desktop-search=""
          data-desktop-search-query={trimmedQuery ? "" : undefined}
          role={standalone ? "main" : "dialog"}
          aria-modal={standalone ? undefined : true}
          aria-label={fmt("codex.spotlight.title", "全局 Spotlight 搜索", "Spotlight Search")}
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
              aria-label={fmt("codex.spotlight.queryLabel", "Spotlight 搜索内容", "Spotlight search query")}
              placeholder={searchPlaceholder}
              value={query}
              autoFocus
              onFocus={() => setOptionsFocused(false)}
              onChange={(event) => {
                setOpenError(false);
                setQuery(event.target.value);
              }}
            />
            {query && (
              <button
                type="button"
                className="mc-spotlight-icon-btn"
                data-search-close=""
                aria-label={fmt("codex.spotlight.clearQuery", "清除搜索", "Clear query")}
                onClick={() => {
                  setOpenError(false);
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
            data-search-tabs=""
            role="tablist"
            aria-label={fmt("codex.commandMenu.searchScopes", "搜索作用域", "Search in")}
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
                    setOpenError(false);
                    setScope(tabScope);
                    inputRef.current?.focus();
                  }}
                >
                  {getScopeLabel(tabScope)}
                </button>
              );
            })}
          </div>

          {(scope === "files" || scope === "text") && (
            <div
              className="mc-spotlight-options-bar"
              data-testid="spotlight-search-options"
              data-search-options=""
              role="toolbar"
              tabIndex={-1}
              aria-label={fmt("codex.commandMenu.searchOptions", "搜索选项", "Search options")}
              onFocus={() => setOptionsFocused(true)}
            >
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
                title={effectiveRoot || fmt("codex.commandMenu.chooseSearchFolder", "选择要搜索的文件夹", "Choose a folder to search files")}
                onClick={() => { void handleChooseSearchFolder(); }}
              >
                <FolderOpen size={13} aria-hidden="true" />
                <span>{effectiveRoot ? effectiveRoot.split(/[/\\]/).filter(Boolean).pop() || effectiveRoot : (isEn ? "Choose folder" : "选择文件夹")}</span>
              </button>
            </div>
          )}

          {scope === "text" && maskHistory.length > 0 && (
            <div className="mc-spotlight-mask-history" aria-label={isEn ? "Previous file types" : "历史文件掩码"} onFocus={() => setOptionsFocused(true)}>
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
            aria-label={fmt("codex.spotlight.resultsLabel", "Spotlight 搜索结果", "Spotlight results")}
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
                      {fmt("codex.spotlight.searching", "正在搜索…", "Searching…")}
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
                        {fmt("codex.spotlight.retry", "重试", "Retry")}
                      </button>
                    </div>
                  )}
                  {!scopeLoading && !hasScopeError && items.length === 0 && (
                    <div className="mc-spotlight-empty">
                      {scope === "text" && !trimmedQuery
                        ? (isEn ? "Type text to search across workspace files (supports glob masks like *.ts)." : "输入关键词以全文检索工作区文件（支持 *.ts 等文件掩码）。")
                        : scope === "browser"
                          ? (isEn ? "No matching browser tabs open." : "当前没有匹配的内置浏览器标签页。")
                          : fmt("codex.spotlight.noMatches", "未找到匹配结果。", "No matching results.")}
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
                        onClick={() => runSpotlightItem(item)}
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
                          ? fmt("codex.spotlight.loadingMore", "正在加载更多…", "Loading more…")
                          : fmt("codex.spotlight.loadMore", "加载更多", "Load more")}
                      </button>
                    </div>
                  )}
                  {scopeLoading && items.length > 0 && !(scope === "chats" && chatSearch.hasMore) && (
                    <div className="mc-spotlight-status" role="status">
                      {fmt("codex.spotlight.searching", "正在搜索…", "Searching…")}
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
        {openError && (
          <div className="mc-spotlight-open-error" role="alert">
            {fmt(
              "codex.spotlight.openError",
              "无法打开此项目，请重试。",
              "Could not open this item. Try again",
            )}
          </div>
        )}
      </div>
    </div>
  );

  if (standalone) {
    return <div className="mc-spotlight-page-host">{content}</div>;
  }

  return (
    <div
      className="mc-spotlight-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) finishClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) finishClose();
      }}
    >
      {content}
    </div>
  );
}
