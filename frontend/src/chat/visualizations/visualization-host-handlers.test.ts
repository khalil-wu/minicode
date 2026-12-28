import { describe, expect, it, vi } from "vitest";
import {
  createVisualizationHostHandlers,
  dashboardCopyImageSchema,
  dashboardEditGestureSchema,
  dashboardLayoutChangeSchema,
  dashboardRefreshSchema,
  dashboardSourceInspectionSchema,
  dashboardSourceNamesSchema,
  dashboardSourcesGuestActionSchema,
  dashboardSourceTabLabelsSchema,
  dashboardTextEditsSchema,
  type DashboardSandboxDocumentState,
  type VisualizationHostContext,
} from "./visualization-host-handlers";

function makeContext(overrides: Partial<VisualizationHostContext> = {}) {
  const controller = new AbortController();
  const unexpected = () => {
    throw new Error("Unexpected visualization host callback");
  };
  const context: VisualizationHostContext = {
    identity: {
      sandboxId: "visualization-2222333344445555",
      initId: "dash-init",
      origin: "https://dash-fixture.test",
      src: "https://dash-fixture.test/",
      partition: "dash-fixture",
    },
    owner: { backend: "local", sessionId: "session-1", threadId: "thread-1" } as VisualizationHostContext["owner"],
    statePath: "viz-state.json",
    widgetId: "widget-1",
    downloadCapability: "cap-1",
    signal: controller.signal,
    allowInteractions: () => true,
    active: () => true,
    hasFollowUpTarget: () => false,
    consumeNativeGesture: vi.fn(async () => true),
    heightMeasured: unexpected,
    documentReady: vi.fn(),
    reportError: unexpected,
    requestDisplayMode: unexpected,
    openExternal: unexpected,
    download: unexpected,
    confirmFollowUp: unexpected,
    sendFollowUp: unexpected,
    inputMethod: unexpected,
    clicked: unexpected,
    hover: unexpected,
    previewKey: unexpected,
    securityViolation: unexpected,
    ...overrides,
  };
  return {
    controller,
    context,
    handlers: createVisualizationHostHandlers(context),
    callTool: (name: string, args: unknown) =>
      createVisualizationHostHandlers(context).callTool.call(
        { signal: controller.signal },
        name,
        args,
      ),
  };
}

describe("dashboard host handlers (upstream webview.asar parity)", () => {
  it("preserves existing inline visualization ready and unknown-tool behavior", async () => {
    const documentReady = vi.fn();
    const { controller, handlers } = makeContext({ documentReady });
    await expect(
      handlers.callTool.call({ signal: controller.signal }, "__codex_inline_visualization_ready__", {}),
    ).resolves.toEqual({});
    expect(documentReady).toHaveBeenCalledTimes(1);
    await expect(
      handlers.callTool.call({ signal: controller.signal }, "__codex_unknown_tool__", {}),
    ).rejects.toThrow("Inline visualizations cannot call tools");
  });

  describe("__codex_dashboard_layout_change__", () => {
    const validLayout = [{ id: "revenue", row: 0, span: 6, height: 240 }];

    it("accepts valid layout when edit mode, resetKey, gesture, and callback succeed", async () => {
      const state: DashboardSandboxDocumentState = {
        dashboardVisible: true,
        dashboardAnnotateMode: false,
        dashboardEditMode: true,
        dashboardLayoutResetKey: "rk-1",
      };
      const consumeDashboardEditGesture = vi.fn(() => true);
      const onDashboardLayoutChange = vi.fn(() => true);
      const { controller, handlers } = makeContext({
        dashboardDocumentState: () => state,
        consumeDashboardEditGesture,
        onDashboardLayoutChange,
      });

      await expect(
        handlers.callTool.call(
          { signal: controller.signal },
          "__codex_dashboard_layout_change__",
          { resetKey: "rk-1", layout: validLayout },
        ),
      ).resolves.toEqual({});
      expect(consumeDashboardEditGesture).toHaveBeenCalledWith("layout", "rk-1");
      expect(onDashboardLayoutChange).toHaveBeenCalledWith(validLayout);
    });

    it("rejects mismatched resetKey, missing edit gesture, annotate/non-edit modes, and callback false", async () => {
      let state: DashboardSandboxDocumentState = {
        dashboardVisible: true,
        dashboardAnnotateMode: false,
        dashboardEditMode: true,
        dashboardLayoutResetKey: "rk-1",
      };
      let allowGesture = true;
      let acceptLayout = true;
      const onDashboardLayoutChange = vi.fn(() => acceptLayout);
      const { controller, handlers } = makeContext({
        dashboardDocumentState: () => state,
        consumeDashboardEditGesture: () => allowGesture,
        onDashboardLayoutChange,
      });
      const call = (args: unknown) =>
        handlers.callTool.call({ signal: controller.signal }, "__codex_dashboard_layout_change__", args);

      await expect(call({ resetKey: "wrong", layout: validLayout })).rejects.toThrow(
        "Inline visualizations cannot call tools",
      );

      allowGesture = false;
      await expect(call({ resetKey: "rk-1", layout: validLayout })).rejects.toThrow(
        "Inline visualizations cannot call tools",
      );
      allowGesture = true;

      state = { ...state, dashboardEditMode: false };
      await expect(call({ resetKey: "rk-1", layout: validLayout })).rejects.toThrow(
        "Inline visualizations cannot call tools",
      );

      state = { ...state, dashboardEditMode: true, dashboardAnnotateMode: true };
      await expect(call({ resetKey: "rk-1", layout: validLayout })).rejects.toThrow(
        "Inline visualizations cannot call tools",
      );

      state = { ...state, dashboardAnnotateMode: false, dashboardVisible: false };
      await expect(call({ resetKey: "rk-1", layout: validLayout })).rejects.toThrow(
        "Inline visualizations cannot call tools",
      );

      state = { ...state, dashboardVisible: true };
      acceptLayout = false;
      await expect(call({ resetKey: "rk-1", layout: validLayout })).rejects.toThrow(
        "Inline visualizations cannot call tools",
      );
    });

    it("enforces strict upstream j7Qr Zod schema constraints", () => {
      expect(dashboardLayoutChangeSchema.safeParse({ resetKey: "rk-1", layout: validLayout }).success).toBe(true);
      // extra key rejected
      expect(
        dashboardLayoutChangeSchema.safeParse({ resetKey: "rk-1", layout: validLayout, extra: 1 }).success,
      ).toBe(false);
      // height must be multiple of 24 and <= 792
      expect(
        dashboardLayoutChangeSchema.safeParse({
          resetKey: "rk-1",
          layout: [{ id: "a", row: 0, span: 6, height: 250 }],
        }).success,
      ).toBe(false);
      expect(
        dashboardLayoutChangeSchema.safeParse({
          resetKey: "rk-1",
          layout: [{ id: "a", row: 0, span: 6, height: 816 }],
        }).success,
      ).toBe(false);
      // span must be 1..12
      expect(
        dashboardLayoutChangeSchema.safeParse({
          resetKey: "rk-1",
          layout: [{ id: "a", row: 0, span: 13, height: 24 }],
        }).success,
      ).toBe(false);
      expect(
        dashboardLayoutChangeSchema.safeParse({
          resetKey: "rk-1",
          layout: [{ id: "a", row: -1, span: 6, height: 24 }],
        }).success,
      ).toBe(false);
      // serialized byte length must be <= 16,384
      const huge = Array.from({ length: 400 }, (_, i) => ({
        id: `block-${i}-${"x".repeat(40)}`,
        row: i,
        span: 6,
        height: 24,
      }));
      expect(dashboardLayoutChangeSchema.safeParse({ resetKey: "rk-1", layout: huge }).success).toBe(false);
    });
  });

  describe("__codex_dashboard_source_tab_labels__", () => {
    const validLabels = {
      labels: [
        { value: "overview", label: "Overview" },
        { value: "details", label: "Details" },
      ],
    };

    it("delivers validated labels only when visible and sources drawer is open", async () => {
      let state: DashboardSandboxDocumentState = { dashboardVisible: true, dashboardSourcesOpen: true };
      const onDashboardTabLabels = vi.fn();
      const { controller, handlers } = makeContext({
        dashboardDocumentState: () => state,
        onDashboardTabLabels,
      });
      const call = (args: unknown) =>
        handlers.callTool.call({ signal: controller.signal }, "__codex_dashboard_source_tab_labels__", args);

      await expect(call(validLabels)).resolves.toEqual({});
      expect(onDashboardTabLabels).toHaveBeenCalledWith(validLabels.labels);

      state = { dashboardVisible: true, dashboardSourcesOpen: false };
      await expect(call(validLabels)).rejects.toThrow("Inline visualizations cannot call tools");

      state = { dashboardVisible: false, dashboardSourcesOpen: true };
      await expect(call(validLabels)).rejects.toThrow("Inline visualizations cannot call tools");

      state = { dashboardVisible: true, dashboardSourcesOpen: true };
      await expect(call({ labels: validLabels.labels, extra: true })).rejects.toThrow(
        "Inline visualizations cannot call tools",
      );
      expect(onDashboardTabLabels).toHaveBeenCalledTimes(1);
    });

    it("enforces strict upstream N4jN label array bounds", () => {
      expect(dashboardSourceTabLabelsSchema.safeParse({ labels: [] }).success).toBe(true);
      expect(dashboardSourceTabLabelsSchema.safeParse({ labels: [{ value: "", label: "x" }] }).success).toBe(false);
      expect(
        dashboardSourceTabLabelsSchema.safeParse({
          labels: Array.from({ length: 129 }, (_, i) => ({ value: `v${i}`, label: `l${i}` })),
        }).success,
      ).toBe(false);
    });
  });

  describe("__codex_dashboard_source_inspection__", () => {
    const validInspection = {
      selection: {
        kind: "block" as const,
        id: "rev-chart",
        refresh: { retrieve: "sales", revision: 2 },
      },
      blocks: [
        { id: "rev-chart", title: "Revenue", description: "Monthly total", sources: ["sales"] },
      ],
      metadata: [
        { name: "sales", title: "Sales Table", rows: "120" },
      ],
    };

    it("validates payload, requires native gesture, and re-checks state after gesture resolves", async () => {
      let state: DashboardSandboxDocumentState = {
        dashboardSourcePanel: true,
        dashboardVisible: true,
        dashboardAnnotateMode: false,
      };
      let resolveGesture: ((ok: boolean) => void) | undefined;
      const consumeNativeGesture = vi.fn(
        () => new Promise<boolean>(resolve => { resolveGesture = resolve; }),
      );
      const onDashboardSourceInspection = vi.fn();
      const { controller, handlers } = makeContext({
        dashboardDocumentState: () => state,
        consumeNativeGesture,
        onDashboardSourceInspection,
      });
      const call = (args: unknown) =>
        handlers.callTool.call({ signal: controller.signal }, "__codex_dashboard_source_inspection__", args);

      // Happy path
      const pendingOk = call(validInspection);
      resolveGesture!(true);
      await expect(pendingOk).resolves.toEqual({});
      expect(onDashboardSourceInspection).toHaveBeenCalledWith(validInspection);

      // TOCTOU guard: state flips to annotate mode while awaiting gesture
      const pendingStale = call(validInspection);
      state = { ...state, dashboardAnnotateMode: true };
      resolveGesture!(true);
      await expect(pendingStale).rejects.toThrow("Inline visualizations cannot call tools");
      expect(onDashboardSourceInspection).toHaveBeenCalledTimes(1);

      // Gesture rejected
      state = { ...state, dashboardAnnotateMode: false };
      const pendingDenied = call(validInspection);
      resolveGesture!(false);
      await expect(pendingDenied).rejects.toThrow("Inline visualizations cannot call tools");
      expect(onDashboardSourceInspection).toHaveBeenCalledTimes(1);

      // Invalid payload does not even consume gesture
      const callsBefore = consumeNativeGesture.mock.calls.length;
      await expect(
        call({ ...validInspection, extra: true }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      expect(consumeNativeGesture).toHaveBeenCalledTimes(callsBefore);
    });

    it("enforces strict upstream N4jN inspection schema constraints", () => {
      expect(dashboardSourceInspectionSchema.safeParse(validInspection).success).toBe(true);
      expect(
        dashboardSourceInspectionSchema.safeParse({
          selection: { kind: "all" },
          blocks: [],
        }).success,
      ).toBe(true);
      expect(
        dashboardSourceInspectionSchema.safeParse({
          selection: { kind: "source", id: "sales", requestAccess: true },
          blocks: [],
        }).success,
      ).toBe(true);
      expect(
        dashboardSourceInspectionSchema.safeParse({
          selection: { kind: "block", id: "rev", refresh: { retrieve: "sales", revision: 0 } },
          blocks: [],
        }).success,
      ).toBe(false);
      expect(
        dashboardSourceInspectionSchema.safeParse({
          selection: { kind: "invalid" },
          blocks: [],
        }).success,
      ).toBe(false);
    });

    it("rejects source tab labels and inspection when allowInteractions is false", async () => {
      const state: DashboardSandboxDocumentState = {
        dashboardVisible: true,
        dashboardSourcesOpen: true,
        dashboardSourcePanel: true,
        dashboardAnnotateMode: false,
      };
      const onDashboardTabLabels = vi.fn();
      const onDashboardSourceInspection = vi.fn();
      const { callTool } = makeContext({
        allowInteractions: () => false,
        dashboardDocumentState: () => state,
        onDashboardTabLabels,
        onDashboardSourceInspection,
      });

      await expect(
        callTool("__codex_dashboard_source_tab_labels__", {
          labels: [{ value: "overview", label: "Overview" }],
        }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      await expect(
        callTool("__codex_dashboard_source_inspection__", {
          selection: { kind: "all" },
          blocks: [],
        }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      expect(onDashboardTabLabels).not.toHaveBeenCalled();
      expect(onDashboardSourceInspection).not.toHaveBeenCalled();
    });
  });

  describe("__codex_dashboard_edit_gesture__", () => {
    it("records gesture only with matching capability, resetKey, ready edit mode, and valid schema", async () => {
      let state: DashboardSandboxDocumentState = {
        dashboardVisible: true,
        dashboardAnnotateMode: false,
        dashboardEditMode: true,
        dashboardLayoutResetKey: "rk-1",
      };
      let ready = true;
      let allow = true;
      const recordDashboardEditGesture = vi.fn(() => true);
      const { callTool } = makeContext({
        downloadCapability: "cap-1",
        allowInteractions: () => allow,
        isDashboardReady: () => ready,
        dashboardDocumentState: () => state,
        recordDashboardEditGesture,
      });

      await expect(
        callTool("__codex_dashboard_edit_gesture__", {
          capability: "cap-1",
          action: "layout",
          resetKey: "rk-1",
        }),
      ).resolves.toEqual({});
      expect(recordDashboardEditGesture).toHaveBeenCalledWith("layout", "rk-1");

      // Wrong capability
      await expect(
        callTool("__codex_dashboard_edit_gesture__", {
          capability: "wrong",
          action: "layout",
          resetKey: "rk-1",
        }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      // Mismatched resetKey
      await expect(
        callTool("__codex_dashboard_edit_gesture__", {
          capability: "cap-1",
          action: "layout",
          resetKey: "rk-other",
        }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      // Not ready
      ready = false;
      await expect(
        callTool("__codex_dashboard_edit_gesture__", {
          capability: "cap-1",
          action: "controls",
          resetKey: "rk-1",
        }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      ready = true;

      // Read-only
      allow = false;
      await expect(
        callTool("__codex_dashboard_edit_gesture__", {
          capability: "cap-1",
          action: "layout",
          resetKey: "rk-1",
        }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      allow = true;

      // Annotate mode blocks edit gesture
      state = { ...state, dashboardAnnotateMode: true };
      await expect(
        callTool("__codex_dashboard_edit_gesture__", {
          capability: "cap-1",
          action: "layout",
          resetKey: "rk-1",
        }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      expect(recordDashboardEditGesture).toHaveBeenCalledTimes(1);
    });

    it("enforces strict upstream rQ schema constraints", () => {
      expect(
        dashboardEditGestureSchema.safeParse({
          capability: "cap-1",
          action: "controls",
          resetKey: "rk-1",
        }).success,
      ).toBe(true);
      expect(
        dashboardEditGestureSchema.safeParse({
          capability: "cap-1",
          action: "delete",
          resetKey: "rk-1",
        }).success,
      ).toBe(false);
      expect(
        dashboardEditGestureSchema.safeParse({
          capability: "cap-1",
          action: "layout",
          resetKey: "rk-1",
          extra: true,
        }).success,
      ).toBe(false);
    });
  });

  describe("__codex_dashboard_view__", () => {
    it("returns structured progress for declared bindings only and notifies onDashboardView", async () => {
      let state: DashboardSandboxDocumentState = { dashboardVisible: true };
      let ready = true;
      const progress = { useful: true, sources: { sales: { state: "ready" } } };
      const getDashboardViewProgress = vi.fn(() => progress);
      const onDashboardView = vi.fn();
      const { callTool } = makeContext({
        isDashboardReady: () => ready,
        dashboardDocumentState: () => state,
        dashboardBindings: { sales: { type: "file", path: "./sales.csv" } },
        dashboardSources: { getDashboardViewProgress },
        onDashboardView,
      });

      await expect(
        callTool("__codex_dashboard_view__", { names: ["sales"] }),
      ).resolves.toEqual({
        structuredContent: progress,
        content: [],
      });
      expect(getDashboardViewProgress).toHaveBeenCalledWith(["sales"]);
      expect(onDashboardView).toHaveBeenCalledWith(progress);

      // Undeclared binding or inherited Object prototype key must be rejected
      await expect(
        callTool("__codex_dashboard_view__", { names: ["missing"] }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      await expect(
        callTool("__codex_dashboard_view__", { names: ["toString"] }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      // Null progress rejects
      getDashboardViewProgress.mockReturnValueOnce(null as never);
      await expect(
        callTool("__codex_dashboard_view__", { names: ["sales"] }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      // Not ready or hidden rejects
      ready = false;
      await expect(
        callTool("__codex_dashboard_view__", { names: ["sales"] }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      ready = true;
      state = { dashboardVisible: false };
      await expect(
        callTool("__codex_dashboard_view__", { names: ["sales"] }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      expect(onDashboardView).toHaveBeenCalledTimes(1);
    });

    it("enforces strict upstream rJ schema constraints", () => {
      expect(dashboardSourceNamesSchema.safeParse({ names: ["sales"] }).success).toBe(true);
      expect(dashboardSourceNamesSchema.safeParse({ names: [""] }).success).toBe(false);
      expect(dashboardSourceNamesSchema.safeParse({ names: ["sales"], extra: 1 }).success).toBe(false);
      expect(
        dashboardSourceNamesSchema.safeParse({
          names: Array.from({ length: 257 }, (_, i) => `s${i}`),
        }).success,
      ).toBe(false);
    });
  });

  describe("__codex_dashboard_painted__", () => {
    it("invokes dashboardPainted and resolves empty object", async () => {
      const dashboardPainted = vi.fn();
      const { callTool } = makeContext({ dashboardPainted });
      await expect(callTool("__codex_dashboard_painted__", {})).resolves.toEqual({});
      expect(dashboardPainted).toHaveBeenCalledTimes(1);
    });
  });

  describe("__codex_dashboard_copy_image__", () => {
    const pngBlob = (size = 16) => new Blob([new Uint8Array(size).fill(1)], { type: "image/png" });

    it("copies via copyDashboardChart when provided and enforces capability & mode gates", async () => {
      let state: DashboardSandboxDocumentState = { dashboardVisible: true, dashboardAnnotateMode: false };
      let ready = true;
      const copyDashboardChart = vi.fn(async () => true);
      const notifyImageCopied = vi.fn();
      const { callTool } = makeContext({
        downloadCapability: "cap-copy",
        isDashboardReady: () => ready,
        dashboardDocumentState: () => state,
        copyDashboardChart,
        notifyImageCopied,
      });

      await expect(
        callTool("__codex_dashboard_copy_image__", { capability: "cap-copy", blob: pngBlob(8) }),
      ).resolves.toEqual({ structuredContent: { copied: true }, content: [] });
      expect(copyDashboardChart).toHaveBeenCalledTimes(1);
      expect(notifyImageCopied).toHaveBeenCalledTimes(1);

      // Reject wrong capability
      await expect(
        callTool("__codex_dashboard_copy_image__", { capability: "wrong", blob: pngBlob(8) }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      // Reject annotate mode
      state = { dashboardVisible: true, dashboardAnnotateMode: true };
      await expect(
        callTool("__codex_dashboard_copy_image__", { capability: "cap-copy", blob: pngBlob(8) }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      state = { dashboardVisible: true, dashboardAnnotateMode: false };

      // Reject not ready
      ready = false;
      await expect(
        callTool("__codex_dashboard_copy_image__", { capability: "cap-copy", blob: pngBlob(8) }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      ready = true;

      // Return copied: false if copyDashboardChart throws
      copyDashboardChart.mockRejectedValueOnce(new Error("clipboard denied"));
      await expect(
        callTool("__codex_dashboard_copy_image__", { capability: "cap-copy", blob: pngBlob(8) }),
      ).resolves.toEqual({ structuredContent: { copied: false }, content: [] });
      expect(notifyImageCopied).toHaveBeenCalledTimes(1);
    });

    it("falls back to navigator.clipboard.write gated by consumeNativeGesture", async () => {
      const write = vi.fn(async () => undefined);
      const origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      const origClipboardItem = globalThis.ClipboardItem;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
      class MockClipboardItem {
        constructor(readonly items: Record<string, Blob>) {}
      }
      globalThis.ClipboardItem = MockClipboardItem as unknown as typeof ClipboardItem;
      try {
        const consumeNativeGesture = vi.fn(async () => true);
        const notifyImageCopied = vi.fn();
        const { callTool } = makeContext({
          downloadCapability: "cap-copy",
          dashboardDocumentState: () => ({ dashboardVisible: true, dashboardAnnotateMode: false }),
          consumeNativeGesture,
          notifyImageCopied,
        });
        await expect(
          callTool("__codex_dashboard_copy_image__", { capability: "cap-copy", blob: pngBlob(4) }),
        ).resolves.toEqual({ structuredContent: { copied: true }, content: [] });
        expect(consumeNativeGesture).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledTimes(1);
        expect(notifyImageCopied).toHaveBeenCalledTimes(1);

        consumeNativeGesture.mockResolvedValueOnce(false);
        await expect(
          callTool("__codex_dashboard_copy_image__", { capability: "cap-copy", blob: pngBlob(4) }),
        ).rejects.toThrow("Inline visualizations cannot call tools");
      } finally {
        if (origClipboard) Object.defineProperty(navigator, "clipboard", origClipboard);
        else delete (navigator as { clipboard?: unknown }).clipboard;
        globalThis.ClipboardItem = origClipboardItem;
      }
    });

    it("enforces strict upstream rG schema constraints", () => {
      expect(dashboardCopyImageSchema.safeParse({ capability: "c", blob: pngBlob(1) }).success).toBe(true);
      expect(dashboardCopyImageSchema.safeParse({ capability: "c", blob: pngBlob(0) }).success).toBe(false);
      expect(
        dashboardCopyImageSchema.safeParse({
          capability: "c",
          blob: new Blob(["x"], { type: "image/jpeg" }),
        }).success,
      ).toBe(false);
      expect(
        dashboardCopyImageSchema.safeParse({ capability: "c", blob: pngBlob(1), extra: true }).success,
      ).toBe(false);
    });
  });

  describe("__codex_dashboard_sources__", () => {
    it("enforces upstream editBlock, key, asset load, ready, and refresh gesture gates", async () => {
      const state: DashboardSandboxDocumentState = {
        dashboardVisible: true,
        dashboardAnnotateMode: false,
        dashboardEditMode: true,
        dashboardSourcePanel: true,
        dashboardSourcesOpen: true,
        dashboardSourcesKey: 7,
        dashboardSourcesOpenKey: 9,
      };
      const onDashboardSourcesGuestAction = vi.fn(() => true);
      const loadDashboardSourcesAsset = vi.fn(async (asset?: "highlighter") => ({
        script: asset === "highlighter" ? "hl" : "guest",
      }));
      const consumeNativeGesture = vi.fn(async () => true);
      const { callTool } = makeContext({
        dashboardDocumentState: () => state,
        onDashboardSourcesGuestAction,
        loadDashboardSourcesAsset,
        consumeNativeGesture,
      });

      // editBlock checks dashboardSourcesOpenKey
      await expect(callTool("__codex_dashboard_sources__", { action: "editBlock", key: 9 })).resolves.toEqual({});
      await expect(
        callTool("__codex_dashboard_sources__", { action: "editBlock", key: 7 }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      // load returns structured asset payload
      await expect(
        callTool("__codex_dashboard_sources__", { action: "load", key: 7, asset: "highlighter" }),
      ).resolves.toEqual({ structuredContent: { script: "hl" }, content: [] });
      expect(loadDashboardSourcesAsset).toHaveBeenCalledWith("highlighter");

      // ready resolves after rAF
      await expect(callTool("__codex_dashboard_sources__", { action: "ready", key: 7 })).resolves.toEqual({});

      // refresh requires native gesture
      await expect(
        callTool("__codex_dashboard_sources__", { action: "refresh", key: 7, name: "sales" }),
      ).resolves.toEqual({});
      expect(consumeNativeGesture).toHaveBeenCalledTimes(1);

      consumeNativeGesture.mockResolvedValueOnce(false);
      await expect(
        callTool("__codex_dashboard_sources__", { action: "refresh", key: 7, name: "sales" }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      // wrong key rejected
      await expect(
        callTool("__codex_dashboard_sources__", { action: "selectBlock", key: 99, id: "b1" }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      // direct action allowed
      await expect(
        callTool("__codex_dashboard_sources__", { action: "selectBlock", key: 7, id: null }),
      ).resolves.toEqual({});
    });

    it("enforces strict upstream N4jN h schema and drops malformed lineage safely", () => {
      const ok = dashboardSourcesGuestActionSchema.safeParse({
        action: "ready",
        key: 1,
        lineage: { nodes: "bad" },
      });
      expect(ok.success).toBe(true);
      if (ok.success && ok.data.action === "ready") expect(ok.data.lineage).toBeUndefined();

      expect(dashboardSourcesGuestActionSchema.safeParse({ action: "resize", key: 1, width: -5 }).success).toBe(false);
      expect(dashboardSourcesGuestActionSchema.safeParse({ action: "failed", key: 0 }).success).toBe(false);
      expect(dashboardSourcesGuestActionSchema.safeParse({ action: "unknown", key: 1 }).success).toBe(false);
      expect(dashboardSourcesGuestActionSchema.safeParse({ action: "failed", key: 1, extra: true }).success).toBe(false);
    });
  });

  describe("__codex_dashboard_source_demand__ and __codex_dashboard_refresh__", () => {
    it("forwards declared bindings demand (including version queries) and refresh requests", async () => {
      let allow = false;
      const setDashboardDemand = vi.fn();
      const requestDashboardRefresh = vi.fn(() => true);
      const { callTool } = makeContext({
        allowInteractions: () => allow,
        dashboardVersionQueries: true,
        dashboardDocumentState: () => ({ dashboardVisible: true }),
        dashboardBindings: { sales: { type: "file", path: "./sales.csv" } },
        dashboardSources: {
          getDashboardViewProgress: () => null,
          setDashboardDemand,
          requestDashboardRefresh,
        },
      });

      // Read-only historical version query allowed for source_demand only
      await expect(callTool("__codex_dashboard_source_demand__", { names: ["sales"] })).resolves.toEqual({});
      expect(setDashboardDemand).toHaveBeenCalledWith(["sales"]);

      // Refresh still requires allowInteractions
      await expect(
        callTool("__codex_dashboard_refresh__", { name: "sales" }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      allow = true;
      await expect(
        callTool("__codex_dashboard_refresh__", { name: "sales" }),
      ).resolves.toEqual({ structuredContent: { requested: true }, content: [] });
      expect(requestDashboardRefresh).toHaveBeenCalledWith("sales");

      // Undeclared binding rejected for source_demand
      await expect(
        callTool("__codex_dashboard_source_demand__", { names: ["missing"] }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
    });

    it("enforces strict upstream rX schema constraints", () => {
      expect(dashboardRefreshSchema.safeParse({ name: "sales" }).success).toBe(true);
      expect(dashboardRefreshSchema.safeParse({ name: "" }).success).toBe(false);
      expect(dashboardRefreshSchema.safeParse({ name: "sales", extra: 1 }).success).toBe(false);
    });
  });

  describe("__codex_dashboard_text_edits__", () => {
    const session = "11111111-1111-4111-8111-111111111111";

    it("validates capability, session, edit mode, and handles load vs edit payload", async () => {
      let state: DashboardSandboxDocumentState = {
        dashboardVisible: true,
        dashboardAnnotateMode: false,
        dashboardEditMode: true,
        dashboardTextSession: session,
      };
      const onDashboardTextEdits = vi.fn(() => true);
      const loadDashboardTextAssets = vi.fn(async () => ({ script: "text-assets" }));
      const { callTool } = makeContext({
        downloadCapability: "cap-text",
        dashboardDocumentState: () => state,
        onDashboardTextEdits,
        loadDashboardTextAssets,
      });

      await expect(
        callTool("__codex_dashboard_text_edits__", { capability: "cap-text", session, load: true }),
      ).resolves.toEqual({ structuredContent: { script: "text-assets" }, content: [] });
      expect(loadDashboardTextAssets).toHaveBeenCalledTimes(1);
      expect(onDashboardTextEdits).not.toHaveBeenCalled();

      await expect(
        callTool("__codex_dashboard_text_edits__", { capability: "cap-text", session, edits: [{ id: "h1", text: "Hi" }] }),
      ).resolves.toEqual({});
      expect(onDashboardTextEdits).toHaveBeenCalledWith({ session, edits: [{ id: "h1", text: "Hi" }] });

      // Wrong session or capability rejected
      await expect(
        callTool("__codex_dashboard_text_edits__", {
          capability: "cap-text",
          session: "22222222-2222-4222-8222-222222222222",
        }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      await expect(
        callTool("__codex_dashboard_text_edits__", { capability: "wrong", session }),
      ).rejects.toThrow("Inline visualizations cannot call tools");

      state = { ...state, dashboardEditMode: false };
      await expect(
        callTool("__codex_dashboard_text_edits__", { capability: "cap-text", session }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
    });

    it("enforces upstream rH looseObject + uuid schema constraints", () => {
      expect(dashboardTextEditsSchema.safeParse({ capability: "c", session, extra: "ok" }).success).toBe(true);
      expect(dashboardTextEditsSchema.safeParse({ capability: "c", session: "not-a-uuid" }).success).toBe(false);
      expect(dashboardTextEditsSchema.safeParse({ capability: "c", session, load: false }).success).toBe(false);
    });
  });
});
