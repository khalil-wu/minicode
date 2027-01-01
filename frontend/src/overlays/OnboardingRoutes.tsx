import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import "./OnboardingRoutes.css";
import { CheckmarkBold, LoaderCircle } from "../lib/icons";
import { SourceNavigationAddProject } from "../components/SourceNavigationButton";
import { synchronizeVisibleSpin } from "../components/loading-animation";
import { SourceFolderIcon, SourceFolderPlusIcon } from "../lib/SourceFolderIcon";
import { useI18n } from "../i18n";
import { clearProjectSourceFolders, isDesktop, pickDirectory, pickProjectSourceFolders, trustWorkspace } from "../desktop/runtime";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { useStandaloneRouteStore } from "../lib/standalone-routes";
import {
  projectExecutionRoot,
  projectProjection,
  saveProject,
} from "../lib/project-registry";
import { workspaceDisplayName } from "../lib/workspace-display";
import { activateWorkspaceFolder } from "../workspace/open-workspace-folder";
import { restrictedTrustMessage, showFolderTrustDialog } from "../workspace/FolderTrustDialog";
import { confirmProjectSourceFolders } from "../workspace/project-actions";
import { readSourceState } from "../workspace/folder-trust-state";
import type { WorkspaceRecentProjectPayload } from "../protocol/workspace-types";
import type { RecentWorkspaceProjection } from "../stores/types";
import { useAppStore } from "../stores";
import { pushToast } from "./ToastContainer";

interface OnboardingRoutesProps {
  initialStep: "select-workspace";
  onComplete?: () => void;
}

interface ProjectOption {
  root: string;
  label: string;
  project?: RecentWorkspaceProjection;
}

// Desktop 49173, 538816.er and 446058.xMyB.r. Keep native roots intact for activation.
const displayRoot = (root: string) => /^\\\\\?\\(?:UNC\\|[A-Z]:[\\/])/i.test(root)
  ? root.slice(4).replace(/^UNC\\/i, "\\\\")
  : root;
const rootKey = (value: string): string => displayRoot(value.trim()).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();

// Desktop 49173 n0AJ.er -> rRL0 -> workspaceFiles.findExistingPaths.
// Only validate registered local roots. Validation also checks directory type,
// whereas the desktop existence probe accepts any successful stat.
async function missingLocalRoots(projects: RecentWorkspaceProjection[], signal: AbortSignal) {
  const missing = new Set<string>();
  const roots = new Set(projects.map(projectExecutionRoot));
  const queue = roots.values();
  const deadline = Date.now() + 5000;
  // Bound requests even if the recent-project store contains many entries.
  await Promise.all(Array.from({ length: Math.min(4, roots.size) }, async () => {
    for (const root of queue) {
      const timeoutMs = deadline - Date.now();
      if (signal.aborted || timeoutMs <= 0) return;
      if (!root || !/^(?:\/(?!\/)|[A-Z]:[\\/])/i.test(displayRoot(root))) continue;
      try {
        const response = await fetchWithTimeout(new URL("/api/workspace/validate", apiBase()), {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ path: root }),
          signal,
          cache: "no-store",
        }, { timeoutMs });
        if (!response.ok) continue;
        const result = await response.json();
        if (signal.aborted || Date.now() > deadline) return;
        if (result?.valid === false && result.error === "路径不存在"
          && typeof result.normalized_path === "string" && rootKey(result.normalized_path) === rootKey(root)) {
          missing.add(root);
        }
      } catch {
        // An unavailable check isn't evidence that the project was removed.
      }
    }
  }));
  return missing;
}

// 287127.fNyK.V, 182679.HWHJ.S. A partial selection leaves Select all unchecked.
function ProjectRow({ id, checked, disabled, label, option, onChange }: {
  id: string;
  checked: boolean;
  disabled: boolean;
  label: string;
  option?: ProjectOption;
  onChange: (checked: boolean) => void;
}) {
  return (
    <div role="listitem" data-testid={option ? `onboarding-project-option:${option.root}` : undefined}>
      <div className="onboarding-project-check">
        <input id={id} type="checkbox" checked={checked} disabled={disabled}
          aria-labelledby={option ? `${id}-name ${id}-path` : undefined}
          onChange={event => onChange(event.target.checked)} />
        {checked && <CheckmarkBold size={12} aria-hidden="true" />}
      </div>
      <label htmlFor={id}>
        <span id={`${id}-name`}>{label}</span>
        {option && <small id={`${id}-path`}>{displayRoot(option.root)}</small>}
      </label>
    </div>
  );
}

function uniqueProjectName(projects: readonly RecentWorkspaceProjection[], base: string): string {
  const existing = new Set(projects.map((project) => project.name.trim().toLowerCase()).filter(Boolean));
  if (!existing.has(base.toLowerCase())) return base;
  let index = 2;
  while (existing.has(`${base} ${index}`.toLowerCase())) index += 1;
  return `${base} ${index}`;
}

export function OnboardingRoutes({ initialStep, onComplete }: OnboardingRoutesProps) {
  const { t, formatMessage } = useI18n();
  const remote = Boolean(window.__MINICODE_RUNTIME__?.remoteHost);
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);

  const [projects, setProjects] = useState<RecentWorkspaceProjection[]>([]);
  const [extraRoots, setExtraRoots] = useState<string[]>([]);
  const [missingRoots, setMissingRoots] = useState(() => new Set<string>());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const loadingIndicator = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (loading && loadingIndicator.current) return synchronizeVisibleSpin(loadingIndicator.current);
  }, [loading]);
  const [loadNonce, setLoadNonce] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<"continue" | "skip" | "picker" | null>(null);
  const [consentError, setConsentError] = useState("");
  const [skipError, setSkipError] = useState("");
  const [autoContinueRoot, setAutoContinueRoot] = useState<string | null>(null);
  const createdRoot = useRef<string | null>(null);
  const continueRef = useRef<(() => Promise<void>) | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (!remote && isDesktop()) clearProjectSourceFolders();
    };
  }, [remote]);

  const finish = useCallback(() => {
    if (onComplete) onComplete();
    else closeStandaloneRoute();
  }, [onComplete, closeStandaloneRoute]);

  // Codex SelectWorkspacePage loads the available project roots first.
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setLoadError("");
    void fetchWithTimeout(new URL("/api/projects", apiBase()), {
      headers: authHeaders(),
      cache: "no-store",
      signal,
    }).then(async (response) => {
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(text.trim() || response.statusText);
      }
      const data = await response.json() as { projects?: WorkspaceRecentProjectPayload[] };
      if (signal.aborted) return;
      const registered = Array.isArray(data.projects) ? data.projects.map(projectProjection) : [];
      setProjects(registered);
      const missing = remote || !isDesktop() ? new Set<string>() : await missingLocalRoots(registered, signal);
      if (!signal.aborted) setMissingRoots(missing);
    }).catch((reason) => {
      if (!signal.aborted) setLoadError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (!signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [loadNonce, remote]);

  const options = useMemo<ProjectOption[]>(() => {
    const byKey = new Map<string, ProjectOption>();
    for (const project of projects) {
      const root = projectExecutionRoot(project);
      // A subsequent native choice confirms that a previously missing root is back.
      if (missingRoots.has(root) && !extraRoots.includes(root)) continue;
      const key = rootKey(root);
      if (!key || byKey.has(key)) continue;
      byKey.set(key, {
        root,
        label: project.name?.trim() || workspaceDisplayName(root),
        project,
      });
    }
    for (const root of extraRoots) {
      const key = rootKey(root);
      if (!key || byKey.has(key)) continue;
      byKey.set(key, { root, label: workspaceDisplayName(root) });
    }
    return [...byKey.values()].sort((left, right) => left.root.localeCompare(right.root));
  }, [projects, extraRoots, missingRoots]);

  // A folder picked before /api/projects responds may be a secondary source
  // of a registered project. Resolve it to the same row as a later pick.
  useLayoutEffect(() => {
    if (loading || !extraRoots.length) return;
    const aliases = new Map<string, string>();
    for (const folder of extraRoots) {
      const key = rootKey(folder);
      const existing = options.find(({ project }) => project
        && [project.path, ...(project.sourceFolders ?? [])].some(path => rootKey(path) === key));
      if (existing && rootKey(existing.root) !== key) aliases.set(key, existing.root);
    }
    if (!aliases.size) return;
    setExtraRoots(roots => roots.filter(root => !aliases.has(rootKey(root))));
    setSelected(roots => [...new Set(roots.map(root => aliases.get(rootKey(root)) ?? root))]);
  }, [loading, extraRoots, options]);

  const selectedByKey = useMemo(() => new Set(selected.map(rootKey)), [selected]);
  const selectedOptions = useMemo(
    () => options.filter((option) => selectedByKey.has(rootKey(option.root))),
    [options, selectedByKey],
  );
  const selectedCount = selectedOptions.length;
  const allSelected = options.length > 0 && selectedCount === options.length;

  const toggleRoot = (root: string, checked: boolean) => {
    setConsentError("");
    setSkipError("");
    setSelected((prev) => {
      const key = rootKey(root);
      const exists = prev.some((item) => rootKey(item) === key);
      if (checked && !exists) return [...prev, root];
      if (!checked && exists) return prev.filter((item) => rootKey(item) !== key);
      return prev;
    });
  };

  const toggleAll = (checked: boolean) => {
    setConsentError("");
    setSkipError("");
    setSelected(checked ? options.map((option) => option.root) : []);
  };

  // Codex "Use an existing folder" → pickRoot({ allowMultiple: false }).
  const handleOpenFolder = async () => {
    setMenuOpen(false);
    setConsentError("");
    setSkipError("");
    if (pendingAction) return;
    const consentText = formatMessage({ id: "onboarding.workspace.consentError", defaultMessage: "Could not add the selected folders" });
    setPendingAction("picker");
    try {
      if (!isDesktop()) return;
      // 49173 n0AJ.K only selects the picked local root. Native consent waits
      // for Continue, including the automatic first-project continuation.
      const picked = remote ? await pickDirectory() : (await pickProjectSourceFolders({ allowMultiple: false }))[0];
      if (!mounted.current) return;
      if (!picked) {
        requestAnimationFrame(() => addRef.current?.focus({ preventScroll: true }));
        return;
      }
      let root = picked;
      if (remote) {
        const decision = await showFolderTrustDialog({ folderPath: picked });
        if (!mounted.current || decision === "cancel") return;
        if (decision === "restricted") {
          useAppStore.getState().setPermissionMode("plan");
          pushToast(restrictedTrustMessage(picked), "info", 4500);
          return;
        }
        const trusted = await trustWorkspace(picked, { consent: true }).catch(() => null);
        if (!mounted.current) return;
        if (!trusted) {
          setConsentError(consentText);
          pushToast(consentText, "error", 4500);
          return;
        }
        root = trusted;
      }
      const key = rootKey(root);
      const existing = options.find((option) => (
        rootKey(option.root) === key
        || (option.project ? [option.project.path, ...(option.project.sourceFolders ?? [])].some((item) => rootKey(item) === key) : false)
      ));
      const resolvedRoot = existing?.root ?? root;
      const hadNoRoots = options.length === 0;
      if (!existing || rootKey(existing.root) === key) {
        // A fresh native choice takes precedence over a check already in flight.
        setExtraRoots((prev) => (prev.some((item) => rootKey(item) === key) ? prev : [...prev, resolvedRoot]));
      }
      setSelected((prev) => (prev.some((item) => rootKey(item) === rootKey(resolvedRoot)) ? prev : [...prev, resolvedRoot]));
      // Codex auto-continues when there were no existing project roots.
      if (hadNoRoots) setAutoContinueRoot(resolvedRoot);
    } catch (reason) {
      if (!mounted.current) return;
      const message = reason instanceof Error ? reason.message : String(reason);
      setConsentError(message || consentText);
      pushToast(message || consentText, "error", 4500);
    } finally {
      setPendingAction(null);
    }
  };

  const handleContinue = async () => {
    if (pendingAction || loading || selectedOptions.length === 0) return;
    const consentText = formatMessage({ id: "onboarding.workspace.consentError", defaultMessage: "Could not add the selected folders" });
    setConsentError("");
    setSkipError("");
    setPendingAction("continue");
    try {
      let targets: string[];
      try {
        const added = selectedOptions.filter(option => !option.project).map(option => option.root);
        if (!remote && isDesktop() && added.length) {
          // eOH.confirm obtains all authorizations before registering any root.
          if (!await confirmProjectSourceFolders(added) || !mounted.current) return;
          // Restricted registration is permitted by the projects API, but it
          // is not a grant to activate an executable onboarding workspace.
          for (const folder of added) {
            const state = await readSourceState(folder);
            if (!mounted.current) return;
            if (state.trustLevel === "untrusted") {
              useAppStore.getState().setPermissionMode("plan");
              pushToast(restrictedTrustMessage(folder), "info", 4500);
              return;
            }
            if (!state.trusted) throw new Error(consentText);
          }
        }
        const resolvedTargets: string[] = [];
        for (const option of selectedOptions) {
          let project = option.project;
          if (!project) {
            const saved = await saveProject({
              name: workspaceDisplayName(option.root),
              source_folders: [option.root],
              appearance: null,
            });
            if (!mounted.current) return;
            setProjects(current => [...current, saved]);
            project = saved;
          }
          resolvedTargets.push(projectExecutionRoot(project));
        }
        targets = resolvedTargets;
      } catch (reason) {
        if (!mounted.current) return;
        const raw = reason instanceof Error && reason.message ? reason.message : "";
        setConsentError(consentText);
        pushToast(raw && raw !== consentText ? `${consentText}: ${raw}` : consentText, "error", 4500);
        return;
      }
      // Registered projects still go through workspace.set's live trust check.
      // A cancelled activation returns null without being a consent failure.
      const activated = await activateWorkspaceFolder(targets[0], "cowork");
      if (activated && mounted.current) finish();
    } finally {
      setPendingAction(null);
    }
  };
  continueRef.current = handleContinue;

  // Codex codex-app: when no project roots existed and the user picks one, continue automatically.
  useEffect(() => {
    if (!autoContinueRoot || loading || pendingAction) return;
    setAutoContinueRoot(null);
    // n0AJ.K tests the settled list, not the empty snapshot captured when
    // the picker opened. Existing projects require an explicit Continue.
    if (loadError || projects.some(project => !missingRoots.has(projectExecutionRoot(project)))) return;
    if (selectedByKey.has(rootKey(autoContinueRoot))) void continueRef.current?.();
  }, [autoContinueRoot, loading, loadError, pendingAction, selectedByKey, projects, missingRoots]);

  // Codex "Start from scratch" and "Skip": skipOnboarding({ initializeGitRepository: true }).
  const handleCreateNewProject = async () => {
    if (pendingAction) return;
    setMenuOpen(false);
    setSkipError("");
    setConsentError("");
    setPendingAction("skip");
    try {
      // Retrying activation should reopen the project already created.
      if (!createdRoot.current) {
        const name = uniqueProjectName(projects, "New project");
        const project = await saveProject({ name, source_folders: [], appearance: null, initialize_git_repository: true });
        if (!mounted.current) return;
        createdRoot.current = projectExecutionRoot(project);
      }
      const activated = await activateWorkspaceFolder(createdRoot.current, "cowork");
      if (!mounted.current) return;
      if (!activated) throw new Error(t("无法打开工作区。"));
      finish();
    } catch (reason) {
      setSkipError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPendingAction(null);
    }
  };

  const title = formatMessage({ id: "electron.onboarding.workspace.title", defaultMessage: "Select a project" });
  const subtitle = formatMessage({
    id: "electron.onboarding.workspace.subtitle",
    defaultMessage: "ChatGPT will be able to edit files and run commands in selected folders",
  });
  const addProjectLabel = formatMessage({ id: "electron.onboarding.workspace.openFolder", defaultMessage: "Add project" });
  const continueLabel = formatMessage({ id: "electron.onboarding.workspace.continue", defaultMessage: "Continue" });
  const skipLabel = pendingAction === "skip"
    ? formatMessage({ id: "electron.onboarding.workspace.skipping", defaultMessage: "Creating a new project…" })
    : formatMessage({ id: "electron.onboarding.workspace.skip", defaultMessage: "Skip" });

  // Desktop 49173, SelectWorkspacePage (n0AJ.el / eo, fNyK.c / S).
  // The no-roots page has its own folder visual and a single primary action.
  const empty = !loading && !loadError && options.length === 0;
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const menuSearch = useRef({ text: "", time: 0 });
  const addRef = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const trigger = addRef.current;
    const menu = menuRef.current?.querySelector<HTMLElement>('[role="menu"]');
    const positioner = menu?.parentElement;
    if (!trigger || !menu || !positioner) return;
    // Desktop 49173 G6yb. The popover has a 4px offset, 8px collision
    // padding and a 1px inset around its scrolling surface.
    const place = () => {
      const anchor = trigger.getBoundingClientRect();
      const above = anchor.top - 12;
      const below = window.innerHeight - anchor.bottom - 12;
      const top = below < menu.scrollHeight + 2 && above > below;
      menu.dataset.side = top ? "top" : "bottom";
      menu.style.maxHeight = Math.max(0, top ? above : below) + "px";
      const rect = menu.getBoundingClientRect();
      const y = top ? anchor.top - rect.height - 5 : anchor.bottom + 5;
      const scale = window.devicePixelRatio || 1;
      const x = Math.max(8, Math.min(anchor.left, window.innerWidth - rect.width - 10));
      positioner.style.transform = `translate(${Math.round(x * scale) / scale}px, ${Math.round(y * scale) / scale - 1}px)`;
    };
    place();
    menuSearch.current.text = "";
    menu.focus({ preventScroll: true });
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(trigger.closest(".onboarding-content") ?? trigger);
    observer?.observe(menu);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [menuOpen]);
  useEffect(() => {
    if (!menuOpen) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !menuRef.current?.contains(event.target)) setMenuOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setMenuOpen(false);
      addRef.current?.focus();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [menuOpen]);

  const blocked = Boolean(pendingAction) || loading;
  // n0AJ.eo disables rows and Continue during paths-exist, but not Add project.
  const addBlocked = Boolean(pendingAction);
  // Desktop 49173, 182679 DropdownMenuTrigger / MenuContentImpl / RovingFocusGroupItem.
  // Opening focuses the menu itself. Only a subsequent key picks the first or last item.
  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const { key, currentTarget, target } = event;
    if (key === "Tab") {
      event.preventDefault();
      return;
    }
    const items = Array.from(currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:enabled'));
    const current = items.findIndex(item => item === target);
    const search = menuSearch.current;
    if (event.timeStamp - search.time >= 1000) search.text = "";
    if (current >= 0 && (key === "Enter" || (key === " " && !search.text))) {
      event.preventDefault();
      items[current].click();
      return;
    }
    const modified = event.metaKey || event.ctrlKey || event.altKey;
    if (!modified && key.length === 1) {
      if (key === " ") event.preventDefault();
      search.text += key.toLowerCase();
      search.time = event.timeStamp;
      const prefix = Array.from(search.text).every(char => char === search.text[0]) ? search.text[0] : search.text;
      items.find(item => item.textContent?.trim().toLowerCase().startsWith(prefix))?.focus();
      return;
    }
    if (current >= 0 && (modified || event.shiftKey)) return;
    let next: number;
    switch (key) {
      case "ArrowDown": next = current + 1; break;
      case "ArrowUp": next = current < 0 ? items.length - 1 : current - 1; break;
      case "Home": case "PageUp": next = 0; break;
      case "End": case "PageDown": next = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[next]?.focus();
  };
  const menuItemProps = {
    role: "menuitem",
    tabIndex: -1,
    disabled: addBlocked,
    onPointerMove(event: React.PointerEvent<HTMLButtonElement>) {
      if (event.pointerType === "mouse" && !addBlocked) event.currentTarget.focus({ preventScroll: true });
    },
    onPointerLeave(event: React.PointerEvent<HTMLButtonElement>) {
      if (event.pointerType === "mouse") event.currentTarget.parentElement?.focus({ preventScroll: true });
    },
  };
  return (
    <main className="onboarding-route-page" data-testid="onboarding-route-page" data-onboarding-step={initialStep}>
      <div className="onboarding-toolbar" aria-hidden="true" />
      <div className="onboarding-viewport">
        <section aria-label={title} className="onboarding-content" data-testid={empty ? "onboarding-empty" : undefined}>
          {empty && (
            <SourceFolderPlusIcon size={40} />
          )}
          <header>
            <h1>{title}</h1>
            <p>{subtitle}</p>
          </header>
          <div className="onboarding-controls">
            {loading && (
              <div className="onboarding-loading" role="status" data-testid="onboarding-loading">
                <div ref={loadingIndicator} className="mc-loading-indicator animate-spin" data-loading-indicator="" aria-hidden="true">
                  <LoaderCircle size={16} />
                </div>
                <span>{formatMessage({ id: "electron.onboarding.workspace.loading", defaultMessage: "Loading projects…" })}</span>
              </div>
            )}
            {loading && !options.length && (
              <div className="onboarding-empty-hint">
                {formatMessage({ id: "electron.onboarding.workspace.empty", defaultMessage: "Add a project to continue." })}
              </div>
            )}
            {loadError && (
              <div className="onboarding-error" role="alert" data-testid="onboarding-load-error">
                <span>{loadError}</span>
                <button type="button" onClick={() => setLoadNonce(value => value + 1)}>{t("重试")}</button>
              </div>
            )}
            {options.length > 0 && (
              <div className="onboarding-project-list" role="list" aria-busy={loading}
                aria-label={formatMessage({ id: "electron.onboarding.workspace.listLabel", defaultMessage: "Available projects" })}>
                <ProjectRow id="workspace-root-select-all" checked={allSelected} disabled={loading}
                  label={formatMessage({ id: "electron.onboarding.workspace.selectAll", defaultMessage: "Select all" })}
                  onChange={toggleAll} />
                {options.map((option, index) => (
                  <ProjectRow key={option.root} id={`workspace-root-${index}`} option={option} label={option.label}
                    checked={selectedByKey.has(rootKey(option.root))} disabled={loading}
                    onChange={checked => toggleRoot(option.root, checked)} />
                ))}
              </div>
            )}
            <div className="onboarding-actions">
              <div className="onboarding-project-actions">
                <div ref={menuRef} className="onboarding-add-menu"
                  onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false); }}>
                  <button type="button" ref={addRef} data-testid="onboarding-add-project"
                    className={empty ? "onboarding-primary onboarding-first-project" : "onboarding-outline"}
                    aria-haspopup={remote ? undefined : "menu"} aria-expanded={remote ? undefined : menuOpen}
                    aria-controls={menuOpen ? menuId : undefined}
                    disabled={addBlocked}
                    onPointerDown={event => {
                      if (remote || addBlocked || event.button !== 0 || event.ctrlKey) return;
                      if (!menuOpen) event.preventDefault();
                      setMenuOpen(open => !open);
                    }}
                    onKeyDown={event => {
                      if (remote || addBlocked || !["ArrowDown", "Enter", " "].includes(event.key)) return;
                      event.preventDefault();
                      setMenuOpen(event.key === "ArrowDown" || !menuOpen);
                    }}
                    onClick={event => {
                      if (remote) void handleOpenFolder();
                      // Pointer clicks already toggled on press. Keep assistive and scripted clicks.
                      else if (event.detail === 0) setMenuOpen(open => !open);
                    }}>
                    {addProjectLabel}
                  </button>
                  {menuOpen && (
                    <div className="onboarding-menu-positioner">
                      <div id={menuId} role="menu" tabIndex={-1} className="onboarding-add-dropdown"
                        aria-label={addProjectLabel} aria-orientation="vertical" onKeyDown={onMenuKeyDown}>
                        <button type="button" {...menuItemProps} data-testid="onboarding-start-from-scratch"
                          onClick={() => void handleCreateNewProject()}>
                          <SourceNavigationAddProject size={16} aria-hidden="true" />
                          {formatMessage({ id: "projectSetup.addProjectMenu.startFromScratch", defaultMessage: "Start from scratch" })}
                        </button>
                        <button type="button" {...menuItemProps} data-testid="onboarding-use-existing-folder"
                          onClick={() => void handleOpenFolder()}>
                          <SourceFolderIcon />
                          {formatMessage({ id: "projectSetup.addProjectMenu.useExistingFolder", defaultMessage: "Use an existing folder" })}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
                {!empty && (
                  <button type="button" className="onboarding-primary" data-testid="onboarding-continue"
                    disabled={selectedCount === 0 || blocked} aria-busy={pendingAction === "continue" || undefined}
                    onClick={() => void handleContinue()}>
                    {pendingAction === "continue" && <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />}
                    {continueLabel}
                  </button>
                )}
              </div>
              {consentError && <p role="alert" data-testid="onboarding-consent-error">{consentError}</p>}
              {!remote && (
                <div className="onboarding-skip">
                  {skipError && (
                    <p role="alert" data-testid="onboarding-skip-error">
                      {formatMessage({ id: "electron.onboarding.workspace.skip.error", defaultMessage: "Couldn't create a new project: {message}" }, { message: skipError })}
                    </p>
                  )}
                  <button type="button" data-testid="onboarding-skip" disabled={Boolean(pendingAction)}
                    onClick={() => void handleCreateNewProject()}>{skipLabel}</button>
                </div>
              )}
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
