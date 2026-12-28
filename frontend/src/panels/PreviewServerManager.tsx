import { useI18n, type Translate } from "../i18n";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { FileCog, Play, RefreshCw, RotateCcw, Server, ShieldCheck, Square, X } from "../lib/icons";
import { useAppStore } from "../stores";
import { isDesktop } from "../desktop/runtime";
import { selectPreviewForConversation } from "../lib/preview-projection";
import {
  openPreviewLaunchConfiguration, previewServiceScopeIsCurrent, restartPreviewService,
  runPreviewServiceCommand, type PreviewServiceScope,
} from "../lib/preview-server-actions";
import type { PreviewLaunchProcessInfo } from "../protocol/events";
import type { PreviewVerificationInfo } from "../stores/types";
import { pushToast } from "../overlays/ToastContainer";
import { workspaceRootsEqual } from "../lib/workspace-path";
import { hasActiveFocusTrap, isImeComposingEvent, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { usePanelVisible } from "../shell/panel-visibility";
import { useCodeWorkbenchPage } from "../shell/workbench-page";
import "./PreviewServerManager.css";

const isAllowedHttpPreviewUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

const serviceVerificationKey = (name: string, process: PreviewLaunchProcessInfo): string =>
  `${name}\u0000${process.pid ?? ""}\u0000${process.url ?? ""}`;

const processLabel = (tr: Translate, process?: PreviewLaunchProcessInfo): string => {
  if (!process) return tr("未启动");
  if (process.cleanup_pending) return tr("停止尚未完成");
  return ({ starting: tr("进程已启动，等待服务"), running: tr("进程运行中"), ready: tr("已提供服务网址"), stopping: tr("正在停止"), exited: tr("已停止"), crashed: tr("进程异常退出"), unhealthy: tr("服务状态异常") })[process.status];
};

export const PreviewServerManager = ({ commandAnchor, onOpenChange }: {
  commandAnchor?: RefObject<HTMLElement | null>;
  onOpenChange?: (open: boolean) => void;
} = {}) => {
  const { t: tr } = useI18n();
  const panelVisible = usePanelVisible();
  const conversationId = useAppStore((state) => state.conversationId) || "";
  const workspaceRoot = useAppStore((state) => state.workingDirectory);
  const openRequest = useAppStore((state) => state.previewServiceManagerRequest);
  const processes = useAppStore((state) => selectPreviewForConversation(state, conversationId).previewLaunchProcesses);
  const [openScope, setOpenScope] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const anchorRef = commandAnchor ?? triggerRef;
  const wasOpenRef = useRef(false);
  const scopeKey = JSON.stringify([conversationId, workspaceRoot]);
  const open = panelVisible && openScope === scopeKey;
  const show = useCallback(() => {
    if (!anchorRef.current?.isConnected) return false;
    setOpenScope(scopeKey);
    return true;
  }, [anchorRef, scopeKey]);
  const dismiss = useCallback(() => setOpenScope(null), []);
  useEffect(() => {
    if (openScope && !open) dismiss();
  }, [openScope, open, dismiss]);
  useEffect(() => {
    if (wasOpenRef.current === open) return;
    wasOpenRef.current = open;
    onOpenChange?.(open);
  }, [open, onOpenChange]);
  useEffect(() => {
    if (!openRequest || useAppStore.getState().previewServiceManagerRequest !== openRequest) return;
    const matchesScope = openRequest.conversationId === conversationId
      && workspaceRootsEqual(openRequest.workspaceRoot, workspaceRoot);
    if (matchesScope && (!panelVisible || !show())) return;
    useAppStore.setState({ previewServiceManagerRequest: null });
  }, [openRequest, conversationId, workspaceRoot, panelVisible, show]);
  const close = useCallback(() => { dismiss(); anchorRef.current?.focus({ preventScroll: true }); }, [anchorRef, dismiss]);
  const anchor = anchorRef.current;
  const activeCount = processes.filter((process) => !["exited", "crashed"].includes(process.status) || process.cleanup_pending).length;
  return <>
    {!commandAnchor && (
      <button ref={triggerRef} type="button" className="mc-preview-services-trigger" aria-label={tr("管理预览服务")} title={tr("管理预览服务")}
        aria-haspopup="dialog" aria-expanded={open} onClick={() => open ? close() : show()}>
        <Server size={15} /><span>{tr("服务")}{activeCount ? ` ${activeCount}` : ""}</span>
      </button>
    )}
    {open && anchor && createPortal(<PreviewServicesMenu scope={{ conversation_id: conversationId, workspace_root: workspaceRoot }}
      anchor={anchor} togglesFromAnchor={!commandAnchor} onClose={close} onDismiss={dismiss} />, document.body)}
  </>;
};

// DialogService owns this root after the palette unmounts. Retire it before
// the same menu can issue a config request under a different owner.
export function PreviewServiceCommandDialog({ scope, onClose }: { scope: PreviewServiceScope; onClose: () => void }) {
  const codePage = useCodeWorkbenchPage();
  const current = useAppStore(state => !state.commandPaletteOpen && !state.pendingConversationSwitchId
    && (state.conversationId || "") === scope.conversation_id && workspaceRootsEqual(state.workingDirectory, scope.workspace_root));
  const active = codePage && current;
  const trap = useFocusTrap(active);
  useWorkbenchFocusGuard(active);
  useEffect(() => { if (!active) queueMicrotask(onClose); }, [active, onClose]);
  if (!active) return null;
  return <div ref={trap} role="presentation" className="mc-dialog-backdrop mc-service-dialog-backdrop"
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <PreviewServicesMenu scope={scope} onClose={onClose} onDismiss={onClose} />
  </div>;
}

const PreviewServicesMenu = ({ scope, anchor, togglesFromAnchor, onClose, onDismiss }: {
  scope: PreviewServiceScope;
  anchor?: HTMLElement;
  togglesFromAnchor?: boolean;
  onClose: () => void;
  onDismiss: () => void;
}) => {
  const { t: tr } = useI18n();
  const connected = useAppStore(state => state.isConnected);
  const configs = useAppStore((state) => selectPreviewForConversation(state, scope.conversation_id).previewLaunchConfigs);
  const processes = useAppStore((state) => selectPreviewForConversation(state, scope.conversation_id).previewLaunchProcesses);
  const verification = useAppStore((state) => selectPreviewForConversation(state, scope.conversation_id).previewVerification);
  const [loading, setLoading] = useState(Boolean(scope.conversation_id && scope.workspace_root && connected));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const actionRevisionRef = useRef(0);
  const reloadRevisionRef = useRef(0);
  const [selectedName, setSelectedName] = useState("");
  const [stoppedLogs, setStoppedLogs] = useState<Record<string, PreviewLaunchProcessInfo>>({});
  const [verificationsByService, setVerificationsByService] = useState<Record<string, PreviewVerificationInfo>>({});
  const [position, setPosition] = useState({ left: 12, top: 12, maxHeight: Math.max(0, window.innerHeight - 24) });
  const menuRef = useRef<HTMLElement>(null);
  const pendingFocusTargetRef = useRef<HTMLElement | null>(null);
  const hadMenuFocusRef = useRef(false);
  const scoped = Boolean(scope.conversation_id && scope.workspace_root);
  const captureFocusBeforeDisable = useCallback(() => {
    const menu = menuRef.current;
    if (!menu) return;
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!activeElement || !menu.contains(activeElement)) return;
    if (activeElement !== menu) {
      pendingFocusTargetRef.current = activeElement;
      menu.focus({ preventScroll: true });
    }
    hadMenuFocusRef.current = true;
  }, []);
  const reload = useCallback(async () => {
    const revision = ++reloadRevisionRef.current;
    captureFocusBeforeDisable();
    setLoading(true); setError("");
    try { await runPreviewServiceCommand({ type: "preview.launch.config", ...scope }); }
    catch (failure) {
      if (revision === reloadRevisionRef.current && previewServiceScopeIsCurrent(scope)) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    }
    finally {
      if (revision === reloadRevisionRef.current) setLoading(false);
    }
  }, [scope.conversation_id, scope.workspace_root, captureFocusBeforeDisable]);
  useEffect(() => { if (scoped && connected) void reload(); }, [scoped, connected, reload]);
  useEffect(() => {
    if (!verification?.url) return;
    const matched = processes.filter(
      (process) => !["exited", "crashed", "unhealthy"].includes(process.status) && !process.cleanup_pending && process.url === verification.url,
    );
    if (matched.length === 0) return;
    setVerificationsByService((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const process of matched) {
        const key = serviceVerificationKey(process.name, process);
        if (next[key] !== verification) {
          next[key] = verification;
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [verification, processes]);
  useEffect(() => {
    const activeKeys = new Set(
      processes
        .filter((process) => !["exited", "crashed", "unhealthy"].includes(process.status) && !process.cleanup_pending)
        .map((process) => serviceVerificationKey(process.name, process)),
    );
    setVerificationsByService((previous) => {
      const entries = Object.entries(previous);
      if (entries.every(([key]) => activeKeys.has(key))) return previous;
      return Object.fromEntries(entries.filter(([key]) => activeKeys.has(key)));
    });
  }, [processes]);
  useLayoutEffect(() => {
    if (!anchor) return;
    const menu = menuRef.current!;
    const place = () => {
      if (!anchor.isConnected) { onDismiss(); return; }
      let ancestor: HTMLElement | null = anchor;
      while (ancestor) {
        if (ancestor.hidden || getComputedStyle(ancestor).display === "none") { onDismiss(); return; }
        ancestor = ancestor.parentElement;
      }
      const rect = anchor.getBoundingClientRect();
      const width = Math.max(0, Math.min(menu.offsetWidth, window.innerWidth - 24));
      const contentHeight = menu.scrollHeight + Math.max(0, menu.offsetHeight - menu.clientHeight);
      const below = window.innerHeight - rect.bottom - 6 - 12;
      const above = rect.top - 6 - 12;
      const useAbove = below < contentHeight && above > below;
      const maxHeight = Math.max(0, Math.min(window.innerHeight - 24, useAbove ? above : below));
      const height = Math.min(contentHeight, maxHeight);
      const next = {
        left: Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12)),
        top: Math.max(12, Math.min(useAbove ? rect.top - 6 - height : rect.bottom + 6, window.innerHeight - height - 12)),
        maxHeight,
      };
      setPosition(current => current.left === next.left && current.top === next.top && current.maxHeight === next.maxHeight ? current : next);
    };
    place();
    const resize = new ResizeObserver(place);
    const visibility = new MutationObserver(place);
    resize.observe(menu);
    let ancestor: HTMLElement | null = anchor;
    while (ancestor) {
      resize.observe(ancestor);
      visibility.observe(ancestor, { attributes: true, attributeFilter: ["hidden", "style", "class"], childList: true });
      ancestor = ancestor.parentElement;
    }
    const followScroll = (event: Event) => { if (!event.composedPath().includes(menu)) place(); };
    window.addEventListener("resize", place);
    window.addEventListener("scroll", followScroll, true);
    return () => { resize.disconnect(); visibility.disconnect(); window.removeEventListener("resize", place); window.removeEventListener("scroll", followScroll, true); };
  }, [anchor, onDismiss]);
  useLayoutEffect(() => { menuRef.current!.focus(); }, []);
  useLayoutEffect(() => {
    if (!hadMenuFocusRef.current || !previewServiceScopeIsCurrent(scope)) return;
    const menu = menuRef.current;
    if (!menu) return;
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const lostFocus = !activeElement || activeElement === document.body || activeElement === document.documentElement;
    if (loading || Boolean(busy)) {
      if (lostFocus) menu.focus({ preventScroll: true });
      return;
    }
    const target = pendingFocusTargetRef.current;
    pendingFocusTargetRef.current = null;
    hadMenuFocusRef.current = false;
    if (!lostFocus && activeElement !== menu) return;
    if (target && target.isConnected && menu.contains(target) && !(target as HTMLButtonElement).disabled) {
      target.focus({ preventScroll: true });
    } else {
      menu.focus({ preventScroll: true });
    }
  }, [loading, busy, scope.conversation_id, scope.workspace_root]);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (!anchor || !(event.target instanceof Node) || menuRef.current?.contains(event.target)) return;
      if (togglesFromAnchor && anchor.contains(event.target)) return;
      onDismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeComposingEvent(event)) return;
      if (anchor && hasActiveFocusTrap()) return;
      const menu = menuRef.current;
      if (!menu) return;
      const activeElement = document.activeElement;
      const inMenu = activeElement instanceof Node && menu.contains(activeElement);
      const lostFocus = !activeElement || activeElement === document.body || activeElement === document.documentElement;
      if (!inMenu && !lostFocus) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [anchor, togglesFromAnchor, onClose, onDismiss]);
  const rows = useMemo(() => [
    ...configs.map((config) => ({ config, process: processes.find((process) => process.name === config.name), name: config.name })),
    ...processes.filter((process) => !configs.some((config) => config.name === process.name)).map((process) => ({ config: undefined, process, name: process.name })),
  ], [configs, processes]);
  const selected = rows.find((row) => row.name === selectedName) || rows[0];
  const logProcess = selected && (selected.process || stoppedLogs[selected.name]);
  const logLines = logProcess?.output_tail?.length ? logProcess.output_tail : (logProcess?.stderr_tail || []).map((line) => ({ stream: "stderr" as const, line }));
  const rememberStopped = (stopped: PreviewLaunchProcessInfo[] = []) => setStoppedLogs((previous) => ({ ...previous, ...Object.fromEntries(stopped.map((process) => [process.name, process])) }));
  const act = async (action: "start" | "stop" | "restart" | "verify", name: string, process?: PreviewLaunchProcessInfo) => {
    const revision = ++actionRevisionRef.current;
    captureFocusBeforeDisable();
    setBusy(`${action}:${name}`); setError(""); setSelectedName(name);
    try {
      if (action === "restart") {
        if (process) rememberStopped([process]);
        await restartPreviewService(scope, name);
      } else {
        const result = await runPreviewServiceCommand(action === "verify"
          ? { type: "preview.verify", ...scope, url: process!.url }
          : { type: action === "stop" ? "preview.launch.stop" : "preview.launch.start", ...scope, name });
        if (action === "stop") {
          rememberStopped(result.data?.stopped);
          if (process) {
            const staleKey = serviceVerificationKey(name, process);
            setVerificationsByService((previous) => {
              if (!(staleKey in previous)) return previous;
              const next = { ...previous };
              delete next[staleKey];
              return next;
            });
          }
        }
        if (action === "verify" && process && revision === actionRevisionRef.current && previewServiceScopeIsCurrent(scope)) {
          const verified = result.data?.verification;
          if (verified) {
            const key = serviceVerificationKey(name, process);
            setVerificationsByService((previous) => ({
              ...previous,
              [key]: { ...verified, checkedAt: Date.now() },
            }));
          }
        }
      }
      if (revision === actionRevisionRef.current && previewServiceScopeIsCurrent(scope) && action !== "verify") await reload();
    } catch (failure) { if (revision === actionRevisionRef.current && previewServiceScopeIsCurrent(scope)) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (revision === actionRevisionRef.current) setBusy(""); }
  };
  const editConfiguration = async () => {
    const revision = ++actionRevisionRef.current;
    captureFocusBeforeDisable();
    setBusy("config"); setError("");
    try {
      const draft = await openPreviewLaunchConfiguration(scope, configs);
      if (revision === actionRevisionRef.current && previewServiceScopeIsCurrent(scope)) {
        if (draft) pushToast(tr("配置草稿已打开，请保存后刷新服务列表。"), "info");
        onClose();
      }
    } catch (failure) {
      if (revision === actionRevisionRef.current && previewServiceScopeIsCurrent(scope)) {
        setError(failure instanceof Error ? failure.message : String(failure));
      }
    }
    finally { if (revision === actionRevisionRef.current) setBusy(""); }
  };
  const openService = (process: PreviewLaunchProcessInfo) => {
    if (isDesktop()) {
      useAppStore.getState().openLivePreview(process.url, scope.conversation_id);
      onClose();
      return;
    }
    if (!isAllowedHttpPreviewUrl(process.url)) {
      pushToast(tr("仅支持打开 http 或 https 预览地址"), "error");
      return;
    }
    window.open(process.url, "_blank", "noopener,noreferrer");
    onClose();
  };
  return <section ref={menuRef} role="dialog" aria-modal={!anchor || undefined} aria-label={tr("预览服务管理")} tabIndex={-1}
    className="mc-preview-services-menu" style={anchor ? position : { position: "relative" }}
    onKeyDown={(event) => { if (event.key === "Escape" && !event.defaultPrevented && !isImeComposingEvent(event)) { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
    <header><div><strong>{tr("预览服务")}</strong><span>{scope.workspace_root || tr("先打开项目工作区")}</span></div><button type="button" aria-label={tr("关闭服务菜单")} onClick={onClose}><X size={16} /></button></header>
    <div className="mc-preview-services-toolbar">
      <button type="button" disabled={!scoped || !connected || loading || Boolean(busy)} onClick={() => void reload()}><RefreshCw size={14} className={loading ? "mc-browser-spin" : undefined} />{tr("刷新服务")}</button>
      <button type="button" disabled={!scoped || Boolean(busy)} onClick={() => void editConfiguration()}><FileCog size={14} />{tr("编辑 launch.json")}</button>
    </div>
    {!scoped ? <p className="mc-preview-services-note">{tr("选择项目会话后即可管理服务。")}</p> : !connected ? <p className="mc-preview-services-note">{tr("后端尚未连接，连接后可读取和管理服务。")}</p> : null}
    {loading && <p role="status" className="mc-preview-services-note">{tr("正在读取配置与进程状态…")}</p>}
    {error && <p role="alert" className="mc-preview-services-error">{error}</p>}
    {!loading && scoped && connected && !rows.length && !error && <p className="mc-preview-services-note">{tr("此项目尚无服务配置。打开配置草稿，填写真实启动命令并保存。")}</p>}
    <div className="mc-preview-services-list">{rows.map(({ config, process, name }) => {
      const active = Boolean(process && (!["exited", "crashed"].includes(process.status) || process.cleanup_pending));
      const serviceKey = process ? serviceVerificationKey(name, process) : "";
      const scopedVerification = process && active
        ? (verificationsByService[serviceKey] ?? (verification?.url === process.url ? verification : null))
        : null;
      const checked = active && process && scopedVerification?.url === process.url ? scopedVerification : null;
      const readyUrl = Boolean(process?.url && (process.status === "ready" || checked?.ok) && active);
      return <article key={name} data-selected={selected?.name === name}>
        <button type="button" className="mc-preview-service-copy" onClick={() => setSelectedName(name)} aria-label={tr("查看 {v0} 日志", { v0: name })}>
          <strong>{name}</strong><span>{processLabel(tr, process)}{process?.exit_code != null ? tr(" · 退出码 {v0}", { v0: process.exit_code }) : ""}</span>
          <code>{process?.command || config?.command || tr("未知命令")}</code>{config?.source && <span>{tr("配置来源：")}{config.source}</span>}
        </button>
        {process?.url && <button type="button" className="mc-preview-service-url" disabled={!readyUrl} onClick={() => openService(process)} title={process.url}>{process.url}</button>}
        {process && active && <span className="mc-preview-service-http" data-ok={checked?.ok ?? false}>{checked ? checked.ok ? tr("HTTP 已就绪{v0}", { v0: checked.status_code ? ` · ${checked.status_code}` : "" }) : tr("HTTP 尚未就绪{v0}：{v1}", { v0: checked.status_code ? ` · ${checked.status_code}` : "", v1: checked.error || tr("未响应") }) : tr("HTTP 尚未检测")}</span>}
        {(process?.last_error || process?.cleanup_pending) && <p className="mc-preview-services-error">{process.last_error || tr("旧进程的退出尚未确认，请重试停止后再启动。")}</p>}
        <div className="mc-preview-service-actions">
          {!active && config && <button type="button" disabled={!connected || loading || Boolean(busy)} onClick={() => void act("start", name)}><Play size={13} />{busy === `start:${name}` ? tr("正在启动…") : tr("启动")}</button>}
          {active && <button type="button" disabled={!connected || loading || Boolean(busy && busy !== `start:${name}`)} onClick={() => void act("stop", name, process)}><Square size={13} />{busy === `stop:${name}` ? tr("正在停止…") : tr("停止")}</button>}
          {active && config && <button type="button" disabled={!connected || loading || Boolean(busy)} onClick={() => void act("restart", name, process)}><RotateCcw size={13} />{busy === `restart:${name}` ? tr("正在重启…") : tr("重启")}</button>}
          {active && process?.url && <button type="button" disabled={!connected || loading || Boolean(busy)} onClick={() => void act("verify", name, process)}><ShieldCheck size={13} />{busy === `verify:${name}` ? tr("检测中…") : tr("检测 HTTP")}</button>}
        </div>
      </article>;
    })}</div>
    {selected && <section className="mc-preview-service-logs" aria-label={tr("{v0} 服务日志", { v0: selected.name })}><strong>{selected.name} · stdout / stderr</strong>
      {logLines.length ? <pre>{logLines.map((line, index) => <span key={index} data-stream={line.stream}>[{line.stream}] {line.line}{"\n"}</span>)}</pre> : <p className="mc-preview-services-note">{tr("暂无输出。启动后会显示实际进程日志。")}</p>}
    </section>}
  </section>;
};
