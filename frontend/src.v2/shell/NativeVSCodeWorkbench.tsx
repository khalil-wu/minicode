import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { desktop, runtime, subscribeRuntimeUpdates } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { useAppStore } from "../stores";
import { flushEditorDrafts } from "../stores/editor-drafts";
import { persistEditorTabs } from "../stores/shared-helpers";
import { workspaceRequestOwner, workspaceViewRoot } from "../protocol/workspace-owner";
import type { EditorOpenRequest } from "../stores/types";
import "./NativeVSCodeWorkbench.css";

type Bounds = { x: number; y: number; width: number; height: number };
type Presentation = "starting" | "ready" | "unavailable" | "failed";

/** Geometry and lifetime adapter for the original source workbench's native
 * WebContentsView. All IDE UI and services live in vendor/vscode; this renderer
 * never creates an editor, extension catalog, tool bar or extension host.
 * See NOTICE.source-vscode-workbench. */
export function NativeVSCodeWorkbench({ workspaceRoot, visible = true }: { workspaceRoot: string; visible?: boolean }) {
  const { t: tr, locale } = useI18n();
  const region = useRef<HTMLDivElement>(null);
  const [revision, setRevision] = useState(0);
  const [retry, setRetry] = useState(0);
  const [presentation, setPresentation] = useState<Presentation>("starting");
  const [error, setError] = useState("");
  const [serverPid, setServerPid] = useState<number | null>(null);
  const requests = useAppStore(state => state.editorOpenRequests);
  const conversationId = useAppStore(state => state.conversationId);
  const opening = useRef(new Set<EditorOpenRequest>());
  const requestRoots = useRef(new WeakMap<EditorOpenRequest, string>());
  const ownerEpoch = useRef(0);
  const mounted = useRef(true);
  const [queueRevision, setQueueRevision] = useState(0);

  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => { ownerEpoch.current += 1; }, [workspaceRoot, visible, conversationId, serverPid]);
  useLayoutEffect(() => {
    for (const request of requests) if (!requestRoots.current.has(request)) requestRoots.current.set(request, workspaceRoot);
  }, [requests, workspaceRoot]);

  useLayoutEffect(() => subscribeRuntimeUpdates(() => setRevision(value => value + 1)), []);

  useLayoutEffect(() => {
    const api = desktop()?.vscodeWorkbench;
    let cancelled = false;
    let frame = 0;
    let timer: ReturnType<typeof setInterval> | undefined;
    let zoom = 1;
    const node = region.current!;
    const bounds = (): Bounds => {
      const rect = node.getBoundingClientRect();
      // Electron child-view bounds use DIP. Renderer CSS coordinates include
      // page zoom; devicePixelRatio must not be applied a second time.
      return { x: Math.round(rect.x * zoom), y: Math.round(rect.y * zoom),
        width: Math.round(rect.width * zoom), height: Math.round(rect.height * zoom) };
    };
    const failed = (cause: unknown) => {
      if (cancelled) return;
      setPresentation("failed");
      setError(cause instanceof Error ? cause.message : String(cause));
    };
    const resize = () => {
      if (cancelled || !visible || !api) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { void api.resize(bounds()).catch(failed); });
    };
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    window.addEventListener("resize", resize);
    const controls = desktop()?.windowControls;
    const unsubscribeWindow = controls?.onStateChanged(state => {
      zoom = Number.isFinite(state.zoomFactor) && state.zoomFactor > 0 ? state.zoomFactor : 1;
      resize();
    });
    setError("");
    if (!visible) {
      void api?.hide().catch(failed);
    } else if (!runtime()?.vscodeWorkbench?.available || !api) {
      setPresentation("unavailable");
      void api?.hide().catch(failed);
    } else {
      setPresentation("starting");
      void (async () => {
        const state = await controls?.getState();
        if (cancelled) return;
        zoom = state && Number.isFinite(state.zoomFactor) && state.zoomFactor > 0 ? state.zoomFactor : 1;
        // Preserve existing MiniCode recovery records through their original
        // IndexedDB consumer before the source workbench takes over. The old
        // records and in-memory tabs remain available for later migration.
        const owner = useAppStore.getState();
        if (owner.workingDirectory === workspaceRoot && owner.editorTabs.length) {
          persistEditorTabs(owner.editorTabs, workspaceRoot, owner);
        }
        try { await flushEditorDrafts(); }
        catch { throw new Error(locale === "en-US" ? "Unable to preserve the current editor drafts." : "无法保全当前编辑器草稿。"); }
        if (cancelled) return;
        const result = await api.show({ workspaceRoot, bounds: bounds() });
        if (cancelled) return;
        setServerPid(result.serverPid);
        if (result.status !== "ready" || !result.visible) throw new Error(locale === "en-US" ? "The VS Code workbench did not become visible." : "VS Code 工作台未能显示。");
        setPresentation("ready");
        timer = setInterval(() => {
          void api.getState().then(current => {
            if (!cancelled && (current.status === "failed" || current.status === "closed")) {
              failed(new Error(locale === "en-US" ? "The VS Code workbench stopped." : "VS Code 工作台已停止。"));
            }
          }).catch(failed);
        }, 2000);
      })().catch(failed);
    }
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (timer) clearInterval(timer);
      observer.disconnect();
      window.removeEventListener("resize", resize);
      unsubscribeWindow?.();
      // hide preserves the source editor/session/extension-host processes.
      // The main-process owner alone disposes them when its window closes.
      void api?.hide().catch(() => {});
    };
  }, [workspaceRoot, visible, revision, retry, locale]);

  useEffect(() => {
    const api = desktop()?.vscodeWorkbench;
    if (!visible || presentation !== "ready" || !api || opening.current.size) return;
    const epoch = ownerEpoch.current;
    const owned = (request: EditorOpenRequest) => {
      const current = useAppStore.getState();
      if (requestRoots.current.get(request) !== workspaceRoot || current.appMode !== "code" || current.workingDirectory !== workspaceRoot
        || current.conversationId !== conversationId || !current.editorOpenRequests.includes(request)) return false;
      if (!request.workspaceOwner) return true;
      const runtimeOwner = workspaceRequestOwner();
      const declaredRoot = (request.workspaceOwner as typeof request.workspaceOwner & { workspace_root?: string }).workspace_root;
      return request.workspaceOwner.conversation_id === current.conversationId
        && request.workspaceOwner.session_id === runtimeOwner?.session_id
        && workspaceViewRoot() === workspaceRoot && (declaredRoot === undefined || declaredRoot === workspaceRoot);
    };
    const request = requests.find(candidate => owned(candidate) && !opening.current.has(candidate));
    if (!request) return;
    opening.current.add(request);
    void api.openFile({ workspaceRoot, path: request.path, line: request.line, column: request.column,
      endLine: request.endLine, endColumn: request.endColumn, preview: request.preview,
      preserveFocus: request.preserveFocus ?? (useAppStore.getState().activeEditorOpenRequestId !== request.id) })
      .then(() => {
        if (mounted.current && ownerEpoch.current === epoch && owned(request)) useAppStore.getState().consumeEditorOpenRequest(request.id);
      }, cause => {
        if (mounted.current && ownerEpoch.current === epoch && owned(request)) {
          setError(cause instanceof Error ? cause.message : String(cause));
          setPresentation("failed");
        }
      }).finally(() => {
        opening.current.delete(request);
        if (mounted.current) setQueueRevision(value => value + 1);
      });
  }, [requests, conversationId, workspaceRoot, visible, presentation, queueRevision]);

  const english = locale === "en-US";
  return <div ref={region} className="mc-native-vscode-workbench" data-source-workbench="vscode"
    data-source-status={presentation} data-server-pid={serverPid ?? undefined} aria-label={english ? "VS Code workbench" : "VS Code 工作台"}>
    {visible && presentation !== "ready" && <div className="mc-native-vscode-status" role={presentation === "failed" ? "alert" : "status"}>
      <p>{presentation === "unavailable" ? (english ? "The complete VS Code workbench is not available." : "完整 VS Code 工作台尚未准备就绪。")
        : presentation === "starting" ? (english ? "Switching to Code mode…" : "正在切换到 Code 模式…")
          : error}</p>
      {(presentation === "failed" || presentation === "unavailable") && <button type="button" className="btn-ghost" onClick={() => setRetry(value => value + 1)}>{tr("重试")}</button>}
    </div>}
  </div>;
}
