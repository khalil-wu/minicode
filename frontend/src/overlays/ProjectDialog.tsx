import { useEffect, useId, useRef, useState, type DragEvent } from "react";
import { createPortal } from "react-dom";
import { Plus, Server, X } from "../lib/icons";
import { SourceFolderIcon, SourceFolderPlusIcon, LaptopArtwork } from "../lib/SourceFolderIcon";
import { SettingsSourceIcon } from "./SettingsSourceIcon";
import { AppearanceDisclosureDown } from "../lib/appearance-disclosure-source-icons";
import { SettingsHotkeySourceIcon } from "./SettingsHotkeySourceIcon";
import { useI18n } from "../i18n";
import { isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import {
  clearProjectSourceFolders,
  desktop,
  droppedProjectSourceFolders,
  isDesktop,
  pickDirectory,
  pickProjectSourceFolders,
  runtime,
  trustWorkspace,
  type RemoteDesktopConnection,
} from "../desktop/runtime";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import { ProjectMarker } from "../components/ProjectMarker";
import { Tip } from "../components/Tooltip";
import { projectExecutionRoot, projectSourceFolders, promotePrimarySourceFolder, saveProject } from "../lib/project-registry";
import { publishSettingsDeepLink } from "../lib/settings-navigation";
import { basename } from "../lib/workspace-display";
import type { RecentWorkspaceProjection } from "../stores/types";
import type { ProjectAppearance } from "../lib/project-appearance";
import { showFolderTrustDialog } from "../workspace/FolderTrustDialog";
import { confirmProjectSourceFolders, useConfirmRemoveProject } from "../workspace/project-actions";
import { showPrompt } from "./DialogService";
import { pushToast } from "./ToastContainer";
import { useAppStore } from "../stores";
import "./ProjectDialog.css";

const PROJECT_NAME_MAX_LENGTH = 80;

// Desktop 49173, 221322 XfnO.q. The empty source picker uses the folder-plus glyph.
function AddProjectFolderIcon() {
  return <svg aria-hidden="true" height="16" viewBox="0 0 16 16" width="16" xmlns="http://www.w3.org/2000/svg"><path d="M12.6625 9.475c0.3 0 0.525 0.2375 0.525 0.525v1.475h1.475c0.3 0 0.525 0.2375 0.525 0.525 0 0.2875-0.225 0.525-0.525 0.525h-1.475v1.475c0 0.2875-0.225 0.525-0.525 0.525-0.2875 0-0.525-0.2375-0.525-0.525v-1.475h-1.475c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h1.475v-1.475c0-0.2875 0.2375-0.525 0.525-0.525z" fill="currentColor"></path>
    <path d="M5.55 2.15c0.5-0.0125 1 0.15 1.4125 0.45l0.85 0.625c0.2375 0.1625 0.5125 0.25 0.7875 0.25h3.375c1.3125 0 2.3875 1.075 2.3875 2.3875v0.7c0 0.475-0.3875 0.8625-0.8625 0.8625l-10.8 0.0125v4.0375c0 0.75 0.6 1.35 1.35 1.35l2.45-0.0125c0.2875-0.0125 0.525 0.225 0.525 0.5125 0 0.3-0.2375 0.525-0.525 0.5375l-2.45 0c-1.325 0.0125-2.4-1.0625-2.4-2.3875v-6.9375c0-1.3125 1.0625-2.375 2.375-2.3875l1.525 0zM4.0375 3.2c-0.75 0-1.3375 0.6-1.3375 1.3375v1.85l10.6125-0.0125v-0.5125c0-0.7375-0.6-1.3375-1.3375-1.3375h-3.375c-0.5 0-0.9875-0.1625-1.4-0.45l-0.85-0.625c-0.2375-0.1625-0.5125-0.2625-0.8-0.25l-1.5125 0z" fillRule="evenodd" clipRule="evenodd" fill="currentColor"></path></svg>;
}

export function ProjectDialogHost() {
  const target = useAppStore(state => state.projectEditTarget);
  const project = useAppStore(state => state.recentWorkspaces.find(item => item.path === target));
  const close = () => useAppStore.setState({ projectEditTarget: null });
  return target && (target === "create" || project)
    ? <ProjectDialog key={target} project={target === "create" ? undefined : project} onClose={close} onSaved={close} />
    : null;
}

type RemoteHost = NonNullable<NonNullable<ReturnType<typeof runtime>>["remoteHost"]>;
type ProjectDialogProps = { project?: RecentWorkspaceProjection; onClose: () => void; onSaved: () => void };

// ChatGPT 26.1218.102019 (49173) • 221322 XfnO.o. The device prompt becomes
// read-only once the form has local roots. Remote windows own their own picker.
function ProjectDevice({ host, disabled, onOpenRemote, onAddRemote }: {
  host: RemoteHost | null;
  disabled: boolean;
  onOpenRemote: (connection: RemoteDesktopConnection) => void;
  onAddRemote: () => void;
}) {
  const { locale, formatMessage, formatRichMessage } = useI18n();
  const [connections, setConnections] = useState<RemoteDesktopConnection[]>([]);
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const api = desktop()?.connections;
  useEffect(() => {
    if (!api || host) return;
    let active = true;
    let changed = false;
    const unsubscribe = api.onChanged?.(items => {
      changed = true;
      if (active) setConnections(items);
    });
    void api.list().then(items => {
      if (active && !changed) setConnections(items);
    }).catch(() => {});
    return () => { active = false; unsubscribe?.(); };
  }, [api, host]);

  const device = (children: React.ReactNode[]) => <span className="mc-project-device-name">{children}</span>;
  const prompt = host
    ? formatRichMessage({ id: "projectSetup.device.remotePrompt" }, { deviceName: host.displayName, device })
    : formatRichMessage({ id: "projectSetup.device.localPrompt" }, { device });
  if (host || !api) return <span className="mc-project-device">{prompt}</span>;

  const items: ContextMenuItem[] = [
    { label: formatMessage({ id: "projectSetup.device.thisComputer" }), icon: <LaptopArtwork />, checkType: "radio", checked: true, onClick: () => setAnchor(null) },
    { label: formatMessage({ id: "projectSetup.device.remoteDevices" }), sectionHeader: true },
    ...connections.map((connection): ContextMenuItem => ({
      id: connection.id, label: connection.displayName, icon: <Server size={16} />, checked: false, checkType: "radio",
      disabled: connection.status === "connecting",
      onClick: () => onOpenRemote(connection),
    })),
  ];
  if (!connections.length) items.push({
    label: formatMessage({ id: "workspaceRootDialog.remoteEmpty", defaultMessage: locale === "zh-CN" ? "未连接任何远程主机" : "No connected remotes" }),
    disabled: true,
  });
  items.push({
    label: formatMessage({ id: "projectSetupDialog.addRemoteConnection", defaultMessage: locale === "zh-CN" ? "添加远程主机" : "Add remote" }),
    icon: <Plus size={16} />, onClick: onAddRemote,
  });
  const bounds = anchor?.getBoundingClientRect();
  return <>
    <button type="button" className="mc-project-device" disabled={disabled} aria-haspopup="menu" aria-expanded={Boolean(anchor)}
      onClick={event => setAnchor(anchor ? null : event.currentTarget)}>
      <span>{prompt}</span><AppearanceDisclosureDown size={16} aria-hidden="true" />
    </button>
    {anchor && bounds && <ContextMenu
      items={items} position={{ x: bounds.left + bounds.width / 2 - 110, y: bounds.bottom + 4 }}
      ariaLabel={formatMessage({ id: "projectSetup.device.choose" })}
      returnFocusTo={anchor} onClose={() => setAnchor(null)}
    />}
  </>;
}

// 49173 • 509236 H6pI.f, M. Keep the complete root in the tooltip, and
// change order only in the dialog draft until the user confirms.
function SourceFolderRow({ path, index, count, onRemove, onMakePrimary }: {
  path: string;
  index: number;
  count: number;
  onRemove: () => void;
  onMakePrimary: () => void;
}) {
  const { formatMessage } = useI18n();
  const name = basename(path);
  return <div className="mc-project-source-folder">
    <Tip content={path}>
      <div className="mc-project-source-title"><SettingsSourceIcon icon="storage" size={20} /><span>{name}</span></div>
    </Tip>
    {index === 0 && count > 1 && <Tip content={formatMessage({ id: "projectSetup.createLocalProject.primarySourceCodexTooltip" })}>
      <span className="mc-project-source-primary">{formatMessage({ id: "projectSetup.createLocalProject.primarySource" })}</span>
    </Tip>}
    {index > 0 && <button type="button" className="mc-project-source-make-primary"
      aria-label={formatMessage({ id: "projectSetup.createLocalProject.makeSourcePrimaryLabel" }, { name })} onClick={onMakePrimary}>
      {formatMessage({ id: "projectSetup.createLocalProject.makeSourcePrimary" })}
    </button>}
    <button type="button" className="mc-project-source-remove" aria-label={formatMessage({ id: "projectSetup.createLocalProject.removeSource" }, { name })}
      onClick={onRemove}><X size={16} aria-hidden="true" /></button>
  </div>;
}

// 49173 • 221322 bac0 / WzdE for creation, 509236 EyQg and 946952 NjO6 for editing.
export function ProjectDialog({ project, onClose, onSaved }: ProjectDialogProps) {
  const { t, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const host = runtime()?.remoteHost ?? null;
  const remoteEdit = Boolean(host && project);
  const [originalFolders] = useState(() => project ? projectSourceFolders(project) : []);
  const [folders, setFolders] = useState(originalFolders);
  const [name, setName] = useState(project?.name || "");
  const [appearance, setAppearance] = useState<ProjectAppearance | null>(project?.appearance || null);
  const [dragOver, setDragOver] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [addingRemote, setAddingRemote] = useState(false);
  const settingsOpen = useAppStore(state => state.settingsOpen);
  const hidden = addingRemote && settingsOpen;
  const dialog = useFocusTrap(!hidden);
  const submit = useRef<HTMLButtonElement>(null);
  const locked = useRef(false);
  const nameId = useId();
  const confirmRemove = useConfirmRemoveProject();
  useWorkbenchFocusGuard(!hidden);

  useEffect(() => {
    if (!host && isDesktop()) return () => clearProjectSourceFolders();
  }, [host?.id]);
  useEffect(() => {
    if (addingRemote && !settingsOpen) setAddingRemote(false);
  }, [addingRemote, settingsOpen]);

  const title = project
    ? formatMessage({ id: remoteEdit ? "projectSetup.editRemoteProject.title" : "projectSetup.editLocalProject.title" })
    : formatMessage({ id: "chatgptConversations.sidebar.project.createTitle", defaultMessage: t("创建项目") });
  const trimmedName = name.trim();
  const nameTooLong = !!project && trimmedName.length > PROJECT_NAME_MAX_LENGTH;
  const canSave = !nameTooLong && !(host && !project && !folders.length);
  const reportError = (reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason));
  const appendSources = (selected: string[]) => {
    if (selected.length === 0 || locked.current) return;
    setFolders(current => [...new Set([...current, ...selected])]);
    setError("");
  };

  const addFolder = async () => {
    if (locked.current) return;
    if (host) {
      const path = await pickDirectory();
      if (path) setFolders([path]);
    } else if (isDesktop()) {
      appendSources(await pickProjectSourceFolders());
    } else {
      const selected = await showPrompt({ title: t("选择来源文件夹"), message: t("输入已在桌面端授权的本机文件夹路径。"), confirmLabel: t("添加") });
      if (selected) appendSources([selected]);
    }
  };

  const handleSourceDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragOver(false);
    if (host || locked.current || !isDesktop()) return;
    const items = Array.from(event.dataTransfer.items ?? []);
    const files = Array.from(event.dataTransfer.files ?? []).filter((_, index) => {
      const entry = items[index]?.webkitGetAsEntry?.();
      return !entry || entry.isDirectory;
    });
    if (files.length) void droppedProjectSourceFolders(files).then(appendSources).catch(reportError);
  };

  const run = async (action: () => Promise<void>) => {
    if (locked.current) return;
    locked.current = true;
    setSaving(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      reportError(reason);
    } finally {
      locked.current = false;
      setSaving(false);
    }
  };

  const save = async () => {
    if (!canSave) return;
    let sources = folders;
    if (host && !project) {
      const path = folders[0];
      const decision = await showFolderTrustDialog({ folderPath: path, hostName: host.displayName });
      if (decision !== "trust") return;
      const approved = await trustWorkspace(path, { consent: true });
      if (!approved) throw new Error(isEn ? "Unable to trust folder" : "无法信任文件夹");
      sources = [approved];
    } else if (!host && isDesktop()) {
      const added = folders.filter(folder => !originalFolders.includes(folder));
      if (added.length && !await confirmProjectSourceFolders(added)) {
        requestAnimationFrame(() => submit.current?.focus());
        return;
      }
    }
    const owner = useAppStore.getState();
    let saved: RecentWorkspaceProjection;
    try {
      saved = await saveProject({
        ...(project ? { path: project.path } : {}),
        ...(!project || trimmedName ? { name: trimmedName } : {}),
        ...(!remoteEdit ? { source_folders: sources } : {}),
        appearance,
      });
    } catch (reason) {
      const id = !project ? "projectSetup.createLocalProject.saveError"
        : remoteEdit ? "projectSetup.editRemoteProject.saveError" : "projectSetup.editLocalProject.saveError";
      pushToast(formatMessage({ id }), "error");
      throw reason;
    }
    // 49173 bac0 → wEbs.T selects the created project without starting a chat.
    // Only the idle work home can change roots. The store snapshots the old
    // editor and composer, and restores a matching local draft if one exists.
    const current = useAppStore.getState();
    if (!project && owner.appMode === "cowork" && current.appMode === "cowork"
      && !owner.conversationId && !current.conversationId && !current.isStreaming
      && !current.pendingConversationSwitchId && !current.pendingConversationCreateId
      && !owner.settingsOpen && !current.settingsOpen && !current.modelsOpen && !current.skillsMarketplaceOpen
      && owner.activeConversationDraftId === current.activeConversationDraftId
      && owner.workingDirectory === current.workingDirectory
      && owner.projectEditTarget === current.projectEditTarget && owner.projectsOpen === current.projectsOpen) {
      const root = projectExecutionRoot(saved);
      if (root && root !== current.workingDirectory) current.setWorkingDirectory(root);
    }
    onSaved();
  };

  const openRemote = (connection: RemoteDesktopConnection) => {
    const api = desktop()?.connections;
    if (!api) return;
    void run(async () => {
      if (connection.status !== "connected") await api.connect(connection.id);
      await api.open(connection.id);
      onClose();
    });
  };

  const addRemote = () => {
    setAddingRemote(true);
    useAppStore.getState().setSettingsTab("connections");
    useAppStore.setState({ settingsOpen: true });
    publishSettingsDeepLink({ section: "connections", subpath: "ssh/add" });
  };

  const close = () => { if (!locked.current) onClose(); };
  const nameLabel = formatMessage({ id: "projectSetup.projectNameInput.nameAriaLabel" });
  const add = formatMessage({ id: "projectSetup.sources.add" });
  const cancel = formatMessage({ id: "projectSetup.createLocalProject.cancel" });
  const device = host?.displayName ?? formatMessage({ id: "projectSetup.device.thisComputer" });
  const closeLabel = formatMessage({ id: "codex.dialog.closeButton", defaultMessage: "Close dialog" });

  if (hidden) return null;
  return createPortal(
    <div ref={dialog} className="mc-project-dialog-backdrop mc-project-setup-backdrop" onClick={event => {
      if (event.currentTarget === event.target) close();
    }}>
      <form className="mc-project-dialog mc-project-setup" data-creating={!project || undefined}
        role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.defaultPrevented) return;
          event.stopPropagation();
          if (isImeComposingEvent(event)) return;
          event.preventDefault();
          close();
        }}
        onSubmit={event => { event.preventDefault(); void run(save); }}>
        <div className="mc-project-setup-content">
          <header className="mc-project-heading-row">
            <h2>{title}</h2>
            {(!saving || project) && <button type="button" className="mc-project-close" aria-label={closeLabel}
              disabled={saving} onClick={close}><SettingsHotkeySourceIcon icon="close" /></button>}
          </header>
          <fieldset className="mc-project-fieldset" disabled={saving}>
            {!project && <label htmlFor={nameId}>{nameLabel}</label>}
            <div className="mc-project-name-input">
              <ProjectMarker fallbackIcon={<SourceFolderIcon />} name={name || project?.name || t("新项目")} appearance={appearance} onChange={setAppearance} />
              <input id={nameId} name="project-name" type="text" autoComplete="off"
                aria-label={nameLabel} aria-invalid={nameTooLong || undefined} autoFocus
                placeholder={project ? formatMessage({ id: "projectSetup.projectNameInput.namePlaceholder" })
                  : formatMessage({ id: "chatgptConversations.sidebar.project.createNamePlaceholder", defaultMessage: isEn ? "Copenhagen Trip" : "哥本哈根之旅" })}
                value={name} onChange={event => setName(event.target.value)} />
            </div>
            {nameTooLong && <p role="alert" data-testid="project-name-too-long">
              {formatMessage({
                id: "chatgptConversations.sidebar.projectSettings.projectNameTooLong",
                defaultMessage: isEn ? "Project name cannot be longer than {length} characters" : "项目名称不能超过 {length} 个字符",
              }, { length: PROJECT_NAME_MAX_LENGTH })}
            </p>}
            {remoteEdit && host ? <>
              <div className="mc-project-remote-field">
                <span>{formatMessage({ id: "workspaceRootDialog.remoteLabel", defaultMessage: isEn ? "Remote host" : "远程主机" })}</span>
                <Tip content={formatMessage({ id: "projectSetup.editRemoteProject.remoteHostDisabledTooltip" })}>
                  <button type="button" aria-disabled="true"><Server size={16} /><span>{host.displayName}</span></button>
                </Tip>
              </div>
              <div className="mc-project-remote-field">
                <span>{formatMessage({ id: "projectSetupDialog.remoteSourceFolder", defaultMessage: isEn ? "Source folder" : "源文件夹" })}</span>
                <Tip content={formatMessage({ id: "projectSetup.editRemoteProject.sourceFolderDisabledTooltip" })}>
                  <button type="button" aria-disabled="true"><span>{folders[0] || project?.path}</span></button>
                </Tip>
              </div>
            </> : <section className="mc-project-source-folders">
              <div className="mc-project-source-heading">
                <span>{formatMessage({ id: "projectSetup.createLocalProject.sourceFoldersLabel" })}</span>
                {!project && folders.length > 0 && <span className="mc-project-device">
                  {host ? <Server size={16} /> : <LaptopArtwork />}{device}
                </span>}
              </div>
              <div className="mc-project-source-list" data-drag-over={dragOver || undefined}
                onDragEnter={event => { event.preventDefault(); if (!host && !saving) setDragOver(true); }}
                onDragOver={event => {
                  event.preventDefault();
                  if (!host && !saving) { event.dataTransfer.dropEffect = "copy"; setDragOver(true); }
                }}
                onDragLeave={event => {
                  if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragOver(false);
                }}
                onDrop={handleSourceDrop}>
                {folders.map((folder, index) =>
                  <SourceFolderRow key={folder} path={folder} index={index} count={folders.length}
                    onRemove={() => setFolders(current => current.filter(path => path !== folder))}
                    onMakePrimary={() => setFolders(current => promotePrimarySourceFolder(current, folder))} />)}
                {!project && folders.length === 0
                  ? <div className="mc-project-source-empty">
                    <ProjectDevice host={host} disabled={saving} onOpenRemote={openRemote} onAddRemote={addRemote} />
                    <button type="button" className="mc-project-add" onClick={() => { void addFolder().catch(reportError); }}>
                      <AddProjectFolderIcon />{add}
                    </button>
                  </div>
                  : !host && <button type="button" className="mc-project-source-add-btn" data-empty={!folders.length || undefined}
                    aria-label={folders.length ? undefined : formatMessage({ id: "projectSetup.createLocalProject.sourcesAriaLabel" })}
                    onClick={() => { void addFolder().catch(reportError); }}>
                    <SourceFolderPlusIcon size={18} />
                    {formatMessage({ id: folders.length ? "projectSetup.createLocalProject.addSource" : "projectSetup.createLocalProject.sourcesEmptyCodex" })}
                  </button>}
              </div>
            </section>}
            {error && <p role="alert">{error}</p>}
          </fieldset>

          <footer className="mc-project-dialog-footer">
            {project && !host && <button type="button" className="mc-project-remove-btn" data-testid="project-dialog-remove-btn"
              disabled={saving} onClick={() => { void run(async () => { if (await confirmRemove(project)) onClose(); }); }}>
              {formatMessage({ id: "projectSetup.editLocalProject.remove.button.label" })}
            </button>}
            {project && <button type="button" className="mc-project-cancel" disabled={saving} onClick={close}>{cancel}</button>}
            <button ref={submit} type="submit" data-primary="true" disabled={saving || !canSave} aria-busy={saving}>
              {project ? formatMessage({ id: remoteEdit ? "projectSetup.editRemoteProject.submit" : "projectSetup.editLocalProject.submit" })
                : formatMessage({ id: "chatgptConversations.sidebar.project.createConfirm", defaultMessage: t("创建项目") })}
            </button>
          </footer>
        </div>
      </form>
    </div>, document.body,
  );
}
