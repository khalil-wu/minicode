import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, Folder, FolderGit2, FolderPlus, Laptop, Server, ShieldAlert, Terminal, Trash2, X } from "../lib/icons";
import { useI18n } from "../i18n";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import {
  desktop,
  isDesktop,
  pickWorkspaceDirectory,
  remoteDirectoryEntries,
  runtime,
  trustWorkspace,
  type RemoteDesktopConnection,
} from "../desktop/runtime";
import { ContextMenu } from "../components/ContextMenu";
import { ProjectMarker } from "../components/ProjectMarker";
import { promotePrimarySourceFolder, saveProject } from "../lib/project-registry";
import { commandResultSucceeded, sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { workspaceDisplayName } from "../lib/workspace-display";
import type { RecentWorkspaceProjection } from "../stores/types";
import type { ProjectAppearance } from "../lib/project-appearance";
import { showFolderTrustDialog } from "../workspace/FolderTrustDialog";
import { showConfirm, showPrompt } from "./DialogService";
import { pushToast } from "./ToastContainer";
import { useAppStore } from "../stores";
import "./ProjectDialog.css";

const PROJECT_NAME_MAX_LENGTH = 80;

export function ProjectDialogHost() {
  const target = useAppStore(state => state.projectEditTarget);
  const project = useAppStore(state => state.recentWorkspaces.find(item => item.path === target));
  const close = () => useAppStore.setState({ projectEditTarget: null });
  return target ? <ProjectDialog key={target} project={target === "create" ? undefined : project} onClose={close} onSaved={close} /> : null;
}

const isImeComposing = (event: ReactKeyboardEvent<HTMLElement>): boolean =>
  event.nativeEvent.isComposing
  || Boolean((event as unknown as { isComposing?: boolean }).isComposing)
  || event.keyCode === 229
  || event.nativeEvent.keyCode === 229
  || event.key === "Process";

type CreationMode = "existing" | "scratch";

const isUntrustedError = (message: string): boolean =>
  /not trusted|untrusted|未受信任|尚未授权/i.test(message);

export function ProjectDialog({ project, onClose, onSaved }: { project?: RecentWorkspaceProjection; onClose: () => void; onSaved: () => void }) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const activeRemoteHost = runtime()?.remoteHost ?? null;
  const preferredAgentEnv = useAppStore((state) => state.workbenchPreferences.agentEnvironment);
  const [creationMode, setCreationMode] = useState<CreationMode>("existing");
  const [initGitRepo, setInitGitRepo] = useState(true);
  const [name, setName] = useState(project?.name || "");
  const [folders, setFolders] = useState(project?.sourceFolders || (project ? [project.path] : []));
  const [appearance, setAppearance] = useState<ProjectAppearance | null>(project?.appearance || null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [untrustedFolder, setUntrustedFolder] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [connections, setConnections] = useState<RemoteDesktopConnection[]>([]);
  const [selectedHostId, setSelectedHostId] = useState<string>(activeRemoteHost?.id ?? "local");
  const [connectingHostId, setConnectingHostId] = useState<string | null>(null);
  const dialog = useFocusTrap(true);
  useWorkbenchFocusGuard(true);

  useEffect(() => {
    const api = desktop()?.connections;
    if (!api) return;
    let cancelled = false;
    void api.list().then((items) => {
      if (cancelled) return;
      setConnections(items);
      if (!project && !activeRemoteHost && preferredAgentEnv === "wsl") {
        const wslHost = items.find((item) => item.kind === "wsl" && item.status === "connected")
          ?? items.find((item) => item.kind === "wsl");
        if (wslHost) {
          setSelectedHostId((prev) => (prev === "local" ? wslHost.id : prev));
        }
      }
    }).catch(() => {});
    const unsubscribe = api.onChanged?.((items) => {
      if (!cancelled) setConnections(items);
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [activeRemoteHost, preferredAgentEnv, project]);

  const selectedConnection = useMemo(
    () => connections.find((item) => item.id === selectedHostId) ?? null,
    [connections, selectedHostId],
  );
  const isDifferentRemoteHost = selectedHostId !== (activeRemoteHost?.id ?? "local");
  const isCurrentHostRemote = Boolean(activeRemoteHost && selectedHostId === activeRemoteHost.id);

  const browseRemoteFolder = async () => {
    if (!activeRemoteHost) return;
    const { showRemoteDirectoryPicker } = await import("./RemoteDirectoryPicker");
    const picked = await showRemoteDirectoryPicker({
      title: isEn ? `Select folder on ${activeRemoteHost.displayName}` : `在 ${activeRemoteHost.displayName} 上选择文件夹`,
      initialDirectoryPath: activeRemoteHost.home,
      platform: activeRemoteHost.platform,
      listDirectory: remoteDirectoryEntries,
    });
    if (!picked) return;
    const decision = await showFolderTrustDialog({ folderPath: picked, hostName: activeRemoteHost.displayName });
    if (decision !== "trust") return;
    const trusted = await trustWorkspace(picked, { consent: true });
    const finalPath = trusted || picked;
    setCreationMode("existing");
    setFolders(current => [...new Set([...current, finalPath])]);
    setName(current => current || workspaceDisplayName(finalPath));
  };

  const addFolder = async () => {
    if (isCurrentHostRemote) {
      await browseRemoteFolder();
      return;
    }
    const selected = isDesktop()
      ? await pickWorkspaceDirectory()
      : await showPrompt({ title: t("选择来源文件夹"), message: t("输入已在桌面端授权的本机文件夹路径。"), confirmLabel: t("添加") });
    if (!selected) return;
    setCreationMode("existing");
    setUntrustedFolder(null);
    setFolders(current => [...new Set([...current, selected])]);
    setName(current => current || workspaceDisplayName(selected));
  };

  const addFolderWithTrustCheck = async () => {
    const entered = await showPrompt({
      title: isEn ? "Add folder by path" : "通过路径添加文件夹",
      message: isEn ? "Enter an absolute folder path to verify trust before adding." : "输入文件夹绝对路径，并在添加前配置文件夹信任级别。",
      placeholder: isEn ? "e.g. /Users/dev/my-project" : "例如 /Users/dev/my-project 或 C:\\Projects\\my-app",
      confirmLabel: isEn ? "Continue" : "下一步",
    });
    const candidate = entered?.trim();
    if (!candidate) return;
    const decision = await showFolderTrustDialog({ folderPath: candidate });
    if (decision === "cancel") return;
    if (decision === "restricted") {
      useAppStore.getState().setPermissionMode("plan");
      pushToast(
        isEn
          ? `Opened in restricted mode: ${candidate} was not trusted.`
          : `已切换至受限只读模式：${candidate} 未被加入信任列表。`,
        "info",
        4500,
      );
      return;
    }
    const trusted = isDesktop() ? await trustWorkspace(candidate, { consent: true }) : candidate;
    if (isDesktop() && !trusted) {
      setError(isEn ? `Unable to trust folder: ${candidate}` : `无法信任文件夹：${candidate}`);
      return;
    }
    const finalPath = trusted || candidate;
    setCreationMode("existing");
    setUntrustedFolder(null);
    setError("");
    setFolders(current => [...new Set([...current, finalPath])]);
    setName(current => current || workspaceDisplayName(finalPath));
  };

  const makePrimary = (folder: string) => {
    setFolders(current => promotePrimarySourceFolder(current, folder));
  };

  // Matches Codex 49173 H6pI directory drop handling.
  const handleSourceDrop = (event: React.DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    if (saving || isDifferentRemoteHost) return;
    const items = Array.from(event.dataTransfer.items ?? []);
    const files = Array.from(event.dataTransfer.files ?? []);
    const dropped: string[] = [];
    for (let i = 0; i < files.length; i += 1) {
      const entry = items[i]?.webkitGetAsEntry?.();
      if (entry && !entry.isDirectory) continue;
      const candidate = (files[i] as File & { path?: string }).path;
      if (typeof candidate === "string" && candidate.length > 0) {
        dropped.push(candidate);
      }
    }
    if (dropped.length === 0) return;
    setCreationMode("existing");
    setUntrustedFolder(null);
    setFolders(current => [...new Set([...current, ...dropped])]);
    setName(current => current || workspaceDisplayName(dropped[0]));
  };

  const trimmedName = name.trim();
  const nameTooLong = trimmedName.length > PROJECT_NAME_MAX_LENGTH;

  const save = async (overrideFolders?: string[]) => {
    if (trimmedName.length > PROJECT_NAME_MAX_LENGTH) {
      setError(
        isEn
          ? `Project name cannot be longer than ${PROJECT_NAME_MAX_LENGTH} characters.`
          : `项目名称不能超过 ${PROJECT_NAME_MAX_LENGTH} 个字符。`,
      );
      return;
    }
    setSaving(true);
    setError("");
    setUntrustedFolder(null);
    const effectiveFolders = overrideFolders ?? (creationMode === "scratch" && !project ? [] : folders);
    try {
      await saveProject({
        ...(project ? { path: project.path } : {}),
        name: trimmedName,
        source_folders: effectiveFolders,
        appearance,
      });
      onSaved();
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      setError(message);
      if (isUntrustedError(message) && effectiveFolders.length > 0) {
        const match = message.match(/:\s*(.+)$/);
        setUntrustedFolder(match?.[1]?.trim() || effectiveFolders[0]);
      }
    } finally {
      setSaving(false);
    }
  };

  const removeProject = async () => {
    if (!project || saving) return;
    const projectLabel = project.name || workspaceDisplayName(project.path);
    const confirmed = await showConfirm({
      title: formatMessage({ id: "sidebarElectron.removeProject.dialog.title", defaultMessage: "Remove {projectLabel}?" }, { projectLabel }),
      message: formatMessage({ id: "sidebarElectron.removeProject.dialog.description.local", defaultMessage: "This only removes the project from the app. Files on your computer and existing chats won't be deleted." }),
      confirmLabel: formatMessage({ id: "sidebarElectron.removeProject.dialog.confirm.local", defaultMessage: "Remove project" }),
      pendingLabel: formatMessage({ id: "sidebarElectron.removeProject.removing", defaultMessage: "Removing…" }),
      danger: true,
    });
    if (!confirmed) return;
    setSaving(true);
    setError("");
    try {
      const result = await sendClientCommandAwaitResult(
        { type: "workspace.recent.remove", path: project.path },
        "workspace.recent.remove",
      );
      if (!commandResultSucceeded(result)) throw new Error(result.message);
      onClose();
    } catch (reason) {
      const detail = reason instanceof Error ? reason.message : String(reason);
      setError(detail);
      const message = formatMessage({ id: "sidebarElectron.removeProject.error", defaultMessage: "Failed to remove {projectLabel}" }, { projectLabel });
      pushToast(detail ? `${message}: ${detail}` : message, "error");
    } finally {
      setSaving(false);
    }
  };

  const resolveUntrustedFolder = async () => {
    const targetPath = untrustedFolder || folders[0];
    if (!targetPath) return;
    const decision = await showFolderTrustDialog({ folderPath: targetPath, reason: error });
    if (decision === "cancel") return;
    if (decision === "restricted") {
      useAppStore.getState().setPermissionMode("plan");
      pushToast(
        isEn
          ? `Restricted mode enabled: ${targetPath} stays untrusted.`
          : `已切换至受限只读模式：${targetPath} 保持未信任状态，不加载项目规则与钩子。`,
        "info",
        5000,
      );
      onClose();
      return;
    }
    const trusted = await trustWorkspace(targetPath, { consent: true });
    if (!trusted) {
      setError(isEn ? `Desktop denied trust request for ${targetPath}` : `桌面端拒绝信任文件夹：${targetPath}`);
      return;
    }
    const nextFolders = folders.map((item) => (item === targetPath ? trusted : item));
    setFolders(nextFolders);
    setUntrustedFolder(null);
    await save(nextFolders);
  };

  const openRemoteHostWindow = async (connection: RemoteDesktopConnection) => {
    const api = desktop()?.connections;
    if (!api) return;
    setConnectingHostId(connection.id);
    setError("");
    try {
      if (connection.status !== "connected") {
        await api.connect(connection.id);
      }
      await api.open(connection.id);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setConnectingHostId(null);
    }
  };

  const openConnectionsSettings = () => {
    onClose();
    useAppStore.getState().setSettingsTab("connections");
    useAppStore.setState({ settingsOpen: true });
  };

  const menuItems = [
    {
      label: t("添加此电脑上的文件夹"),
      icon: <Folder size={16} />,
      onClick: () => { void addFolder().catch(reason => setError(String(reason))); },
    },
    ...(!project ? [{
      label: isEn ? "Start from scratch (blank project)" : "从零开始创建空白项目",
      icon: <FolderPlus size={16} />,
      onClick: () => {
        setCreationMode("scratch");
        setFolders([]);
        setUntrustedFolder(null);
        setError("");
      },
    }] : []),
    {
      label: isEn ? "Add folder path & configure trust…" : "通过路径添加并配置信任…",
      icon: <ShieldAlert size={16} />,
      onClick: () => { void addFolderWithTrustCheck().catch(reason => setError(String(reason))); },
    },
    ...(activeRemoteHost ? [{
      label: isEn ? `Browse remote folder (${activeRemoteHost.displayName})…` : `浏览远程文件夹（${activeRemoteHost.displayName}）…`,
      icon: <Server size={16} />,
      onClick: () => { void browseRemoteFolder().catch(reason => setError(String(reason))); },
    }] : []),
    {
      label: isEn ? "Manage SSH / WSL hosts…" : "管理 SSH / WSL 远程主机…",
      icon: <Terminal size={16} />,
      onClick: openConnectionsSettings,
    },
  ];

  return createPortal(<div ref={dialog} className="mc-project-dialog-backdrop" onClick={() => { if (!saving) onClose(); }}><form className="mc-project-dialog" role="dialog" aria-modal="true" aria-label={project ? t("编辑项目") : t("创建项目")} tabIndex={-1}
    onClick={event => event.stopPropagation()} onKeyDown={event => {
      if (event.key !== "Escape") return;
      if (isImeComposing(event)) {
        event.stopPropagation();
        return;
      }
      if (event.defaultPrevented) return;
      if (menu) {
        event.preventDefault();
        event.stopPropagation();
        setMenu(null);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!saving) onClose();
    }} onSubmit={event => { event.preventDefault(); void save(); }}>
    <fieldset className="mc-project-fieldset" disabled={saving}>
    <h2>{project ? t("编辑项目") : t("创建项目")}</h2>

    {!project && (
      <div className="mc-project-mode-tabs" role="tablist" aria-label={isEn ? "Project creation mode" : "项目创建方式"}>
        <button
          type="button"
          role="tab"
          aria-selected={creationMode === "existing"}
          className="mc-project-mode-tab"
          data-active={creationMode === "existing" ? "true" : undefined}
          disabled={saving}
          onClick={() => setCreationMode("existing")}
        >
          <Folder size={14} aria-hidden="true" />
          <span>{isEn ? "Existing folders" : "从已有文件夹"}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={creationMode === "scratch"}
          className="mc-project-mode-tab"
          data-active={creationMode === "scratch" ? "true" : undefined}
          disabled={saving}
          onClick={() => {
            setCreationMode("scratch");
            setUntrustedFolder(null);
            setError("");
          }}
        >
          <FolderPlus size={14} aria-hidden="true" />
          <span>{isEn ? "Start from scratch" : "从零开始创建"}</span>
        </button>
      </div>
    )}

    {(connections.length > 0 || activeRemoteHost) && (
      <section className="mc-project-device-section" aria-label={isEn ? "Target host" : "目标设备"}>
        <div className="mc-project-device-header">
          <span className="mc-project-device-label">{isEn ? "Device / Host" : "目标设备"}</span>
          <button type="button" className="mc-project-device-manage" onClick={openConnectionsSettings}>
            {isEn ? "Manage hosts" : "管理远程主机"}
          </button>
        </div>
        <div className="mc-project-device-pills" role="radiogroup" aria-label={isEn ? "Select device host" : "选择目标设备"}>
          <button
            type="button"
            role="radio"
            aria-checked={selectedHostId === "local"}
            className="mc-project-device-pill"
            data-active={selectedHostId === "local" ? "true" : undefined}
            onClick={() => setSelectedHostId("local")}
          >
            <Laptop size={13} aria-hidden="true" />
            <span>{isEn ? "This computer" : "本机"}</span>
          </button>
          {activeRemoteHost && !connections.some(c => c.id === activeRemoteHost.id) && (
            <button
              type="button"
              role="radio"
              aria-checked={selectedHostId === activeRemoteHost.id}
              className="mc-project-device-pill"
              data-active={selectedHostId === activeRemoteHost.id ? "true" : undefined}
              onClick={() => setSelectedHostId(activeRemoteHost.id)}
            >
              <Server size={13} aria-hidden="true" />
              <span>{activeRemoteHost.displayName}</span>
              <span className="mc-project-device-kind">{activeRemoteHost.kind.toUpperCase()}</span>
            </button>
          )}
          {connections.map((conn) => (
            <button
              key={conn.id}
              type="button"
              role="radio"
              aria-checked={selectedHostId === conn.id}
              className="mc-project-device-pill"
              data-active={selectedHostId === conn.id ? "true" : undefined}
              onClick={() => setSelectedHostId(conn.id)}
            >
              {conn.kind === "wsl" ? <Terminal size={13} aria-hidden="true" /> : <Server size={13} aria-hidden="true" />}
              <span>{conn.displayName}</span>
              <span className="mc-project-device-kind">{conn.kind.toUpperCase()}</span>
            </button>
          ))}
        </div>
        {isDifferentRemoteHost && selectedConnection && (
          <div className="mc-project-remote-host-notice" role="status">
            <span>
              {isEn
                ? `Projects on ${selectedConnection.displayName} (${selectedConnection.kind.toUpperCase()}) are managed inside that remote host window.`
                : `远程主机「${selectedConnection.displayName}」（${selectedConnection.kind.toUpperCase()}）上的项目需要在该远程主机窗口中绑定远程路径。`}
            </span>
            <button
              type="button"
              className="settings-action-button"
              disabled={connectingHostId === selectedConnection.id}
              onClick={() => { void openRemoteHostWindow(selectedConnection); }}
            >
              {connectingHostId === selectedConnection.id
                ? (isEn ? "Connecting…" : "连接中…")
                : (isEn ? "Open remote window" : "在远程窗口中打开")}
            </button>
          </div>
        )}
      </section>
    )}

    <div className="mc-project-name-input"><ProjectMarker name={name || t("新项目")} appearance={appearance} onChange={setAppearance} /><input aria-label={t("项目名称")} aria-invalid={nameTooLong || undefined} placeholder={t("项目名称")} value={name} autoFocus required disabled={saving} onChange={event => setName(event.target.value)} /></div>
    {nameTooLong && (
      <p role="alert" data-testid="project-name-too-long" className="mc-project-name-error">
        {isEn
          ? `Project name cannot be longer than ${PROJECT_NAME_MAX_LENGTH} characters (${trimmedName.length}/${PROJECT_NAME_MAX_LENGTH}).`
          : `项目名称不能超过 ${PROJECT_NAME_MAX_LENGTH} 个字符（当前 ${trimmedName.length}/${PROJECT_NAME_MAX_LENGTH}）。`}
      </p>
    )}

    {creationMode === "scratch" && !project ? (
      <section className="mc-project-scratch-panel" aria-label={isEn ? "Blank workspace options" : "空白项目工作区选项"}>
        <div className="mc-project-scratch-row">
          <FolderGit2 size={16} aria-hidden="true" />
          <div className="mc-project-scratch-copy">
            <strong>{isEn ? "Managed blank workspace" : "托管空白工作区"}</strong>
            <p>
              {isEn
                ? "MiniCode creates a dedicated trusted workspace folder automatically under your managed projects directory."
                : "MiniCode 将在托管项目目录下自动创建独立的受信任空白文件夹，开箱即可编写代码。"}
            </p>
          </div>
        </div>
        <label className="mc-project-scratch-git">
          <input
            type="checkbox"
            checked={initGitRepo}
            disabled={saving}
            onChange={event => setInitGitRepo(event.target.checked)}
          />
          <span>
            {isEn
              ? "Initialize a Git repository (branch: main)"
              : "初始化 Git 仓库（默认分支 main）"}
          </span>
        </label>
        {!initGitRepo && (
          <p className="mc-project-source-hint">
            {isEn
              ? "Note: Managed workspaces are initialized with Git by the backend so worktree & diff features work seamlessly."
              : "提示：后端托管工作区默认自动附带本地 Git 仓库，以确保 Worktree 与变更对比能力立即可用。"}
          </p>
        )}
      </section>
    ) : (
      <section className="mc-project-source-folders">
        <h3>{t("来源文件夹")}</h3>
        {folders.length > 1 && (
          <p className="mc-project-source-hint">
            {t("MiniCode 会在主文件夹中查找 AGENTS.md、config.toml 和技能文件，并将其用作新聊天的默认工作目录。")}
          </p>
        )}
        <div
          className="mc-project-source-list"
          data-drag-over={dragOver ? "true" : undefined}
          onDragEnter={event => { event.preventDefault(); setDragOver(true); }}
          onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = "copy"; setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={handleSourceDrop}
        >
          {folders.map((folder, index) => {
            const isPrimary = index === 0 && folders.length > 1;
            const folderLabel = workspaceDisplayName(folder) || folder;
            return (
              <div className="mc-project-source-folder" data-primary={isPrimary ? "true" : undefined} key={folder}>
                <Folder size={16} aria-hidden="true" />
                <span className="mc-project-source-folder-path" title={folder}>{folder}</span>
                {isPrimary && (
                  <span
                    className="mc-project-source-primary-badge"
                    title={t("MiniCode 会在主文件夹中查找 AGENTS.md、config.toml 和技能文件")}
                  >
                    {t("主文件夹")}
                  </span>
                )}
                {!isPrimary && folders.length > 1 && (
                  <button
                    type="button"
                    className="settings-action-button mc-project-source-make-primary"
                    disabled={saving}
                    aria-label={t("将 {name} 设为主文件夹", { name: folderLabel })}
                    onClick={() => makePrimary(folder)}
                  >
                    {t("设为主要")}
                  </button>
                )}
                <button type="button" className="mc-project-icon" aria-label={t("移除文件夹 {path}", { path: folder })} disabled={saving} onClick={() => setFolders(current => current.filter(path => path !== folder))}><X size={15} /></button>
              </div>
            );
          })}
          {(() => {
            const extraMenuItems = menuItems.slice(1);
            const showMenuToggle = extraMenuItems.length > 0 && (folders.length > 1 || isDesktop() || Boolean(activeRemoteHost) || !project);
            return (
              <div className="mc-project-source-actions" data-empty={folders.length === 0 ? "true" : undefined}>
                <button
                  type="button"
                  className="mc-project-source-add-btn"
                  disabled={saving || isDifferentRemoteHost}
                  onClick={() => { void addFolder().catch(reason => setError(String(reason))); }}
                >
                  <Folder size={15} aria-hidden="true" />
                  <span>{t("添加此电脑上的文件夹")}</span>
                </button>
                {showMenuToggle && (
                  <button
                    type="button"
                    className="settings-action-button mc-project-source-more-btn"
                    data-testid="project-folder-more-options"
                    disabled={saving || isDifferentRemoteHost}
                    aria-label={isEn ? "More folder options" : "更多文件夹选项"}
                    aria-haspopup="menu"
                    aria-expanded={Boolean(menu)}
                    onClick={event => { const bounds = event.currentTarget.getBoundingClientRect(); setMenu({ x: bounds.left, y: bounds.bottom + 4 }); }}
                  >
                    <ChevronDown size={14} />
                  </button>
                )}
              </div>
            );
          })()}
        </div>
      </section>
    )}

    {error && (
      <div className="mc-project-error-block">
        <p role="alert">{error}</p>
        {untrustedFolder && (
          <button
            type="button"
            className="settings-action-button mc-project-trust-cta"
            disabled={saving}
            onClick={() => { void resolveUntrustedFolder(); }}
          >
            <ShieldAlert size={14} aria-hidden="true" />
            <span>{isEn ? "Review folder trust…" : "配置文件夹信任…"}</span>
          </button>
        )}
      </div>
    )}
    </fieldset>

    <footer className="mc-project-dialog-footer">
      <div className="mc-project-footer-left">
        {project && (
          <button
            type="button"
            className="settings-action-button mc-project-remove-btn"
            data-testid="project-dialog-remove-btn"
            disabled={saving}
            onClick={() => { void removeProject(); }}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>{isEn ? "Remove local project" : t("移除项目")}</span>
          </button>
        )}
      </div>
      <div className="mc-project-footer-right">
        <button type="button" className="settings-action-button" disabled={saving} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="settings-action-button" data-primary="true" disabled={saving || !trimmedName || nameTooLong || isDifferentRemoteHost}>{saving ? t("保存中…") : project ? t("保存") : t("创建")}</button>
      </div>
    </footer>
    {menu && <ContextMenu position={menu} onClose={() => setMenu(null)} items={menuItems.slice(1)} />}
  </form></div>, document.body);
}
