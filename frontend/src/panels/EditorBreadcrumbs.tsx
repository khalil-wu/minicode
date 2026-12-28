import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Box, Braces, ChevronRight, Code2, FolderTree, FunctionSquare, Layers, LoaderCircle, Pin } from "../lib/icons";
import { fileGlyphColor, fileIcon, folderIcon } from "../lib/file-icons";
import { normalizeWorkspacePath, workspaceFilePathsEqual, workspacePathWithin, workspaceRootsEqual } from "../lib/workspace-path";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { fsListTree, isDesktop, registeredSettingsEditorOwner } from "../desktop/runtime";
import { listWorkspaceTree, type WorkspaceTreeNode } from "../protocol/workspace";
import { workspaceHasConversation, workspaceRequestOwner, type WorkspaceRequestOwner } from "../protocol/workspace-owner";
import { joinWorkspacePath, nodesFromEntries, sortNodes } from "../shell/file-tree-helpers";
import { usePanelVisible } from "../shell/panel-visibility";
import { isImeComposingEvent } from "../hooks/useFocusTrap";

export type BreadcrumbSymbol = { name: string; line: number; column: number; kind?: number; depth?: number };

export type SymbolKindGroup = "function" | "type" | "interface" | "variable" | "constant" | "module" | "other";

export function symbolKindGroup(kind?: number): SymbolKindGroup {
  switch (kind) {
    case 5: // Method
    case 8: // Constructor
    case 11: // Function
      return "function";
    case 4: // Class
    case 9: // Enum
    case 22: // Struct
      return "type";
    case 10: // Interface
    case 25: // TypeParameter
      return "interface";
    case 6: // Property
    case 7: // Field
    case 12: // Variable
    case 21: // EnumMember
      return "variable";
    case 13: // Constant
      return "constant";
    case 0: // File
    case 1: // Module
    case 2: // Namespace
    case 3: // Package
      return "module";
    default:
      return "other";
  }
}

export function SymbolKindIcon({ kind, size = 14 }: { kind?: number; size?: number }) {
  const group = symbolKindGroup(kind);
  const icon = group === "function" ? <FunctionSquare size={size} />
    : group === "type" ? <Box size={size} />
    : group === "interface" ? <Layers size={size} />
    : group === "variable" ? <Code2 size={size} />
    : group === "constant" ? <Pin size={size} />
    : group === "module" ? <FolderTree size={size} />
    : <Braces size={size} />;
  return (
    <span className="mc-symbol-kind-icon" data-kind-group={group} aria-hidden="true">
      {icon}
    </span>
  );
}
type Breadcrumb = { name: string; path: string };
type Picker = { anchor: HTMLButtonElement; path: string; identity: object; returnFocus: HTMLElement | null };
type SymbolPickerState = { anchor: HTMLButtonElement; symbol: BreadcrumbSymbol; identity: object; returnFocus: HTMLElement | null };
type TreeRow = { node: WorkspaceTreeNode; depth: number; parent?: string };
const ownerKey = (owner?: WorkspaceRequestOwner) => [owner?.session_id, owner?.conversation_id, owner?.environment_id].join("\0");
const parentPath = (path: string) => {
  const normalized = normalizeWorkspacePath(path);
  return normalized.includes("/") ? normalizeWorkspacePath(joinWorkspacePath(normalized, "..")) : ".";
};

/** A file breadcrumb picker uses the current workspace's existing filesystem
 * and editor-open chains; it never changes the Explorer's global root. */
export function EditorBreadcrumbs({ path, displayPath, workspaceRoot, owner, interactive = false, symbols, allSymbols, onSelectSymbol }: {
  path: string;
  displayPath: string;
  workspaceRoot: string;
  owner?: WorkspaceRequestOwner;
  interactive?: boolean;
  symbols?: readonly BreadcrumbSymbol[];
  allSymbols?: readonly BreadcrumbSymbol[];
  onSelectSymbol?: (symbol: BreadcrumbSymbol) => void;
}) {
  const { t: tr, locale } = useI18n();
  const isCode = useAppStore(state => state.appMode === "code");
  const visible = usePanelVisible();
  const conversationId = useAppStore((state) => state.conversationId);
  const sessionId = useAppStore((state) => state.runtimeSession?.session_id);
  const pendingSwitch = useAppStore((state) => state.pendingConversationSwitchId || state.pendingConversationCreateId);
  const navRef = useRef<HTMLElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const symbolPopupRef = useRef<HTMLDivElement>(null);
  const symbolListRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const generation = useRef(0);
  const popupId = useId();
  const symbolPopupId = useId();
  const root = normalizeWorkspacePath(workspaceRoot);
  const absolutePath = normalizeWorkspacePath(joinWorkspacePath(root, path));
  const relativePath = workspacePathWithin(absolutePath, root)
    ? absolutePath.slice(root.length).replace(/^\/+/, "") : "";
  const canNavigate = Boolean(interactive && visible && !pendingSwitch && root && relativePath
    && !registeredSettingsEditorOwner(path, workspaceRoot));
  const breadcrumbs: Breadcrumb[] = canNavigate
    ? relativePath.split("/").map((name, index, parts) => ({ name, path: parts.slice(0, index + 1).join("/") }))
    : displayPath.split("/").map((name) => ({ name, path: "" }));
  const identity = useMemo(() => ({}), [path, workspaceRoot, conversationId, sessionId, pendingSwitch, ownerKey(owner), canNavigate]);
  const identityRef = useRef(identity);
  identityRef.current = identity;
  const [picker, setPicker] = useState<Picker | null>(null);
  const [symbolPicker, setSymbolPicker] = useState<SymbolPickerState | null>(null);
  const [focusedSymbolIndex, setFocusedSymbolIndex] = useState(0);
  const [symbolPlacement, setSymbolPlacement] = useState({ left: 0, top: 0, width: 260, maxHeight: 300, arrow: 8 });
  const [children, setChildren] = useState(new Map<string, WorkspaceTreeNode[]>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const [loading, setLoading] = useState(new Set<string>());
  const [error, setError] = useState("");
  const [focusedPath, setFocusedPath] = useState("");
  const [placement, setPlacement] = useState({ left: 0, top: 0, width: 240, maxHeight: 300, arrow: 8 });
  const currentPicker = picker?.identity === identity && canNavigate ? picker : null;
  const currentSymbolPicker = symbolPicker?.identity === identity && interactive && allSymbols && allSymbols.length > 0 ? symbolPicker : null;

  const close = (restoreFocus = false) => {
    generation.current += 1;
    setPicker(null);
    if (restoreFocus && currentPicker) {
      const previous = currentPicker.returnFocus;
      const target = previous?.isConnected && !popupRef.current?.contains(previous) ? previous : currentPicker.anchor;
      if (target.isConnected) target.focus({ preventScroll: true });
    }
  };
  const closeSymbolPicker = (restoreFocus = false) => {
    setSymbolPicker(null);
    if (restoreFocus && currentSymbolPicker) {
      const previous = currentSymbolPicker.returnFocus;
      const target = previous?.isConnected && !symbolPopupRef.current?.contains(previous) ? previous : currentSymbolPicker.anchor;
      if (target.isConnected) target.focus({ preventScroll: true });
    }
  };
  useEffect(() => {
    generation.current += 1;
    setPicker(null);
    setSymbolPicker(null);
  }, [identity]);
  useEffect(() => () => { generation.current += 1; }, []);

  const load = async (directory: string, requestGeneration: number, requestIdentity: object) => {
    const runtimeOwner = ownerKey(workspaceRequestOwner());
    const isCurrent = () => requestGeneration === generation.current && requestIdentity === identityRef.current
      && workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory)
      && runtimeOwner === ownerKey(workspaceRequestOwner());
    if (!isCurrent()) return;
    setLoading((current) => new Set(current).add(directory));
    setError("");
    try {
      // A file path_uri must not override a request for its parent directory.
      const requestOwner = owner ? { session_id: owner.session_id, conversation_id: owner.conversation_id, environment_id: owner.environment_id } : undefined;
      const nodes = isDesktop() && !requestOwner && !workspaceHasConversation()
        ? nodesFromEntries(await fsListTree(joinWorkspacePath(root, directory)))
        : (await listWorkspaceTree(workspaceRoot, directory, requestOwner))?.children ?? [];
      const directoryPath = normalizeWorkspacePath(joinWorkspacePath(root, directory));
      const safeNodes = sortNodes(nodes.flatMap((node) => {
        const nodePath = node.path === node.name && directory !== "." ? `${directory}/${node.path}` : node.path;
        const absolute = normalizeWorkspacePath(joinWorkspacePath(root, nodePath));
        if (!workspacePathWithin(absolute, root) || workspaceFilePathsEqual(absolute, root, root)
          || !workspaceFilePathsEqual(parentPath(absolute), directoryPath, root)) return [];
        return [{ ...node, path: absolute.slice(root.length).replace(/^\/+/, ""), children: undefined }];
      }));
      if (isCurrent()) setChildren((current) => new Map(current).set(directory, safeNodes));
    } catch (reason) {
      if (isCurrent()) setError(reason instanceof Error ? reason.message : tr("无法加载文件列表"));
    } finally {
      if (isCurrent()) setLoading((current) => { const next = new Set(current); next.delete(directory); return next; });
    }
  };

  const open = (item: Breadcrumb, anchor: HTMLButtonElement) => {
    if (!canNavigate) return;
    setSymbolPicker(null);
    if (currentPicker?.anchor === anchor) { close(true); return; }
    const requestGeneration = ++generation.current;
    setChildren(new Map());
    setExpanded(new Set());
    setLoading(new Set());
    setError("");
    setFocusedPath(item.path);
    setPicker({ anchor, path: item.path, identity, returnFocus: returnFocusRef.current ?? anchor });
    void load(parentPath(item.path), requestGeneration, identity);
  };

  const rows: TreeRow[] = [];
  const appendRows = (directory: string, depth: number) => {
    for (const node of children.get(directory) ?? []) {
      rows.push({ node, depth, parent: depth ? directory : undefined });
      if (node.is_dir && expanded.has(node.path)) appendRows(node.path, depth + 1);
    }
  };
  if (currentPicker) appendRows(parentPath(currentPicker.path), 0);
  const focusRow = (path: string) => {
    setFocusedPath(path);
    const row = [...(treeRef.current?.querySelectorAll<HTMLElement>("[data-tree-path]") ?? [])]
      .find((element) => element.dataset.treePath === path);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };
  const toggleDirectory = (path: string) => {
    if (!currentPicker || currentPicker.identity !== identityRef.current) return;
    const wasExpanded = expanded.has(path);
    setExpanded((current) => { const next = new Set(current); if (wasExpanded) next.delete(path); else next.add(path); return next; });
    if (!wasExpanded && !children.has(path) && !loading.has(path)) void load(path, generation.current, identity);
  };
  const pick = (node: WorkspaceTreeNode) => {
    if (!currentPicker || currentPicker.identity !== identityRef.current || pendingSwitch
      || !workspaceRootsEqual(workspaceRoot, useAppStore.getState().workingDirectory)) return;
    if (node.is_dir) { toggleDirectory(node.path); return; }
    close();
    const workspaceOwner = owner ? { session_id: owner.session_id, conversation_id: owner.conversation_id, environment_id: owner.environment_id } : undefined;
    useAppStore.getState().openEditorFile(node.path, node.name, { exact: true, ...(workspaceOwner ? { workspaceOwner } : {}) });
  };

  useLayoutEffect(() => {
    if (!currentPicker) return;
    const place = () => {
      const rect = currentPicker.anchor.getBoundingClientRect();
      // The pinned VS Code breadcrumb picker uses this width/viewport contract.
      const availableWidth = Math.max(0, window.innerWidth - 8);
      const width = Math.min(availableWidth, Math.max(240, availableWidth / 4.17));
      const left = Math.max(4, Math.min(rect.left, availableWidth - width));
      const top = rect.bottom + 8;
      setPlacement({ left, top, width, maxHeight: Math.max(22, Math.min(window.innerHeight * 0.7, 300, window.innerHeight - top - 30)), arrow: Math.max(8, Math.min(width - 16, rect.left + rect.width * 0.3 - left)) });
    };
    place();
    popupRef.current?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    resize.observe(currentPicker.anchor);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => { resize.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", place, true); };
  }, [currentPicker]);
  useLayoutEffect(() => {
    if (!currentPicker || rows.length === 0 || !popupRef.current?.contains(document.activeElement)) return;
    const path = rows.some((row) => row.node.path === focusedPath) ? focusedPath : rows[0].node.path;
    focusRow(path);
  }, [currentPicker, children]);
  useEffect(() => {
    if (!currentPicker) return;
    const isInside = (event: Event) => event.composedPath().includes(popupRef.current!) || event.composedPath().includes(currentPicker.anchor);
    const pointer = (event: PointerEvent) => { if (!isInside(event)) close(); };
    let blurTimer = 0;
    const focus = (event: FocusEvent) => { window.clearTimeout(blurTimer); if (!isInside(event)) close(); };
    const blur = (event: FocusEvent) => {
      if (!isInside(event)) return;
      const requestGeneration = generation.current;
      window.clearTimeout(blurTimer);
      // Like the native picker, wait for focus to settle before dismissing.
      // Tab can leave the document without another focusin event.
      blurTimer = window.setTimeout(() => {
        if (requestGeneration === generation.current && !popupRef.current?.contains(document.activeElement)
          && !currentPicker.anchor.contains(document.activeElement)) close();
      }, 0);
    };
    const observer = typeof MutationObserver === "function"
      ? new MutationObserver(() => {
          if (!currentPicker.anchor.isConnected || currentPicker.anchor.closest("[hidden], [aria-hidden='true']")) close();
        })
      : null;
    if (observer) {
      let ancestor: HTMLElement | null = currentPicker.anchor.parentElement;
      while (ancestor) {
        observer.observe(ancestor, { childList: true, attributes: true, attributeFilter: ["hidden", "aria-hidden"] });
        if (ancestor === document.body) break;
        ancestor = ancestor.parentElement;
      }
    }
    window.addEventListener("pointerdown", pointer, true);
    window.addEventListener("focusin", focus);
    window.addEventListener("focusout", blur);
    return () => { observer?.disconnect(); window.clearTimeout(blurTimer); window.removeEventListener("pointerdown", pointer, true); window.removeEventListener("focusin", focus); window.removeEventListener("focusout", blur); };
  }, [currentPicker]);

  const openSymbolPicker = (sym: BreadcrumbSymbol, anchor: HTMLButtonElement) => {
    if (!interactive || !allSymbols || allSymbols.length === 0) {
      onSelectSymbol?.(sym);
      return;
    }
    setPicker(null);
    if (currentSymbolPicker?.anchor === anchor) {
      closeSymbolPicker(true);
      return;
    }
    const idx = Math.max(0, allSymbols.findIndex((item) => item.name === sym.name && item.line === sym.line));
    setFocusedSymbolIndex(idx);
    setSymbolPicker({ anchor, symbol: sym, identity, returnFocus: returnFocusRef.current ?? anchor });
  };

  useLayoutEffect(() => {
    if (!currentSymbolPicker) return;
    const place = () => {
      const rect = currentSymbolPicker.anchor.getBoundingClientRect();
      const availableWidth = Math.max(0, window.innerWidth - 8);
      const width = Math.min(availableWidth, Math.max(240, availableWidth / 4.17));
      const left = Math.max(4, Math.min(rect.left, availableWidth - width));
      const top = rect.bottom + 8;
      setSymbolPlacement({
        left,
        top,
        width,
        maxHeight: Math.max(22, Math.min(window.innerHeight * 0.7, 300, window.innerHeight - top - 30)),
        arrow: Math.max(8, Math.min(width - 16, rect.left + rect.width * 0.3 - left)),
      });
    };
    place();
    symbolPopupRef.current?.focus({ preventScroll: true });
    symbolListRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    resize?.observe(currentSymbolPicker.anchor);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [currentSymbolPicker]);

  useEffect(() => {
    if (!currentSymbolPicker) return;
    const isInside = (event: Event) => (
      event.composedPath().includes(symbolPopupRef.current!)
      || event.composedPath().includes(currentSymbolPicker.anchor)
    );
    const pointer = (event: PointerEvent) => { if (!isInside(event)) closeSymbolPicker(); };
    let blurTimer = 0;
    const focus = (event: FocusEvent) => {
      window.clearTimeout(blurTimer);
      if (!isInside(event)) closeSymbolPicker();
    };
    const blur = (event: FocusEvent) => {
      if (!isInside(event)) return;
      const related = event.relatedTarget as Node | null;
      if (
        related
        && !symbolPopupRef.current?.contains(related)
        && !currentSymbolPicker.anchor.contains(related)
      ) {
        closeSymbolPicker();
        return;
      }
      const requestGeneration = generation.current;
      window.clearTimeout(blurTimer);
      blurTimer = window.setTimeout(() => {
        if (
          requestGeneration === generation.current
          && !symbolPopupRef.current?.contains(document.activeElement)
          && !currentSymbolPicker.anchor.contains(document.activeElement)
        ) {
          closeSymbolPicker();
        }
      }, 0);
    };
    const observer = typeof MutationObserver === "function"
      ? new MutationObserver(() => {
          if (
            !currentSymbolPicker.anchor.isConnected
            || currentSymbolPicker.anchor.closest("[hidden], [aria-hidden='true']")
          ) {
            closeSymbolPicker();
          }
        })
      : null;
    if (observer) {
      let ancestor: HTMLElement | null = currentSymbolPicker.anchor.parentElement;
      while (ancestor) {
        observer.observe(ancestor, { childList: true, attributes: true, attributeFilter: ["hidden", "aria-hidden"] });
        if (ancestor === document.body) break;
        ancestor = ancestor.parentElement;
      }
    }
    window.addEventListener("pointerdown", pointer, true);
    window.addEventListener("focusin", focus);
    window.addEventListener("focusout", blur);
    return () => {
      observer?.disconnect();
      window.clearTimeout(blurTimer);
      window.removeEventListener("pointerdown", pointer, true);
      window.removeEventListener("focusin", focus);
      window.removeEventListener("focusout", blur);
    };
  }, [currentSymbolPicker]);

  return <nav ref={navRef} aria-label={tr("文件路径")} title={displayPath} className="mc-editor-breadcrumbs">
    <div className="mc-editor-breadcrumb-capsule"><div className="mc-editor-breadcrumb-content">
      <ol className="flex items-center min-w-0">
        {breadcrumbs.map((item, index) => <li key={index} className="inline-flex items-center min-w-0">
          {index > 0 && <span className="mc-editor-breadcrumb-separator shrink-0" aria-hidden="true">{interactive ? <ChevronRight size={14} /> : "/"}</span>}
          {canNavigate ? <button type="button" className="mc-editor-breadcrumb-item" title={item.path}
            aria-haspopup="tree" aria-expanded={currentPicker?.path === item.path} aria-controls={currentPicker?.path === item.path ? popupId : undefined}
            tabIndex={index === breadcrumbs.length - 1 ? 0 : -1}
            onPointerDown={(event) => {
              const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
              returnFocusRef.current = previous && !popupRef.current?.contains(previous) ? previous : event.currentTarget;
            }}
            onClick={(event) => open(item, event.currentTarget)} onKeyDown={(event) => {
              const buttons = [...(navRef.current?.querySelectorAll<HTMLButtonElement>(".mc-editor-breadcrumb-item") ?? [])];
              const next = event.key === "ArrowRight" ? Math.min(index + 1, buttons.length - 1) : event.key === "ArrowLeft" ? Math.max(index - 1, 0) : event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : -1;
              if (next >= 0) { event.preventDefault(); buttons[next]?.focus(); buttons[next]?.scrollIntoView({ inline: "nearest", block: "nearest" }); }
              else if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") { event.preventDefault(); returnFocusRef.current = event.currentTarget; open(item, event.currentTarget); }
              else if (event.key === "Escape" && currentPicker) {
                if (isImeComposingEvent(event)) { event.stopPropagation(); return; }
                if (!event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); close(true); }
              }
            }}>{index === breadcrumbs.length - 1 && <span className="mc-editor-breadcrumb-file-icon" style={{ color: fileGlyphColor(path) }} aria-hidden="true">{fileIcon(path, { size: 16, code: isCode })}</span>}<span>{item.name}</span></button> : <span className="overflow-hidden text-ellipsis whitespace-nowrap">{item.name}</span>}
        </li>)}
        {symbols && symbols.length > 0 && symbols.map((sym, symIndex) => {
          const hasSymbolMenu = Boolean(interactive && allSymbols && allSymbols.length > 0);
          const isOpenSymbol = Boolean(
            currentSymbolPicker
            && currentSymbolPicker.symbol.name === sym.name
            && currentSymbolPicker.symbol.line === sym.line,
          );
          return (
          <li key={`sym:${symIndex}:${sym.name}:${sym.line}`} className="inline-flex items-center min-w-0">
            <span className="mc-editor-breadcrumb-separator shrink-0" aria-hidden="true">
              {interactive ? <ChevronRight size={14} /> : "/"}
            </span>
            <button
              type="button"
              className="mc-editor-breadcrumb-item mc-editor-breadcrumb-symbol"
              title={`${sym.name} (Ln ${sym.line})`}
              aria-haspopup={hasSymbolMenu ? "listbox" : undefined}
              aria-expanded={hasSymbolMenu ? isOpenSymbol : undefined}
              aria-controls={isOpenSymbol ? symbolPopupId : undefined}
              tabIndex={-1}
              onPointerDown={(event) => {
                const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
                returnFocusRef.current = previous && !symbolPopupRef.current?.contains(previous) ? previous : event.currentTarget;
              }}
              onClick={(event) => openSymbolPicker(sym, event.currentTarget)}
              onKeyDown={(event) => {
                const buttons = [...(navRef.current?.querySelectorAll<HTMLButtonElement>(".mc-editor-breadcrumb-item") ?? [])];
                const currentIdx = buttons.indexOf(event.currentTarget);
                const next = event.key === "ArrowRight"
                  ? Math.min(currentIdx + 1, buttons.length - 1)
                  : event.key === "ArrowLeft"
                    ? Math.max(currentIdx - 1, 0)
                    : event.key === "Home"
                      ? 0
                      : event.key === "End"
                        ? buttons.length - 1
                        : -1;
                if (next >= 0 && currentIdx >= 0) {
                  event.preventDefault();
                  buttons[next]?.focus();
                  buttons[next]?.scrollIntoView({ inline: "nearest", block: "nearest" });
                  return;
                }
                if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  returnFocusRef.current = event.currentTarget;
                  openSymbolPicker(sym, event.currentTarget);
                } else if (event.key === "Escape" && currentSymbolPicker) {
                  if (isImeComposingEvent(event)) {
                    event.stopPropagation();
                    return;
                  }
                  if (!event.defaultPrevented) {
                    event.preventDefault();
                    event.stopPropagation();
                    closeSymbolPicker(true);
                  }
                }
              }}
            >
              <SymbolKindIcon kind={sym.kind} size={13} />
              <span>{sym.name}</span>
            </button>
          </li>
          );
        })}
      </ol>
    </div></div>
    {currentPicker && createPortal(<div ref={popupRef} tabIndex={-1} className="mc-editor-breadcrumb-picker mc-editor-portal-scope" id={popupId}
      style={{ left: placement.left, top: placement.top, width: placement.width }}
      onKeyDown={(event) => {
        if (isImeComposingEvent(event)) { if (event.key === "Escape") event.stopPropagation(); return; }
        if (event.key === "Escape" && !event.defaultPrevented) { event.preventDefault(); event.stopPropagation(); close(true); return; }
        const index = rows.findIndex((row) => row.node.path === focusedPath);
        const next = event.key === "ArrowDown" ? Math.min(index + 1, rows.length - 1) : event.key === "ArrowUp" ? Math.max(index - 1, 0) : event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : -1;
        if (next >= 0 && rows[next]) { event.preventDefault(); focusRow(rows[next].node.path); return; }
        const row = rows[index];
        if (!row) return;
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); pick(row.node); }
        else if (event.key === "ArrowRight" && row.node.is_dir) { event.preventDefault(); if (!expanded.has(row.node.path)) toggleDirectory(row.node.path); else if (rows[index + 1]?.parent === row.node.path) focusRow(rows[index + 1].node.path); }
        else if (event.key === "ArrowLeft") { event.preventDefault(); if (expanded.has(row.node.path)) toggleDirectory(row.node.path); else if (row.parent) focusRow(row.parent); }
        else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const matches = rows.slice(index + 1).concat(rows.slice(0, index + 1)).find((item) => item.node.name.toLocaleLowerCase().startsWith(event.key.toLocaleLowerCase()));
          if (matches) { event.preventDefault(); focusRow(matches.node.path); }
        }
      }}>
      <span className="mc-editor-breadcrumb-picker-arrow" style={{ left: placement.arrow }} aria-hidden="true" />
      <div ref={treeRef} role="tree" aria-label={tr("文件路径")} aria-busy={loading.has(parentPath(currentPicker.path))} className="mc-editor-breadcrumb-tree" style={{ maxHeight: placement.maxHeight }}>
        {rows.map(({ node, depth }) => <div key={node.path} role="treeitem" tabIndex={node.path === focusedPath ? 0 : -1}
          aria-label={node.name} aria-level={depth + 1} aria-expanded={node.is_dir ? expanded.has(node.path) : undefined}
          aria-selected={node.path === focusedPath} data-tree-path={node.path} className="mc-editor-breadcrumb-treeitem"
          style={{ paddingInlineStart: 8 + depth * 16 }} title={node.path}
          onFocus={() => setFocusedPath(node.path)} onClick={() => { focusRow(node.path); pick(node); }}>
          <span className="mc-editor-breadcrumb-twisty" aria-hidden="true">{node.is_dir && <ChevronRight size={14} style={{ transform: expanded.has(node.path) ? "rotate(90deg)" : undefined }} />}</span>
          <span className="mc-editor-breadcrumb-file-icon" style={{ color: fileGlyphColor(node.name) }} aria-hidden="true">{node.is_dir ? folderIcon(expanded.has(node.path), 16, node.name) : fileIcon(node.name, { size: 16, code: isCode })}</span>
          <span className="mc-editor-breadcrumb-tree-label">{node.name}</span>
          {loading.has(node.path) && <LoaderCircle size={14} className="animate-spin" aria-label={tr("正在加载 {v0}", { v0: node.name })} />}
        </div>)}
        {loading.has(parentPath(currentPicker.path)) && <div role="status" className="mc-editor-breadcrumb-message">{tr("正在加载…")}</div>}
        {!loading.size && !rows.length && !error && <div className="mc-editor-breadcrumb-message">{tr("没有文件")}</div>}
        {error && <div role="alert" className="mc-editor-breadcrumb-message">{error}</div>}
      </div>
    </div>, document.body)}
    {currentSymbolPicker && allSymbols && allSymbols.length > 0 && createPortal(
      <div
        ref={symbolPopupRef}
        tabIndex={-1}
        className="mc-editor-breadcrumb-picker mc-editor-portal-scope"
        id={symbolPopupId}
        style={{ left: symbolPlacement.left, top: symbolPlacement.top, width: symbolPlacement.width }}
        onKeyDown={(event) => {
          if (isImeComposingEvent(event)) {
            if (event.key === "Escape") event.stopPropagation();
            return;
          }
          if (event.key === "Escape" && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            closeSymbolPicker(true);
            return;
          }
          const next = event.key === "ArrowDown"
            ? Math.min(focusedSymbolIndex + 1, allSymbols.length - 1)
            : event.key === "ArrowUp"
              ? Math.max(focusedSymbolIndex - 1, 0)
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? allSymbols.length - 1
                  : -1;
          if (next >= 0) {
            event.preventDefault();
            setFocusedSymbolIndex(next);
            const option = symbolListRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[next];
            option?.focus({ preventScroll: true });
            option?.scrollIntoView({ block: "nearest" });
            return;
          }
          if ((event.key === "Enter" || event.key === " ") && allSymbols[focusedSymbolIndex]) {
            event.preventDefault();
            const chosen = allSymbols[focusedSymbolIndex];
            closeSymbolPicker();
            onSelectSymbol?.(chosen);
          }
        }}
      >
        <span className="mc-editor-breadcrumb-picker-arrow" style={{ left: symbolPlacement.arrow }} aria-hidden="true" />
        <div
          ref={symbolListRef}
          role="listbox"
          aria-label={locale === "en-US" ? "Outline symbols" : "文档符号列表"}
          className="mc-editor-breadcrumb-tree"
          style={{ maxHeight: symbolPlacement.maxHeight }}
        >
          {allSymbols.map((sym, idx) => (
            <div
              key={`picker-sym:${idx}:${sym.name}:${sym.line}`}
              role="option"
              tabIndex={idx === focusedSymbolIndex ? 0 : -1}
              aria-selected={idx === focusedSymbolIndex}
              className="mc-editor-breadcrumb-treeitem"
              style={{ paddingInlineStart: 8 + Math.min(sym.depth ?? 0, 6) * 12 }}
              onFocus={() => setFocusedSymbolIndex(idx)}
              onClick={() => {
                closeSymbolPicker();
                onSelectSymbol?.(sym);
              }}
            >
              <SymbolKindIcon kind={sym.kind} size={13} />
              <span className="mc-editor-breadcrumb-tree-label">{sym.name}</span>
              <span className="mc-editor-breadcrumb-symbol-line">L{sym.line}</span>
            </div>
          ))}
        </div>
      </div>,
      document.body,
    )}
  </nav>;
}
