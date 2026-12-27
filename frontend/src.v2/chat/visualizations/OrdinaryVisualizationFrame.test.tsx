/* @vitest-environment jsdom */

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OrdinaryVisualizationFrame } from "./OrdinaryVisualizationFrame";
import {
  OrdinaryVisualizationProvider,
  OrdinaryVisualizationSurface,
  useOrdinaryVisualizationSurface,
} from "./OrdinaryVisualizationSurface";
import { nativeVisualizationLabelsForLocale } from "./visualization-labels";
import type { VisualizationSandboxApi } from "./visualization-message-channel";
import { OrdinaryVisualizationRegistry, type OrdinaryVisualizationFrameRecord } from "./visualization-registry";
import { createVisualizationPromptCodec } from "./visualization-prompt-codec";

const { connect, loadState } = vi.hoisted(() => ({
  connect: vi.fn(),
  loadState: vi.fn(),
}));
vi.mock("./visualization-message-channel", () => ({ connectVisualizationSandbox: connect }));
vi.mock("./visualization-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./visualization-service")>();
  return {
    ...actual,
    loadVisualizationState: loadState,
    saveVisualizationState: vi.fn(async () => ({ ok: true as const })),
    saveVisualizationInteraction: vi.fn(async () => ({ ok: true as const })),
  };
});

const flush = async () => { for (let index = 0; index < 12; index++) await Promise.resolve(); };

const testPromptCodec = createVisualizationPromptCodec({
  locale: "en-US",
  openExternal: async () => true,
});

function makeApi() {
  const request = vi.fn(async () => undefined);
  const api: VisualizationSandboxApi = {
    navigate: request, notifyMcpAppsHostContext: request, notifyMcpAppsToolCancelled: request,
    notifyMcpAppsToolInput: request, notifyMcpAppsToolResult: request, setAdditionalGlobals: request,
    setSafeArea: request, setTheme: request, setWidgetData: request, setWidgetView: request,
    requestMcpAppsResourceTeardown: request,
    runWidgetCode: vi.fn(async function* () {
      yield { type: "environment_status", status: 2 };
      yield { type: "run_complete", wasFatalError: false };
    }),
  };
  return api;
}

function makeRecord(overrides: Partial<OrdinaryVisualizationFrameRecord> = {}): OrdinaryVisualizationFrameRecord {
  const fragment = "<section>Dashboard fixture</section>";
  return {
    sandboxId: "visualization-1111222233334444",
    heightCacheKey: "visualization-1111222233334444",
    anchor: null,
    surfaceId: "main",
    fragment,
    fragmentData: { path: "/workspace/dash.html", contents: fragment, mtimeMs: 1 },
    stateIdentity: { hostId: "local", threadId: "t1", path: "/workspace/dash.html" },
    file: "dash.html",
    readError: null,
    owner: {
      sessionId: "s1",
      displayThreadId: "t1",
      displayHostId: "local",
      sourceThreadId: "t1",
      turnId: "turn-1",
    },
    retentionKey: "rk-dash-1",
    title: "Dashboard",
    variant: "inline",
    isWide: true,
    isStreaming: false,
    allowInteractions: true,
    isActive: true,
    locale: "en-US",
    windowZoom: 1,
    theme: "light",
    styleVariables: { "--page-content-inline-inset": "8px" },
    desktop: {
      prepare: vi.fn(async value => ({
        ...value,
        id: value.sandboxId,
        origin: `minicode-visualization://${value.sandboxId}`,
        src: `minicode-visualization://${value.sandboxId}/bootstrap`,
        partition: `visualization:${value.sandboxId}`,
      })),
      release: vi.fn(async () => undefined),
      consumeUserGesture: vi.fn(async () => true),
    },
    sender: vi.fn(async () => undefined),
    openExternal: vi.fn(),
    download: vi.fn(async () => undefined),
    securityViolation: vi.fn(),
    diagnostic: vi.fn(),
    presentation: {
      labels: nativeVisualizationLabelsForLocale("en-US"),
      promptCodec: testPromptCodec,
      chromeVariables: {},
      windowChrome: { platform: "mac", rightWindowControls: false, compactWindow: false },
      sendRepair: null,
    },
    ...overrides,
  };
}

describe("OrdinaryVisualizationSurface & OrdinaryVisualizationFrame dashboard wiring", () => {
  beforeEach(() => {
    connect.mockReset();
    loadState.mockReset();
    loadState.mockResolvedValue(null);
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
      unobserve() {}
    });
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("propagates and merges optional dashboard callbacks through OrdinaryVisualizationSurface", () => {
    const onDashboardPainted = vi.fn();
    const onDashboardView = vi.fn();
    const onDashboardTabLabels = vi.fn();
    let captured: ReturnType<typeof useOrdinaryVisualizationSurface> = null;

    function Probe() {
      captured = useOrdinaryVisualizationSurface();
      return null;
    }

    render(
      <OrdinaryVisualizationProvider active>
        <OrdinaryVisualizationSurface
          id="parent"
          threadId="t1"
          active
          dashboard={{ onDashboardPainted, onDashboardView }}
        >
          <OrdinaryVisualizationSurface
            id="child"
            threadId="t1"
            active
            dashboard={{ onDashboardTabLabels }}
          >
            <Probe />
          </OrdinaryVisualizationSurface>
        </OrdinaryVisualizationSurface>
      </OrdinaryVisualizationProvider>,
    );

    expect(captured?.surface.dashboard?.onDashboardPainted).toBe(onDashboardPainted);
    expect(captured?.surface.dashboard?.onDashboardView).toBe(onDashboardView);
    expect(captured?.surface.dashboard?.onDashboardTabLabels).toBe(onDashboardTabLabels);
  });

  it("preserves callers without dashboard prop and forwards optional dashboard overrides to VisualizationFrameController", async () => {
    let handlers: Record<string, (this: { signal: AbortSignal }, ...args: unknown[]) => unknown> = {};
    connect.mockImplementation(async (req: { handlers: typeof handlers }) => {
      handlers = req.handlers;
      return makeApi();
    });

    const registry = new OrdinaryVisualizationRegistry();
    const recordPainted = vi.fn();
    const overridePainted = vi.fn();
    const onDashboardTabLabels = vi.fn();
    const record = makeRecord({
      onDashboardPainted: recordPainted,
      dashboardDocumentState: () => ({ dashboardVisible: true, dashboardSourcesOpen: true }),
    });

    const view = render(
      <OrdinaryVisualizationFrame
        record={record}
        registry={registry}
        isActive
        dashboard={{ onDashboardPainted: overridePainted, onDashboardTabLabels }}
      />,
    );
    await act(async () => { await flush(); });
    await act(async () => {
      await handlers.callTool.call({ signal: new AbortController().signal }, "__codex_inline_visualization_height__", { height: 200, width: 400 });
      await flush();
    });

    await act(async () => {
      await handlers.callTool.call({ signal: new AbortController().signal }, "__codex_dashboard_painted__", {});
      await handlers.callTool.call(
        { signal: new AbortController().signal },
        "__codex_dashboard_source_tab_labels__",
        { labels: [{ value: "overview", label: "Overview" }] },
      );
    });

    expect(overridePainted).toHaveBeenCalledTimes(1);
    expect(recordPainted).not.toHaveBeenCalled();
    expect(onDashboardTabLabels).toHaveBeenCalledWith([{ value: "overview", label: "Overview" }]);

    // Re-render without dashboard prop falls back to record's callback cleanly without breaking
    view.rerender(
      <OrdinaryVisualizationFrame record={record} registry={registry} isActive />,
    );
    await act(async () => {
      await handlers.callTool.call({ signal: new AbortController().signal }, "__codex_dashboard_painted__", {});
    });
    expect(recordPainted).toHaveBeenCalledTimes(1);
    expect(overridePainted).toHaveBeenCalledTimes(1);
  });

  it("wires mcpAppSandbox.copyDashboardChart and visualizationSandbox.setLifecycle onto runtime.sandbox when provided and omits them in browser mode", async () => {
    const prevRuntime = window.__MINICODE_RUNTIME__;
    const copyCalls: Array<{ receiver: unknown; identity: { sandboxId: string; initId: string }; bytes: Uint8Array }> = [];
    const lifecycleCalls: Array<{ receiver: unknown; id: string; state: "frozen" | "active" }> = [];
    const mcpAppSandbox = {
      prepare: vi.fn(),
      release: vi.fn(),
      clearData: vi.fn(),
      copyDashboardChart: vi.fn(async function (this: unknown, identity: { sandboxId: string; initId: string }, bytes: Uint8Array) {
        copyCalls.push({ receiver: this, identity, bytes });
        return true;
      }),
    };
    const visualizationSandbox = {
      registration: vi.fn(async () => ({ messagePorts: true, ordinaryVisualization: true })),
      prepare: vi.fn(() => new Promise(() => {})),
      release: vi.fn(async () => {}),
      consumeUserGesture: vi.fn(async () => false),
      setLifecycle: vi.fn(async function (this: unknown, id: string, state: "frozen" | "active") {
        lifecycleCalls.push({ receiver: this, id, state });
        return { ok: true, state };
      }),
    };
    const browserVisualizationSandbox = {
      registration: vi.fn(async () => ({ messagePorts: true, ordinaryVisualization: true })),
      prepare: vi.fn(() => new Promise(() => {})),
      release: vi.fn(async () => {}),
      consumeUserGesture: vi.fn(async () => false),
    };
    const setRuntime = (nativeExtras: boolean) => {
      window.__MINICODE_RUNTIME__ = {
        desktop: {
          platformInfo: { platform: "darwin" },
          openExternal: vi.fn(async () => true),
          saveFile: vi.fn(async () => {}),
          windowControls: {
            getState: vi.fn(async () => ({ isMaximized: false, isFullScreen: false, zoomFactor: 1 })),
            onStateChanged: vi.fn(() => () => {}),
          },
          visualizationSandbox: nativeExtras ? visualizationSandbox : browserVisualizationSandbox,
          ...(nativeExtras ? { mcpAppSandbox } : {}),
        } as never,
      };
    };

    try {
      setRuntime(true);
      let captured: ReturnType<typeof useOrdinaryVisualizationSurface> = null;
      function Probe() {
        captured = useOrdinaryVisualizationSurface();
        return null;
      }
      const view = render(
        <OrdinaryVisualizationProvider>
          <OrdinaryVisualizationSurface id="copy-probe" threadId="t1" active>
            <Probe />
          </OrdinaryVisualizationSurface>
        </OrdinaryVisualizationProvider>,
      );
      await act(async () => { await flush(); });
      expect(typeof captured?.sandbox?.copyDashboardChart).toBe("function");
      expect(typeof captured?.sandbox?.setLifecycle).toBe("function");
      const sample = new Uint8Array([1, 2, 3]);
      await expect(captured!.sandbox!.copyDashboardChart!({ sandboxId: "visualization-0123456789abcdef", initId: "init-1" }, sample)).resolves.toBe(true);
      expect(copyCalls).toEqual([{ receiver: mcpAppSandbox, identity: { sandboxId: "visualization-0123456789abcdef", initId: "init-1" }, bytes: sample }]);
      await expect(captured!.sandbox!.setLifecycle!("surface-uuid-1", "frozen")).resolves.toEqual({ ok: true, state: "frozen" });
      expect(lifecycleCalls).toEqual([{ receiver: visualizationSandbox, id: "surface-uuid-1", state: "frozen" }]);
      view.unmount();

      setRuntime(false);
      captured = null;
      const browserView = render(
        <OrdinaryVisualizationProvider>
          <OrdinaryVisualizationSurface id="copy-probe-browser" threadId="t1" active>
            <Probe />
          </OrdinaryVisualizationSurface>
        </OrdinaryVisualizationProvider>,
      );
      await act(async () => { await flush(); });
      expect(captured?.sandbox).not.toBeNull();
      expect(captured?.sandbox?.copyDashboardChart).toBeUndefined();
      expect(captured?.sandbox?.setLifecycle).toBeUndefined();
      browserView.unmount();
    } finally {
      window.__MINICODE_RUNTIME__ = prevRuntime;
    }
  });
});
