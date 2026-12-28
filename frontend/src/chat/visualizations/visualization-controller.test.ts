/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canReloadVisualizationFailure } from "./OrdinaryVisualizationFrame";
import { VisualizationFrameController, type VisualizationFrameOptions } from "./visualization-controller";
import type { VisualizationHostHandlers, VisualizationSandboxApi } from "./visualization-message-channel";
import {
  createOrdinaryVisualizationRoot,
  OrdinaryVisualizationRegistry,
  placeOrdinaryVisualizationRoot,
  type OrdinaryVisualizationFrameInput,
} from "./visualization-registry";

const { connect, loadState, saveInteraction } = vi.hoisted(() => ({
  connect: vi.fn(),
  loadState: vi.fn(),
  saveInteraction: vi.fn(async () => ({ ok: true as const })),
}));
vi.mock("./visualization-message-channel", () => ({ connectVisualizationSandbox: connect }));
vi.mock("./visualization-service", () => ({
  loadVisualizationState: loadState,
  saveVisualizationState: vi.fn(async () => ({ ok: true as const })),
  saveVisualizationInteraction: saveInteraction,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const flush = async () => { for (let index = 0; index < 12; index++) await Promise.resolve(); };
const cleanup: (() => void)[] = [];
function fixture() {
  const ready = deferred<void>(), finished = deferred<void>();
  let failure: Error | null = null, handlers!: VisualizationHostHandlers;
  const request = vi.fn(async () => undefined), teardown = vi.fn(async () => undefined);
  const api: VisualizationSandboxApi = {
    navigate: request, notifyMcpAppsHostContext: request, notifyMcpAppsToolCancelled: request,
    notifyMcpAppsToolInput: request, notifyMcpAppsToolResult: request, setAdditionalGlobals: request,
    setSafeArea: request, setTheme: request, setWidgetData: request, setWidgetView: request,
    requestMcpAppsResourceTeardown: teardown,
    runWidgetCode: vi.fn(async function* () {
      await ready.promise;
      yield { type: "environment_status", status: 2 };
      await finished.promise;
      if (failure !== null) throw failure;
      yield { type: "run_complete", wasFatalError: false };
    }),
  };
  const options: VisualizationFrameOptions = {
    owner: { sessionId: "provider-session", displayThreadId: "display-thread", displayHostId: "local",
      sourceThreadId: "source-thread", turnId: "source-turn" },
    stateIdentity: { hostId: "local", threadId: "display-thread", path: "/workspace/chart.html" },
    retentionKey: "retained-chart", fragment: "<section>Real fixture contents</section>", title: "交互式可视化内容",
    variant: "inline", isWide: true, isStreaming: false, allowInteractions: true, isActive: true,
    locale: "zh-CN", windowZoom: 1, theme: "light", styleVariables: { "--page-content-inline-inset": "8px" },
    desktop: { prepare: vi.fn(async value => ({ ...value, id: value.sandboxId,
      origin: `minicode-visualization://${value.sandboxId}`, src: `minicode-visualization://${value.sandboxId}/bootstrap`,
      partition: `visualization:${value.sandboxId}` })), release: vi.fn(async () => undefined), consumeUserGesture: vi.fn(async () => false) },
    sender: vi.fn(async () => undefined), openExternal: vi.fn(), download: vi.fn(async () => undefined),
    securityViolation: vi.fn(), diagnostic: vi.fn(), onInlineHeightCached: vi.fn(),
  };
  connect.mockImplementation(async request => { handlers = request.handlers; return api; });
  const controller = new VisualizationFrameController(options);
  document.body.append(controller.container); cleanup.push(() => controller.dispose());
  const call = (name: string, value: unknown) => handlers.callTool.call({ signal: new AbortController().signal }, name, value);
  const measured = (height = 137.5, width = 411.25) => call("__codex_inline_visualization_height__", { height, width });
  return { options, controller, api, ready, finished, teardown, measured,
    handlers: () => handlers, fail: (error: Error) => { failure = error; } };
}
beforeEach(() => {
  connect.mockReset();
  loadState.mockReset();
  loadState.mockResolvedValue(null);
  saveInteraction.mockReset();
  saveInteraction.mockResolvedValue({ ok: true });
});
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); document.body.replaceChildren(); });

describe("ordinary frame runtime state projection", () => {
  it.each(["height-first", "environment-first"])("waits for both real readiness sources in %s order", async order => {
    const f = fixture(), running = f.controller.start(); await flush();
    expect(f.controller.getSnapshot()).toMatchObject({ status: "pending", ready: false });
    if (order === "height-first") await f.measured();
    else { f.ready.resolve(); await flush(); }
    expect(f.controller.getSnapshot().ready).toBe(false);
    if (order === "height-first") { f.ready.resolve(); await flush(); }
    else await f.measured();
    expect(f.controller.getSnapshot()).toMatchObject({ status: "ready", ready: true, height: 138, measuredWidth: 411.25 });
    expect(f.options.onInlineHeightCached).toHaveBeenCalledWith(138, 411.25);
    expect(loadState).toHaveBeenCalledWith(f.options.owner, f.options.stateIdentity.path, expect.any(AbortSignal));
    expect(f.controller.container.querySelector("webview")?.style.visibility).toBe("visible");
    f.finished.resolve(); await running;
  });

  it("retains a rendered document and the original error when widget execution fails", async () => {
    const f = fixture(), error = Error("actual widget callback failed"), running = f.controller.start();
    await flush(); await f.measured(); f.ready.resolve(); await flush();
    const element = f.controller.container.querySelector("webview")!;
    f.fail(error); f.finished.resolve(); await running;
    expect(f.controller.getSnapshot()).toMatchObject({ status: "failed", ready: true, error });
    expect(f.controller.container.querySelector("webview")).toBe(element);
    expect(element.style.visibility).toBe("visible");
    expect(f.options.diagnostic).toHaveBeenCalledWith("visualization_sandbox.runtime_failed", error);
    expect(f.options.desktop.release).not.toHaveBeenCalled();
  });

  it("retains incoming document measurements while an inactive surface rejects follow-up interaction", async () => {
    const f = fixture(), running = f.controller.start(); await flush();
    await f.measured(); f.ready.resolve(); await flush();
    f.controller.update({ ...f.options, isActive: false });
    await f.handlers().sendFollowUpMessage.call({ signal: new AbortController().signal }, { prompt: "fixture follow-up" });
    await f.measured(251.25, 411.25);
    expect(f.controller.getSnapshot()).toMatchObject({ ready: true, height: 252 });
    expect(f.controller.container.querySelector("webview")!.inert).toBe(true);
    expect(f.options.sender).not.toHaveBeenCalled();
    expect(f.controller.confirmation.getSnapshot()).toBeNull();
    expect(f.options.desktop.release).not.toHaveBeenCalled();
    f.finished.resolve(); await running;
  });

  it("projects a real renderer exit as failure and releases the owned registration once", async () => {
    const f = fixture(), running = f.controller.start(); await flush();
    const element = f.controller.container.querySelector("webview")!;
    const event = new Event("render-process-gone");
    Object.defineProperty(event, "details", { value: { reason: "crashed", exitCode: 9 } });
    element.dispatchEvent(event); await flush();
    expect(f.controller.getSnapshot()).toMatchObject({ status: "failed", ready: false,
      error: expect.objectContaining({ name: "VisualizationRendererStopped" }) });
    expect(f.options.diagnostic).toHaveBeenCalledWith("visualization_sandbox.guest_exit", expect.objectContaining({
      type: "render-process-gone", details: { reason: "crashed", exitCode: 9 },
    }));
    f.controller.dispose(); await flush();
    expect(f.options.desktop.release).toHaveBeenCalledTimes(1);
    expect(f.teardown).toHaveBeenCalledExactlyOnceWith({ timeoutMs: 500 });
    f.ready.resolve(); f.finished.resolve(); await running;
  });

  it("releases a late cold preparation after disposal without connecting or faking readiness", async () => {
    const f = fixture(), registration = deferred<Awaited<ReturnType<VisualizationFrameOptions["desktop"]["prepare"]>>>();
    vi.mocked(f.options.desktop.prepare).mockReturnValue(registration.promise);
    const running = f.controller.start(); f.controller.dispose();
    const request = vi.mocked(f.options.desktop.prepare).mock.calls[0][0];
    registration.resolve({ ...request, id: request.sandboxId, origin: "minicode-visualization://fixture",
      src: "minicode-visualization://fixture/bootstrap", partition: "visualization:fixture" });
    await running;
    expect(connect).not.toHaveBeenCalled();
    expect(f.options.desktop.release).toHaveBeenCalledExactlyOnceWith(request.sandboxId);
    expect(f.controller.getSnapshot().ready).toBe(false);
    expect(f.options.diagnostic).not.toHaveBeenCalled();
  });

  it("recovers cleanly when an inactive or detached guest is destroyed and when a guest re-attaches", async () => {
    const f = fixture(), running = f.controller.start();
    await flush(); await f.measured(); f.ready.resolve(); await flush();
    expect(f.controller.getSnapshot()).toMatchObject({ status: "ready", ready: true });
    expect(f.options.desktop.prepare).toHaveBeenCalledTimes(1);

    const firstElement = f.controller.container.querySelector("webview")!;
    // Simulate Electron firing initial did-attach on first mount, then leaving the thread.
    firstElement.dispatchEvent(new Event("did-attach"));
    f.controller.update({ ...f.options, isActive: false });
    firstElement.remove();
    const destroyed = new Event("destroyed");
    firstElement.dispatchEvent(destroyed);
    await flush();

    // Must never keep stale ready: true with a dead guest API after offscreen destruction.
    expect(f.controller.getSnapshot()).toMatchObject({ status: "pending", ready: false, error: null });
    expect(f.options.desktop.release).toHaveBeenCalledTimes(1);
    expect(f.teardown).toHaveBeenCalledTimes(1);
    f.finished.resolve(); await running;

    // Return to the thread with an active connected container: automatically reloads without user replay.
    const nextReady = deferred<void>(), nextFinished = deferred<void>();
    let nextHandlers!: VisualizationHostHandlers;
    const nextApi: VisualizationSandboxApi = {
      ...f.api,
      runWidgetCode: vi.fn(async function* () {
        await nextReady.promise;
        yield { type: "environment_status", status: 2 };
        await nextFinished.promise;
        yield { type: "run_complete", wasFatalError: false };
      }),
    };
    connect.mockImplementation(async request => { nextHandlers = request.handlers; return nextApi; });
    f.controller.update({ ...f.options, isActive: true });
    await flush();
    expect(f.options.desktop.prepare).toHaveBeenCalledTimes(2);
    await nextHandlers.callTool.call({ signal: new AbortController().signal },
      "__codex_inline_visualization_height__", { height: 220, width: 410 });
    nextReady.resolve();
    await flush();
    expect(f.controller.getSnapshot()).toMatchObject({ status: "ready", ready: true, height: 220 });
    expect(f.options.sender).not.toHaveBeenCalled();

    // Simulate Electron firing initial did-attach on the newly reloaded webview,
    // then later replacing the guest WebContents while mounted (second did-attach).
    const activeElement = f.controller.container.querySelector("webview")!;
    activeElement.dispatchEvent(new Event("did-attach"));
    const thirdReady = deferred<void>(), thirdFinished = deferred<void>();
    let thirdHandlers!: VisualizationHostHandlers;
    const thirdApi: VisualizationSandboxApi = {
      ...f.api,
      runWidgetCode: vi.fn(async function* () {
        await thirdReady.promise;
        yield { type: "environment_status", status: 2 };
        await thirdFinished.promise;
        yield { type: "run_complete", wasFatalError: false };
      }),
    };
    connect.mockImplementation(async request => { thirdHandlers = request.handlers; return thirdApi; });
    activeElement.dispatchEvent(new Event("did-attach"));
    await flush();
    expect(f.options.desktop.prepare).toHaveBeenCalledTimes(3);
    expect(f.options.desktop.release).toHaveBeenCalledTimes(2);
    await thirdHandlers.callTool.call({ signal: new AbortController().signal },
      "__codex_inline_visualization_height__", { height: 240, width: 410 });
    thirdReady.resolve();
    await flush();
    expect(f.controller.getSnapshot()).toMatchObject({ status: "ready", ready: true, height: 240 });
    nextFinished.resolve();
    thirdFinished.resolve();
    await flush();
  });

  it("keeps visualization roots connected in an inert parking host using moveBefore across anchor changes", () => {
    const anchorA = document.createElement("div");
    const anchorB = document.createElement("div");
    const moveBeforeA = vi.fn(function (this: HTMLElement, node: Node, child: Node | null) {
      HTMLElement.prototype.insertBefore.call(this, node, child);
    });
    const moveBeforeB = vi.fn(function (this: HTMLElement, node: Node, child: Node | null) {
      HTMLElement.prototype.insertBefore.call(this, node, child);
    });
    Object.defineProperty(anchorA, "moveBefore", { value: moveBeforeA, configurable: true });
    Object.defineProperty(anchorB, "moveBefore", { value: moveBeforeB, configurable: true });
    document.body.append(anchorA, anchorB);

    const root = createOrdinaryVisualizationRoot("vis-park-1");
    placeOrdinaryVisualizationRoot(root, anchorA);
    expect(root.parentElement).toBe(anchorA);
    expect(root.isConnected).toBe(true);

    // Park instead of removing from document; moveBefore preserves connection.
    const registry = new OrdinaryVisualizationRegistry(() => "vis-park-1");
    const frameInput: OrdinaryVisualizationFrameInput = {
      surfaceId: "surface-1",
      fragment: "<div/>",
      fragmentData: { contents: "<div/>", path: "/w/chart.html" },
      stateIdentity: { hostId: "local", threadId: "t-1", path: "/w/chart.html" },
      file: "chart.html",
      readError: null,
      owner: { sessionId: "s-1", displayThreadId: "t-1", displayHostId: "local" },
      retentionKey: "rk-1",
      title: "Chart",
      variant: "inline",
      isWide: false,
      isStreaming: false,
      allowInteractions: true,
      isActive: true,
      locale: "zh-CN",
      windowZoom: 1,
      theme: "light",
      styleVariables: {},
      desktop: { prepare: vi.fn(), release: vi.fn(), consumeUserGesture: vi.fn() },
      sender: null,
      openExternal: vi.fn(),
      download: vi.fn(),
      securityViolation: vi.fn(),
      diagnostic: vi.fn(),
      presentation: {
        labels: {
          frame: "Chart", error: "Error", close: "Close", reload: "Reload",
          fix: "Fix", expand: "Expand", fixPrompt: () => "fix",
        } as OrdinaryVisualizationFrameInput["presentation"]["labels"],
        chromeVariables: {},
        windowChrome: {} as OrdinaryVisualizationFrameInput["presentation"]["windowChrome"],
        promptCodec: {} as OrdinaryVisualizationFrameInput["presentation"]["promptCodec"],
        sendRepair: null,
        externalLinkDialog: null,
      },
    };
    registry.register(frameInput, anchorA);
    registry.detach("vis-park-1", anchorA);

    const parking = document.body.querySelector('[data-visualization-parking="true"]') as HTMLElement | null;
    expect(parking).not.toBeNull();
    expect(parking!.getAttribute("aria-hidden")).toBe("true");
    expect(parking!.inert).toBe(true);
    expect(root.parentElement).toBe(parking);
    expect(root.isConnected).toBe(true);
    anchorA.remove();
    expect(root.isConnected).toBe(true);

    placeOrdinaryVisualizationRoot(root, anchorB);
    expect(moveBeforeB).toHaveBeenCalledWith(root, null);
    expect(root.parentElement).toBe(anchorB);

    const timeoutError = Error("bridge timeout");
    timeoutError.name = "TimeoutError";
    expect(canReloadVisualizationFailure(timeoutError)).toBe(true);
  });

  it("recovers automatically via cold render when a prewarmed guest is destroyed while connecting on active initial mount", async () => {
    vi.useFakeTimers();
    const { VisualizationSandboxPrewarm } = await import("./visualization-prewarm");
    const prewarmHost = document.createElement("div");
    prewarmHost.setAttribute("inert", "");
    document.body.appendChild(prewarmHost);

    const f = fixture();
    const prewarm = new VisualizationSandboxPrewarm(f.options.desktop, f.options.diagnostic);
    const stopPrewarm = prewarm.start(prewarmHost, "zh-CN");
    await vi.advanceTimersByTimeAsync(0);
    await flush();

    // Claimed prewarmed guest is still moving or fails on Electron attach with destroyed event.
    let activeHandlers!: VisualizationHostHandlers;
    const coldReady = deferred<void>(), coldFinished = deferred<void>();
    const coldApi: VisualizationSandboxApi = {
      ...f.api,
      runWidgetCode: vi.fn(async function* () {
        await coldReady.promise;
        yield { type: "environment_status", status: 2 };
        await coldFinished.promise;
        yield { type: "run_complete", wasFatalError: false };
      }),
    };
    connect.mockImplementation(async req => { activeHandlers = req.handlers; return coldApi; });

    const prewarmedController = new VisualizationFrameController({ ...f.options, prewarm });
    document.body.appendChild(prewarmedController.container);
    cleanup.push(() => prewarmedController.dispose());

    // Simulate activate move triggering Electron destroyed on the claimed prewarmed element.
    const originalAppend = prewarmedController.container.appendChild.bind(prewarmedController.container);
    let interceptedFirstPrewarm = false;
    prewarmedController.container.appendChild = ((node: Node) => {
      if (!interceptedFirstPrewarm && node instanceof HTMLElement && node.tagName.toLowerCase() === "webview") {
        interceptedFirstPrewarm = true;
        // Simulate Chromium/Electron firing destroyed while element fails attach.
        node.dispatchEvent(new Event("destroyed"));
        return node;
      }
      return originalAppend(node);
    }) as typeof prewarmedController.container.appendChild;

    vi.useRealTimers();
    const starting = prewarmedController.start();
    await flush();
    await vi.waitFor(() => expect(connect.mock.calls.length).toBeGreaterThanOrEqual(2));
    await activeHandlers.callTool.call({ signal: new AbortController().signal },
      "__codex_inline_visualization_height__", { height: 260, width: 500 });
    coldReady.resolve();
    await flush();
    expect(prewarmedController.getSnapshot()).toMatchObject({ status: "ready", ready: true, height: 260 });
    expect(f.options.sender).not.toHaveBeenCalled();
    expect(loadState).toHaveBeenCalledWith(f.options.owner, f.options.stateIdentity.path, expect.any(AbortSignal));
    coldFinished.resolve();
    await starting;
    stopPrewarm();
  });

  it("proactively recovers an active connected controller after transient detached guest destruction without requiring props change", async () => {
    const f = fixture(), running = f.controller.start();
    await flush(); await f.measured(); f.ready.resolve(); await flush();
    expect(f.controller.getSnapshot()).toMatchObject({ status: "ready", ready: true });

    const firstElement = f.controller.container.querySelector("webview")!;
    // Simulate Electron detaching and destroying guest while controller stays connected and active (controller-initial-diagnostic shape).
    const recoveredReady = deferred<void>(), recoveredFinished = deferred<void>();
    let recoveredHandlers!: VisualizationHostHandlers;
    const recoveredApi: VisualizationSandboxApi = {
      ...f.api,
      runWidgetCode: vi.fn(async function* () {
        await recoveredReady.promise;
        yield { type: "environment_status", status: 2 };
        await recoveredFinished.promise;
        yield { type: "run_complete", wasFatalError: false };
      }),
    };
    connect.mockImplementation(async req => { recoveredHandlers = req.handlers; return recoveredApi; });

    firstElement.remove();
    firstElement.dispatchEvent(new Event("destroyed"));
    expect(f.controller.getSnapshot()).toMatchObject({ status: "pending", ready: false });

    // Microtask active recovery fires WITHOUT any controller.update(...) call!
    await flush();
    await vi.waitFor(() => expect(f.options.desktop.prepare).toHaveBeenCalledTimes(2));
    await recoveredHandlers.callTool.call({ signal: new AbortController().signal },
      "__codex_inline_visualization_height__", { height: 195, width: 420 });
    recoveredReady.resolve();
    await flush();
    expect(f.controller.getSnapshot()).toMatchObject({ status: "ready", ready: true, height: 195 });
    expect(f.options.sender).not.toHaveBeenCalled();
    f.finished.resolve();
    recoveredFinished.resolve();
    await running;
  });

  it("bounds active detached recovery attempts and transitions to reloadable failed state instead of spinning forever", async () => {
    const f = fixture(), running = f.controller.start();
    await flush();
    for (let attempt = 0; attempt < 3; attempt++) {
      await vi.waitFor(() => expect(f.controller.container.querySelector("webview")).not.toBeNull());
      const el = f.controller.container.querySelector("webview")!;
      el.remove();
      el.dispatchEvent(new Event("destroyed"));
      await flush();
    }
    expect(f.options.desktop.prepare).toHaveBeenCalledTimes(3); // 1 initial + 2 bounded auto-recoveries
    const failedSnap = f.controller.getSnapshot();
    expect(failedSnap.status).toBe("failed");
    expect(failedSnap.ready).toBe(false);
    expect(canReloadVisualizationFailure(failedSnap.error)).toBe(true);
    f.ready.resolve();
    f.ready.resolve();
    f.finished.resolve();
    await running;
  });

  it("places VisualizationThreadFrames root into its connected anchor before child starts rendering", async () => {
    const { render } = await import("@testing-library/react");
    const { VisualizationThreadFrames } = await import("./VisualizationThreadFrames");
    const React = await import("react");

    const f = fixture();
    const anchor = document.createElement("div");
    document.body.appendChild(anchor);
    let sawConnectedDuringStart = false;
    vi.mocked(f.options.desktop.prepare).mockImplementation(async req => {
      sawConnectedDuringStart = anchor.querySelector(".mc-visualization-document")?.isConnected === true;
      return {
        ...req,
        id: req.sandboxId,
        origin: `minicode-visualization://${req.sandboxId}`,
        src: `minicode-visualization://${req.sandboxId}/bootstrap`,
        partition: `visualization:${req.sandboxId}`,
      };
    });

    const registry = new OrdinaryVisualizationRegistry(() => "vis-initial-connected");
    registry.setSurfaceThread("main", f.options.owner.displayThreadId);
    registry.register({
      ...f.options,
      surfaceId: "main",
      fragmentData: { contents: f.options.fragment, path: f.options.stateIdentity.path },
      file: "chart.html",
      readError: null,
      presentation: {
        labels: {
          frame: "Chart", error: "Error", close: "Close", reload: "Reload",
          fix: "Fix", expand: "Expand", fixPrompt: () => "fix",
        } as OrdinaryVisualizationFrameInput["presentation"]["labels"],
        chromeVariables: {},
        windowChrome: {} as OrdinaryVisualizationFrameInput["presentation"]["windowChrome"],
        promptCodec: {} as OrdinaryVisualizationFrameInput["presentation"]["promptCodec"],
        sendRepair: null,
        externalLinkDialog: null,
      },
    }, anchor);

    const view = render(React.createElement(VisualizationThreadFrames, {
      registry,
      threadStatus: { getThreadStatus: () => "completed", subscribe: () => () => {} },
    }));
    await flush();
    expect(sawConnectedDuringStart).toBe(true);
    f.ready.resolve();
    f.finished.resolve();
    await flush();
    view.unmount();
  });

  it("W5FE1-07: routes sendFollowUp through live this.options.sender after update and rejects when read-only", async () => {
    const f = fixture();
    const initialSender = vi.fn(async () => undefined);
    const updatedSender = vi.fn(async () => undefined);
    f.options.sender = initialSender;
    f.options.allowInteractions = true;
    const running = f.controller.start();
    await flush();
    await f.measured();
    f.ready.resolve();
    await flush();

    // Hot-swap sender without recreating the guest and trigger follow-up through the host handler.
    f.controller.update({ ...f.options, sender: updatedSender, allowInteractions: true });
    const sendPromise = f.handlers().sendFollowUpMessage.call({ signal: new AbortController().signal }, {
      prompt: "Follow up on chart",
    });
    await flush();
    const confirmRequest = f.controller.confirmation.getSnapshot();
    if (confirmRequest) {
      f.controller.confirmation.confirm(confirmRequest.prompt);
    }
    await sendPromise;

    expect(initialSender).not.toHaveBeenCalled();
    expect(updatedSender).toHaveBeenCalledOnce();

    // If sender becomes null while a confirmation is in flight, completing it rejects cleanly instead of calling stale initialSender.
    const racedPromise = f.handlers().sendFollowUpMessage.call({ signal: new AbortController().signal }, {
      prompt: "Raced follow-up",
    });
    await flush();
    f.controller.update({ ...f.options, sender: null, allowInteractions: true });
    f.controller.confirmation.confirm("Raced follow-up");
    await expect(racedPromise).rejects.toThrow("Follow-up interactions are unavailable");
    expect(initialSender).not.toHaveBeenCalled();
    f.ready.resolve();
    f.finished.resolve();
    await running;
  });

  it("W11UI-05: records and dismisses runtime warnings, tracks design tweaks with toggles/apply, and lists sibling frames", async () => {
    const sender = vi.fn(async () => ({ ok: true as const }));
    const f = fixture();
    f.controller.update({ ...f.options, sender, allowInteractions: true });
    const running = f.controller.start();
    await flush();

    // Non-fatal warning via host handler
    f.controller.reportRuntimeWarning("Chart axis truncated", "details stack");
    expect(f.controller.getSnapshot().runtimeWarnings).toHaveLength(1);
    expect(f.controller.getSnapshot().runtimeWarnings[0].message).toBe("Chart axis truncated");
    f.controller.dismissRuntimeWarning(f.controller.getSnapshot().runtimeWarnings[0].id);
    expect(f.controller.getSnapshot().runtimeWarnings).toHaveLength(0);

    // Design tweaks record, toggle, and apply
    f.controller.recordDesignTweaks([{ id: "t1", label: "Increase padding", after: "16px" }, { id: "t2", label: "Dark header" }]);
    expect(f.controller.getSnapshot().designTweaks).toHaveLength(2);
    f.controller.toggleDesignTweak("t2");
    expect(f.controller.getSnapshot().designTweaks.find((item) => item.id === "t2")?.enabled).toBe(false);
    await f.controller.applyDesignTweaks();
    expect(sender).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining("Increase padding"),
      }),
      expect.any(AbortSignal),
    );
    expect((sender.mock.calls[0]?.[0] as { prompt: string }).prompt).not.toContain("Dark header");
    expect(f.controller.getSnapshot().designTweaks).toHaveLength(0);

    f.ready.resolve();
    f.finished.resolve();
    await running;
  });

  it("SVC-011: persists native carousel variants as interaction context across add/update/clear, active and identity gates", async () => {
    const { nativeTemplate_b } = await import("./native/visualization-native-templates");
    const { visualizationPassiveContext } = await import("./visualization-state-projection");
    const f = fixture();
    const running = f.controller.start();
    await flush();
    await f.measured();
    f.ready.resolve();
    await flush();

    // Execute the exact injected nativeTemplate_b producer script against the live host handler.
    const scriptBody = nativeTemplate_b.slice(nativeTemplate_b.indexOf(">") + 1, nativeTemplate_b.lastIndexOf("</script>"));
    let onMutation!: (records: { type: string }[]) => void;
    const carouselEl = {
      dataset: { activeVariant: "warm" as string | undefined },
      getAttribute: () => "Palette",
      isConnected: true,
    };
    const pendingToolCalls: Promise<unknown>[] = [];
    const runProducer = new Function("document", "MutationObserver", "globalThis", scriptBody);
    runProducer(
      { querySelectorAll: () => (carouselEl.dataset.activeVariant ? [carouselEl] : []) },
      class {
        constructor(callback: (records: { type: string }[]) => void) { onMutation = callback; }
        observe() {}
        disconnect() {}
      },
      {
        addEventListener() {},
        openai: {
          callTool: (name: string, payload: unknown) => {
            const task = f.handlers().callTool.call({ signal: new AbortController().signal }, name, payload);
            pendingToolCalls.push(task);
            return task;
          },
        },
      },
    );
    await Promise.all(pendingToolCalls.splice(0));
    await flush();

    expect(f.controller.getSnapshot().selectedVariants).toEqual([
      { carousel: 0, label: "Palette", variant: "warm" },
    ]);
    expect(saveInteraction).toHaveBeenCalledTimes(1);
    expect(saveInteraction).toHaveBeenLastCalledWith(
      f.options.owner,
      f.options.stateIdentity.path,
      { edits: [], selectedVariants: [{ carousel: 0, label: "Palette", variant: "warm" }] },
      expect.any(AbortSignal),
    );

    // Update variant warm -> cool.
    carouselEl.dataset.activeVariant = "cool";
    onMutation([{ type: "attributes" }]);
    await Promise.all(pendingToolCalls.splice(0));
    await flush();
    expect(f.controller.getSnapshot().selectedVariants).toEqual([
      { carousel: 0, label: "Palette", variant: "cool" },
    ]);
    expect(saveInteraction).toHaveBeenCalledTimes(2);
    expect(saveInteraction).toHaveBeenLastCalledWith(
      f.options.owner,
      f.options.stateIdentity.path,
      { edits: [], selectedVariants: [{ carousel: 0, label: "Palette", variant: "cool" }] },
      expect.any(AbortSignal),
    );

    // Projected passive context includes the persisted selectedVariants interaction.
    const savedContext = saveInteraction.mock.calls.at(-1)![2];
    const projected = visualizationPassiveContext(
      {
        state: {},
        interaction: {
          [f.options.stateIdentity.path]: {
            ...f.options.stateIdentity,
            state: { modelContent: savedContext },
          },
        },
      },
      { hostId: f.options.owner.displayHostId, threadId: f.options.owner.displayThreadId },
    );
    expect(projected?.items).toHaveLength(2);
    expect(JSON.parse((projected!.items[1] as { output: { text: string }[] }).output[0].text)).toEqual({
      path: f.options.stateIdentity.path,
      interaction: { edits: [], selectedVariants: [{ carousel: 0, label: "Palette", variant: "cool" }] },
    });

    // Duplicate identical variants must not trigger redundant persistence.
    await f.handlers().callTool.call(
      { signal: new AbortController().signal },
      "__codex_visualization_annotations__",
      { type: "variants", selectedVariants: [{ carousel: 0, label: "Palette", variant: "cool" }] },
    );
    await flush();
    expect(saveInteraction).toHaveBeenCalledTimes(2);

    // Clearing variants persists null to clear the interaction record.
    carouselEl.dataset.activeVariant = "";
    onMutation([{ type: "attributes" }]);
    await Promise.all(pendingToolCalls.splice(0));
    await flush();
    expect(f.controller.getSnapshot().selectedVariants).toEqual([]);
    expect(saveInteraction).toHaveBeenCalledTimes(3);
    expect(saveInteraction).toHaveBeenLastCalledWith(
      f.options.owner,
      f.options.stateIdentity.path,
      null,
      expect.any(AbortSignal),
    );

    // Malformed variants payload is rejected at the host handler boundary.
    await expect(
      f.handlers().callTool.call(
        { signal: new AbortController().signal },
        "__codex_visualization_annotations__",
        { type: "variants", selectedVariants: [{ carousel: 99, variant: "" }] },
      ),
    ).rejects.toThrow("Inline visualizations cannot call tools");

    // Inactive frame buffers variant state without writing until activated.
    saveInteraction.mockClear();
    f.controller.update({ ...f.options, isActive: false });
    await f.handlers().callTool.call(
      { signal: new AbortController().signal },
      "__codex_visualization_annotations__",
      { type: "variants", selectedVariants: [{ carousel: 0, label: "Palette", variant: "mono" }] },
    );
    await flush();
    expect(f.controller.getSnapshot().selectedVariants).toEqual([
      { carousel: 0, label: "Palette", variant: "mono" },
    ]);
    expect(saveInteraction).not.toHaveBeenCalled();

    f.controller.update({ ...f.options, isActive: true });
    await flush();
    expect(saveInteraction).toHaveBeenCalledTimes(1);
    expect(saveInteraction).toHaveBeenLastCalledWith(
      f.options.owner,
      f.options.stateIdentity.path,
      { edits: [], selectedVariants: [{ carousel: 0, label: "Palette", variant: "mono" }] },
      expect.any(AbortSignal),
    );

    // Read-only or invalid identity must never write interaction state.
    saveInteraction.mockClear();
    f.controller.update({
      ...f.options,
      isActive: true,
      allowInteractions: false,
      stateIdentity: { hostId: "local", threadId: "display-thread", path: "relative/chart.html" },
    });
    await f.controller.handleAnnotationMessage({
      type: "variants",
      selectedVariants: [{ carousel: 0, variant: "blocked" }],
    });
    await flush();
    expect(saveInteraction).not.toHaveBeenCalled();

    f.finished.resolve();
    await running;
  });
});

describe("dashboard callback wiring (upstream 881902 parity)", () => {
  const validLayout = [{ id: "revenue", row: 0, span: 6, height: 240 }];
  const extractCapability = (api: VisualizationSandboxApi) => {
    const call = vi.mocked(api.runWidgetCode).mock.calls[0]?.[0] as { html?: string } | undefined;
    const match = call?.html?.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (!match) throw new Error("Missing download capability in runWidgetCode html");
    return match[0];
  };

  it("wires __codex_dashboard_edit_gesture__ -> __codex_dashboard_layout_change__ with single-use 1s TTL and state resets", async () => {
    let docState = {
      dashboardVisible: true,
      dashboardAnnotateMode: false,
      dashboardEditMode: true,
      dashboardLayoutResetKey: "rk-1",
    };
    const onDashboardLayoutChange = vi.fn(() => true);
    const f = fixture();
    f.controller.update({
      ...f.options,
      dashboardDocumentState: () => docState,
      onDashboardLayoutChange,
    });
    const running = f.controller.start();
    await flush();
    const capability = extractCapability(f.api);
    const call = (name: string, args: unknown) =>
      f.handlers().callTool.call({ signal: new AbortController().signal }, name, args);

    // Rejected before sandbox is ready & measured (element is still inert)
    await expect(
      call("__codex_dashboard_edit_gesture__", { capability, action: "layout", resetKey: "rk-1" }),
    ).rejects.toThrow("Inline visualizations cannot call tools");

    await f.measured();
    f.ready.resolve();
    await flush();

    // Happy path: record gesture, apply layout once
    await expect(
      call("__codex_dashboard_edit_gesture__", { capability, action: "layout", resetKey: "rk-1" }),
    ).resolves.toEqual({});
    await expect(
      call("__codex_dashboard_layout_change__", { resetKey: "rk-1", layout: validLayout }),
    ).resolves.toEqual({});
    expect(onDashboardLayoutChange).toHaveBeenCalledTimes(1);
    expect(onDashboardLayoutChange).toHaveBeenCalledWith(validLayout);

    // Gesture is single-use: replaying layout change without a new gesture fails
    await expect(
      call("__codex_dashboard_layout_change__", { resetKey: "rk-1", layout: validLayout }),
    ).rejects.toThrow("Inline visualizations cannot call tools");
    expect(onDashboardLayoutChange).toHaveBeenCalledTimes(1);

    // Gesture cleared on resetKey change
    await expect(
      call("__codex_dashboard_edit_gesture__", { capability, action: "layout", resetKey: "rk-1" }),
    ).resolves.toEqual({});
    docState = { ...docState, dashboardLayoutResetKey: "rk-2" };
    f.controller.update({
      ...f.options,
      dashboardDocumentState: () => docState,
      onDashboardLayoutChange,
    });
    await expect(
      call("__codex_dashboard_layout_change__", { resetKey: "rk-2", layout: validLayout }),
    ).rejects.toThrow("Inline visualizations cannot call tools");

    // Expired gesture (>1000ms) is rejected and cleared
    const nowSpy = vi.spyOn(performance, "now").mockReturnValue(1_000);
    try {
      await expect(
        call("__codex_dashboard_edit_gesture__", { capability, action: "layout", resetKey: "rk-2" }),
      ).resolves.toEqual({});
      nowSpy.mockReturnValue(2_001);
      await expect(
        call("__codex_dashboard_layout_change__", { resetKey: "rk-2", layout: validLayout }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
    } finally {
      nowSpy.mockRestore();
    }

    // Gesture cleared when frame becomes inactive
    await expect(
      call("__codex_dashboard_edit_gesture__", { capability, action: "layout", resetKey: "rk-2" }),
    ).resolves.toEqual({});
    f.controller.update({
      ...f.options,
      isActive: false,
      dashboardDocumentState: () => docState,
      onDashboardLayoutChange,
    });
    f.controller.update({
      ...f.options,
      isActive: true,
      dashboardDocumentState: () => docState,
      onDashboardLayoutChange,
    });
    await expect(
      call("__codex_dashboard_layout_change__", { resetKey: "rk-2", layout: validLayout }),
    ).rejects.toThrow("Inline visualizations cannot call tools");
    expect(onDashboardLayoutChange).toHaveBeenCalledTimes(1);

    f.finished.resolve();
    await running;
  });

  it("supports external consumeDashboardEditGesture override and gates tab labels, inspection, and view on document visibility and readiness", async () => {
    const docState = {
      dashboardVisible: true,
      dashboardAnnotateMode: false,
      dashboardEditMode: true,
      dashboardLayoutResetKey: "rk-ext",
      dashboardSourcePanel: true,
      dashboardSourcesOpen: true,
    };
    const consumeDashboardEditGesture = vi.fn(() => true);
    const onDashboardLayoutChange = vi.fn(() => true);
    const onDashboardTabLabels = vi.fn();
    const onDashboardSourceInspection = vi.fn();
    const onDashboardView = vi.fn();
    const progress = { useful: true, sources: { sales: { status: "ready" } } };
    const dashboardSources = { getDashboardViewProgress: vi.fn(() => progress) };
    const f = fixture();
    (f.options.desktop.consumeUserGesture as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    f.controller.update({
      ...f.options,
      dashboardDocumentState: () => docState,
      dashboardBindings: { sales: { type: "file", path: "./sales.csv" } },
      dashboardSources,
      consumeDashboardEditGesture,
      onDashboardLayoutChange,
      onDashboardTabLabels,
      onDashboardSourceInspection,
      onDashboardView,
    });
    const running = f.controller.start();
    await flush();
    await f.measured();
    f.ready.resolve();
    await flush();

    const call = (name: string, args: unknown) =>
      f.handlers().callTool.call({ signal: new AbortController().signal }, name, args);

    await expect(
      call("__codex_dashboard_layout_change__", { resetKey: "rk-ext", layout: validLayout }),
    ).resolves.toEqual({});
    expect(consumeDashboardEditGesture).toHaveBeenCalledWith("layout", "rk-ext");
    expect(onDashboardLayoutChange).toHaveBeenCalledWith(validLayout);

    await expect(
      call("__codex_dashboard_source_tab_labels__", { labels: [{ value: "overview", label: "Overview" }] }),
    ).resolves.toEqual({});
    expect(onDashboardTabLabels).toHaveBeenCalledWith([{ value: "overview", label: "Overview" }]);

    await expect(
      call("__codex_dashboard_source_inspection__", { selection: { kind: "all" }, blocks: [] }),
    ).resolves.toEqual({});
    expect(onDashboardSourceInspection).toHaveBeenCalledWith({ selection: { kind: "all" }, blocks: [] });

    await expect(
      call("__codex_dashboard_view__", { names: ["sales"] }),
    ).resolves.toEqual({ structuredContent: progress, content: [] });
    expect(onDashboardView).toHaveBeenCalledWith(progress);

    // Hidden document blocks all dashboard callbacks
    const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      await expect(
        call("__codex_dashboard_source_tab_labels__", { labels: [{ value: "overview", label: "Overview" }] }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      await expect(
        call("__codex_dashboard_view__", { names: ["sales"] }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
      await expect(
        call("__codex_dashboard_layout_change__", { resetKey: "rk-ext", layout: validLayout }),
      ).rejects.toThrow("Inline visualizations cannot call tools");
    } finally {
      hiddenSpy.mockRestore();
    }

    // Updated callback via controller.update() is invoked without reloading
    const onDashboardTabLabelsNext = vi.fn();
    f.controller.update({
      ...f.options,
      dashboardDocumentState: () => docState,
      dashboardBindings: { sales: { type: "file", path: "./sales.csv" } },
      dashboardSources,
      consumeDashboardEditGesture,
      onDashboardLayoutChange,
      onDashboardTabLabels: onDashboardTabLabelsNext,
      onDashboardSourceInspection,
      onDashboardView,
    });
    await expect(
      call("__codex_dashboard_source_tab_labels__", { labels: [{ value: "next", label: "Next" }] }),
    ).resolves.toEqual({});
    expect(onDashboardTabLabels).toHaveBeenCalledTimes(1);
    expect(onDashboardTabLabelsNext).toHaveBeenCalledWith([{ value: "next", label: "Next" }]);

    f.finished.resolve();
    await running;
  });

  it("gates readiness on __codex_dashboard_painted__ when waitForDashboardPaint is enabled and falls back after 5s timeout", async () => {
    vi.useFakeTimers();
    try {
      const onDashboardPainted = vi.fn();
      const f = fixture();
      f.controller.update({
        ...f.options,
        waitForDashboardPaint: true,
        onDashboardPainted,
      });
      const running = f.controller.start();
      await flush();
      await f.measured();
      f.ready.resolve();
      await flush();

      expect(f.controller.getSnapshot()).toMatchObject({ status: "pending", ready: false });
      expect(f.api.setAdditionalGlobals).toHaveBeenCalledWith({
        additionalGlobals: { dashboardPaintRequested: true },
      });

      const call = (name: string, args: unknown) =>
        f.handlers().callTool.call({ signal: new AbortController().signal }, name, args);
      await expect(call("__codex_dashboard_painted__", {})).resolves.toEqual({});
      expect(onDashboardPainted).toHaveBeenCalledTimes(1);
      expect(f.controller.getSnapshot()).toMatchObject({ status: "ready", ready: true });

      // Timeout path on a second controller
      const f2 = fixture();
      f2.controller.update({
        ...f2.options,
        waitForDashboardPaint: true,
      });
      const running2 = f2.controller.start();
      await flush();
      await f2.measured();
      f2.ready.resolve();
      await flush();
      expect(f2.controller.getSnapshot()).toMatchObject({ status: "pending", ready: false });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(f2.api.setAdditionalGlobals).toHaveBeenCalledWith({
        additionalGlobals: { dashboardPaintRequested: false },
      });
      expect(f2.controller.getSnapshot()).toMatchObject({ status: "ready", ready: true });

      f.finished.resolve();
      f2.finished.resolve();
      await running;
      await running2;
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows __codex_dashboard_source_demand__ under dashboardVersionQueries when allowInteractions is false and updates callbacks live", async () => {
    const docState = {
      dashboardVisible: true,
      dashboardAnnotateMode: false,
      dashboardEditMode: true,
      dashboardTextSession: "11111111-1111-4111-8111-111111111111",
    };
    const setDashboardDemand = vi.fn();
    const requestDashboardRefresh = vi.fn(() => true);
    const dashboardSources = {
      getDashboardViewProgress: vi.fn(() => null),
      setDashboardDemand,
      requestDashboardRefresh,
    };
    const onDashboardTextEdits = vi.fn(() => true);
    const f = fixture();
    f.controller.update({
      ...f.options,
      allowInteractions: false,
      dashboardVersionQueries: true,
      dashboardDocumentState: () => docState,
      dashboardBindings: { sales: { type: "file", path: "./sales.csv" } },
      dashboardSources,
      onDashboardTextEdits,
    });
    const running = f.controller.start();
    await flush();
    await f.measured();
    f.ready.resolve();
    await flush();

    const call = (name: string, args: unknown) =>
      f.handlers().callTool.call({ signal: new AbortController().signal }, name, args);
    await expect(call("__codex_dashboard_source_demand__", { names: ["sales"] })).resolves.toEqual({});
    expect(setDashboardDemand).toHaveBeenCalledWith(["sales"]);
    await expect(call("__codex_dashboard_refresh__", { name: "sales" })).rejects.toThrow("Inline visualizations cannot call tools");

    const onDashboardTextEditsNext = vi.fn(() => true);
    f.controller.update({
      ...f.options,
      allowInteractions: true,
      dashboardVersionQueries: true,
      dashboardDocumentState: () => docState,
      dashboardBindings: { sales: { type: "file", path: "./sales.csv" } },
      dashboardSources,
      onDashboardTextEdits: onDashboardTextEditsNext,
    });
    // Wait for reload triggered by allowInteractions toggle
    await flush();
    await f.measured();
    f.ready.resolve();
    await flush();
    await expect(call("__codex_dashboard_refresh__", { name: "sales" })).resolves.toEqual({
      structuredContent: { requested: true },
      content: [],
    });
    expect(requestDashboardRefresh).toHaveBeenCalledWith("sales");

    f.finished.resolve();
    await running;
  });

  it("routes __codex_dashboard_copy_image__ through desktop.copyDashboardChart with guest identity and falls back in browser mode", async () => {
    const docState = { dashboardVisible: true, dashboardAnnotateMode: false };
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const makePngBlob = () => {
      const blob = new Blob([pngBytes], { type: "image/png" });
      if (typeof blob.arrayBuffer !== "function") {
        Object.defineProperty(blob, "arrayBuffer", { value: async () => pngBytes.buffer.slice(0) });
      }
      return blob;
    };
    const write = vi.fn(async () => undefined);
    const prevClipboard = navigator.clipboard;
    const prevClipboardItem = (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = class {
      constructor(public items: Record<string, Blob>) {}
    };

    try {
      // 1. Native desktop mode: uses desktop.copyDashboardChart(identity, bytes), does not call navigator.clipboard.write
      const nativeCopy = vi.fn(async () => true);
      const notifyImageCopied = vi.fn();
      const f = fixture();
      f.options.desktop.copyDashboardChart = nativeCopy;
      f.controller.update({
        ...f.options,
        dashboardDocumentState: () => docState,
        notifyImageCopied,
      });
      const running = f.controller.start();
      await flush();
      await f.measured();
      f.ready.resolve();
      await flush();

      const handlers = f.handlers();
      const capability = extractCapability(f.api);
      const prepared = vi.mocked(f.options.desktop.prepare).mock.calls[0]![0];
      const callCopy = () => handlers.callTool.call(
        { signal: new AbortController().signal },
        "__codex_dashboard_copy_image__",
        { capability, blob: makePngBlob() },
      );

      await expect(callCopy()).resolves.toEqual({ structuredContent: { copied: true }, content: [] });
      expect(prepared.sandboxId).toMatch(/^(?:local-network-)?visualization-[0-9a-f]{16}$/);
      expect(nativeCopy).toHaveBeenCalledTimes(1);
      expect(nativeCopy).toHaveBeenCalledWith(
        { sandboxId: prepared.sandboxId, initId: prepared.initId },
        expect.any(Uint8Array),
      );
      expect(Array.from(nativeCopy.mock.calls[0]![1]!)).toEqual(Array.from(pngBytes));
      expect(notifyImageCopied).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();

      // Returning false fails closed without calling notifyImageCopied or navigator.clipboard.write
      nativeCopy.mockResolvedValueOnce(false);
      await expect(callCopy()).rejects.toThrow("Inline visualizations cannot call tools");
      expect(notifyImageCopied).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();

      f.finished.resolve();
      await running;

      // 2. Browser mode (no desktop.copyDashboardChart): falls back to gesture-gated navigator.clipboard.write
      const fBrowser = fixture();
      (fBrowser.options.desktop.consumeUserGesture as ReturnType<typeof vi.fn>).mockResolvedValue(true);
      const browserNotify = vi.fn();
      fBrowser.controller.update({
        ...fBrowser.options,
        dashboardDocumentState: () => docState,
        notifyImageCopied: browserNotify,
      });
      const runningBrowser = fBrowser.controller.start();
      await flush();
      await fBrowser.measured();
      fBrowser.ready.resolve();
      await flush();

      const browserCapability = extractCapability(fBrowser.api);
      await expect(fBrowser.handlers().callTool.call(
        { signal: new AbortController().signal },
        "__codex_dashboard_copy_image__",
        { capability: browserCapability, blob: makePngBlob() },
      )).resolves.toEqual({ structuredContent: { copied: true }, content: [] });
      expect(fBrowser.options.desktop.consumeUserGesture).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(browserNotify).toHaveBeenCalledTimes(1);

      fBrowser.finished.resolve();
      await runningBrowser;
    } finally {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: prevClipboard });
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = prevClipboardItem;
    }
  });

  it("serializes desktop.setLifecycle frozen/active transitions after environmentReady", async () => {
    const f = fixture();
    const events: string[] = [];
    let releaseFreeze!: () => void;
    const freezeGate = new Promise<void>(resolve => { releaseFreeze = resolve; });
    let failNext = false;
    const setLifecycle = vi.fn(async function (this: unknown, id: string, state: "frozen" | "active") {
      expect(this).toBe(f.options.desktop);
      events.push(`start:${state}:${id}`);
      if (state === "frozen" && events.length === 1) await freezeGate;
      if (failNext) {
        failNext = false;
        events.push(`reject:${state}`);
        return { ok: false, reason: "untrusted_guest", state };
      }
      events.push(`end:${state}`);
      return { ok: true, state };
    });
    f.options.desktop.setLifecycle = setLifecycle;

    const running = f.controller.start();
    await flush();
    const preparedId = (await vi.mocked(f.options.desktop.prepare).mock.results[0]!.value).id;

    // Inactive before environmentReady must NOT call setLifecycle yet.
    f.controller.update({ ...f.options, isActive: false });
    await flush();
    expect(setLifecycle).not.toHaveBeenCalled();

    // Once environmentReady fires while inactive, guest freezes with identity.id.
    f.ready.resolve();
    await flush();
    expect(events).toEqual([`start:frozen:${preparedId}`]);

    // Becoming active while freeze is still in flight queues active AFTER freeze resolves.
    f.controller.update({ ...f.options, isActive: true });
    await flush();
    expect(events).toEqual([`start:frozen:${preparedId}`]);

    releaseFreeze();
    await flush();
    await flush();
    expect(events).toEqual([
      `start:frozen:${preparedId}`,
      "end:frozen",
      `start:active:${preparedId}`,
      "end:active",
    ]);

    // Rejected transition resets desiredLifecycle so a subsequent retry is issued.
    failNext = true;
    f.controller.update({ ...f.options, isActive: false });
    await flush();
    await flush();
    expect(events).toContain("reject:frozen");
    expect(f.options.diagnostic).toHaveBeenCalledWith(
      "visualization_sandbox.lifecycle_rejected",
      expect.objectContaining({ id: preparedId, state: "frozen" }),
    );

    f.controller.update({ ...f.options, isActive: true });
    await flush();
    f.controller.update({ ...f.options, isActive: false });
    await flush();
    await flush();
    expect(setLifecycle).toHaveBeenCalledTimes(4);
    expect(events.at(-1)).toBe("end:frozen");

    f.finished.resolve();
    await running;
  });

  it("retries/reloads on connected setLifecycle failure (881902@271847), caps active retries, and skips reload when disconnected", async () => {
    // 1) Inactive freeze rejection rolls back desiredLifecycle, closes failed guest, and reloads cleanly on reactivation.
    const f1 = fixture();
    let calls1 = 0;
    f1.options.desktop.setLifecycle = vi.fn(async (_id, state) => {
      calls1 += 1;
      if (calls1 === 1) return { ok: false, reason: "cdp_error", state };
      return { ok: true, state };
    });
    const run1 = f1.controller.start();
    await flush();
    f1.ready.resolve();
    await flush();
    const firstEl = f1.controller.container.querySelector("webview");
    expect(firstEl).not.toBeNull();

    f1.controller.update({ ...f1.options, isActive: false });
    await flush();
    await flush();
    expect(calls1).toBe(1);
    expect(f1.options.diagnostic).toHaveBeenCalledWith(
      "visualization_sandbox.lifecycle_rejected",
      expect.objectContaining({ state: "frozen" }),
    );
    expect(f1.options.desktop.release).toHaveBeenCalledTimes(1);
    expect(f1.controller.container.querySelector("webview")).toBeNull();
    expect(f1.controller.getSnapshot().status).toBe("pending");

    f1.controller.update({ ...f1.options, isActive: true });
    await flush();
    await flush();
    expect(f1.options.desktop.prepare).toHaveBeenCalledTimes(2);
    expect(f1.controller.container.querySelector("webview")).not.toBeNull();
    f1.finished.resolve();
    await run1;

    // 2) Connected active resume failure triggers automatic reload up to MAX_AUTO_RECOVERY_ATTEMPTS (2), then stops looping.
    const f2 = fixture();
    let activeFailures = 0;
    f2.options.desktop.setLifecycle = vi.fn(async (_id, state) => {
      if (state === "active") {
        activeFailures += 1;
        throw new Error("resume cdp failed");
      }
      return { ok: true, state };
    });
    const run2 = f2.controller.start();
    await flush();
    f2.ready.resolve();
    await flush();

    // Retry cycle 1: freeze succeeds, active throws -> auto reload #1 (prepare #2)
    f2.controller.update({ ...f2.options, isActive: false });
    await flush();
    f2.controller.update({ ...f2.options, isActive: true });
    await flush();
    await flush();
    expect(activeFailures).toBe(1);
    expect(f2.options.desktop.prepare).toHaveBeenCalledTimes(2);
    expect(f2.options.diagnostic).toHaveBeenCalledWith(
      "visualization_sandbox.lifecycle_failed",
      expect.objectContaining({ state: "active" }),
    );

    // Retry cycle 2: freeze succeeds, active throws -> auto reload #2 (prepare #3)
    f2.controller.update({ ...f2.options, isActive: false });
    await flush();
    f2.controller.update({ ...f2.options, isActive: true });
    await flush();
    await flush();
    expect(activeFailures).toBe(2);
    expect(f2.options.desktop.prepare).toHaveBeenCalledTimes(3);

    // Retry cycle 3: cap reached -> rolls back without closing/reloading guest #3
    f2.controller.update({ ...f2.options, isActive: false });
    await flush();
    f2.controller.update({ ...f2.options, isActive: true });
    await flush();
    await flush();
    expect(activeFailures).toBe(3);
    expect(f2.options.desktop.prepare).toHaveBeenCalledTimes(3);
    expect(f2.controller.container.querySelector("webview")).not.toBeNull();
    f2.finished.resolve();
    await run2;

    // 3) Disconnected element during in-flight setLifecycle failure does NOT trigger close/reload.
    const f3 = fixture();
    let resolveInFlight!: (value: { ok: boolean; reason?: string; state: "frozen" | "active" }) => void;
    f3.options.desktop.setLifecycle = vi.fn(() => new Promise(resolve => { resolveInFlight = resolve; }));
    const run3 = f3.controller.start();
    await flush();
    f3.ready.resolve();
    await flush();
    f3.controller.update({ ...f3.options, isActive: false });
    await flush();
    const el3 = f3.controller.container.querySelector("webview")!;
    el3.remove(); // disconnect while setLifecycle is in flight
    resolveInFlight({ ok: false, reason: "cdp_error", state: "frozen" });
    await flush();
    await flush();
    expect(f3.options.desktop.release).not.toHaveBeenCalled();
    expect(f3.options.desktop.prepare).toHaveBeenCalledTimes(1);
    f3.finished.resolve();
    await run3;
  });
});
