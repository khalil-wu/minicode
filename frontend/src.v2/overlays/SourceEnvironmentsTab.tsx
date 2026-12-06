import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import { ChevronRight, Pencil, Plus, Bug, FlaskConical, Play, Settings2, Trash2 } from "../lib/icons";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { ContextMenu } from "../components/ContextMenu";
import { showConfirm } from "./DialogService";
import { environmentRequest, isEnvironmentConflictError, type EnvironmentDocument, type EnvironmentScript, type LocalEnvironment, type LocalEnvironmentAction, type ProjectEnvironments } from "../protocol/local-environments";
import { openPreferredWebLink } from "../lib/open-preferred-target";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { consumePendingSettingsDeepLink, type SettingsDeepLinkIntent } from "../lib/settings-navigation";
import { currentSettingsHost } from "../protocol/settings-host";
import { useSettingsHost } from "../hooks/useSettingsHost";
import { RemoteHostMismatchCard } from "./settingsShared";
import "./SourceEnvironmentsTab.css";

const LazyAdvancedTab = lazy(() =>
  import("./AdvancedTab").then((m) => ({ default: m.AdvancedTab })),
);

type Project = { path: string; name: string; owner?: string | null };
type ProjectEnvironmentEntry = EnvironmentDocument & {
  type?: "success" | "error";
  file_name?: string;
  source_root?: string;
  source_folder_name?: string;
  distance?: number;
  inherited?: boolean;
  config_dir_kind?: "minicode" | "codex";
  error?: { code?: string; message?: string } | null;
};
type ProjectEnvironmentsWithDiscovery = ProjectEnvironments & {
  project_environments?: ProjectEnvironmentEntry[];
  inherited_environments?: ProjectEnvironmentEntry[];
};
type Draft = EnvironmentDocument & {
  environment: LocalEnvironment;
  baseline: LocalEnvironment | null;
  initial: LocalEnvironment;
  selectionWorktree: string;
  conflict?: boolean;
  parseError?: { code?: string; message?: string } | null;
};
const platforms = ["default", "darwin", "linux", "win32"] as const;
const actionIcons = { tool: Settings2, run: Play, debug: Bug, test: FlaskConical };
const blankEnvironment = (name: string): LocalEnvironment => ({ version: 1, name, setup: { script: "" }, cleanup: { script: "" }, actions: [] });

const normalizeScript = (value?: EnvironmentScript) => ({
  script: value?.script ?? "",
  darwin: value?.darwin?.script ?? "",
  linux: value?.linux?.script ?? "",
  win32: value?.win32?.script ?? "",
});

const normalizeEnvironment = (value: LocalEnvironment) => ({
  version: value.version,
  name: value.name,
  setup: normalizeScript(value.setup),
  cleanup: normalizeScript(value.cleanup),
  actions: value.actions.map(action => ({
    name: action.name,
    command: action.command,
    icon: action.icon || "tool",
    platform: action.platform ?? null,
  })),
});

const areEnvironmentsEqual = (left: LocalEnvironment, right: LocalEnvironment): boolean =>
  JSON.stringify(normalizeEnvironment(left)) === JSON.stringify(normalizeEnvironment(right));

export function SourceEnvironmentsTab({
  active = true,
  hideIntroDescription = false,
  deepLinkIntent = null,
  onDeepLinkHandled,
}: {
  active?: boolean;
  hideIntroDescription?: boolean;
  deepLinkIntent?: SettingsDeepLinkIntent | null;
  onDeepLinkHandled?: () => void;
}) {
  const { t, locale } = useI18n();
  const isEn = locale === "en-US";
  const { hostId, selectedHost, selectHost } = useSettingsHost(active);
  const windowHost = currentSettingsHost();
  const hostMismatch = hostId !== windowHost.id;
  const effectiveActive = active && !hostMismatch;
  const currentRoot = useAppStore(state => state.workingDirectory);
  const recent = useAppStore(state => state.recentWorkspaces);
  const [vaultIntent, setVaultIntent] = useState<{ type?: string; name?: string } | null>(null);
  const [vaultExpanded, setVaultExpanded] = useState(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectsStatus, setProjectsStatus] = useState<"loading" | "ready" | "error">("loading");
  const [projectsError, setProjectsError] = useState("");
  const [projectsRevision, setProjectsRevision] = useState(0);
  const [project, setProject] = useState<Project | null>(null);
  const [info, setInfo] = useState<ProjectEnvironmentsWithDiscovery | null>(null);
  const [summaryPath, setSummaryPath] = useState<string | null>(null);
  const [editPath, setEditPath] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [editorInstanceKey, setEditorInstanceKey] = useState(0);
  const [createOnLoad, setCreateOnLoad] = useState(false);
  const readOperation = useRef<AbortController | null>(null);
  const writePending = useRef(false);
  const saveHintId = useId();
  const draft = editPath ? drafts[editPath] : null;
  useEffect(() => {
    if (!active) return;
    const applyDeepLink = (intent: SettingsDeepLinkIntent | null | undefined) => {
      if (!intent || intent.section !== "advanced") return;
      if (intent.params?.view === "personal-vault") {
        setVaultIntent({ type: intent.params.type, name: intent.params.name });
        setVaultExpanded(true);
        onDeepLinkHandled?.();
      }
    };
    if (deepLinkIntent?.section === "advanced") {
      applyDeepLink(deepLinkIntent);
    } else {
      const pending = consumePendingSettingsDeepLink();
      if (pending?.section === "advanced") applyDeepLink(pending);
    }
    const onDeepLink = (event: Event) => {
      const detail = (event as CustomEvent<SettingsDeepLinkIntent>).detail ?? null;
      if (detail?.section === "advanced") applyDeepLink(detail);
    };
    window.addEventListener("settings:deep-link", onDeepLink);
    return () => window.removeEventListener("settings:deep-link", onDeepLink);
  }, [active, deepLinkIntent, onDeepLinkHandled]);

  useEffect(() => {
    if (!effectiveActive) return;
    const controller = new AbortController();
    setProjectsStatus("loading"); setProjectsError("");
    void environmentRequest<{ projects?: Project[] }>({}, undefined, "", controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setProjects(Array.isArray(result?.projects) ? result.projects : []); setProjectsStatus("ready");
    }).catch(reason => { if (!controller.signal.aborted) { setProjectsError(String(reason)); setProjectsStatus("error"); } });
    return () => controller.abort();
  }, [effectiveActive, recent, projectsRevision]);
  useEffect(() => {
    if (!effectiveActive || !project) return;
    const controller = new AbortController();
    setInfo(null); setError("");
    void environmentRequest<ProjectEnvironmentsWithDiscovery>({ workspace_root: project.path, execution_root: currentRoot }, undefined, "", controller.signal).then(result => { if (!controller.signal.aborted) setInfo(result); }).catch(reason => { if (!controller.signal.aborted) setError(String(reason)); });
    return () => controller.abort();
  }, [effectiveActive, project, currentRoot, revision]);
  useEffect(() => {
    if (!effectiveActive) { readOperation.current?.abort(); if (!writePending.current) setBusy(false); }
    return () => readOperation.current?.abort();
  }, [effectiveActive, project?.path]);
  useEffect(() => {
    if (info && createOnLoad) { setCreateOnLoad(false); createEnvironment(); }
  }, [info, createOnLoad]);
  const openEditor = async (configPath: string, { forceReload = false } = {}) => {
    setError("");
    if (!forceReload && drafts[configPath]) { setEditPath(configPath); return; }
    readOperation.current?.abort();
    const controller = readOperation.current = new AbortController();
    const worktreePath = info?.worktree_path ?? drafts[configPath]?.selectionWorktree ?? "";
    setBusy(true);
    try {
      const document = await environmentRequest<EnvironmentDocument>({ workspace_root: project!.path, config_path: configPath, execution_root: worktreePath }, undefined, "", controller.signal);
      if (controller.signal.aborted || readOperation.current !== controller) return;
      const initial = document.environment || blankEnvironment(project!.name);
      setDrafts(current => ({
        ...current,
        [configPath]: {
          ...document,
          environment: initial,
          baseline: document.environment,
          initial,
          selectionWorktree: worktreePath,
          conflict: false,
          parseError: document.error ?? null,
        },
      }));
      setEditPath(configPath);
      if (forceReload) setEditorInstanceKey(value => value + 1);
    } catch (reason) { if (!controller.signal.aborted) setError(String(reason)); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  };
  const updateDraft = (environment: LocalEnvironment) => setDrafts(current => ({ ...current, [editPath!]: { ...current[editPath!], environment } }));
  const clearDraft = (configPath: string) => setDrafts(current => {
    if (!(configPath in current)) return current;
    const next = { ...current };
    delete next[configPath];
    return next;
  });
  const select = async (configPath: string, worktreePath = info?.worktree_path ?? "") => {
    await environmentRequest({}, { workspace_root: project!.path, config_path: configPath, worktree_path: worktreePath }, "/selection");
    window.dispatchEvent(new Event("local-environments:changed"));
    setRevision(value => value + 1);
  };
  const save = async () => {
    if (writePending.current || !draft || draft.conflict) return;
    writePending.current = true;
    const submitted = draft;
    const submittedProject = project!;
    setBusy(true); setError("");
    try {
      const environment = { ...submitted.environment, actions: submitted.environment.actions.filter(action => action.name.trim() || action.command.trim()) };
      const saved = await environmentRequest<EnvironmentDocument>({}, { workspace_root: submittedProject.path, config_path: submitted.config_path, expected_revision: submitted.revision, environment, worktree_path: submitted.selectionWorktree });
      clearDraft(submitted.config_path);
      await select(saved.config_path, submitted.selectionWorktree);
      setSummaryPath(saved.config_path);
      setEditPath(null);
    } catch (reason) {
      if (isEnvironmentConflictError(reason)) {
        setDrafts(current => current[submitted.config_path]
          ? { ...current, [submitted.config_path]: { ...current[submitted.config_path], conflict: true } }
          : current);
        setError(t("此环境文件已在外部被修改。继续重新读取将放弃当前未保存的编辑。"));
      } else {
        setError(String(reason));
      }
    }
    finally { writePending.current = false; setBusy(false); }
  };
  const discardConflictAndReload = async () => {
    if (busy || writePending.current || !editPath) return;
    await openEditor(editPath, { forceReload: true });
    setRevision(value => value + 1);
  };
  const createEnvironment = () => {
    const path = info!.configs.length ? info!.default_config_path.replace(/environment\.toml$/, `environment-${crypto.randomUUID()}.toml`) : info!.default_config_path;
    void openEditor(path);
  };
  const isDirty = Boolean(draft && !areEnvironmentsEqual(draft.environment, draft.initial));
  const hasSaveableChanges = Boolean(draft && (draft.baseline === null || !areEnvironmentsEqual(draft.environment, draft.baseline)));
  const hasIncompleteAction = Boolean(draft && draft.environment.actions.some(action => Boolean(action.name.trim()) !== Boolean(action.command.trim())));
  const saveDisabledReason = !draft || busy || draft.conflict ? ""
    : !draft.environment.name.trim() ? t("请输入环境名称")
    : hasIncompleteAction ? t("请填写完整操作名称和脚本")
    : !hasSaveableChanges ? t("没有可保存更改") : "";
  const showNoChangesHint = Boolean(draft && !draft.conflict && !busy && draft.environment.name.trim() && !hasIncompleteAction && !hasSaveableChanges);
  const navigateFromEditor = async (target: "root" | "project") => {
    if (busy || writePending.current) return;
    if (draft && isDirty) {
      const confirmed = await showConfirm({
        title: t("放弃更改？"),
        message: t("放弃对本地环境的未保存更改？"),
        confirmLabel: t("放弃更改"),
        cancelLabel: t("继续编辑"),
        danger: true,
      });
      if (!confirmed) return;
    }
    if (editPath) clearDraft(editPath);
    setError("");
    setEditPath(null);
    if (target === "root") {
      setProject(null);
      setInfo(null);
    } else {
      setRevision(value => value + 1);
    }
  };
  const entries: ProjectEnvironmentEntry[] = info ? [...(info.project_environments || info.configs), ...(info.inherited_environments || [])] : [];
  const document = entries.find(entry => entry.config_path === summaryPath) || (summaryPath ? null : entries[0]);
  const navigate = (item: Project, discovery: ProjectEnvironmentsWithDiscovery, configPath: string, create = false) => {
    readOperation.current?.abort();
    setInfo(discovery); setProject(item); setSummaryPath(configPath); setEditPath(null); setCreateOnLoad(create);
  };
  const displayedError = draft?.conflict
    ? t("此环境文件已在外部被修改。继续重新读取将放弃当前未保存的编辑。")
    : error;

  if (hostMismatch && selectedHost) {
    return (
      <RemoteHostMismatchCard
        selectedHost={selectedHost}
        windowHost={windowHost}
        locale={locale}
        sectionLabel={isEn ? "local environments" : "本地环境"}
        onSelectHost={selectHost}
      />
    );
  }
  return <section className={`source-environments${project ? " source-environment-detail" : ""}${draft ? " source-environment-editor" : ""}`} aria-label={t("本地环境")} data-settings-anchor="local-environments">
    {vaultIntent && (
      <div
        role="status"
        data-personal-vault-banner="true"
        data-settings-anchor="personal-vault"
        className="settings-card"
        style={{ padding: "10px 12px", marginBottom: "12px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", fontSize: "12px" }}
      >
        <div>
          <div style={{ fontWeight: 600 }}>
            {isEn ? "Personal vault & local environment secrets" : "个人保险库与本地环境变量"}
          </div>
          <div style={{ color: "var(--text-muted)", marginTop: "2px" }}>
            {vaultIntent.name
              ? (isEn
                ? `Requested ${vaultIntent.type || "entry"}: ${vaultIntent.name}. Manage local environment variables below.`
                : `定位条目（${vaultIntent.type || "凭据"}）：${vaultIntent.name}。请在下方高级环境工具中管理本地环境变量。`)
              : (isEn
                ? "Manage local environment variables and secrets in the expanded panel below."
                : "已在下方展开高级环境与环境变量面板，可管理本地凭据与配置。")}
          </div>
        </div>
        <button type="button" className="settings-action-button" onClick={() => setVaultIntent(null)}>
          {isEn ? "Dismiss" : "关闭"}
        </button>
      </div>
    )}
    {project && <nav className="source-environment-breadcrumb" aria-label={t("设置导航")}><button type="button" disabled={busy} onClick={() => { if (draft) { void navigateFromEditor("root"); } else { setEditPath(null); setProject(null); setInfo(null); } }}>{t("环境")}</button><ChevronRight size={14} /><button type="button" disabled={busy} onClick={() => { if (draft) { void navigateFromEditor("project"); } else { setEditPath(null); } }}>{project.name}</button>{draft && <><ChevronRight size={14} /><span>{t("编辑")}</span></>}</nav>}
    {displayedError && <p className="source-environment-error" role="alert">{displayedError}</p>}
    {!project ? <>
      {!hideIntroDescription && <p className="settings-section-description">{t("本地环境用于配置项目工作树的设置脚本和操作。")} <button type="button" className="source-environment-learn" onClick={() => void openPreferredWebLink("https://developers.openai.com/codex/app/local-environments")}>{t("了解更多")}</button></p>}
      <div className="source-environment-section-heading"><h3>{t("选择项目")}</h3><button type="button" className="settings-action-button" onClick={() => useAppStore.setState({ projectEditTarget: "create" })}>{t("添加项目")}</button></div>
      {projectsStatus === "loading" && projects.length === 0 ? <p className="source-environment-project-loading" role="status"><SettingsSourceIcon icon="spinner" />{t("正在加载项目…")}</p>
        : projectsStatus === "error" ? <div className="settings-card source-environment-project-state"><div role="alert"><span>{t("无法加载项目")}</span><p>{projectsError}</p></div><button type="button" className="settings-action-button" onClick={() => setProjectsRevision(value => value + 1)}>{t("重试")}</button></div>
        : projects.length === 0 ? <div className="settings-card source-environment-project-state source-environment-project-empty"><p>{t("尚无项目。添加项目以配置本地环境。")}</p><button type="button" className="settings-action-button" data-primary="true" onClick={() => useAppStore.setState({ projectEditTarget: "create" })}>{t("添加项目")}</button></div>
        : <div className="source-environment-projects" role="list" aria-label={t("可用项目")}>{projects.map(item => <ProjectEnvironmentGroup key={item.path} project={item} active={active} executionRoot={currentRoot} onOpen={(discovery, configPath, create) => navigate(item, discovery, configPath, create)} />)}</div>}
      <EnvironmentAdvancedTools active={active} forceExpanded={vaultExpanded} />
    </> : draft ? <div key={`${draft.config_path}:${editorInstanceKey}`}>
      <header className="settings-page-heading"><h2>{t("编辑本地环境")}</h2></header>
      {draft.parseError && (
        <div className="settings-card source-environment-project-state source-environment-project-error" role="alert" data-testid="invalid-environment-warning">
          <span>
            {locale === "en-US"
              ? "This environment file is invalid. Saving will replace its contents."
              : "此环境文件无效，保存将覆盖其内容。"}
          </span>
          {draft.parseError.message && <p>{draft.parseError.message}</p>}
          <code>{draft.config_path}</code>
        </div>
      )}
      <div className="settings-card source-environment-name"><label>{t("名称")}<input aria-label={t("环境名称")} value={draft.environment.name} disabled={busy} onChange={event => updateDraft({ ...draft.environment, name: event.target.value })} /></label></div>
      <ScriptEditor kind="setup" value={draft.environment.setup} disabled={busy} onChange={setup => updateDraft({ ...draft.environment, setup })} />
      <ScriptEditor kind="cleanup" value={draft.environment.cleanup} disabled={busy} onChange={cleanup => updateDraft({ ...draft.environment, cleanup })} />
      <div className="source-environment-section-heading"><h3>{t("操作")}</h3><button type="button" className="settings-action-button" disabled={busy} onClick={() => updateDraft({ ...draft.environment, actions: [...draft.environment.actions, { name: "", command: "", icon: "tool" }] })}>{t("添加操作")}</button></div>
      <p className="settings-section-description">{t("这些操作可以运行任意命令，并显示在任务标题栏中。")}</p>
      <div className="source-environment-actions">{draft.environment.actions.length ? draft.environment.actions.map((action, index) => <ActionEditor key={index} action={action} index={index} disabled={busy} onChange={next => updateDraft({ ...draft.environment, actions: draft.environment.actions.map((item, at) => at === index ? next : item) })} onRemove={() => updateDraft({ ...draft.environment, actions: draft.environment.actions.filter((_, at) => at !== index) })} />) : <div className="settings-card source-environment-empty">{t("添加操作以从本地工具栏运行命令")}</div>}</div>
      <div className="source-environment-save">
        {showNoChangesHint && <span id={saveHintId} className="source-environment-save-hint" role="status">{t("没有可保存更改")}</span>}
        {draft.conflict ? <button type="button" className="settings-action-button" disabled={busy} onClick={() => void discardConflictAndReload()}>{t("放弃编辑并重新读取")}</button>
          : <button type="button" className="settings-action-button" disabled={busy || Boolean(saveDisabledReason)} title={saveDisabledReason || undefined} aria-describedby={showNoChangesHint ? saveHintId : undefined} onClick={() => void save()}>{busy ? t("正在保存…") : t("保存")}</button>}
      </div>
    </div> : info ? <>
      <header className="source-environment-section-heading source-environment-summary-heading"><h2>{document?.environment?.name || project.name}</h2><button type="button" className="settings-action-button" disabled={busy} aria-label={document?.environment ? t("编辑环境 {name}", { name: document.environment.name }) : undefined} onClick={() => document ? void openEditor(document.config_path) : createEnvironment()}>{(document?.environment || document?.error) ? <><Pencil size={14} />{t("编辑")}</> : t("创建本地环境")}</button></header>
      {document?.error ? <div className="settings-card source-environment-project-state source-environment-project-error" role="alert"><span>{document.file_name || document.config_path}</span><p>{document.error.message || document.error.code}</p><code>{document.config_path}</code></div> : document?.environment ? <div className="source-environment-summary" key={document.config_path}>
        <ScriptSummary kind="setup" value={document.environment.setup} />
        <ScriptSummary kind="cleanup" value={document.environment.cleanup} />
        <div className="source-environment-summary-actions"><h3>{t("操作")}</h3><p className="settings-section-description">{t("这些操作可以运行任意命令，并显示在任务标题栏中。")}</p><div className="settings-card">{document.environment.actions.length ? document.environment.actions.map((action, index) => <ActionSummary key={index} action={action} />) : <div className="source-environment-empty">{t("添加操作以从本地工具栏运行命令")}</div>}</div></div>
      </div> : <p className="settings-section-description">{t("尚未配置本地环境。")}</p>}

    </> : !error && <p className="source-environment-loading" role="status">{t("正在读取本地环境…")}</p>}
  </section>;
}

function EnvironmentAdvancedTools({ active, forceExpanded = false }: { active: boolean; forceExpanded?: boolean }) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(forceExpanded);
  useEffect(() => {
    if (forceExpanded) setExpanded(true);
  }, [forceExpanded]);
  return (
    <details
      className="settings-import-history"
      data-settings-anchor="personal-vault"
      open={expanded || undefined}
      onToggle={(event) => {
        setExpanded((event.currentTarget as HTMLDetailsElement).open);
      }}
    >
      <summary>
        <span>{t("高级环境与诊断工具")}</span>
        <span>{t("环境变量、诊断包、沙箱与连接工具")}</span>
      </summary>
      {expanded && (
        <Suspense fallback={null}>
          <LazyAdvancedTab active={active} />
        </Suspense>
      )}
    </details>
  );
}

function ProjectEnvironmentGroup({ project, active, executionRoot, onOpen }: { project: Project; active: boolean; executionRoot: string; onOpen: (info: ProjectEnvironmentsWithDiscovery, path: string, create?: boolean) => void }) {
  const { t } = useI18n();
  const [info, setInfo] = useState<ProjectEnvironmentsWithDiscovery | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const inheritedId = useId();
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true); setError("");
    void environmentRequest<ProjectEnvironmentsWithDiscovery>({ workspace_root: project.path, execution_root: executionRoot }, undefined, "", controller.signal).then(result => {
      if (!controller.signal.aborted) { setInfo(result); setLoading(false); }
    }).catch(reason => { if (!controller.signal.aborted) { setError(String(reason)); setLoading(false); } });
    return () => controller.abort();
  }, [active, project.path, executionRoot, revision]);
  const local = info?.project_environments || info?.configs || [];
  const inherited = info?.inherited_environments || [];
  const defaultPath = local.find(entry => entry.config_path === info?.default_config_path)?.config_path || local[0]?.config_path;
  const header = <><SettingsSourceIcon icon="environmentProject" /><span><span>{project.name}</span>{project.owner && <small>{project.owner}</small>}</span></>;
  const row = (entry: ProjectEnvironmentEntry, inheritedRow = false) => {
    const fileName = entry.file_name || entry.config_path.replaceAll("\\", "/").split("/").pop() || entry.config_path;
    const name = entry.environment?.name || fileName;
    const source = entry.source_folder_name || entry.source_root || "";
    return <button type="button" className="source-environment-entry" key={entry.config_path} aria-label={inheritedRow ? t("查看来自 {source} 的环境 {name}", { source, name }) : t("查看环境 {name}", { name })} onClick={() => onOpen(info!, entry.config_path)}><span><span className={entry.type === "error" ? "source-environment-error" : undefined}>{entry.type === "error" ? t("环境需要处理") : name}</span>{(inheritedRow || fileName !== name || entry.type === "error") && <small>{inheritedRow ? t("来自 {source} · {fileName}", { source, fileName }) : fileName}</small>}</span><ChevronRight size={14} /></button>;
  };
  return <div className="settings-card source-environment-project-group" role="listitem" aria-label={project.name}><div className="source-environment-project">{defaultPath && !loading && !error ? <button type="button" className="source-environment-project-label" aria-label={project.name} onClick={() => onOpen(info!, defaultPath)}>{header}</button> : <div className="source-environment-project-label">{header}</div>}<button type="button" className="settings-action-button source-environment-project-add" disabled={loading || Boolean(error) || !info} aria-label={t("创建项目环境 {name}", { name: project.name })} onClick={() => onOpen(info!, info!.default_config_path, true)}><Plus size={16} /></button></div>
    {loading ? <p className="source-environment-project-loading" role="status"><SettingsSourceIcon icon="spinner" />{t("正在读取本地环境…")}</p> : error ? <div className="source-environment-project-state"><span role="alert" title={error}>{t("环境需要处理")}</span><button type="button" className="settings-action-button" onClick={() => setRevision(value => value + 1)}>{t("重试")}</button></div> : <>{local.map(entry => row(entry))}{inherited.length > 0 && <><div className="source-environment-inherited"><span>{t("继承的环境（{count}）", { count: inherited.length })}</span><button type="button" className="settings-icon-button" aria-controls={inheritedId} aria-expanded={expanded} aria-label={expanded ? t("隐藏继承的环境") : t("显示继承的环境")} onClick={() => setExpanded(!expanded)}><ChevronRight size={14} /></button></div><div id={inheritedId} hidden={!expanded}>{inherited.map(entry => row(entry, true))}</div></>}</>}
  </div>;
}

function ScriptSummary({ kind, value }: { kind: "setup" | "cleanup"; value: EnvironmentScript }) {
  const { t } = useI18n();
  const [platform, setPlatform] = useState<typeof platforms[number]>("default");
  const label = kind === "setup" ? t("设置脚本") : t("清理脚本");
  const hasScript = platforms.some(item => Boolean(item === "default" ? value.script : value[item]?.script));
  const fallback = platform !== "default" && !value[platform]?.script && Boolean(value.script);
  const script = platform === "default" ? value.script : value[platform]?.script || value.script;
  return <div className="source-environment-script"><h3>{label}</h3><p className="settings-section-description">{kind === "setup" ? t("创建工作树时在项目根目录运行") : t("清理工作树前在项目根目录运行")}</p>{hasScript && <div className="source-environment-platforms" role="tablist" aria-label={label}>{platforms.map(item => <button type="button" role="tab" aria-selected={platform === item} key={item} onClick={() => setPlatform(item)}>{item === "default" ? t("默认") : item === "darwin" ? "macOS" : item === "linux" ? "Linux" : "Windows"}</button>)}</div>}{fallback && <p>{t("没有平台覆盖，使用默认脚本")}</p>}{script ? <pre>{script}</pre> : <div className="settings-card source-environment-empty">{platform !== "default" && hasScript ? t("此平台未配置脚本") : t("未配置脚本")}</div>}</div>;
}

function ActionSummary({ action }: { action: LocalEnvironmentAction }) {
  const [expanded, setExpanded] = useState(false);
  const contentId = useId();
  const lines = action.command.trimEnd().split(/\r?\n/);
  const Icon = actionIcons[action.icon || "tool"];
  return <div className="source-environment-action-summary"><div><Icon size={16} /><span>{action.name}</span><code>{lines[0]}</code>{lines.length > 1 && <button type="button" className="settings-icon-button" aria-label={action.name} aria-expanded={expanded} aria-controls={contentId} onClick={() => setExpanded(!expanded)}><ChevronRight size={14} /></button>}</div>{lines.length > 1 && <pre id={contentId} hidden={!expanded}>{action.command}</pre>}</div>;
}

function ScriptEditor({ kind, value, disabled, onChange }: { kind: "setup" | "cleanup"; value: EnvironmentScript; disabled: boolean; onChange: (script: EnvironmentScript) => void }) {
  const { t } = useI18n();
  const [platform, setPlatform] = useState<typeof platforms[number]>("default");
  const [variables, setVariables] = useState(false);
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!variables) return;
    const dismiss = (event: PointerEvent) => { if (!editor.current!.contains(event.target as Node)) setVariables(false); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setVariables(false); } };
    document.addEventListener("pointerdown", dismiss); document.addEventListener("keydown", key, true);
    return () => { document.removeEventListener("pointerdown", dismiss); document.removeEventListener("keydown", key, true); };
  }, [variables]);
  const label = kind === "setup" ? t("设置脚本") : t("清理脚本");
  const script = platform === "default" ? value.script : value[platform]?.script || "";
  return <div className="source-environment-script" ref={editor}><div className="source-environment-section-heading"><h3>{label}</h3>{kind === "setup" && <button type="button" className="settings-action-button" aria-expanded={variables} onClick={() => setVariables(!variables)}>{t("变量")}</button>}</div><p className="settings-section-description">{kind === "setup" ? t("创建工作树时在项目根目录运行") : t("清理工作树前在项目根目录运行")}</p><div className="source-environment-platforms" role="tablist" aria-label={label}>{platforms.map(item => <button type="button" role="tab" aria-selected={platform === item} key={item} onClick={() => setPlatform(item)}>{item === "default" ? t("默认") : item === "darwin" ? "macOS" : item === "linux" ? "Linux" : "Windows"}</button>)}</div><textarea aria-label={`${label} · ${platform}`} rows={6} disabled={disabled} value={script} placeholder={platform === "default" ? kind === "setup" ? 'cd "$CODEX_WORKTREE_PATH"\npip install -r requirements.txt\nnpm install\n./run/setup.sh' : "docker compose down --remove-orphans\nrm -rf .cache/tmp" : value.script || (kind === "setup" ? "python -m pip install -r requirements.txt\npnpm install" : "docker compose down --remove-orphans")} onChange={event => onChange(platform === "default" ? { ...value, script: event.target.value } : { ...value, [platform]: { ...value[platform], script: event.target.value } })} />{variables && <div className="source-environment-variables" role="dialog" aria-label={t("设置脚本环境变量")}><strong>{t("设置脚本环境变量")}</strong><span>{t("来源工作区路径")}</span><code>CODEX_SOURCE_TREE_PATH</code><span>{t("新工作树路径")}</span><code>CODEX_WORKTREE_PATH</code></div>}</div>;
}

function ActionEditor({ action, index, disabled, onChange, onRemove }: { action: LocalEnvironmentAction; index: number; disabled: boolean; onChange: (action: LocalEnvironmentAction) => void; onRemove: () => void }) {
  const { t } = useI18n();
  const [menu, setMenu] = useState<HTMLButtonElement | null>(null);
  const Icon = actionIcons[action.icon || "tool"];
  return <div className="settings-card source-environment-action"><label>{t("名称")}<div className="source-environment-action-name"><button type="button" className="settings-icon-button" aria-label={t("操作图标 {index}", { index: index + 1 })} aria-haspopup="menu" disabled={disabled} onClick={event => setMenu(event.currentTarget)}><Icon size={18} /></button><input aria-label={t("操作名称 {index}", { index: index + 1 })} disabled={disabled} value={action.name} onChange={event => onChange({ ...action, name: event.target.value })} /></div></label><label>{t("操作脚本")}<textarea aria-label={t("操作脚本 {index}", { index: index + 1 })} disabled={disabled} value={action.command} placeholder="npm run dev" rows={4} onChange={event => onChange({ ...action, command: event.target.value })} /></label><div className="source-environment-section-heading"><div><span>{t("平台")}</span><div className="source-environment-platforms" role="group" aria-label={t("操作平台 {index}", { index: index + 1 })}>{([undefined, "darwin", "linux", "win32"] as const).map(platform => <button type="button" key={platform || "all"} aria-pressed={action.platform === platform} disabled={disabled} onClick={() => onChange({ ...action, platform })}>{platform === undefined ? t("所有平台") : platform === "darwin" ? "macOS" : platform === "linux" ? "Linux" : "Windows"}</button>)}</div></div><button type="button" className="settings-icon-button" aria-label={t("移除操作 {index}", { index: index + 1 })} disabled={disabled} onClick={onRemove}><Trash2 size={17} /></button></div>{menu && <ContextMenu position={{ x: menu.getBoundingClientRect().left, y: menu.getBoundingClientRect().bottom + 4 }} anchor={menu} onClose={() => setMenu(null)} items={(Object.keys(actionIcons) as Array<NonNullable<LocalEnvironmentAction["icon"]>>).map(icon => { const ActionIcon = actionIcons[icon]; return { label: icon === "tool" ? t("工具") : icon === "run" ? t("运行") : icon === "debug" ? t("调试") : t("测试"), icon: <ActionIcon size={16} />, checked: (action.icon || "tool") === icon, onClick: () => onChange({ ...action, icon }) }; })} />}</div>;
}
