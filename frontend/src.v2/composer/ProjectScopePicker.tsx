import { useI18n } from "../i18n";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Folder, FolderPlus, GitBranch, Laptop, Search, X } from "../lib/icons";
import { openWorkspaceGitView } from "../shell/codeSidebarStore";
import { Tip } from "../components/Tooltip";
import { useAppStore } from "../stores";
import * as workspaceFolder from "../workspace/openWorkspaceFolder";
import { projectExecutionRoot, projectOwnsWorkspace, projectWorkspaceRoots } from "../lib/project-registry";
import { canonicalWorkspacePath, workspaceDisplayName } from "../lib/workspace-display";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { isDesktop } from "../desktop/runtime";
import { usePanelVisible } from "../shell/panelVisibility";

const projectName = (root: string) => workspaceDisplayName(canonicalWorkspacePath(root));
type ProjectMenuPosition = { left: number; top: number; minWidth: number; maxWidth: number; maxHeight: number; side: "top" | "bottom" };

export interface ProjectScopePickerProps {
  variant?: "composer" | "hero";
}

const focusComposerInput = () => {
  const input = Array.from(document.querySelectorAll<HTMLElement>("[data-composer-input]"))
    .find(node => !node.closest("[hidden], [inert], [aria-hidden='true']"));
  if (!input) return false;
  input.focus({ preventScroll: true });
  return document.activeElement === input || input.contains(document.activeElement);
};

export function ProjectScopePicker({ variant = "composer" }: ProjectScopePickerProps = {}) {
  const { t: tr } = useI18n();
  const visible = usePanelVisible();
  const align = variant === "hero" ? "center" : "start";
  const workingDirectory = useAppStore(state => state.workingDirectory);
  const projects = useAppStore(state => state.recentWorkspaces);
  const workspaceGit = useAppStore(state => state.workspaceGit);
  const appMode = useAppStore(state => state.appMode);
  const conversationId = useAppStore(state => state.conversationId);
  const conversation = useAppStore(state => state.conversations.find(item => item.id === state.conversationId));
  const draftId = useAppStore(state => state.activeConversationDraftId);
  const workspaceRoot = conversation?.executionCwd && !conversation.workspaceRoot && !conversation.worktreePath ? "" : workingDirectory;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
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
    const openPicker = () => { setQuery(""); setOpen(true); };
    window.addEventListener("composer:open-project-picker", openPicker);
    return () => window.removeEventListener("composer:open-project-picker", openPicker);
  }, [variant, visible]);
  useEffect(() => { setOpen(false); }, [workspaceRoot, draftId, conversation?.id, visible]);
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
      const next: ProjectMenuPosition = { left, top, minWidth, maxWidth, maxHeight, side: opensAbove ? "top" : "bottom" };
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
  const selectedProject = projects.find(project => project.path === conversation?.projectId)
    ?? (workspaceRoot ? projects.find(project => projectOwnsWorkspace(project, workspaceRoot)) : undefined);
  const selectedLabel = selectedProject?.name?.trim()
    || (selectedProject ? projectName(selectedProject.path) : workspaceRoot ? projectName(workspaceRoot) : "");
  const filtered = projects.filter(project => `${project.name} ${project.path} ${projectWorkspaceRoots(project).join(" ")}`.toLowerCase().includes(query.toLowerCase()));
  const branch = workspaceRoot && workspaceGit && workspaceRootsEqual(workspaceGit.currentPath, workspaceRoot)
    ? workspaceGit.branch
    : workspaceRoot && conversation && workspaceRootsEqual(conversation.worktreePath || conversation.workspaceRoot, workspaceRoot) ? conversation.gitBranch : undefined;
  const worktree = Boolean(workspaceRoot && (
    (workspaceGit?.isWorktree && workspaceRootsEqual(workspaceGit.currentPath, workspaceRoot))
    || (conversation?.worktreePath && workspaceRootsEqual(conversation.worktreePath, workspaceRoot))
  ));
  const localDesktop = isDesktop() && !window.__MINICODE_RUNTIME__?.remoteHost;
  const localCoworkHome = appMode === "cowork" && conversationId === null && localDesktop && !worktree;
  const clearAvailable = Boolean(workspaceRoot) && !open && !clearSuppressed;
  const menuOrigin = align === "center"
    ? (menuPosition?.side === "top" ? "bottom center" : "top center")
    : (menuPosition?.side === "top" ? "bottom left" : "top left");
  const dropdownMenu = open && visible ? createPortal(<div ref={menu} id={menuId} className="mc-dropdown-menu composer-project-menu" role="dialog" aria-label={tr("选择项目")}
    data-side={menuPosition?.side ?? "bottom"} style={{ position: "fixed", left: menuPosition?.left ?? 0, top: menuPosition?.top ?? 0,
      bottom: "auto", right: "auto", minWidth: menuPosition?.minWidth, maxWidth: menuPosition?.maxWidth, maxHeight: menuPosition?.maxHeight,
      visibility: menuPosition ? undefined : "hidden", "--mc-menu-origin": menuOrigin } as CSSProperties} onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); return; }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    if (event.target instanceof HTMLInputElement && event.key !== "ArrowDown") return;
    event.preventDefault(); event.stopPropagation();
    const buttons = Array.from(menu.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
    if (!buttons.length) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next].focus();
  }}>
    <label><Search size={15} /><input aria-label={tr("搜索项目")} placeholder={tr("搜索项目")} value={query} onChange={event => setQuery(event.target.value)} /></label>
    <div className="composer-project-options">
      {filtered.map(project => <button type="button" key={project.path} aria-pressed={project.path === selectedProject?.path} title={projectWorkspaceRoots(project).join("\n")} onClick={() => {
        setOpen(false);
        if (!projectOwnsWorkspace(project, workspaceRoot)) {
          if (draftId) useAppStore.getState().startConversationDraft({ bindWorkspace: true, workspaceRoot: projectExecutionRoot(project), appMode: "cowork" });
          else void workspaceFolder.activateWorkspaceFolder(projectExecutionRoot(project), "cowork");
        }
        if (!focusComposerInput()) trigger.current?.focus({ preventScroll: true });
      }}><Folder size={16} /><span>{project.name?.trim() || projectName(project.path)}</span>{project.path === selectedProject?.path && <Check size={16} className="composer-project-selected" aria-hidden="true" />}</button>)}
      {!filtered.length && <p className="composer-add-status">{tr("没有匹配的项目")}</p>}
    </div>
    <div className="composer-project-actions">
      <button type="button" onClick={() => { close(); useAppStore.setState({ projectEditTarget: "create" }); }}><FolderPlus size={16} /><span>{tr("新建项目")}</span></button>
      <button type="button" aria-pressed={!workspaceRoot} onClick={clearProject}><X size={16} /><span>{tr("不在项目中工作")}</span></button>
    </div>
  </div>, document.body) : null;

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
          onClick={() => { setOpen(value => !value); setQuery(""); }}
        >
          {selectedLabel}
        </button>
        {dropdownMenu}
      </>
    );
  }

  // The current runtime has no execution-target picker; keep this status read-only.
  const location = localDesktop && (localCoworkHome || workspaceRoot)
    ? <span className="composer-scope-location" data-location-kind={worktree ? "worktree" : "local"}>
      <Laptop size={16} aria-hidden="true" /><span>{localCoworkHome ? tr("此计算机") : worktree ? tr("工作树") : tr("本地")}</span>
    </span> : null;
  return <div ref={picker as RefObject<HTMLDivElement>} className="composer-project-scope">
    {localCoworkHome && location}
    <div className="composer-project-trigger-wrapper" data-clear-selector-available={clearAvailable ? "" : undefined}
      onPointerEnter={() => setClearSuppressed(false)} onPointerLeave={() => setClearSuppressed(false)}
      onPointerDownCapture={event => {
        if (!(event.target instanceof Element) || !event.target.closest("[data-clear-selector-button]")) setClearSuppressed(true);
      }}>
      <button ref={trigger} type="button" className="composer-project-trigger" aria-label={tr("选择项目")} aria-describedby={selectedValueId}
        aria-expanded={open && visible} aria-controls={open && visible ? menuId : undefined} aria-haspopup="dialog" data-composer-navigation-target="workspace-project" title={workspaceRoot}
        onClick={() => { setOpen(value => !value); setQuery(""); }}>
        <Folder size={16} className="composer-project-icon" data-clear-selector-icon="" aria-hidden="true" />
        <span id={selectedValueId} className="composer-project-label">{selectedLabel || tr("选择项目")}</span>
      </button>
      {workspaceRoot && <Tip content={clearAvailable ? tr("不在项目中工作") : null} open={clearAvailable ? undefined : false}>
        <button type="button" className="composer-project-clear" tabIndex={-1} aria-label={tr("不在项目中工作")}
          data-clear-selector-button="" disabled={!clearAvailable} onClick={clearProject}>
          <X size={16} aria-hidden="true" />
        </button>
      </Tip>}
      {dropdownMenu}
    </div>
    {!localCoworkHome && location}
    {branch && <button type="button" className="composer-scope-branch" aria-label={tr("查看分支 {branch}", { branch })} title={branch} onClick={() => openWorkspaceGitView()}><GitBranch size={16} /><span>{branch}</span></button>}
  </div>;
}
