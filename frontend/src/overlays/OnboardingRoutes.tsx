import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, LoaderCircle, Plus } from "../lib/icons";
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
  const closeStandaloneRoute = useStandaloneRouteStore((s) => s.closeStandaloneRoute);

  const [projects, setProjects] = useState<RecentWorkspaceProjection[]>([]);
  const [extraRoots, setExtraRoots] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [loadNonce, setLoadNonce] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<"continue" | "skip" | null>(null);
  const [consentError, setConsentError] = useState("");
  const [skipError, setSkipError] = useState("");
  const [autoContinueRoot, setAutoContinueRoot] = useState<string | null>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);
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
    try {
      const picked = isDesktop()
        ? (await pickWorkspaceDirectory()) ?? (await pickDirectory())
        : null;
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
            if (isDesktop()) {
              if (!consentedRootsRef.current.has(rootKey(root))) {
                const decision = await showFolderTrustDialog({ folderPath: root });
                if (decision === "cancel") throw new Error(consentText);
                if (decision === "restricted") {
                  useAppStore.getState().setPermissionMode("plan");
                  pushToast(restrictedTrustMessage(root), "info", 4500);
                  throw new Error(consentText);
                }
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
      const name = uniqueProjectName(projects, "New project");
      const project = await saveProject({ name, source_folders: [], appearance: null });
      const root = projectExecutionRoot(project);
      const activated = await activateWorkspaceFolder(root, "cowork");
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

  const addProjectButton = (primary: boolean) => (
    <div className="onboarding-add-menu" style={{ position: "relative", display: "flex", flex: 1 }}>
      <button
        type="button"
        className={primary ? "settings-action-button onboarding-add-primary" : "settings-action-button"}
        data-primary={primary ? "true" : undefined}
        data-testid="onboarding-add-project"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={Boolean(pendingAction) || loading}
        style={{ flex: 1, justifyContent: "center" }}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <Plus size={14} aria-hidden="true" />
        {addProjectLabel}
      </button>
      {menuOpen && (
        <div
          className="onboarding-add-dropdown"
          role="menu"
          aria-label={addProjectLabel}
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            zIndex: 20,
            display: "grid",
            gap: 2,
            padding: 4,
            border: "1px solid var(--border-subtle)",
            borderRadius: 10,
            background: "var(--surface-raised, var(--bg-secondary))",
            boxShadow: "var(--shadow-lg)",
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              setMenuOpen(false);
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            data-testid="onboarding-start-from-scratch"
            disabled={Boolean(pendingAction)}
            style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 10px", border: 0, borderRadius: 6, background: "transparent", color: "var(--text-primary)", font: "inherit", fontSize: 13, textAlign: "left", cursor: "pointer" }}
            onClick={() => { void handleCreateNewProject(); }}
          >
            {formatMessage({ id: "projectSetup.addProjectMenu.startFromScratch", defaultMessage: "Start from scratch" })}
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="onboarding-use-existing-folder"
            disabled={Boolean(pendingAction)}
            style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 10px", border: 0, borderRadius: 6, background: "transparent", color: "var(--text-primary)", font: "inherit", fontSize: 13, textAlign: "left", cursor: "pointer" }}
            onClick={() => { void handleOpenFolder(); }}
          >
            <FolderOpen size={13} aria-hidden="true" />
            {formatMessage({ id: "projectSetup.addProjectMenu.useExistingFolder", defaultMessage: "Use an existing folder" })}
          </button>
        </div>
      )}
    </div>
  );

  return (
    <div
      data-testid="onboarding-route-page"
      data-onboarding-step={initialStep}
      className="onboarding-route-page"
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        background: "var(--bg-primary)",
        zIndex: 9100,
      }}
    >
      <section
        aria-label={title}
        className="onboarding-card"
        style={{
          width: "min(560px, 100%)",
          borderRadius: 18,
          background: "var(--surface-elevated, var(--bg-secondary))",
          border: "1px solid var(--border-subtle)",
          padding: 24,
          display: "grid",
          gap: 16,
          boxShadow: "var(--shadow-lg)",
        }}
      >
        <header style={{ display: "grid", gap: 6, textAlign: "center" }}>
          <h1 style={{ margin: 0, fontSize: 20 }}>{title}</h1>
          <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 13 }}>{subtitle}</p>
        </header>

        {loading && options.length === 0 ? (
          <div
            className="onboarding-loading"
            role="status"
            data-testid="onboarding-loading"
            style={{
              display: "flex", alignItems: "center", justifyContent: "center", gap: 8,
              padding: "20px 12px", borderRadius: 12, border: "1px solid var(--border-subtle)",
            }}
          >
            <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
            <span>{formatMessage({ id: "electron.onboarding.workspace.loading", defaultMessage: "Loading projects…" })}</span>
          </div>
        ) : loadError && options.length === 0 ? (
          <div className="onboarding-error" role="alert" data-testid="onboarding-load-error" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span>{loadError}</span>
            <button type="button" className="settings-action-button" onClick={() => setLoadNonce((value) => value + 1)}>
              {t("重试")}
            </button>
          </div>
        ) : (
          <div style={{ display: "grid", gap: 8 }}>
            {options.length === 0 ? (
              <p className="onboarding-empty" role="status" data-testid="onboarding-empty" style={{ margin: 0, textAlign: "center", color: "var(--text-secondary)", fontSize: 13 }}>
                {formatMessage({ id: "electron.onboarding.workspace.empty", defaultMessage: "Add a project to continue." })}
              </p>
            ) : (
              <div
                className="onboarding-project-list"
                role="group"
                aria-label={formatMessage({ id: "electron.onboarding.workspace.listLabel", defaultMessage: "Available projects" })}
                style={{ display: "grid", gap: 4, maxHeight: 260, overflow: "auto" }}
              >
                <label className="onboarding-select-all" style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 8px", fontSize: 13 }}>
                  <input
                    ref={selectAllRef}
                    type="checkbox"
                    checked={allSelected}
                    disabled={loading || Boolean(pendingAction)}
                    onChange={(event) => toggleAll(event.target.checked)}
                  />
                  <span>{formatMessage({ id: "electron.onboarding.workspace.selectAll", defaultMessage: "Select all" })}</span>
                </label>
                {options.map((option) => {
                  const checked = selectedByKey.has(rootKey(option.root));
                  return (
                    <label
                      key={option.root}
                      className="onboarding-project-option"
                      data-testid={`onboarding-project-option:${option.root}`}
                      style={{
                        display: "flex", alignItems: "center", gap: 10, padding: "8px 10px", borderRadius: 10,
                        border: `1px solid ${checked ? "var(--accent-primary)" : "var(--border-subtle)"}`,
                        background: checked ? "var(--surface-selected)" : "transparent",
                        opacity: loading ? 0.5 : 1,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={loading || Boolean(pendingAction)}
                        onChange={(event) => toggleRoot(option.root, event.target.checked)}
                      />
                      <span style={{ display: "grid", minWidth: 0 }}>
                        <span style={{ fontSize: 13, fontWeight: 500 }}>{option.label}</span>
                        <span style={{ fontSize: 11, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {option.description}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {options.length === 0 && !loading && !loadError ? (
          <div style={{ display: "grid" }}>{addProjectButton(true)}</div>
        ) : (
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <div style={{ flex: 1, display: "flex" }}>{addProjectButton(false)}</div>
            <button
              type="button"
              className="settings-action-button"
              data-primary="true"
              data-testid="onboarding-continue"
              disabled={selectedCount === 0 || loading || Boolean(pendingAction)}
              aria-busy={pendingAction === "continue" || undefined}
              style={{ flex: 1, justifyContent: "center" }}
              onClick={() => { void handleContinue(); }}
            >
              {pendingAction === "continue" && <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />}
              {continueLabel}
            </button>
          </div>
        )}

        {consentError && (
          <p role="alert" data-testid="onboarding-consent-error" style={{ margin: 0, textAlign: "center", fontSize: 12, color: "var(--text-danger, var(--text-secondary))" }}>
            {consentError}
          </p>
        )}

        <div style={{ display: "grid", gap: 6, justifyItems: "center" }}>
          <button
            type="button"
            className="settings-text-button"
            data-testid="onboarding-skip"
            disabled={Boolean(pendingAction)}
            onClick={() => { void handleCreateNewProject(); }}
          >
            {skipLabel}
          </button>
          {skipError && (
            <p role="alert" data-testid="onboarding-skip-error" style={{ margin: 0, textAlign: "center", fontSize: 12, color: "var(--text-danger, var(--text-secondary))" }}>
              {formatMessage(
                { id: "electron.onboarding.workspace.skip.error", defaultMessage: "Couldn't create a new project: {message}" },
                { message: skipError },
              )}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
