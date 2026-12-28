import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  BarChart3,
  Copy,
  Download,
  Image as ImageIcon,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Save,
  Square,
  Trash2,
  X,
} from "../lib/icons";
import { useI18n } from "../i18n";
import {
  desktop,
  isDesktop,
  type ArtifactChartType,
  type ArtifactSessionSnapshot,
  type ArtifactSlideshowState,
  type PresentationArtifactState,
  type SlideElementCrop,
  type SlideElementRecord,
} from "../desktop/runtime";
import {
  artifactSessionClient,
  cropRatioToPercent,
  isSlideshowOpen,
  normalizeCropRatio,
  normalizeSlideCropForHost,
  sanitizeCssBackground,
  SUPPORTED_ARTIFACT_CHART_TYPES,
  type ArtifactSourceFormat,
} from "../lib/artifact-session-client";
import { saveBlobFile } from "../lib/save-blob";
import { showConfirm } from "../overlays/DialogService";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { pushToast } from "../overlays/ToastContainer";
import {
  PresentationEditorCanvas,
  type CropHandleId,
} from "./PresentationEditorCanvas";
import { PresentationEditorSlideshow } from "./PresentationEditorSlideshow";
import "./WorkbookEditor.css";
import "./PresentationEditor.css";

export interface PresentationEditorProps {
  sessionId?: string | null;
  filePath?: string | null;
  workspaceRoot?: string | null;
  title?: string;
  sourceFormat?: ArtifactSourceFormat;
  sourceBytesBase64?: string;
  onClose: () => void;
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mimeType });
}

type PresentationSnapshot = ArtifactSessionSnapshot<PresentationArtifactState>;

export function PresentationEditor({
  sessionId: initialSessionId,
  filePath,
  workspaceRoot,
  title,
  sourceFormat,
  sourceBytesBase64,
  onClose,
}: PresentationEditorProps) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  // The default title belongs to the document. Translating the UI must not reopen it.
  const [untitledName] = useState(isEn ? "Untitled Presentation" : "未命名演示文稿");
  const [snapshot, setSnapshot] = useState<PresentationSnapshot | null>(null);
  const [sessionMode, setSessionMode] = useState<"desktop-host" | "local-browser">("local-browser");
  const [activeSlideId, setActiveSlideId] = useState<string>("slide-1");
  const [selectedElementId, setSelectedElementId] = useState<string | null>(null);
  const [withNotes, setWithNotes] = useState<boolean>(true);
  const [fullscreen, setFullscreen] = useState<boolean>(true);
  const [slideshowState, setSlideshowState] = useState<ArtifactSlideshowState | null>(null);
  const [cropPreview, setCropPreview] = useState<{ elementId: string; crop: SlideElementCrop } | null>(null);
  const [saveError, setSaveError] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>("");

  const ownedSessionIdRef = useRef<string | null>(null);
  const activeSlideshowSessionRef = useRef<string | null>(null);
  const snapshotRef = useRef<PresentationSnapshot | null>(null);
  const savePromiseRef = useRef<Promise<boolean> | null>(null);

  // Host events and direct replies can arrive in either order, including in
  // the same render batch. Keep the accepted revision and its slides together.
  const acceptSnapshot = useCallback((incoming: PresentationSnapshot, opening = false) => {
    const current = snapshotRef.current;
    if (!opening && current?.sessionId !== incoming.sessionId) return false;
    if (current?.sessionId === incoming.sessionId) {
      if (incoming.revision < current.revision) return false;
      if (incoming.revision === current.revision) {
        // A save or pause does not advance the document revision.
        if (incoming.lastSavedRevision < current.lastSavedRevision) return false;
        if (current.paused && !incoming.paused) {
          incoming = { ...incoming, paused: true, pauseReason: current.pauseReason, syncState: "paused" };
        }
      }
    }
    snapshotRef.current = incoming;
    setSnapshot(incoming);
    return true;
  }, []);

  const refreshSnapshot = useCallback(async (sessionId: string, minimumRevision?: number) => {
    const latest = await artifactSessionClient.get<PresentationArtifactState>(sessionId);
    if (latest?.sessionId !== sessionId || !latest.state
      || (minimumRevision !== undefined && latest.revision < minimumRevision)) return;
    acceptSnapshot(latest);
  }, [acceptSnapshot]);

  const slideshowOpen = isSlideshowOpen(slideshowState);
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  const handleCloseRef = useRef<() => Promise<void>>(async () => {});
  useEscapeKey(() => { void handleCloseRef.current(); }, !slideshowOpen, dialogRef);

  useEffect(() => {
    activeSlideshowSessionRef.current = slideshowOpen && snapshot?.sessionId ? snapshot.sessionId : null;
  }, [slideshowOpen, snapshot?.sessionId]);

  useEffect(() => () => {
    snapshotRef.current = null;
    const activeSlideshowId = activeSlideshowSessionRef.current;
    activeSlideshowSessionRef.current = null;
    if (activeSlideshowId) {
      void artifactSessionClient.closeSlideshow(activeSlideshowId).catch(() => {});
    }
    const owned = ownedSessionIdRef.current;
    ownedSessionIdRef.current = null;
    if (owned) {
      void artifactSessionClient.close(owned).catch(() => {});
    }
  }, []);

  useEffect(() => {
    let active = true;
    const init = async () => {
      setLoading(true);
      setError("");
      setSaveError("");
      try {
        if (initialSessionId) {
          const existing = await artifactSessionClient.get<PresentationArtifactState>(initialSessionId);
          if (existing && active) {
            acceptSnapshot(existing, true);
            setSessionMode(artifactSessionClient.hasDesktopHost() ? "desktop-host" : "local-browser");
            setActiveSlideId(existing.state?.activeSlideId || existing.state?.slides?.[0]?.id || "slide-1");
            setLoading(false);
            return;
          }
        }
        const handle = await artifactSessionClient.create<PresentationArtifactState>({
          sessionId: initialSessionId ?? null,
          artifactType: "presentation",
          title: title || filePath?.split(/[/\\]/).pop() || untitledName,
          filePath: filePath ?? null,
          sourceBytesBase64,
          sourceFormat,
        });
        if (!active) {
          if (!initialSessionId) {
            void artifactSessionClient.close(handle.snapshot.sessionId).catch(() => {});
          }
          return;
        }
        if (!initialSessionId) {
          ownedSessionIdRef.current = handle.snapshot.sessionId;
        }
        setSessionMode(handle.mode);
        acceptSnapshot(handle.snapshot, true);
        setActiveSlideId(handle.snapshot.state?.activeSlideId || handle.snapshot.state?.slides?.[0]?.id || "slide-1");
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (active) setLoading(false);
      }
    };
    void init();
    return () => {
      active = false;
    };
  }, [filePath, initialSessionId, untitledName, title, sourceBytesBase64, sourceFormat, acceptSnapshot]);

  useEffect(() => {
    if (!snapshot?.sessionId) return;
    const sid = snapshot.sessionId;
    const unsubEvent = artifactSessionClient.onEvent((event) => {
      if (event.sessionId !== sid) return;
      if (event.snapshot?.artifactType === "presentation" && event.snapshot.state) {
        acceptSnapshot(event.snapshot as PresentationSnapshot);
        return;
      }
      if (event.event !== "session.patched" && event.event !== "session.saved" && event.event !== "session.paused") return;
      const current = snapshotRef.current;
      if (current?.sessionId !== sid) return;
      if (event.revision === undefined || event.revision > current.revision) {
        void refreshSnapshot(sid, event.revision).catch(() => {});
      } else if (event.revision === current.revision) {
        if (event.event === "session.saved" && current.dirty) {
          acceptSnapshot({ ...current, dirty: false, lastSavedRevision: current.revision, syncState: current.paused ? "paused" : "synced" });
        } else if (event.event === "session.paused") {
          acceptSnapshot({ ...current, paused: true, pauseReason: event.reason || current.pauseReason, syncState: "paused" });
        }
      }
    });
    const unsubSlideshow = artifactSessionClient.onSlideshowState((nextState) => {
      if (nextState.sessionId !== sid) return;
      if (!isSlideshowOpen(nextState)) {
        setSlideshowState(null);
        return;
      }
      setSlideshowState(nextState);
      const slideList = snapshotRef.current?.state?.slides ?? [];
      const syncedSlide = slideList[nextState.currentSlideIndex];
      if (syncedSlide) {
        setActiveSlideId(syncedSlide.id);
      }
    });
    return () => {
      unsubEvent();
      unsubSlideshow();
    };
  }, [snapshot?.sessionId, acceptSnapshot, refreshSnapshot]);

  const slides = snapshot?.state?.slides ?? [];
  const aspectRatio = snapshot?.state?.aspectRatio || "16:9";
  const activeSlideIndex = Math.max(0, slides.findIndex((s) => s.id === activeSlideId));
  const activeSlide = slides[activeSlideIndex] ?? slides[0] ?? null;
  const selectedElement = useMemo(
    () => activeSlide?.elements.find((el) => el.id === selectedElementId) ?? null,
    [activeSlide, selectedElementId],
  );

  const applyOps = async (ops: Array<Record<string, unknown> & { type: string }>): Promise<boolean> => {
    if (!snapshot) return false;
    try {
      const res = await artifactSessionClient.applyOps<PresentationArtifactState>(snapshot.sessionId, ops);
      if (!acceptSnapshot(res.snapshot)) return false;
      if (slideshowOpen && res.snapshot.state?.slides) {
        const nextIdx = Math.max(0, res.snapshot.state.slides.findIndex((s) => s.id === activeSlideId));
        void artifactSessionClient.syncSlideshow({
          sessionId: snapshot.sessionId,
          aspectRatio: res.snapshot.state.aspectRatio || "16:9",
          slides: res.snapshot.state.slides,
          currentSlideIndex: nextIdx,
          withNotes,
          fullscreen,
        }).catch(() => {});
      }
      return true;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  };

  const handleAddSlide = async () => {
    const id = `slide-${slides.length + 1}-${Date.now().toString(36)}`;
    const ok = await applyOps([{ type: "slide.add", slideId: id, background: "#ffffff", speakerNotes: "" }]);
    if (!ok) return;
    setActiveSlideId(id);
    setSelectedElementId(null);
  };

  const handleDuplicateSlide = async () => {
    if (!activeSlide) return;
    const id = `slide-copy-${Date.now().toString(36)}`;
    const ops: Array<Record<string, unknown> & { type: string }> = [
      {
        type: "slide.add",
        slideId: id,
        index: activeSlideIndex + 1,
        background: sanitizeCssBackground(activeSlide.background),
        speakerNotes: activeSlide.speakerNotes,
      },
      ...activeSlide.elements.map((el, idx) => ({
        type: "element.upsert",
        slideId: id,
        element: {
          ...el,
          id: `el-${Date.now().toString(36)}-${idx}`,
          ...(el.crop ? { crop: normalizeSlideCropForHost(el.crop) } : {}),
        },
      })),
    ];
    const ok = await applyOps(ops);
    if (!ok) return;
    setActiveSlideId(id);
  };

  const handleMoveSlide = async (direction: -1 | 1) => {
    const targetIdx = activeSlideIndex + direction;
    if (targetIdx < 0 || targetIdx >= slides.length) return;
    const order = slides.map((s) => s.id);
    const [moved] = order.splice(activeSlideIndex, 1);
    order.splice(targetIdx, 0, moved);
    await applyOps([{ type: "slide.reorder", order }]);
  };

  const handleDeleteSlide = async () => {
    if (!activeSlide || slides.length <= 1) return;
    const nextSlide = slides[Math.max(0, activeSlideIndex - 1)];
    const ok = await applyOps([{ type: "slide.delete", slideId: activeSlide.id }]);
    if (!ok) return;
    if (nextSlide) setActiveSlideId(nextSlide.id);
    setSelectedElementId(null);
  };

  const handleAddElement = async (kind: SlideElementRecord["kind"]) => {
    if (!activeSlide) return;
    const id = `el-${kind}-${Date.now().toString(36)}`;
    const element: Partial<SlideElementRecord> = kind === "text"
      ? { id, kind: "text", x: 80, y: 120, width: 420, height: 80, text: isEn ? "New text block" : "新建文本块", fontSize: 22, color: "#111827" }
      : kind === "shape"
        ? { id, kind: "shape", shape: "rounded", x: 140, y: 160, width: 220, height: 120, fill: "#dbeafe", border: { style: "solid", color: "#2563eb", width: 2 } }
        : kind === "image"
          ? { id, kind: "image", x: 200, y: 100, width: 280, height: 180, src: "", alt: isEn ? "Slide image" : "幻灯片图片", crop: { top: 0, right: 0, bottom: 0, left: 0 }, border: { style: "solid", color: "#cbd5e1", width: 1 } }
          : {
              id,
              kind: "chart",
              chartType: "bar",
              title: isEn ? "Metrics" : "指标图表",
              x: 160,
              y: 120,
              width: 360,
              height: 200,
              series: [
                { label: "Q1", value: 28 },
                { label: "Q2", value: 42 },
                { label: "Q3", value: 36 },
                { label: "Q4", value: 58 },
              ],
            };
    const ok = await applyOps([{ type: "element.upsert", slideId: activeSlide.id, element }]);
    if (!ok) return;
    setSelectedElementId(id);
  };

  const updateSelectedElement = async (patch: Partial<SlideElementRecord>) => {
    if (!activeSlide || !selectedElement) return;
    // The host merges upserts. Resending a rendered snapshot would overwrite
    // fields changed by an earlier queued edit or a concurrent collaborator.
    const nextElement: Partial<SlideElementRecord> = {
      id: selectedElement.id,
      kind: selectedElement.kind,
      ...patch,
      ...(patch.crop !== undefined ? { crop: normalizeSlideCropForHost(patch.crop) } : {}),
    };
    await applyOps([
      {
        type: "element.upsert",
        slideId: activeSlide.id,
        element: nextElement,
      },
    ]);
  };

  const handleCropHandlePointerDown = (
    event: ReactPointerEvent<HTMLSpanElement>,
    element: SlideElementRecord,
    handleId: CropHandleId,
  ) => {
    if (!activeSlide) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    const baseCrop: SlideElementCrop = {
      top: normalizeCropRatio(element.crop?.top, 0.45),
      right: normalizeCropRatio(element.crop?.right, 0.45),
      bottom: normalizeCropRatio(element.crop?.bottom, 0.45),
      left: normalizeCropRatio(element.crop?.left, 0.45),
    };
    const elWidth = Math.max(20, element.width || 280);
    const elHeight = Math.max(20, element.height || 180);
    let latestCrop = baseCrop;

    const computeNextCrop = (clientX: number, clientY: number): SlideElementCrop => {
      const dxRatio = (clientX - startX) / elWidth;
      const dyRatio = (clientY - startY) / elHeight;
      const next = { ...baseCrop };
      if (handleId.includes("n")) next.top = normalizeCropRatio(baseCrop.top + dyRatio, 0.45);
      if (handleId.includes("s")) next.bottom = normalizeCropRatio(baseCrop.bottom - dyRatio, 0.45);
      if (handleId.includes("w")) next.left = normalizeCropRatio(baseCrop.left + dxRatio, 0.45);
      if (handleId.includes("e")) next.right = normalizeCropRatio(baseCrop.right - dxRatio, 0.45);
      return next;
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      latestCrop = computeNextCrop(moveEvent.clientX, moveEvent.clientY);
      setCropPreview({ elementId: element.id, crop: latestCrop });
    };
    const onPointerUp = (upEvent: PointerEvent) => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
      latestCrop = computeNextCrop(upEvent.clientX, upEvent.clientY);
      setCropPreview(null);
      void applyOps([
        {
          type: "element.upsert",
          slideId: activeSlide.id,
          element: { id: element.id, kind: element.kind, crop: latestCrop },
        },
      ]);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerUp);
  };

  const handleStartSlideshow = async () => {
    if (!snapshot) return;
    try {
      const state = await artifactSessionClient.openSlideshow({
        sessionId: snapshot.sessionId,
        title: snapshot.title,
        aspectRatio,
        slides,
        currentSlideIndex: activeSlideIndex,
        withNotes,
        fullscreen,
      });
      setSlideshowState(isSlideshowOpen(state) ? state : null);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleStepSlideshow = async (nextIndex: number) => {
    if (!snapshot || nextIndex < 0 || nextIndex >= slides.length) return;
    setActiveSlideId(slides[nextIndex].id);
    try {
      const updated = await artifactSessionClient.syncSlideshow({
        sessionId: snapshot.sessionId,
        aspectRatio,
        slides,
        currentSlideIndex: nextIndex,
        withNotes,
        fullscreen,
      });
      if (updated) setSlideshowState(isSlideshowOpen(updated) ? updated : null);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleStopSlideshow = async () => {
    if (!snapshot) return;
    try {
      await artifactSessionClient.closeSlideshow(snapshot.sessionId);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSlideshowState(null);
    }
  };

  const handleExport = async (format: "pptx" | "html") => {
    if (!snapshot) return;
    try {
      const exported = await artifactSessionClient.exportSession(snapshot.sessionId, format);
      const blob = base64ToBlob(exported.dataBase64, exported.mimeType);
      const ext = exported.format || format;
      const safeName = (snapshot.title || "presentation").replace(/[^\w.-]+/g, "_").replace(/\.(pptx|html|json)$/i, "");
      const saved = await saveBlobFile(blob, `${safeName}.${ext}`);
      if (saved) {
        pushToast(isEn ? `Exported ${safeName}.${ext}` : `已导出 ${safeName}.${ext}`, "success", 1800);
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleSave = async (): Promise<boolean> => {
    if (!snapshot || saving) return false;
    setSaving(true);
    setSaveError("");
    const run = (async (): Promise<boolean> => {
      try {
        const targetPath = snapshotRef.current?.filePath || filePath || null;
        let expectedRevision: number | undefined;
        if (!targetPath && isDesktop() && typeof desktop()?.saveFile === "function") {
          const exported = await artifactSessionClient.exportSession(snapshot.sessionId, "pptx");
          expectedRevision = exported.revision;
          const blob = base64ToBlob(exported.dataBase64, exported.mimeType);
          const safeName = (snapshot.title || "presentation").replace(/[^\w.-]+/g, "_").replace(/\.(pptx|html|json)$/i, "");
          const wrote = await saveBlobFile(blob, `${safeName}.pptx`);
          if (!wrote) {
            setSaveError(isEn ? "Save cancelled. Unsaved changes remain in this presentation." : "已取消保存，未保存更改仍保留。");
            return false;
          }
        }
        const saved = await artifactSessionClient.markSaved(snapshot.sessionId, {
          expectedRevision,
          requireFileWrite: Boolean(targetPath && workspaceRoot),
        });
        // A save can finish after another edit or after switching documents.
        const current = snapshotRef.current;
        if (current?.sessionId !== saved.sessionId || current.revision > saved.revision) return false;
        if (saved.state) {
          acceptSnapshot(saved as PresentationSnapshot);
        } else if (current.revision === saved.revision) {
          acceptSnapshot({ ...saved, state: current.state });
        } else {
          // A desktop save acknowledges the revision without its slides.
          await refreshSnapshot(saved.sessionId, saved.revision);
          const refreshed = snapshotRef.current;
          if (refreshed?.sessionId !== saved.sessionId || refreshed.revision !== saved.revision || refreshed.dirty) return false;
        }
        setSaveError("");
        pushToast(
          targetPath
            ? (isEn ? "Presentation saved to file" : "演示文稿已保存到文件")
            : (isEn ? "Presentation marked saved" : "演示文稿已保存"),
          "success",
          1600,
        );
        return true;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const message = isEn
          ? `Changes may not be written to the PPTX file. Keep this presentation open and try again. (${detail})`
          : `更改可能尚未写入演示文稿文件，请保持此窗口打开并重试。（${detail}）`;
        setSaveError(message);
        pushToast(message, "error", 4500);
        return false;
      } finally {
        setSaving(false);
        savePromiseRef.current = null;
      }
    })();
    savePromiseRef.current = run;
    return run;
  };

  const handleRetrySync = async () => {
    if (!snapshot) return;
    try {
      const synced = await artifactSessionClient.retrySync<PresentationArtifactState>(snapshot.sessionId);
      if (!acceptSnapshot(synced)) return;
      pushToast(isEn ? "Sync refreshed" : "已重新同步演示文稿", "info", 1600);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "error");
    }
  };

  const handleClose = async () => {
    if (savePromiseRef.current) {
      await savePromiseRef.current;
    }
    if (snapshotRef.current?.dirty) {
      const confirmed = await showConfirm({
        title: isEn ? "Unsaved presentation changes" : "演示文稿存在未保存更改",
        message: isEn
          ? "Close this presentation without saving the latest changes?"
          : "确定在不保存最新更改的情况下关闭此演示文稿吗？",
        confirmLabel: isEn ? "Discard & close" : "放弃并关闭",
        cancelLabel: isEn ? "Keep editing" : "继续编辑",
      });
      if (!confirmed) return;
    }
    if (slideshowOpen && snapshot) {
      activeSlideshowSessionRef.current = null;
      await artifactSessionClient.closeSlideshow(snapshot.sessionId).catch(() => {});
    }
    const owned = ownedSessionIdRef.current;
    ownedSessionIdRef.current = null;
    if (owned) {
      await artifactSessionClient.close(owned).catch(() => {});
    }
    onClose();
  };
  handleCloseRef.current = handleClose;

  const renderDialog = (body: React.ReactNode) => (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="mc-art-editor-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? "Presentation Editor" : "演示文稿编辑器"}
      data-testid="presentation-editor"
    >
      {body}
    </div>
  );
  const closeButton = (
    <button
      type="button"
      className="mc-art-btn"
      aria-label={isEn ? "Close presentation editor" : "关闭演示文稿编辑器"}
      onClick={() => void handleClose()}
    >
      <X size={14} aria-hidden="true" />
    </button>
  );
  if (loading || error) {
    return renderDialog(
      <>
        <div className="mc-art-editor-topbar">
          <div className="mc-art-editor-title-group">
            <Layers size={16} aria-hidden="true" />
            <h2 className="mc-art-editor-title">{title || (isEn ? "Presentation" : "演示文稿")}</h2>
          </div>
          <div className="mc-art-editor-actions">{closeButton}</div>
        </div>
        {loading ? (
          <div className="mc-wtabs-empty">{isEn ? "Loading presentation…" : "正在加载演示文稿…"}</div>
        ) : (
          <div className="mc-wtabs-empty" role="alert">{error}</div>
        )}
      </>
    );
  }

  return renderDialog(
    <>
      <div className="mc-art-editor-topbar">
        <div className="mc-art-editor-title-group">
          <Layers size={16} aria-hidden="true" />
          <h2 className="mc-art-editor-title">{snapshot?.title || title || (isEn ? "Presentation" : "演示文稿")}</h2>
          <span
            className="mc-art-editor-badge"
            data-tone={snapshot?.paused ? "paused" : snapshot?.dirty ? "dirty" : "synced"}
            data-testid="presentation-sync-state"
          >
            {snapshot?.dirty
              ? (isEn ? `Unsaved · rev ${snapshot.revision}` : `未保存 · 修订 ${snapshot.revision}`)
              : (isEn ? `Synced · rev ${snapshot?.revision ?? 0}` : `已同步 · 修订 ${snapshot?.revision ?? 0}`)}
          </span>
          <span className="mc-art-editor-badge">
            {sessionMode === "desktop-host"
              ? (isEn ? "Artifact Host" : "桌面宿主会话")
              : (isEn ? "Local Browser Session" : "本地浏览器会话")}
          </span>
        </div>

        <div className="mc-art-editor-actions">
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
            <input type="checkbox" checked={withNotes} onChange={(e) => setWithNotes(e.target.checked)} />
            {isEn ? "Notes" : "演讲者备注"}
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12 }}>
            <input type="checkbox" checked={fullscreen} onChange={(e) => setFullscreen(e.target.checked)} />
            {isEn ? "Fullscreen" : "全屏"}
          </label>
          {slideshowOpen ? (
            <button type="button" className="mc-art-btn" onClick={() => void handleStopSlideshow()} data-testid="presentation-stop-slideshow">
              <Square size={12} aria-hidden="true" />
              {isEn ? "End Slideshow" : "结束放映"}
            </button>
          ) : (
            <button type="button" className="mc-art-btn mc-art-btn-primary" onClick={() => void handleStartSlideshow()} data-testid="presentation-start-slideshow">
              <Play size={12} aria-hidden="true" />
              {isEn ? "Present" : "放映幻灯片"}
            </button>
          )}
          <button
            type="button"
            className="mc-art-btn"
            aria-label={isEn ? "Refresh sync" : "刷新同步"}
            title={isEn ? "Refresh sync" : "刷新同步"}
            onClick={() => void handleRetrySync()}
          >
            <RefreshCw size={13} aria-hidden="true" />
          </button>
          <button type="button" className="mc-art-btn" onClick={() => void handleExport("pptx")}>
            <Download size={13} aria-hidden="true" />
            PPTX
          </button>
          <button type="button" className="mc-art-btn" onClick={() => void handleExport("html")}>
            <Download size={13} aria-hidden="true" />
            HTML
          </button>
          <button type="button" className="mc-art-btn" disabled={saving} onClick={() => void handleSave()}>
            <Save size={13} aria-hidden="true" />
            {saving ? (isEn ? "Saving…" : "保存中…") : (isEn ? "Save" : "保存")}
          </button>
          {closeButton}
        </div>
      </div>

      {saveError && (
        <div className="mc-wb-save-error" role="alert" data-testid="presentation-save-error">
          <span>{saveError}</span>
          <button type="button" className="mc-art-btn" onClick={() => void handleSave()}>
            {isEn ? "Retry Save" : "重试保存"}
          </button>
        </div>
      )}

      {slideshowOpen && slideshowState && (
        <div className="mc-ppt-slideshow-banner" data-testid="presentation-slideshow-banner">
          <span>
            {isEn
              ? `Presenting slide ${slideshowState.currentSlideIndex + 1} / ${Math.max(1, slides.length)}`
              : `正在放映第 ${slideshowState.currentSlideIndex + 1} / ${Math.max(1, slides.length)} 页`}
          </span>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              className="mc-art-btn"
              disabled={activeSlideIndex <= 0}
              onClick={() => void handleStepSlideshow(activeSlideIndex - 1)}
            >
              {isEn ? "Previous" : "上一页"}
            </button>
            <button
              type="button"
              className="mc-art-btn"
              disabled={activeSlideIndex >= slides.length - 1}
              onClick={() => void handleStepSlideshow(activeSlideIndex + 1)}
            >
              {isEn ? "Next" : "下一页"}
            </button>
          </div>
        </div>
      )}

      <div className="mc-wb-toolbar">
        <button type="button" className="mc-art-btn" onClick={() => void handleAddElement("text")}>
          <Plus size={12} aria-hidden="true" />
          {isEn ? "Text" : "文本"}
        </button>
        <button type="button" className="mc-art-btn" onClick={() => void handleAddElement("shape")}>
          <Plus size={12} aria-hidden="true" />
          {isEn ? "Shape" : "形状"}
        </button>
        <button type="button" className="mc-art-btn" onClick={() => void handleAddElement("image")}>
          <ImageIcon size={12} aria-hidden="true" />
          {isEn ? "Image" : "图片"}
        </button>
        <button type="button" className="mc-art-btn" onClick={() => void handleAddElement("chart")}>
          <BarChart3 size={12} aria-hidden="true" />
          {isEn ? "Chart" : "图表"}
        </button>
        {activeSlide && (
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, marginLeft: "auto" }}>
            <span>{isEn ? "Slide background" : "背景色"}</span>
            <input
              type="color"
              aria-label={isEn ? "Slide background color" : "幻灯片背景色"}
              value={/^#[0-9a-f]{6}$/i.test(activeSlide.background) ? activeSlide.background : "#ffffff"}
              onChange={(e) => void applyOps([{ type: "slide.updateBackground", slideId: activeSlide.id, background: sanitizeCssBackground(e.target.value) }])}
            />
          </label>
        )}
      </div>

        <div className="mc-ppt-workspace">
          <aside className="mc-ppt-slides-rail" aria-label={isEn ? "Slides" : "幻灯片列表"}>
            <div style={{ display: "flex", gap: 4 }}>
              <button type="button" className="mc-art-btn" style={{ flex: 1 }} onClick={() => void handleAddSlide()}>
                <Plus size={12} aria-hidden="true" />
                {isEn ? "New" : "新建"}
              </button>
              <button type="button" className="mc-art-btn" title={isEn ? "Duplicate slide" : "复制当前页"} onClick={() => void handleDuplicateSlide()}>
                <Copy size={12} aria-hidden="true" />
              </button>
              <button type="button" className="mc-art-btn" title={isEn ? "Move up" : "上移"} disabled={activeSlideIndex <= 0} onClick={() => void handleMoveSlide(-1)}>
                <ArrowUp size={12} aria-hidden="true" />
              </button>
              <button type="button" className="mc-art-btn" title={isEn ? "Move down" : "下移"} disabled={activeSlideIndex >= slides.length - 1} onClick={() => void handleMoveSlide(1)}>
                <ArrowDown size={12} aria-hidden="true" />
              </button>
              <button type="button" className="mc-art-btn" title={isEn ? "Delete slide" : "删除当前页"} disabled={slides.length <= 1} onClick={() => void handleDeleteSlide()}>
                <Trash2 size={12} aria-hidden="true" />
              </button>
            </div>
            {slides.map((slide, idx) => (
              <button
                key={slide.id}
                type="button"
                className="mc-ppt-thumb"
                data-slide-id={slide.id}
                data-active={activeSlide?.id === slide.id ? "true" : undefined}
                onClick={() => {
                  setActiveSlideId(slide.id);
                  setSelectedElementId(null);
                  if (slideshowOpen) {
                    void handleStepSlideshow(idx);
                  }
                }}
              >
                <span style={{ fontSize: 11, fontWeight: 600 }}>
                  {isEn ? `Slide ${idx + 1}` : `第 ${idx + 1} 页`}
                </span>
                <div className="mc-ppt-thumb-preview">
                  <PresentationEditorCanvas
                    slide={slide}
                    aspectRatio={aspectRatio}
                    mode="thumbnail"
                    scale={0.19}
                    isEn={isEn}
                  />
                </div>
              </button>
            ))}
          </aside>

          <div className="mc-ppt-stage-column">
            <div className="mc-ppt-stage-wrap">
              {activeSlide && (
                <PresentationEditorCanvas
                  slide={activeSlide}
                  aspectRatio={aspectRatio}
                  mode="edit"
                  scale={1}
                  isEn={isEn}
                  selectedElementId={selectedElementId}
                  cropPreview={cropPreview}
                  onSelectElement={setSelectedElementId}
                  onCropHandlePointerDown={handleCropHandlePointerDown}
                  testId="presentation-editor-canvas"
                />
              )}
            </div>

            {activeSlide && (
              <div className="mc-ppt-notes-bar">
                <label style={{ fontSize: 11, fontWeight: 600, color: "var(--text-secondary)" }}>
                  {isEn ? "Speaker notes" : "演讲者备注"}
                </label>
                <textarea
                  className="mc-ppt-notes-input"
                  aria-label={isEn ? "Speaker notes" : "演讲者备注"}
                  value={activeSlide.speakerNotes ?? ""}
                  placeholder={isEn ? "Add speaker notes for dual-screen presenter view…" : "为双屏演讲者视图添加备注…"}
                  onChange={(e) => void applyOps([{ type: "slide.setSpeakerNotes", slideId: activeSlide.id, speakerNotes: e.target.value }])}
                />
              </div>
            )}
          </div>

          <aside className="mc-ppt-inspector" aria-label={isEn ? "Element Inspector" : "元素属性检视器"}>
            {!selectedElement ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {isEn ? "Select a slide element to edit layout, border, chart type, or image crop." : "选中画布上的元素以编辑位置、边框、图表类型或图片裁剪。"}
              </div>
            ) : (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <strong style={{ fontSize: 12 }}>{selectedElement.kind.toUpperCase()}</strong>
                  <button
                    type="button"
                    className="mc-art-btn"
                    onClick={() => {
                      const slideId = activeSlide!.id;
                      const elementId = selectedElement.id;
                      void applyOps([{ type: "element.delete", slideId, elementId }]).then((ok) => {
                        if (ok) setSelectedElementId(null);
                      });
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    {isEn ? "Delete" : "删除"}
                  </button>
                </div>

                <div className="mc-ppt-field-grid">
                  {(["x", "y", "width", "height"] as const).map((field) => (
                    <label key={field} className="mc-ppt-field">
                      <span>{field.toUpperCase()}</span>
                      <input
                        type="number"
                        className="mc-art-input"
                        value={Number.isFinite(selectedElement[field]) ? selectedElement[field] : 0}
                        onChange={(e) => void updateSelectedElement({ [field]: Number(e.target.value) || 0 })}
                      />
                    </label>
                  ))}
                </div>

                {(selectedElement.kind === "text" || selectedElement.kind === "shape") && (
                  <>
                    <label className="mc-ppt-field">
                      <span>{isEn ? "Text" : "文本内容"}</span>
                      <textarea
                        className="mc-ppt-notes-input"
                        value={selectedElement.text || ""}
                        onChange={(e) => void updateSelectedElement({ text: e.target.value })}
                      />
                    </label>
                    <div className="mc-ppt-field-grid">
                      <label className="mc-ppt-field">
                        <span>{isEn ? "Font size" : "字号"}</span>
                        <input
                          type="number"
                          min={8}
                          max={120}
                          className="mc-art-input"
                          value={Number.isFinite(selectedElement.fontSize) && selectedElement.fontSize! > 0 ? selectedElement.fontSize : 18}
                          onChange={(e) => void updateSelectedElement({ fontSize: Math.max(8, Math.min(120, Number(e.target.value) || 18)) })}
                        />
                      </label>
                      <label className="mc-ppt-field">
                        <span>{isEn ? "Text color" : "文字颜色"}</span>
                        <input
                          type="color"
                          className="mc-art-input"
                          value={/^#[0-9a-f]{6}$/i.test(selectedElement.color || "") ? selectedElement.color! : "#111827"}
                          onChange={(e) => void updateSelectedElement({ color: e.target.value })}
                        />
                      </label>
                    </div>
                  </>
                )}

                {selectedElement.kind === "shape" && (
                  <div className="mc-ppt-field-grid">
                    <label className="mc-ppt-field">
                      <span>{isEn ? "Shape type" : "形状样式"}</span>
                      <select
                        className="mc-art-select"
                        value={selectedElement.shape || "rounded"}
                        onChange={(e) => void updateSelectedElement({ shape: e.target.value as SlideElementRecord["shape"] })}
                      >
                        <option value="rect">rect</option>
                        <option value="rounded">rounded</option>
                        <option value="ellipse">ellipse</option>
                        <option value="triangle">triangle</option>
                        <option value="diamond">diamond</option>
                        <option value="arrow">arrow</option>
                        <option value="callout">callout</option>
                      </select>
                    </label>
                    <label className="mc-ppt-field">
                      <span>{isEn ? "Fill color" : "填充色"}</span>
                      <input
                        type="color"
                        className="mc-art-input"
                        value={/^#[0-9a-f]{6}$/i.test(selectedElement.fill || "") ? selectedElement.fill! : "#dbeafe"}
                        onChange={(e) => void updateSelectedElement({ fill: e.target.value })}
                      />
                    </label>
                  </div>
                )}

                {selectedElement.kind === "image" && (
                  <>
                    <label className="mc-ppt-field">
                      <span>{isEn ? "Image URL (https/data:image)" : "图片地址 (https/data:image)"}</span>
                      <input
                        type="text"
                        className="mc-art-input"
                        value={selectedElement.src || ""}
                        onChange={(e) => void updateSelectedElement({ src: e.target.value })}
                      />
                    </label>
                    <div className="mc-ppt-field-grid">
                      {(["top", "right", "bottom", "left"] as const).map((side) => (
                        <label key={side} className="mc-ppt-field">
                          <span>{isEn ? `Crop ${side} (%)` : `裁剪 ${side} (%)`}</span>
                          <input
                            type="number"
                            min={0}
                            max={45}
                            aria-label={`Crop ${side} (%)`}
                            className="mc-art-input"
                            value={cropRatioToPercent(selectedElement.crop?.[side])}
                            onChange={(e) => {
                              const pct = Math.max(0, Math.min(45, Number(e.target.value) || 0));
                              void updateSelectedElement({
                                crop: {
                                  top: normalizeCropRatio(selectedElement.crop?.top, 0.45),
                                  right: normalizeCropRatio(selectedElement.crop?.right, 0.45),
                                  bottom: normalizeCropRatio(selectedElement.crop?.bottom, 0.45),
                                  left: normalizeCropRatio(selectedElement.crop?.left, 0.45),
                                  [side]: pct / 100,
                                },
                              });
                            }}
                          />
                        </label>
                      ))}
                    </div>
                  </>
                )}

                {selectedElement.kind === "chart" && (
                  <label className="mc-ppt-field">
                    <span>{isEn ? "Chart Type" : "图表类型"}</span>
                    <select
                      className="mc-art-select"
                      value={selectedElement.chartType || "bar"}
                      onChange={(e) => void updateSelectedElement({ chartType: e.target.value as ArtifactChartType })}
                    >
                      {SUPPORTED_ARTIFACT_CHART_TYPES.map((ct) => (
                        <option key={ct} value={ct}>{ct}</option>
                      ))}
                    </select>
                  </label>
                )}

                <div className="mc-ppt-field-grid">
                  <label className="mc-ppt-field">
                    <span>{isEn ? "Border style" : "边框样式"}</span>
                    <select
                      className="mc-art-select"
                      value={selectedElement.border?.style || "none"}
                      onChange={(e) =>
                        void updateSelectedElement({
                          border: {
                            style: e.target.value as NonNullable<SlideElementRecord["border"]>["style"],
                            color: selectedElement.border?.color || "#2563eb",
                            width: selectedElement.border?.width ?? 2,
                          },
                        })
                      }
                    >
                      <option value="none">none</option>
                      <option value="solid">solid</option>
                      <option value="dashed">dashed</option>
                      <option value="dotted">dotted</option>
                      <option value="double">double</option>
                    </select>
                  </label>
                  <label className="mc-ppt-field">
                    <span>{isEn ? "Border width" : "边框宽度"}</span>
                    <input
                      type="number"
                      min={0}
                      max={16}
                      className="mc-art-input"
                      value={selectedElement.border?.width ?? 0}
                      onChange={(e) =>
                        void updateSelectedElement({
                          border: {
                            style: selectedElement.border?.style || "solid",
                            color: selectedElement.border?.color || "#2563eb",
                            width: Math.max(0, Math.min(16, Number(e.target.value) || 0)),
                          },
                        })
                      }
                    />
                  </label>
                </div>
              </>
            )}
          </aside>
        </div>

      {slideshowOpen && slideshowState && (
        <PresentationEditorSlideshow
          title={snapshot?.title || title || (isEn ? "Presentation" : "演示文稿")}
          slides={slides}
          currentSlideIndex={slideshowState.currentSlideIndex}
          aspectRatio={aspectRatio}
          withNotes={withNotes}
          fullscreen={fullscreen}
          isEn={isEn}
          onStep={(nextIdx) => void handleStepSlideshow(nextIdx)}
          onToggleNotes={() => setWithNotes((prev) => !prev)}
          onClose={() => void handleStopSlideshow()}
        />
      )}
    </>
  );
}
