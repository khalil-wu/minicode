import { Bug, RefreshCw, Terminal, X } from "../lib/icons";
import { useEscapeKey, useFocusTrap } from "../hooks/useFocusTrap";
import { useWorkbenchFocusGuard } from "../hooks/useWorkbenchFocusGuard";
import { useI18n } from "../i18n";
import { openSettings, publishSettingsDeepLink } from "../lib/settings-navigation";
import { defaultDebugGpuTearing, type DebugGpuTearingPreferences } from "../lib/workbench-preferences";
import { useAppStore } from "../stores";
import { pushToast } from "./ToastContainer";

type GpuTearingKey = keyof DebugGpuTearingPreferences;

interface GpuToggleDescriptor {
  key: GpuTearingKey;
  attr: string;
  enTitle: string;
  zhTitle: string;
  enDesc: string;
  zhDesc: string;
}

const GPU_TEARING_TOGGLES: readonly GpuToggleDescriptor[] = [
  {
    key: "disableScrollFadeMask",
    attr: "data-debug-disable-scroll-fade-mask",
    enTitle: "Disable scroll fade masks",
    zhTitle: "禁用滚动渐变遮罩",
    enDesc: "Removes CSS mask-image gradients on scrollable panes to isolate compositor mask tearing.",
    zhDesc: "移除滚动容器上的 CSS mask-image 渐变遮罩，排查合成器遮罩撕裂问题。",
  },
  {
    key: "disableScrollFadeAnimation",
    attr: "data-debug-disable-scroll-fade-animation",
    enTitle: "Disable scroll fade animations",
    zhTitle: "禁用滚动渐隐动画",
    enDesc: "Disables smooth scrolling and scroll-linked fade timelines during fast wheel scrolling.",
    zhDesc: "禁用平滑滚动与滚动关联动画时间线，排查快速滚轮导致的画面撕裂。",
  },
  {
    key: "disableBackdropBlur",
    attr: "data-debug-disable-backdrop-blur",
    enTitle: "Disable backdrop blur",
    zhTitle: "禁用背景高斯模糊",
    enDesc: "Turns off CSS backdrop-filter blur across overlays and popovers to reduce GPU pass pressure.",
    zhDesc: "关闭浮层与菜单的 backdrop-filter 模糊效果，降低 GPU 合成负载。",
  },
  {
    key: "disableCssMotion",
    attr: "data-debug-disable-css-motion",
    enTitle: "Disable CSS transitions & animations",
    zhTitle: "禁用 CSS 过渡与动画",
    enDesc: "Neutralizes CSS transitions and keyframe animations across the renderer surface.",
    zhDesc: "全局停用渲染层 CSS 过渡与关键帧动画，隔离动画层闪烁问题。",
  },
  {
    key: "forceOpaqueRendererBackground",
    attr: "data-debug-force-opaque-background",
    enTitle: "Force opaque renderer background",
    zhTitle: "强制不透明渲染背景",
    enDesc: "Forces opaque solid backing layers on html/body/#root to bypass alpha-composited vibrancy.",
    zhDesc: "强制为根渲染表面使用不透明纯色背景，绕过透明窗口混合撕裂。",
  },
];

export function DebugSettingsTab({ active = true }: { active?: boolean }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const debugChromePages = useAppStore((s) => s.workbenchPreferences.debugChromePages);
  const debugGpuTearing = useAppStore((s) => s.workbenchPreferences.debugGpuTearing ?? defaultDebugGpuTearing);
  const setWorkbenchPreferences = useAppStore((s) => s.setWorkbenchPreferences);

  const toggleGpuFlag = (key: GpuTearingKey) => {
    setWorkbenchPreferences({
      debugGpuTearing: {
        ...debugGpuTearing,
        [key]: !debugGpuTearing[key],
      },
    });
  };

  const resetAllFlags = () => {
    setWorkbenchPreferences({
      debugChromePages: false,
      debugGpuTearing: { ...defaultDebugGpuTearing },
    });
    pushToast(isEn ? "Reset all debug overrides" : "已重置所有调试隔离开关", "info", 1800);
  };

  const activeIsolationCount = GPU_TEARING_TOGGLES.filter((item) => debugGpuTearing[item.key]).length;

  return (
    <div data-testid="debug-settings-tab" data-active={active ? "true" : "false"}>
      <section className="settings-group">
        <h3 className="settings-group-title">{isEn ? "Browser & Chromium diagnostics" : "浏览器与内核诊断"}</h3>
        <div className="settings-card">
          <div className="settings-row">
            <div className="settings-row-copy">
              <div className="settings-row-title">{isEn ? "Enable Chrome debug pages" : "启用 Chrome 调试页"}</div>
              <div className="settings-row-description">
                {isEn
                  ? "Allow navigating to internal chrome://gpu, chrome://flags, and compositor inspection views in embedded browser tabs."
                  : "允许在内置浏览器中打开 chrome://gpu、chrome://flags 等内部渲染诊断页面。"}
              </div>
            </div>
            <div className="settings-row-control">
              <button
                type="button"
                role="switch"
                className="settings-toggle"
                data-testid="debug-chrome-pages-toggle"
                aria-label={isEn ? "Enable Chrome debug pages" : "启用 Chrome 调试页"}
                aria-checked={debugChromePages}
                data-active={debugChromePages}
                disabled={!active}
                onClick={() => setWorkbenchPreferences({ debugChromePages: !debugChromePages })}
              >
                <span />
              </button>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-group">
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
          <h3 className="settings-group-title" style={{ margin: 0 }}>
            {isEn ? "GPU Tearing Debug" : "GPU 撕裂隔离调试"}
            {activeIsolationCount > 0 ? ` (${activeIsolationCount}/5)` : ""}
          </h3>
          <button
            type="button"
            className="settings-action-button"
            data-testid="debug-gpu-reset"
            disabled={!active || (activeIsolationCount === 0 && !debugChromePages)}
            onClick={resetAllFlags}
          >
            <RefreshCw size={13} /> {isEn ? "Reset all" : "全部重置"}
          </button>
        </div>
        <div className="settings-card">
          {GPU_TEARING_TOGGLES.map((item) => {
            const enabled = Boolean(debugGpuTearing[item.key]);
            const title = isEn ? item.enTitle : item.zhTitle;
            const desc = isEn ? item.enDesc : item.zhDesc;
            return (
              <div className="settings-row" key={item.key} data-debug-toggle={item.key}>
                <div className="settings-row-copy">
                  <div className="settings-row-title">{title}</div>
                  <div className="settings-row-description">{desc}</div>
                </div>
                <div className="settings-row-control">
                  <button
                    type="button"
                    role="switch"
                    className="settings-toggle"
                    data-testid={`debug-gpu-${item.key}`}
                    aria-label={title}
                    aria-checked={enabled}
                    data-active={enabled}
                    disabled={!active}
                    onClick={() => toggleGpuFlag(item.key)}
                  >
                    <span />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}

export function DebugModal({ onClose }: { onClose: () => void }) {
  const { locale } = useI18n();
  const isEn = locale === "en-US";
  const dialogRef = useFocusTrap(true);
  useWorkbenchFocusGuard(true);
  useEscapeKey(onClose, true, dialogRef);
  const conversationId = useAppStore((s) => s.conversationId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const appMode = useAppStore((s) => s.appMode);
  const isConnected = useAppStore((s) => s.isConnected);

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      data-testid="debug-modal"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? "Debug panel" : "调试面板"}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
        background: "var(--bg-overlay, rgba(0, 0, 0, 0.45))",
        zIndex: 9300,
      }}
    >
      <div
        className="settings-card"
        style={{
          width: "min(680px, 100%)",
          maxHeight: "85vh",
          overflow: "auto",
          padding: 20,
          display: "grid",
          gap: 14,
          background: "var(--surface-elevated, var(--bg-secondary))",
        }}
      >
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Bug size={18} />
            <h2 style={{ margin: 0, fontSize: 16 }}>{isEn ? "Developer Debug Panel" : "开发者调试面板"}</h2>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              className="settings-action-button"
              onClick={() => {
                onClose();
                publishSettingsDeepLink({ section: "general", subpath: "debug" });
                openSettings("general");
              }}
            >
              <Terminal size={13} /> {isEn ? "Open Debug Settings" : "打开调试设置页"}
            </button>
            <button type="button" className="settings-icon-button" aria-label={isEn ? "Close" : "关闭"} onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </header>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 8, fontSize: 12 }}>
          <div className="settings-card" style={{ padding: 10 }}>
            <div style={{ color: "var(--text-muted)" }}>{isEn ? "Connection" : "连接状态"}</div>
            <strong>{isConnected ? (isEn ? "Connected" : "已连接") : (isEn ? "Disconnected" : "未连接")}</strong>
          </div>
          <div className="settings-card" style={{ padding: 10 }}>
            <div style={{ color: "var(--text-muted)" }}>{isEn ? "App Mode" : "工作模式"}</div>
            <strong>{appMode}</strong>
          </div>
          <div className="settings-card" style={{ padding: 10 }}>
            <div style={{ color: "var(--text-muted)" }}>{isEn ? "Conversation" : "当前会话"}</div>
            <strong>{conversationId || "—"}</strong>
          </div>
          <div className="settings-card" style={{ padding: 10 }}>
            <div style={{ color: "var(--text-muted)" }}>{isEn ? "Workspace" : "工作区"}</div>
            <strong style={{ wordBreak: "break-all" }}>{workingDirectory || "—"}</strong>
          </div>
        </div>

        <DebugSettingsTab active />
      </div>
    </div>
  );
}
