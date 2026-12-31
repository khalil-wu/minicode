import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./OnboardingRoutes.css";
import { LoaderCircle } from "../lib/icons";
import { SourceNavigationAddProject } from "../components/SourceNavigationButton";
import { SourceFolderIcon } from "../lib/SourceFolderIcon";
import { useI18n } from "../i18n";
import { isDesktop, pickDirectory, pickWorkspaceDirectory, trustWorkspace } from "../desktop/runtime";
import { apiBase, authHeaders, fetchWithTimeout } from "../protocol/api";
import { useStandaloneRouteStore, type OnboardingStep } from "../lib/standalone-routes";
import {
  projectExecutionRoot,
  projectProjection,
  saveProject,
} from "../lib/project-registry";
import { workspaceDisplayName } from "../lib/workspace-display";
import { activateWorkspaceFolder } from "../workspace/open-workspace-folder";
import { restrictedTrustMessage, showFolderTrustDialog } from "../workspace/FolderTrustDialog";
import type { WorkspaceRecentProjectPayload } from "../protocol/workspace-types";
import type { RecentWorkspaceProjection } from "../stores/types";
import { useAppStore } from "../stores";
import { pushToast } from "./ToastContainer";

interface OnboardingRoutesProps {
  initialStep: OnboardingStep;
  onComplete?: () => void;
}

interface ProjectOption {
  root: string;
  label: string;
  description: string;
  project?: RecentWorkspaceProjection;
}

// Codex 26.1218.102019 (49173) 538816 SelectWorkspacePage: canonical path keys.
const rootKey = (value: string): string => value.trim().replace(/\/+$/, "").toLowerCase();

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
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [loadNonce, setLoadNonce] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<"continue" | "skip" | "picker" | null>(null);
  const [consentError, setConsentError] = useState("");
  const [skipError, setSkipError] = useState("");
  const [autoContinueRoot, setAutoContinueRoot] = useState<string | null>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const createdRoot = useRef<string | null>(null);
  const continueRef = useRef<(() => Promise<void>) | null>(null);
  // Roots that already passed the ProjectFolderConsentDialog in this flow.
  const consentedRootsRef = useRef<Set<string>>(new Set());

  const finish = useCallback(() => {
    if (onComplete) onComplete();
    else closeStandaloneRoute();
  }, [onComplete, closeStandaloneRoute]);

  // Codex SelectWorkspacePage loads the available project roots first.
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError("");
    void fetchWithTimeout(new URL("/api/projects", apiBase()), {
      headers: authHeaders(),
      cache: "no-store" as RequestCache,
    }).then(async (response) => {
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw new Error(text.trim() || response.statusText);
      }
      const data = await response.json() as { projects?: WorkspaceRecentProjectPayload[] };
      if (cancelled) return;
      setProjects(Array.isArray(data.projects) ? data.projects.map(projectProjection) : []);
    }).catch((reason) => {
      if (!cancelled) setLoadError(reason instanceof Error ? reason.message : String(reason));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [loadNonce]);

  const options = useMemo<ProjectOption[]>(() => {
    const byKey = new Map<string, ProjectOption>();
    for (const project of projects) {
      const root = projectExecutionRoot(project);
      const key = rootKey(root);
      if (!key || byKey.has(key)) continue;
      byKey.set(key, {
        root,
        label: project.name?.trim() || workspaceDisplayName(root),
        description: root,
        project,
      });
    }
    for (const root of extraRoots) {
      const key = rootKey(root);
      if (!key || byKey.has(key)) continue;
      byKey.set(key, { root, label: workspaceDisplayName(root), description: root });
    }
    return [...byKey.values()].sort((left, right) => left.root.localeCompare(right.root));
  }, [projects, extraRoots]);

  const selectedByKey = useMemo(() => new Set(selected.map(rootKey)), [selected]);
  const selectedOptions = useMemo(
    () => options.filter((option) => selectedByKey.has(rootKey(option.root))),
    [options, selectedByKey],
  );
  const selectedCount = selectedOptions.length;
  const allSelected = options.length > 0 && selectedCount === options.length;
  const indeterminate = selectedCount > 0 && selectedCount < options.length;

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = indeterminate;
  }, [indeterminate]);

  const toggleRoot = (root: string, checked: boolean) => {
    setConsentError("");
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
    setSelected(checked ? options.map((option) => option.root) : []);
  };

  // Codex "Use an existing folder" → pickRoot({ allowMultiple: false }).
  const handleOpenFolder = async () => {
    setMenuOpen(false);
    setConsentError("");
    if (pendingAction) return;
    const consentText = formatMessage({ id: "onboarding.workspace.consentError", defaultMessage: "Could not add the selected folders" });
    setPendingAction("picker");
    try {
      const picked = isDesktop() ? await (remote ? pickDirectory() : pickWorkspaceDirectory()) : null;
      if (!picked) return;
      let root = picked;
      if (isDesktop()) {
        // Codex ProjectFolderConsentDialog must confirm trust before the folder
        // is written to the workspace trust ledger.
        const decision = await showFolderTrustDialog({ folderPath: picked });
        if (decision === "cancel") return;
        if (decision === "restricted") {
          useAppStore.getState().setPermissionMode("plan");
          pushToast(restrictedTrustMessage(picked), "info", 4500);
          return;
        }
        const trusted = await trustWorkspace(picked, { consent: true }).catch(() => null);
        if (!trusted) {
          setConsentError(consentText);
          pushToast(consentText, "error", 4500);
          return;
        }
        consentedRootsRef.current.add(rootKey(trusted));
        root = trusted;
      }
      const key = rootKey(root);
      const existing = options.find((option) => (
        rootKey(option.root) === key
        || (option.project ? [option.project.path, ...(option.project.sourceFolders ?? [])].some((item) => rootKey(item) === key) : false)
      ));
      const resolvedRoot = existing?.root ?? root;
      const hadNoRoots = options.length === 0;
      if (!existing) {
        setExtraRoots((prev) => (prev.some((item) => rootKey(item) === key) ? prev : [...prev, root]));
      }
      setSelected((prev) => (prev.some((item) => rootKey(item) === rootKey(resolvedRoot)) ? prev : [...prev, resolvedRoot]));
      // Codex auto-continues when there were no existing project roots.
      if (hadNoRoots) setAutoContinueRoot(resolvedRoot);
    } catch (reason) {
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
    setPendingAction("continue");
    try {
      let targets: string[];
      try {
        const resolvedTargets: string[] = [];
        for (const option of selectedOptions) {
          let project = option.project;
          if (!project) {
            let root = option.root;
            if (isDesktop() && !consentedRootsRef.current.has(rootKey(root))) {
              const decision = await showFolderTrustDialog({ folderPath: root });
              if (decision === "cancel") throw new Error(consentText);
              if (decision === "restricted") {
                useAppStore.getState().setPermissionMode("plan");
                pushToast(restrictedTrustMessage(root), "info", 4500);
                throw new Error(consentText);
              }
              const trusted = await trustWorkspace(root, { consent: true }).catch(() => null);
              if (!trusted) throw new Error(consentText);
              consentedRootsRef.current.add(rootKey(trusted));
              root = trusted;
            }
            project = await saveProject({
              name: workspaceDisplayName(root),
              source_folders: [root],
              appearance: null,
            });
          }
          resolvedTargets.push(projectExecutionRoot(project));
        }
        targets = resolvedTargets;
      } catch (reason) {
        const raw = reason instanceof Error && reason.message ? reason.message : "";
        setConsentError(consentText);
        pushToast(raw && raw !== consentText ? `${consentText}: ${raw}` : consentText, "error", 4500);
        return;
      }
      const activated = await activateWorkspaceFolder(targets[0], "cowork");
      if (!activated) {
        setConsentError(consentText);
        return;
      }
      finish();
    } finally {
      setPendingAction(null);
    }
  };
  continueRef.current = handleContinue;

  // Codex codex-app: when no project roots existed and the user picks one, continue automatically.
  useEffect(() => {
    if (!autoContinueRoot || loading || pendingAction) return;
    if (!selectedByKey.has(rootKey(autoContinueRoot))) return;
    setAutoContinueRoot(null);
    void continueRef.current?.();
  }, [autoContinueRoot, loading, pendingAction, selectedByKey]);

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
        const project = await saveProject({ name, source_folders: [], appearance: null });
        createdRoot.current = projectExecutionRoot(project);
      }
      const activated = await activateWorkspaceFolder(createdRoot.current, "cowork");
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
  const menuRef = useRef<HTMLDivElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menu"]')?.focus({ preventScroll: true });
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
  const openMenuWithKeys = (last: boolean) => {
    setMenuOpen(true);
    requestAnimationFrame(() => {
      const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
      items?.[last ? items.length - 1 : 0]?.focus();
    });
  };
  return (
    <main className="onboarding-route-page" data-testid="onboarding-route-page" data-onboarding-step={initialStep}>
      <div className="onboarding-toolbar" aria-hidden="true" />
      <div className="onboarding-viewport">
        <section aria-label={title} className="onboarding-content" data-testid={empty ? "onboarding-empty" : undefined}>
          {empty && (
            <svg aria-hidden="true" width="40" height="40" viewBox="0 0 20 20" fill="none">
              {/* Codex desktop 49173, vKtE. */}
              <path fill="currentColor" d="M15.2041 17.5V15.665H13.3691C13.0019 15.665 12.7041 15.3673 12.7041 15C12.7041 14.6327 13.0019 14.335 13.3691 14.335H15.2041V12.5C15.2041 12.1327 15.5019 11.835 15.8691 11.835C16.2362 11.8352 16.5332 12.1329 16.5332 12.5V14.335H18.3691C18.7362 14.3352 19.0332 14.6329 19.0332 15C19.0332 15.3671 18.7362 15.6648 18.3691 15.665H16.5332V17.5C16.5332 17.8671 16.2362 18.1648 15.8691 18.165C15.5019 18.165 15.2041 17.8673 15.2041 17.5ZM2.12012 12.7002V7.29981C2.12012 6.64581 2.11922 6.1149 2.1543 5.68555C2.19002 5.24867 2.26619 4.85832 2.45117 4.49512L2.56836 4.28516C2.86045 3.80898 3.27979 3.42103 3.78028 3.16602L3.91797 3.10156C4.24192 2.96268 4.5885 2.90039 4.97071 2.86914C5.40006 2.83406 5.93096 2.83496 6.58496 2.83496H7.28028C7.42346 2.83496 7.52305 2.83479 7.6211 2.84082L7.875 2.86719C8.46133 2.95309 9.01189 3.20874 9.45703 3.60547L9.70215 3.84473C9.81425 3.95779 9.85105 3.99455 9.88672 4.02637L9.99805 4.11719C10.2646 4.31741 10.5851 4.43638 10.9199 4.45703L11.1797 4.45996H13.6914C14.2499 4.45996 14.703 4.45958 15.0713 4.48535C15.4458 4.51157 15.7828 4.56683 16.1025 4.70313L16.3662 4.83106C16.9638 5.15706 17.4378 5.67623 17.707 6.30762L17.7939 6.54981C17.868 6.79538 17.904 7.05317 17.9238 7.33203C17.9498 7.69789 17.9502 8.14747 17.9502 8.7002C17.9501 8.87631 17.8803 9.0453 17.7559 9.16992C17.6311 9.29464 17.4615 9.36524 17.2852 9.36524H3.4502V12.7002C3.4502 13.3761 3.45084 13.8434 3.48047 14.2061C3.50947 14.5608 3.56304 14.7568 3.63672 14.9014L3.70215 15.0195C3.86642 15.2873 4.10236 15.505 4.38379 15.6484L4.50391 15.7002C4.63661 15.7476 4.81329 15.783 5.0791 15.8047C5.44174 15.8343 5.90903 15.835 6.58496 15.835H9.40918L9.54395 15.8486C9.84681 15.9108 10.0742 16.1788 10.0742 16.5C10.0742 16.8212 9.84681 17.0892 9.54395 17.1514L9.40918 17.165H6.58496C5.93096 17.165 5.40006 17.1659 4.97071 17.1309C4.5885 17.0996 4.24192 17.0373 3.91797 16.8984L3.78028 16.834C3.27979 16.579 2.86045 16.191 2.56836 15.7148L2.45117 15.5049C2.26619 15.1417 2.19002 14.7513 2.1543 14.3145C2.11922 13.8851 2.12012 13.3542 2.12012 12.7002ZM3.4502 8.03516H16.6172C16.6146 7.79548 16.6098 7.59777 16.5977 7.42676C16.5816 7.20054 16.5552 7.04845 16.5205 6.9336L16.4834 6.8291C16.332 6.47411 16.0655 6.1824 15.7295 5.99903L15.5811 5.92676C15.4545 5.8728 15.2835 5.83385 14.9785 5.8125C14.6674 5.79073 14.2686 5.79004 13.6914 5.79004H11.1797L10.8379 5.78418C10.2426 5.74746 9.67313 5.53663 9.19922 5.18067L9.00196 5.01953C8.92848 4.95403 8.85889 4.88222 8.75781 4.78028L8.57227 4.59863C8.32169 4.37525 8.01175 4.23086 7.68164 4.18262L7.54004 4.16797C7.49225 4.16502 7.43987 4.16504 7.28028 4.16504H6.58496C5.90903 4.16504 5.44174 4.16569 5.0791 4.19531C4.81329 4.21705 4.63661 4.25237 4.50391 4.29981L4.38379 4.35156C4.10236 4.49499 3.86642 4.71271 3.70215 4.98047L3.63672 5.09863C3.56304 5.24324 3.50947 5.43924 3.48047 5.79395C3.45084 6.15659 3.4502 6.62388 3.4502 7.29981V8.03516Z" />
            </svg>
          )}
          <header>
            <h1>{title}</h1>
            <p>{subtitle}</p>
          </header>
          <div className="onboarding-controls">
            {loading && (
              <div className="onboarding-loading" role="status" data-testid="onboarding-loading">
                <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
                {formatMessage({ id: "electron.onboarding.workspace.loading", defaultMessage: "Loading projects…" })}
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
                <div role="listitem">
                  <label>
                    <input ref={selectAllRef} type="checkbox" checked={allSelected} disabled={blocked}
                      onChange={event => toggleAll(event.target.checked)} />
                    <span>{formatMessage({ id: "electron.onboarding.workspace.selectAll", defaultMessage: "Select all" })}</span>
                  </label>
                </div>
                {options.map(option => (
                  <div key={option.root} role="listitem">
                    <label data-testid={`onboarding-project-option:${option.root}`}>
                      <input type="checkbox" checked={selectedByKey.has(rootKey(option.root))} disabled={blocked}
                        onChange={event => toggleRoot(option.root, event.target.checked)} />
                      <span>
                        <span>{option.label}</span>
                        <small>{option.description}</small>
                      </span>
                    </label>
                  </div>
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
                    disabled={blocked}
                    onKeyDown={event => {
                      if (remote || !["ArrowDown", "ArrowUp"].includes(event.key)) return;
                      event.preventDefault();
                      openMenuWithKeys(event.key === "ArrowUp");
                    }}
                    onClick={event => {
                      if (remote) void handleOpenFolder();
                      else if (!menuOpen && event.detail === 0) openMenuWithKeys(false);
                      else setMenuOpen(open => !open);
                    }}>
                    {addProjectLabel}
                  </button>
                  {menuOpen && (
                    <div role="menu" tabIndex={-1} className="onboarding-add-dropdown" aria-label={addProjectLabel}
                      onKeyDown={event => {
                        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
                        event.preventDefault();
                        const items = Array.from(event.currentTarget.querySelectorAll("button"));
                        const current = items.indexOf(document.activeElement as HTMLButtonElement);
                        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
                          : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
                        items[next]?.focus();
                      }}>
                      <button type="button" role="menuitem" data-testid="onboarding-start-from-scratch"
                        disabled={blocked} onClick={() => void handleCreateNewProject()}>
                        <SourceNavigationAddProject size={16} aria-hidden="true" />
                        {formatMessage({ id: "projectSetup.addProjectMenu.startFromScratch", defaultMessage: "Start from scratch" })}
                      </button>
                      <button type="button" role="menuitem" data-testid="onboarding-use-existing-folder"
                        disabled={blocked} onClick={() => void handleOpenFolder()}>
                        <SourceFolderIcon />
                        {formatMessage({ id: "projectSetup.addProjectMenu.useExistingFolder", defaultMessage: "Use an existing folder" })}
                      </button>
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
