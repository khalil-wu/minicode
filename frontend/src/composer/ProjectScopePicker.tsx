import { useI18n } from "../i18n";
import { hasActiveFocusTrap, isImeComposingEvent } from "../hooks/useFocusTrap";
import { ProjectSearchOptions } from "./ProjectSearchOptions";
import { WorkLocationMenu } from "./WorkLocationMenu";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Check, Folder, GitBranch, Laptop, LoaderCircle, X } from "../lib/icons";
import { openWorkspaceGitView } from "../shell/code-sidebar-store";
import { Tip } from "../components/Tooltip";
import { useAppStore } from "../stores";
import * as workspaceFolder from "../workspace/open-workspace-folder";
import { projectDisplayLabel, projectExecutionRoot, projectOwnsWorkspace, selectedWorkspaceProject } from "../lib/project-registry";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { isDesktop } from "../desktop/runtime";
import { usePanelVisible } from "../shell/panel-visibility";
import { useCodeSourceThemeStyle } from "../shell/code-source-theme";
import { handoffConversationWorktree } from "../lib/handoff-worktree";
import { commandResultSucceeded, LONG_COMMAND_RESULT_TIMEOUT_MS, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { toBackendPermissionMode } from "../protocol/permissions";
import { fetchWorkspaceGitWorktree, listWorkspaceTree, switchWorkspaceGitWorktree, type WorkspaceGitWorktreeResponse } from "../protocol/workspace";
import { pushToast } from "../overlays/ToastContainer";
import { selectDraftWorktree, getDraftExtendedOptions, readSelectedLocalEnvironment, setDraftExtendedOptions, writeSelectedLocalEnvironment } from "../stores/conversation-drafts";
import {
  clearConsumedIncludeUncommitted,
  getDraftMemoryOverride,
  PENDING_DRAFT_SLOT_ID,
  readSelectedIncludeUncommitted,
  recordMaterializedConversationMemoryState,
  writeSelectedIncludeUncommitted,
} from "./composer-draft-options-state";

const projectName = (root: string) => workspaceDisplayName(canonicalWorkspacePath(root));
type ProjectMenuPosition = { left: number; top: number; minWidth: number; maxWidth: number; maxHeight: number; side: "top" | "bottom" };

export interface ProjectScopePickerProps {
  variant?: "composer" | "hero";
  children?: ReactNode;
}

const focusComposerInput = () => {
  const input = Array.from(document.querySelectorAll<HTMLElement>("[data-composer-input]"))
    .find(node => !node.closest("[hidden], [inert], [aria-hidden='true']"));
  if (!input) return false;
  input.focus({ preventScroll: true });
  return document.activeElement === input || input.contains(document.activeElement);
};

export function ProjectScopePicker({ variant = "composer", children }: ProjectScopePickerProps = {}) {
  const { t: tr, locale, formatMessage } = useI18n();
  const chooseProject = formatMessage({ id: "composer.localCwdDropdown.chooseProjectAccessibleLabel" });
  const isEn = locale === "en-US";
  const visible = usePanelVisible();
  const sourceThemeStyle = useCodeSourceThemeStyle();
  const align = variant === "hero" ? "center" : "start";
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const projects = useAppStore(state => state.recentWorkspaces);
  const workspaceGit = useAppStore(state => state.workspaceGit);
  const appMode = useAppStore(state => state.appMode);
  const conversationId = useAppStore(state => state.conversationId);
  const conversation = useAppStore(state => state.conversations.find(item => item.id === state.conversationId));
  const draftId = useAppStore(state => state.activeConversationDraftId);
  const draftWorktree = useAppStore(state => draftId ? state.conversationDrafts[draftId]?.worktree : undefined);
  const workspaceRoot = conversation?.executionCwd && !conversation.workspaceRoot && !conversation.worktreePath ? "" : workingDirectory;
  const [open, setOpen] = useState(false);
  const [locationOpen, setLocationOpen] = useState(false);
  const [targetOpen, setTargetOpen] = useState(false);
  const [targetLoading, setTargetLoading] = useState(false);
  const [targetBusyStage, setTargetBusyStage] = useState<string | null>(null);
  const [targetError, setTargetError] = useState<string>("");
  const [worktreeInfo, setWorktreeInfo] = useState<WorkspaceGitWorktreeResponse | null>(null);
  const [selectedBaseBranch, setSelectedBaseBranch] = useState<string>("");
  useEffect(() => {
    setSelectedBaseBranch("");
    setWorktreeInfo(null);
  }, [draftId, workspaceRoot]);
  useEffect(() => {
    if (draftWorktree?.baseBranch) setSelectedBaseBranch(draftWorktree.baseBranch);
  }, [draftWorktree?.baseBranch, draftId]);
  const [includeUncommitted, setIncludeUncommitted] = useState<boolean>(() =>
    readSelectedIncludeUncommitted(workspaceRoot, draftId),
  );
  const [environmentSelection, setEnvironmentSelection] = useState<string>(() =>
    getDraftExtendedOptions(draftId)?.environmentName || readSelectedLocalEnvironment(workspaceRoot),
  );
  const [environments, setEnvironments] = useState<string[]>([]);
  const [environmentsLoading, setEnvironmentsLoading] = useState(false);
  const [hasSubmodules, setHasSubmodules] = useState(false);
  const targetTriggerRef = useRef<HTMLButtonElement | null>(null);
  const targetMenuRef = useRef<HTMLDivElement | null>(null);
  const [targetPos, setTargetPos] = useState<ProjectMenuPosition | null>(null);
  const targetMenuId = useId();
  const targetMenuReady = targetPos !== null;
  const [menuPosition, setMenuPosition] = useState<ProjectMenuPosition | null>(null);
  const menuReady = menuPosition !== null;
  const [clearSuppressed, setClearSuppressed] = useState(false);
  const picker = useRef<HTMLElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const selectedValueId = useId();
  const close = () => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  const clearProject = () => {
    setOpen(false);
    if (workspaceRoot) useAppStore.getState().startConversationDraft({ bindWorkspace: false, appMode: "cowork" });
    if (variant === "hero") focusComposerInput();
    else trigger.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!visible || variant !== "composer") return;
    const openPicker = () => { setLocationOpen(false); setOpen(true); };
    window.addEventListener("composer:open-project-picker", openPicker);
    return () => window.removeEventListener("composer:open-project-picker", openPicker);
  }, [variant, visible]);
  useEffect(() => { setOpen(false); setLocationOpen(false); setTargetOpen(false); setTargetError(""); }, [workspaceRoot, draftId, conversation?.id, visible]);
  useEffect(() => {
    if (!targetOpen || !visible || !workspaceRoot) return;
    setIncludeUncommitted(readSelectedIncludeUncommitted(workspaceRoot, draftId));
    let cancelled = false;
    setTargetLoading(true);
    setTargetError("");
    void fetchWorkspaceGitWorktree(workspaceRoot)
      .then((info) => {
        if (cancelled) return;
        setWorktreeInfo(info);
        if (info.current_branch) {
          setSelectedBaseBranch((current) => current || info.current_branch || "");
        }
      })
      .catch(() => {
        if (!cancelled) setWorktreeInfo(null);
      })
      .finally(() => {
        if (!cancelled) setTargetLoading(false);
      });
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !targetTriggerRef.current?.contains(event.target) && !targetMenuRef.current?.contains(event.target)) {
        setTargetOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event) || hasActiveFocusTrap()) return;
      const target = event.target instanceof Element ? event.target : null;
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      const inTargetUi = (el: Element | null) => Boolean(el && (targetMenuRef.current?.contains(el) || targetTriggerRef.current?.contains(el)));
      if (target && !inTargetUi(target) && target.closest(".mc-select-menu, [role='listbox'], [role='menu'], [role='dialog'], [role='alertdialog']")) return;
      const inExternalEditable = (el: Element | null) => Boolean(
        el && !inTargetUi(el)
        && el.closest(".monaco-editor, .ProseMirror, .xterm, [data-composer-input], input, textarea, select, [contenteditable='true']"),
      );
      if (!inTargetUi(target) && (inExternalEditable(target) || inExternalEditable(active))) return;
      event.preventDefault();
      event.stopPropagation();
      setTargetOpen(false);
      targetTriggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", onKey);
    return () => {
      cancelled = true;
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", onKey);
    };
  }, [targetOpen, visible, workspaceRoot]);
  useLayoutEffect(() => {
    if (!targetOpen || !visible || !workspaceRoot) { setTargetPos(null); return; }
    const place = () => {
      const anchor = targetTriggerRef.current;
      const surface = targetMenuRef.current;
      if (!anchor || !surface) return;
      const viewport = window.visualViewport;
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportWidth = viewport?.width ?? window.innerWidth;
      const viewportHeight = viewport?.height ?? window.innerHeight;
      const rect = anchor.getBoundingClientRect();
      // djlF -> ZgGf.Ab/nzx4: measured content, start alignment, 5px gap and 6px collisions.
      const maxWidth = Math.max(0, Math.min(340, viewportWidth - 12));
      const minWidth = Math.min(290, maxWidth);
      const width = Math.min(maxWidth, Math.max(minWidth, surface.offsetWidth || minWidth));
      const options = surface.querySelector<HTMLDivElement>(".composer-project-options");
      const contentHeight = Math.max(surface.getBoundingClientRect().height, surface.scrollHeight)
        + Math.max(0, (options?.scrollHeight ?? 0) - (options?.clientHeight ?? 0));
      const above = Math.max(0, rect.top - viewportTop - 11);
      const below = Math.max(0, viewportTop + viewportHeight - rect.bottom - 11);
      const preferredSide = anchor.closest<HTMLElement>("[data-dropdown-overlay-side]")?.dataset.dropdownOverlaySide;
      let opensAbove = preferredSide === "top" || preferredSide !== "bottom" && above > below;
      if ((opensAbove ? above : below) < contentHeight && (opensAbove ? below : above) > (opensAbove ? above : below)) opensAbove = !opensAbove;
      const maxHeight = Math.min(350, opensAbove ? above : below, Math.max(0, viewportHeight - 12));
      const height = Math.min(contentHeight, maxHeight);
      const left = Math.max(viewportLeft + 6, Math.min(rect.left, viewportLeft + viewportWidth - width - 6));
      const top = Math.max(viewportTop + 6, opensAbove ? rect.top - height - 5 : rect.bottom + 5);
      const next: ProjectMenuPosition = { left, top, minWidth, maxWidth, maxHeight, side: opensAbove ? "top" : "bottom" };
      setTargetPos(previous => previous && Object.keys(next).every(key => previous[key as keyof ProjectMenuPosition] === next[key as keyof ProjectMenuPosition]) ? previous : next);
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    observer?.observe(targetTriggerRef.current!);
    observer?.observe(targetMenuRef.current!);
    const followScroll = (event: Event) => { if (!(event.target instanceof Node) || !targetMenuRef.current?.contains(event.target)) place(); };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", followScroll, true);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", followScroll, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [targetOpen, visible, workspaceRoot]);
  useEffect(() => {
    if (targetOpen && visible && targetMenuReady) targetMenuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
  }, [targetOpen, visible, targetMenuReady]);
  useLayoutEffect(() => {
    if (!open || !visible) { setMenuPosition(null); return; }
    const place = () => {
      const anchor = trigger.current;
      const surface = menu.current;
      if (!anchor || !surface) return;
      const viewport = window.visualViewport;
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportWidth = viewport?.width ?? window.innerWidth;
      const viewportHeight = viewport?.height ?? window.innerHeight;
      const viewportRight = viewportLeft + viewportWidth;
      const viewportBottom = viewportTop + viewportHeight;
      const rect = anchor.getBoundingClientRect();
      // ZZgR -> nzx4: start alignment for composer capsule, center for home hero, 6px collisions and 5px standalone gap.
      const maxWidth = Math.max(0, viewportWidth - 16);
      const minWidth = Math.min(260, maxWidth);
      const width = Math.min(maxWidth, Math.max(minWidth, surface.offsetWidth || minWidth));
      const options = surface.querySelector<HTMLDivElement>(".composer-project-options");
      const contentHeight = surface.scrollHeight + Math.max(0, (options?.scrollHeight ?? 0) - (options?.clientHeight ?? 0));
      const desiredHeight = Math.min(350, contentHeight);
      const above = Math.max(0, rect.top - viewportTop - 6 - 5);
      const below = Math.max(0, viewportBottom - rect.bottom - 6 - 5);
      const preferredSide = anchor.closest<HTMLElement>("[data-dropdown-overlay-side]")?.dataset.dropdownOverlaySide;
      let opensAbove = preferredSide === "top" || preferredSide === "auto" && above > below;
      if ((opensAbove ? above : below) < desiredHeight && (opensAbove ? below : above) > (opensAbove ? above : below)) opensAbove = !opensAbove;
      const maxHeight = Math.min(350, opensAbove ? above : below, Math.max(0, viewportHeight - 16));
      const height = Math.min(contentHeight, maxHeight);
      const desiredLeft = align === "center" ? rect.left + (rect.width - width) / 2 : rect.left;
      const left = Math.max(viewportLeft + 6, Math.min(desiredLeft, viewportRight - width - 6));
      const top = Math.max(viewportTop + 6, Math.min(opensAbove ? rect.top - height - 5 : rect.bottom + 5, viewportBottom - height - 6));
      const dpr = window.devicePixelRatio || 1;
      const next: ProjectMenuPosition = {
        left: Math.round(left * dpr) / dpr, top: Math.round(top * dpr) / dpr,
        minWidth, maxWidth, maxHeight, side: opensAbove ? "top" : "bottom",
      };
      setMenuPosition(previous => previous && Object.keys(next).every(key => previous[key as keyof ProjectMenuPosition] === next[key as keyof ProjectMenuPosition]) ? previous : next);
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    observer?.observe(trigger.current!);
    observer?.observe(menu.current!);
    if (picker.current) observer?.observe(picker.current);
    if (picker.current?.parentElement) observer?.observe(picker.current.parentElement);
    const followScroll = (event: Event) => { if (!(event.target instanceof Node) || !menu.current?.contains(event.target)) place(); };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", followScroll, true);
    const viewport = window.visualViewport;
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", followScroll, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [align, open, visible]);
  useEffect(() => {
    if (!open || !visible || !menuReady) return;
    menu.current?.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
  }, [open, visible, menuReady]);
  useEffect(() => {
    if (!open || !visible) return;
    const outside = (event: MouseEvent) => {
      if (event.target instanceof Node && !picker.current?.contains(event.target) && !menu.current?.contains(event.target)) setOpen(false);
    };
    const blur = () => setOpen(false);
    document.addEventListener("mousedown", outside);
    window.addEventListener("blur", blur);
    return () => { document.removeEventListener("mousedown", outside); window.removeEventListener("blur", blur); };
  }, [open, visible]);
  const selectedProject = selectedWorkspaceProject(projects, conversation?.projectId, workspaceRoot);
  const selectedLabel = projectDisplayLabel(selectedProject, workspaceRoot);
  const branch = workspaceRoot && workspaceGit && workspaceRootsEqual(workspaceGit.currentPath, workspaceRoot)
    ? workspaceGit.branch
    : workspaceRoot && conversation && workspaceRootsEqual(conversation.worktreePath || conversation.workspaceRoot, workspaceRoot) ? conversation.gitBranch : undefined;
  const worktree = Boolean(workspaceRoot && (
    draftWorktree ||
    (workspaceGit?.isWorktree && workspaceRootsEqual(workspaceGit.currentPath, workspaceRoot))
    || (conversation?.worktreePath && workspaceRootsEqual(conversation.worktreePath, workspaceRoot))
  ));
  const localDesktop = isDesktop() && !window.__MINICODE_RUNTIME__?.remoteHost;
  const localCoworkHome = appMode === "cowork" && conversationId === null && localDesktop && !worktree;
  useEffect(() => {
    if (!visible || variant !== "composer") return;
    const openEnvironment = () => {
      if (localDesktop && localCoworkHome && !workspaceRoot) { setOpen(false); setTargetOpen(false); setLocationOpen(true); }
      else if (localDesktop && workspaceRoot) { setOpen(false); setLocationOpen(false); setTargetOpen(true); }
      else { setLocationOpen(false); setTargetOpen(false); setOpen(true); }
    };
    window.addEventListener("composer:open-environment-picker", openEnvironment);
    return () => window.removeEventListener("composer:open-environment-picker", openEnvironment);
  }, [variant, visible, localDesktop, localCoworkHome, workspaceRoot]);
  const clearAvailable = Boolean(workspaceRoot) && !open && !clearSuppressed;
  const menuOrigin = align === "center"
    ? (menuPosition?.side === "top" ? "bottom center" : "top center")
    : (menuPosition?.side === "top" ? "bottom left" : "top left");
  const dropdownMenu = open && visible ? createPortal(<div ref={menu} id={menuId} className="mc-dropdown-menu composer-project-menu" role="dialog" aria-label={chooseProject}
    data-source-code-theme={sourceThemeStyle ? "true" : undefined}
    data-side={menuPosition?.side ?? "bottom"} style={{ ...sourceThemeStyle, position: "fixed", left: menuPosition?.left ?? 0, top: menuPosition?.top ?? 0,
      bottom: "auto", right: "auto", minWidth: menuPosition?.minWidth, maxWidth: menuPosition?.maxWidth, maxHeight: menuPosition?.maxHeight,
      visibility: menuPosition ? undefined : "hidden", "--mc-menu-origin": menuOrigin } as CSSProperties} onKeyDown={event => {
    if (isImeComposingEvent(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.key === "Escape") {
      if (!event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); close(); }
      return;
    }
  }}>
    <ProjectSearchOptions
      projects={projects}
      selectedPath={selectedProject?.path}
      inProject={Boolean(workspaceRoot)}
      onSelect={project => {
        setOpen(false);
        if (!projectOwnsWorkspace(project, workspaceRoot)) {
          if (draftId) useAppStore.getState().startConversationDraft({ bindWorkspace: true, workspaceRoot: projectExecutionRoot(project), appMode: "cowork" });
          else void workspaceFolder.activateWorkspaceFolder(projectExecutionRoot(project), "cowork");
        }
        if (!focusComposerInput()) trigger.current?.focus({ preventScroll: true });
      }}
      onCreate={() => { close(); useAppStore.setState({ projectEditTarget: "create" }); }}
      onClear={clearProject}
    />
  </div>, document.body) : null;

  useEffect(() => {
    if (!targetOpen || !visible || !workspaceRoot) return;
    setEnvironmentSelection(getDraftExtendedOptions(draftId)?.environmentName || readSelectedLocalEnvironment(workspaceRoot));
    let cancelled = false;
    setEnvironmentsLoading(true);
    void Promise.all([
      listWorkspaceTree(workspaceRoot, ".").catch(() => null),
      listWorkspaceTree(workspaceRoot, ".codex/environments").catch(() => null),
    ]).then(([rootTree, envTree]) => {
      if (cancelled) return;
      setHasSubmodules((rootTree?.children ?? []).some((node) => node.name === ".gitmodules"));
      setEnvironments((envTree?.children ?? [])
        .filter((node) => !node.is_dir && /\.(toml|json|ya?ml)$/i.test(node.name))
        .map((node) => node.name.replace(/\.(toml|json|ya?ml)$/i, "")));
    }).finally(() => { if (!cancelled) setEnvironmentsLoading(false); });
    return () => { cancelled = true; };
  }, [targetOpen, visible, workspaceRoot, draftId]);

  if (variant === "hero") {
    return (
      <>
        <button
          ref={node => {
            picker.current = node;
            trigger.current = node;
          }}
          type="button"
          className="workbench-empty-project"
          aria-expanded={open && visible}
          aria-controls={open && visible ? menuId : undefined}
          aria-haspopup="dialog"
          data-state={open && visible ? "open" : "closed"}
          title={workspaceRoot || undefined}
          onClick={() => { setOpen(value => !value); }}
        >
          {children ?? selectedLabel}
        </button>
        {dropdownMenu}
      </>
    );
  }

  const selectEnvironment = (envName: string) => {
    setEnvironmentSelection(envName);
    writeSelectedLocalEnvironment(workspaceRoot, envName);
    const state = useAppStore.getState();
    const targetDraftId = state.activeConversationDraftId
      ?? (typeof state.startConversationDraft === "function"
        ? state.startConversationDraft({ bindWorkspace: true, workspaceRoot, appMode: state.appMode })
        : PENDING_DRAFT_SLOT_ID);
    setDraftExtendedOptions(targetDraftId, { environmentName: envName || undefined });
  };

  const createIsolatedWorktreeSession = async () => {
    if (!workspaceRoot || targetBusyStage) return;
    setTargetError("");
    if (conversationId) {
      setTargetBusyStage(isEn ? "Handing off chat to worktree…" : "正在将当前会话移交至隔离工作树…");
      try {
        const ok = await handoffConversationWorktree(
          conversationId,
          conversation?.title || tr("新聊天"),
          "worktree",
          { throwOnError: true },
        );
        if (ok) setTargetOpen(false);
      } catch (reason) {
        setTargetError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        setTargetBusyStage(null);
      }
      return;
    }
    if (draftId && localDesktop) {
      if (selectDraftWorktree(draftId, { baseBranch: selectedBaseBranch || branch || undefined })) {
        setTargetOpen(false);
        focusComposerInput();
      }
      return;
    }
    setTargetBusyStage(isEn ? "Preparing isolated worktree…" : "正在创建隔离 Worktree…");
    try {
      const state = useAppStore.getState();
      const draftExt = getDraftExtendedOptions(state.activeConversationDraftId) ?? getDraftExtendedOptions(PENDING_DRAFT_SLOT_ID);
      const draftOverride = getDraftMemoryOverride(state.activeConversationDraftId);
      const effectiveIncludeUncommitted = includeUncommitted || readSelectedIncludeUncommitted(workspaceRoot, state.activeConversationDraftId);
      const selectedEnv = environmentSelection || draftExt?.environmentName || readSelectedLocalEnvironment(workspaceRoot);
      const effectiveMemoryMode = draftExt?.ephemeral
        ? "disabled"
        : draftExt?.memoryMode
          ?? (typeof draftOverride?.generateMemories === "boolean"
            ? (draftOverride.generateMemories ? "enabled" : "disabled")
            : undefined);
      const effectiveUseMemories = draftExt?.ephemeral
        ? false
        : typeof draftExt?.useMemories === "boolean"
          ? draftExt.useMemories
          : draftOverride?.useMemories;
      const result = await sendClientCommandAwaitResult(
        {
          type: "conversation.create",
          conversation_type: "main",
          ...(draftExt?.ephemeral ? { ephemeral: true } : {}),
          git_isolated: true,
          workspace_root: workspaceRoot,
          permission_mode: toBackendPermissionMode(state.permissionMode),
          ...(selectedBaseBranch ? { base_branch: selectedBaseBranch } : {}),
          ...(effectiveIncludeUncommitted ? { include_uncommitted: true } : {}),
          ...(selectedEnv ? { environment_name: selectedEnv } : {}),
          ...(effectiveMemoryMode ? { memory_mode: effectiveMemoryMode } : {}),
          ...(typeof effectiveUseMemories === "boolean" ? { use_memories: effectiveUseMemories } : {}),
        },
        "conversation.create",
        { timeoutMs: LONG_COMMAND_RESULT_TIMEOUT_MS, silent: true },
      );
      if (!commandResultSucceeded(result)) {
        throw new Error(result.message || (isEn ? "Worktree setup failed" : "创建隔离 Worktree 失败"));
      }
      const createdConvId = typeof result.data?.conversation_id === "string" ? result.data.conversation_id : "";
      if (!draftExt?.ephemeral && createdConvId && (effectiveMemoryMode || typeof effectiveUseMemories === "boolean")) {
        recordMaterializedConversationMemoryState(createdConvId, {
          memoryMode: effectiveMemoryMode,
          useMemories: effectiveUseMemories,
        });
      }
      clearConsumedIncludeUncommitted(workspaceRoot);
      setTargetOpen(false);
      pushToast(isEn ? "Isolated worktree ready" : "已切换到新隔离 Worktree", "success");
    } catch (reason) {
      setTargetError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setTargetBusyStage(null);
    }
  };

  const handoffToLocalWorkspace = async () => {
    if (!conversationId || targetBusyStage) return;
    setTargetError("");
    setTargetBusyStage(isEn ? "Moving chat back to local checkout…" : "正在移回本地工作区…");
    try {
      const ok = await handoffConversationWorktree(
        conversationId,
        conversation?.title || tr("新聊天"),
        "local",
        { throwOnError: true },
      );
      if (ok) setTargetOpen(false);
    } catch (reason) {
      setTargetError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setTargetBusyStage(null);
    }
  };

  const switchToExistingWorktree = async (targetPath: string) => {
    if (!workspaceRoot || targetBusyStage) return;
    setTargetError("");
    const mainPath = worktreeInfo?.main_repo_path || conversation?.workspaceRoot;
    if (conversationId && (worktree || conversation?.gitIsolated) && mainPath && workspaceRootsEqual(targetPath, mainPath)) {
      await handoffToLocalWorkspace();
      return;
    }
    setTargetBusyStage(isEn ? "Switching worktree…" : "正在切换工作树…");
    try {
      const switched = await switchWorkspaceGitWorktree(workspaceRoot, targetPath);
      if (!switched || switched.success === false) {
        throw new Error(switched?.error || (isEn ? "Unable to switch worktree" : "无法切换工作树"));
      }
      await workspaceFolder.activateWorkspaceFolder(targetPath, appMode === "code" ? "code" : "cowork");
      setTargetOpen(false);
    } catch (reason) {
      setTargetError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setTargetBusyStage(null);
    }
  };

  const baseBranchOptions = Array.from(new Set([
    ...(branch ? [branch] : []),
    ...(worktreeInfo?.current_branch ? [worktreeInfo.current_branch] : []),
    ...((worktreeInfo?.worktrees ?? []).map((wt) => wt.branch).filter((b): b is string => Boolean(b))),
  ]));
  const existingWorktrees = (worktreeInfo?.worktrees ?? []).filter((wt) => wt.path && !workspaceRootsEqual(wt.path, workspaceRoot));

  const targetDropdown = targetOpen && visible && workspaceRoot ? createPortal(
    <div
      ref={targetMenuRef}
      id={targetMenuId}
      className="mc-dropdown-menu composer-project-menu"
      role="dialog"
      aria-label={isEn ? "Execution target" : "选择执行目标"}
      data-source-code-theme={sourceThemeStyle ? "true" : undefined}
      data-testid="execution-target-menu"
      data-side={targetPos?.side ?? "top"}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229
          || event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement
          || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        const buttons = Array.from(targetMenuRef.current!.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
        if (!buttons.length) return;
        const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
          : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next].focus();
      }}
      style={{
        ...sourceThemeStyle,
        position: "fixed",
        left: targetPos?.left ?? 0,
        top: targetPos?.top ?? 0,
        bottom: "auto",
        right: "auto",
        minWidth: targetPos?.minWidth ?? 290,
        maxWidth: targetPos?.maxWidth ?? 340,
        maxHeight: targetPos?.maxHeight,
        visibility: targetPos ? undefined : "hidden",
        padding: "8px",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      }}
    >
      <div style={{ fontSize: "12px", fontWeight: 600, color: "var(--text-secondary)", padding: "2px 4px" }}>
        {isEn ? "Execution target" : "执行目标（本地 / Worktree）"}
      </div>
      <div className="composer-project-options" style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
        <button
          type="button"
          aria-pressed={!worktree}
          disabled={Boolean(targetBusyStage)}
          onClick={() => {
            if (draftId && draftWorktree) {
              if (selectDraftWorktree(draftId, undefined)) setTargetOpen(false);
              return;
            }
            if (!worktree && !conversation?.gitIsolated) { setTargetOpen(false); return; }
            if (conversationId) {
              void handoffToLocalWorkspace();
              return;
            }
            const mainPath = worktreeInfo?.main_repo_path || conversation?.workspaceRoot;
            if (mainPath) void switchToExistingWorktree(mainPath);
            else setTargetOpen(false);
          }}
        >
          <Laptop size={15} aria-hidden="true" />
          <span>{isEn ? "Local checkout" : "本地工作区"}</span>
          {!worktree && <Check size={14} className="composer-project-selected" aria-hidden="true" />}
        </button>
        <button
          type="button"
          aria-pressed={worktree}
          disabled={Boolean(targetBusyStage)}
          data-target-action="create-worktree"
          onClick={() => void createIsolatedWorktreeSession()}
        >
          <GitBranch size={15} aria-hidden="true" />
          <span>
            {conversationId
              ? (isEn ? "Hand off to new worktree" : "移交至新隔离 Worktree")
              : (isEn ? "New isolated worktree" : "新建隔离 Worktree")}
          </span>
          {worktree && <Check size={14} className="composer-project-selected" aria-hidden="true" />}
        </button>
      </div>
      {!conversationId && baseBranchOptions.length > 0 && (
        <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "11px", color: "var(--text-muted)", padding: "0 4px" }}>
          <span>{isEn ? "Base branch" : "起始基线分支"}</span>
          <select
            aria-label={isEn ? "Base branch" : "起始基线分支"}
            value={selectedBaseBranch || baseBranchOptions[0] || ""}
            disabled={Boolean(targetBusyStage)}
            onChange={(event) => {
              setSelectedBaseBranch(event.target.value);
              if (draftId && draftWorktree) selectDraftWorktree(draftId, { baseBranch: event.target.value });
            }}
            style={{
              padding: "4px 6px",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle)",
              background: "var(--surface-base)",
              color: "var(--text-primary)",
              fontSize: "12px",
            }}
          >
            {baseBranchOptions.map((item) => (
              <option key={item} value={item}>{item}</option>
            ))}
          </select>
        </label>
      )}
      {!conversationId && (
        <label style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "11px", color: "var(--text-muted)", padding: "0 4px" }}>
          <span>{formatMessage({ id: "composer.worktreeOptions.environment", defaultMessage: "Environment" })}</span>
          <select
            aria-label={formatMessage({ id: "composer.worktreeEnvironment.title", defaultMessage: "Environment" })}
            value={environmentSelection}
            disabled={Boolean(targetBusyStage) || environmentsLoading}
            onChange={(event) => selectEnvironment(event.target.value)}
            style={{
              padding: "4px 6px",
              borderRadius: "6px",
              border: "1px solid var(--border-subtle)",
              background: "var(--surface-base)",
              color: "var(--text-primary)",
              fontSize: "12px",
            }}
          >
            <option value="">{formatMessage({ id: "composer.worktreeEnvironment.noEnvironmentOption", defaultMessage: "Work without environment" })}</option>
            {environmentSelection && !environments.includes(environmentSelection) && (
              <option value={environmentSelection}>{environmentSelection}</option>
            )}
            {environments.map((envName) => (
              <option key={envName} value={envName}>{envName}</option>
            ))}
          </select>
          {environments.length === 0 && !environmentsLoading && (
            <span style={{ fontSize: 10, color: "var(--text-muted)" }}>
              {formatMessage({ id: "composer.worktreeEnvironment.default", defaultMessage: "Default environment" })}
            </span>
          )}
        </label>
      )}
      {!conversationId && hasSubmodules && (
        <div
          role="status"
          data-testid="worktree-submodule-warning"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: "6px",
            padding: "6px 8px",
            borderRadius: "6px",
            background: "color-mix(in oklch, var(--state-warning, #f59e0b) 12%, var(--surface-page))",
            fontSize: "11px",
            lineHeight: 1.4,
          }}
        >
          <AlertTriangle size={13} aria-hidden="true" style={{ flexShrink: 0, marginTop: 1 }} />
          <span>{formatMessage({ id: "composer.mode.worktree.submoduleWarning", defaultMessage: "This repo has git submodules. Worktree creation may fail" })}</span>
        </div>
      )}
      {!conversationId && (
        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: "6px",
            fontSize: "12px",
            color: "var(--text-primary)",
            padding: "2px 4px",
            cursor: targetBusyStage ? "default" : "pointer",
          }}
        >
          <input
            type="checkbox"
            data-testid="project-scope-include-uncommitted"
            aria-label={isEn ? "Include uncommitted changes" : "包含未提交更改"}
            checked={includeUncommitted}
            disabled={Boolean(targetBusyStage)}
            onChange={(event) => {
              const checked = event.target.checked;
              setIncludeUncommitted(checked);
              writeSelectedIncludeUncommitted(workspaceRoot, checked);
              const state = useAppStore.getState();
              const targetDraftId = state.activeConversationDraftId
                ?? (typeof state.startConversationDraft === "function"
                  ? state.startConversationDraft({
                      bindWorkspace: true,
                      workspaceRoot,
                      appMode: state.appMode,
                    })
                  : PENDING_DRAFT_SLOT_ID);
              setDraftExtendedOptions(targetDraftId, { includeUncommitted: checked });
            }}
          />
          <span>{isEn ? "Include uncommitted changes" : "包含未提交更改"}</span>
        </label>
      )}
      {targetLoading && (
        <div role="status" style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11px", color: "var(--text-muted)", padding: "2px 4px" }}>
          <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
          <span>{isEn ? "Loading worktrees…" : "正在加载工作树…"}</span>
        </div>
      )}
      {existingWorktrees.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: "3px", borderTop: "1px solid var(--border-subtle)", paddingTop: "6px" }}>
          <span style={{ fontSize: "11px", color: "var(--text-muted)", padding: "0 4px" }}>
            {isEn ? "Existing worktrees" : "已有工作树"}
          </span>
          {existingWorktrees.slice(0, 5).map((wt) => (
            <button
              key={wt.path}
              type="button"
              disabled={Boolean(targetBusyStage)}
              title={wt.path}
              onClick={() => void switchToExistingWorktree(wt.path)}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                padding: "5px 6px",
                borderRadius: "6px",
                border: "none",
                background: "transparent",
                color: "var(--text-primary)",
                fontSize: "12px",
                cursor: "pointer",
                textAlign: "left",
              }}
            >
              <GitBranch size={13} aria-hidden="true" />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {wt.branch || projectName(wt.path)}
              </span>
            </button>
          ))}
        </div>
      )}
      {targetBusyStage && (
        <div role="status" data-worktree-progress="true" style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "var(--text-info, var(--accent-primary))", padding: "4px" }}>
          <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
          <span>{targetBusyStage}</span>
        </div>
      )}
      {targetError && (
        <div role="alert" data-worktree-error="true" style={{ display: "flex", flexDirection: "column", gap: "6px", padding: "6px 8px", borderRadius: "8px", border: "1px solid var(--border-subtle)", background: "var(--surface-base)", fontSize: "12px" }}>
          <span style={{ color: "var(--text-danger, #ef4444)" }}>{targetError}</span>
          <div style={{ display: "flex", gap: "6px" }}>
            <button type="button" className="mc-dialog-btn" data-variant="ghost" style={{ padding: "3px 8px", fontSize: "11px" }} onClick={() => { setTargetError(""); setTargetOpen(false); }}>
              {isEn ? "Use local workspace" : "改用本地工作区"}
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  ) : null;

  const canSwitchTarget = Boolean(workspaceRoot);
  const locationLabel = localCoworkHome ? tr("此计算机") : worktree ? tr("工作树") : tr("本地");
  const location = localDesktop && (localCoworkHome || workspaceRoot)
    ? localCoworkHome && !workspaceRoot
      ? <WorkLocationMenu open={locationOpen && visible} onOpenChange={next => {
        if (next) { setOpen(false); setTargetOpen(false); }
        setLocationOpen(next);
      }} onLocalSelected={() => setLocationOpen(false)} />
      : canSwitchTarget
      ? (
        <button
          ref={targetTriggerRef}
          type="button"
          className="composer-scope-location"
          data-location-kind={worktree ? "worktree" : "local"}
          aria-expanded={targetOpen && visible}
          aria-controls={targetOpen && visible ? targetMenuId : undefined}
          aria-haspopup="dialog"
          disabled={Boolean(targetBusyStage)}
          title={isEn ? "Switch execution target (Local / Worktree)" : "切换执行目标（本地 / Worktree）"}
          onClick={() => { setOpen(false); setTargetOpen((value) => !value); }}
        >
          {targetBusyStage
            ? <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
            : worktree ? <GitBranch size={15} aria-hidden="true" /> : <Laptop size={16} aria-hidden="true" />}
          <span>{locationLabel}</span>
        </button>
      )
      : (
        <span className="composer-scope-location" data-location-kind={worktree ? "worktree" : "local"}>
          <Laptop size={16} aria-hidden="true" /><span>{locationLabel}</span>
        </span>
      )
    : null;
  return <div ref={picker as RefObject<HTMLDivElement>} className="composer-project-scope">
    {localCoworkHome && location}
    <div className="composer-project-trigger-wrapper" data-clear-selector-available={clearAvailable ? "" : undefined}
      onPointerEnter={() => setClearSuppressed(false)} onPointerLeave={() => setClearSuppressed(false)}
      onPointerDownCapture={event => {
        if (!(event.target instanceof Element) || !event.target.closest("[data-clear-selector-button]")) setClearSuppressed(true);
      }}>
      <button ref={trigger} type="button" className="composer-project-trigger" aria-label={chooseProject} aria-describedby={selectedValueId}
        aria-expanded={open && visible} aria-controls={open && visible ? menuId : undefined} aria-haspopup="dialog" data-composer-navigation-target="workspace-project" title={workspaceRoot}
        onClick={() => { setLocationOpen(false); setTargetOpen(false); setOpen(value => !value); }}>
        <Folder size={16} className="composer-project-icon" data-clear-selector-icon="" aria-hidden="true" />
        <span id={selectedValueId} className="composer-project-label">{selectedLabel || chooseProject}</span>
      </button>
      {workspaceRoot && <Tip content={clearAvailable ? tr("不在项目中工作") : null} open={clearAvailable ? undefined : false}>
        <button type="button" className="composer-project-clear" tabIndex={-1} aria-label={tr("不在项目中工作")}
          data-clear-selector-button="" disabled={!clearAvailable} onClick={clearProject}>
          <X size={16} aria-hidden="true" />
        </button>
      </Tip>}
      {dropdownMenu}
      {targetDropdown}
    </div>
    {!localCoworkHome && location}
    {!localCoworkHome && branch && <button type="button" className="composer-scope-branch" aria-label={tr("查看分支 {branch}", { branch })} title={branch} onClick={() => openWorkspaceGitView()}><GitBranch size={16} /><span>{branch}</span></button>}
  </div>;
}
