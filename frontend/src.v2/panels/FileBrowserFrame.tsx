import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { animate, motion, useMotionValue, useTransform } from "motion/react";
import { MoreHorizontal, Search } from "../lib/icons";
import { Tip } from "../components/Tooltip";
import { ContextMenu } from "../components/ContextMenu";
import { useAppStore } from "../stores";
import { useI18n } from "../i18n";
import { FileTreeIcon, OpenFileEmptyIcon } from "./file-browser-icons";
import { useFileBrowserShell } from "./file-browser-state";
import "./FileBrowserFrame.css";

const MIN_TREE_WIDTH = 200;
const FILE_TREE_TRANSITION = { type: "spring", duration: 0.5, bounce: 0.1 } as const;
const elementCssZoom = (element: HTMLElement | null) =>
  ((element as (HTMLElement & { currentCSSZoom?: number }) | null)?.currentCSSZoom || 1);

export function FileBrowserFrame({ navigation, controls, actions, beforeContent, tree, treeAvailable = true, density, children }: {
  navigation: ReactNode; controls?: ReactNode; actions?: ReactNode; beforeContent?: ReactNode;
  tree: ReactNode; treeAvailable?: boolean; density?: "compact"; children: ReactNode;
}) {
  const { t } = useI18n();
  const { treeVisible, treeWidth, animateTree, setTreeVisible, setTreeWidth } = useFileBrowserShell();
  const reducedMotion = useAppStore(state => state.reducedMotion);
  const body = useRef<HTMLDivElement>(null);
  const treeElement = useRef<HTMLElement>(null);
  const [bodyWidth, setBodyWidth] = useState<number | null>(null);
  const resizing = useRef<{ id: number; x: number; width: number } | null>(null);
  const open = treeVisible && treeAvailable;
  useLayoutEffect(() => { treeElement.current!.inert = !open; }, [open]);
  const progress = useMotionValue(Number(open));
  const maxWidth = bodyWidth === null ? treeWidth : Math.max(MIN_TREE_WIDTH, bodyWidth * 0.6);
  const width = Math.min(Math.max(treeWidth, MIN_TREE_WIDTH), maxWidth);
  const animatedWidth = useTransform(progress, value => Math.max(0, Math.min(1, value)) * width);
  const opacity = useTransform(progress, [0, 1], [0, 1]);
  useLayoutEffect(() => {
    setBodyWidth(body.current!.getBoundingClientRect().width / elementCssZoom(body.current));
    const observer = new ResizeObserver(([entry]) => setBodyWidth(entry.contentRect.width));
    observer.observe(body.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const animation = animate(progress, Number(open), !animateTree || reducedMotion ? { duration: 0 } : FILE_TREE_TRANSITION);
    return () => animation.stop();
  }, [open, animateTree, reducedMotion, progress]);
  const resize = (next: number) => {
    // Native I7bK.B7 closes below half of the minimum width.
    if (next < MIN_TREE_WIDTH / 2) { setTreeVisible(false); return; }
    setTreeWidth(Math.min(Math.max(next, MIN_TREE_WIDTH), maxWidth));
  };
  const label = t(treeVisible ? "隐藏文件" : "显示文件");

  return <div className="mc-file-browser-frame">
    <header className="mc-file-browser-header" data-viewer-density={density}>
      <div className="mc-file-browser-navigation">{navigation}</div>
      <div className="mc-file-browser-toolbar">{controls}{actions}
        <Tip content={label}><button type="button" className="mc-file-browser-toggle" aria-label={label} aria-pressed={treeVisible}
          onClick={() => setTreeVisible(!treeVisible)}><FileTreeIcon size={16} /></button></Tip>
      </div>
    </header>
    {beforeContent}
    <div ref={body} className="mc-file-browser-body">
      <div className="mc-file-browser-main">{children}</div>
      <motion.aside ref={treeElement} className="mc-file-browser-tree" data-open={open || undefined} aria-label={t("文件树")} aria-hidden={!open}
        style={{ maxWidth: "60%", width: animatedWidth, opacity }}>
        <div className="mc-file-browser-tree-inner" style={{ width }}>{tree}</div>
        <div className="mc-file-browser-tree-resize" role="separator" aria-label={t("调整文件树宽度")} aria-orientation="vertical"
          aria-valuemin={MIN_TREE_WIDTH} aria-valuemax={Math.round(maxWidth)} aria-valuenow={Math.round(width)} tabIndex={open ? 0 : -1}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.preventDefault(); event.stopPropagation();
            resizing.current = { id: event.pointerId, x: event.clientX, width };
            event.currentTarget.setPointerCapture(event.pointerId);
          }} onPointerMove={event => {
            if (resizing.current?.id === event.pointerId) {
              resize(resizing.current.width + (resizing.current.x - event.clientX) / elementCssZoom(body.current));
            }
          }} onPointerUp={event => {
            if (resizing.current?.id !== event.pointerId) return;
            resizing.current = null; event.currentTarget.releasePointerCapture(event.pointerId);
          }} onLostPointerCapture={() => { resizing.current = null; }}
          onKeyDown={event => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault(); resize(width + (event.key === "ArrowLeft" ? 16 : -16));
          }} />
      </motion.aside>
    </div>
  </div>;
}

export function OpenFileEmptyState() {
  const { t } = useI18n();
  return <div className="mc-file-browser-empty"><div className="mc-file-browser-empty-content">
    <OpenFileEmptyIcon size={32} aria-hidden="true" />
    <div className="mc-file-browser-empty-copy"><h2>{t("打开文件")}</h2><p>{t("从工作区目录树中选择文件")}</p></div>
  </div></div>;
}

export function FileBrowserControls({ onSearch }: { onSearch: () => void }) {
  const { formatMessage } = useI18n();
  const [menuAnchor, setMenuAnchor] = useState<HTMLButtonElement | null>(null);
  const inlineSearch = useRef<HTMLButtonElement>(null);
  const searchLabel = formatMessage({ id: "files.search.allFiles" });
  const moreControlsLabel = formatMessage({ id: "viewerHeader.moreControls" });

  useLayoutEffect(() => {
    if (!menuAnchor) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) return;
      setMenuAnchor(null);
      const searchButton = inlineSearch.current;
      if (searchButton?.getClientRects().length) searchButton.focus({ preventScroll: true });
    });
    observer.observe(menuAnchor);
    return () => observer.disconnect();
  }, [menuAnchor]);

  return <>
    <Tip content={searchLabel}><button ref={inlineSearch} type="button" className="mc-file-browser-control-inline" aria-label={searchLabel} onMouseDown={event => event.preventDefault()} onClick={onSearch}><Search size={16} /></button></Tip>
    <Tip content={moreControlsLabel}><button type="button" className="mc-file-browser-control-overflow" aria-label={moreControlsLabel} aria-haspopup="menu" aria-expanded={Boolean(menuAnchor)} onMouseDown={event => event.preventDefault()} onClick={event => {
      if (menuAnchor) event.currentTarget.focus({ preventScroll: true });
      setMenuAnchor(menuAnchor ? null : event.currentTarget);
    }}><MoreHorizontal size={16} /></button></Tip>
    {menuAnchor && <ContextMenu position={{ x: 0, y: 0 }} anchor={menuAnchor} returnFocusTo={menuAnchor} ariaLabel={moreControlsLabel} onClose={() => setMenuAnchor(null)} items={[
      { label: searchLabel, icon: <Search size={16} />, onClick: onSearch },
    ]} />}
  </>;
}
