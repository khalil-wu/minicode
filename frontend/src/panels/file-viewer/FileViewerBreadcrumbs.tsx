import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, LoaderCircle } from "../../lib/icons";
import { ContextMenu } from "../../components/ContextMenu";
import { useI18n } from "../../i18n";
import { normalizeWorkspacePath } from "../../lib/workspace-path";
import { workspaceFileAbsolutePath } from "../../protocol/file-workspace";
import { workspaceRequestPath } from "../../protocol/workspace-request-path";
import { useAppStore } from "../../stores";
import type { WorkspaceFileOwner } from "../../stores/types";
import { usePanelVisible } from "../../shell/panel-visibility";
import { ConversationFilesTreeBody, useConversationFilesTree } from "../../shell/tabs/ConversationFilesTreeBody";

export function FileViewerBreadcrumbs({ owner, path, connected, version }: {
  owner: WorkspaceFileOwner; path: string; connected: boolean; version: number;
}) {
  const { t } = useI18n();
  const visible = usePanelVisible();
  const nav = useRef<HTMLElement>(null);
  const segments = useMemo(() => {
    // WIJX.m uses native path segments. Keep the captured root URI for directory requests.
    const root = normalizeWorkspacePath(owner.browserRoot);
    const rootLabel = root.split("/").filter(Boolean).at(-1) || "/";
    const relative = path.startsWith("file:") ? workspaceRequestPath(normalizeWorkspacePath(path), root) : path;
    return [rootLabel, ...relative.split(/[\\/]/).filter(Boolean)];
  }, [owner.browserRoot, path]);
  const [picker, setPicker] = useState<{ index: number; trigger: HTMLButtonElement } | null>(null);
  const fileKey = JSON.stringify([owner.scopeId, owner.conversationId, owner.executionCwd, owner.browserRoot, owner.environmentId, path]);
  useEffect(() => { setPicker(null); }, [fileKey]);
  useEffect(() => { if (!visible || !connected) setPicker(null); }, [visible, connected]);

  useLayoutEffect(() => {
    const element = nav.current!;
    const list = element.querySelector<HTMLOListElement>("ol")!;
    const filename = list.lastElementChild as HTMLElement;
    const ancestors = Array.from(list.querySelectorAll<HTMLElement>("[data-file-ancestor]"));
    const restore = () => {
      for (const ancestor of ancestors) { ancestor.style.display = ""; ancestor.removeAttribute("data-viewer-header-collapsed"); }
    };
    const measure = () => {
      restore();
      if (element.clientWidth === 0) return;
      list.style.flex = "0 0 auto";
      filename.style.flex = "0 0 auto";
      for (const ancestor of ancestors) {
        if (list.offsetWidth <= element.clientWidth) break;
        ancestor.style.display = "none";
        ancestor.setAttribute("data-viewer-header-collapsed", "");
      }
      list.style.flex = "";
      filename.style.flex = "";
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element); observer.observe(list);
    element.ownerDocument.fonts?.addEventListener("loadingdone", measure);
    return () => { observer.disconnect(); element.ownerDocument.fonts?.removeEventListener("loadingdone", measure); restore(); };
  }, [segments]);

  const parts = segments.slice(1);
  const pickerRoot = picker && picker.index > 1 ? workspaceFileAbsolutePath(owner, parts.slice(0, picker.index - 1).join("/")) : owner.browserRoot;
  const pickerActivePath = picker && picker.index > 0 ? workspaceFileAbsolutePath(owner, parts.slice(0, picker.index).join("/")) : undefined;
  const closePicker = () => setPicker(null);

  return <>
    <nav ref={nav} className="mc-file-viewer-path" title={normalizeWorkspacePath(workspaceFileAbsolutePath(owner, path))} aria-label={t("文件路径")}>
      <ol>{segments.map((segment, index) => {
        const filename = index === segments.length - 1;
        return <li key={`${index}:${segment}`} className="mc-file-viewer-path-segment" data-file-ancestor={filename ? undefined : index}>
          <button type="button" disabled={!connected} aria-haspopup="menu" aria-expanded={picker?.index === index} onClick={event => {
            const trigger = event.currentTarget;
            setPicker(value => value?.index === index ? null : { index, trigger });
          }}>{segment}</button>{!filename && <ChevronRight size={12} aria-hidden="true" />}
        </li>;
      })}</ol>
    </nav>
    {picker && <ContextMenu key={`${fileKey}:${picker.index}`} position={{ x: 0, y: 0 }} anchor={picker.trigger} align="start" returnFocusTo={picker.trigger}
      className="mc-file-viewer-directory-menu" ariaLabel={t("文件")} onClose={closePicker} items={[{ label: t("文件"), content: <FileBreadcrumbDirectory
        owner={owner} browserRoot={pickerRoot} activeFilePath={pickerActivePath} expandSelectedDirectory={picker.index < segments.length - 1}
        connected={connected && visible} version={version} onSelectFile={entry => {
          closePicker();
          picker.trigger.focus({ preventScroll: true });
          useAppStore.getState().openWorkspaceFileTab(owner, entry.path, entry.name, undefined, { isPreview: true });
        }} /> }]} />}
  </>;
}

function FileBreadcrumbDirectory({ owner, browserRoot, activeFilePath, expandSelectedDirectory, connected, version, onSelectFile }: {
  owner: WorkspaceFileOwner; browserRoot: string; activeFilePath?: string; expandSelectedDirectory: boolean; connected: boolean; version: number;
  onSelectFile: Parameters<typeof ConversationFilesTreeBody>[0]["onSelectFile"];
}) {
  const { t } = useI18n();
  const tree = useConversationFilesTree({ owner, browserRoot, activeFilePath, expandSelectedDirectory, connected, version });
  const page = tree.directories[tree.basePath];
  return <div className="mc-file-viewer-directory-tree">
    {tree.error ? <div className="mc-file-viewer-message" role="alert">{tree.error.message}</div>
      : !page ? <div className="mc-file-viewer-message" role="status"><LoaderCircle size={16} className="animate-spin" aria-label={t("正在加载文件…")} /></div>
        : page.entries.length === 0 ? <div className="mc-file-viewer-message">{t("未找到文件。")}</div>
          : <ConversationFilesTreeBody owner={owner} connected={connected} tree={tree} onSelectFile={onSelectFile}
            revealBlock="center" consumeNavigation autoFocus preserveFolderSelection={false} />}
  </div>;
}
