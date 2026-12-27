import { describe, expect, it, vi } from "vitest";
import {
  createVisualizationHostHandlers,
  dashboardEditGestureSchema,
  dashboardLayoutChangeSchema,
  dashboardSourceInspectionSchema,
  dashboardSourceNamesSchema,
  dashboardSourceTabLabelsSchema,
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
      sandboxId: "dash-sandbox",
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
});
