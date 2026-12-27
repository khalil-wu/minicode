/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpAppRenderer } from "./McpAppRenderer";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";

const mocks = vi.hoisted(() => ({ confirm: vi.fn(), external: vi.fn(), request: vi.fn(), prepare: vi.fn(), release: vi.fn(),
  bridge: {} as {
    onopenlink?: (request: { url: string }) => Promise<{ isError: boolean }>;
    onrequestdisplaymode?: (request: { mode: "inline" | "fullscreen" }) => Promise<{ mode: "inline" | "fullscreen" }>;
    onrequestteardown?: () => void;
    onmessage?: (request: { role: string; content: Array<{ type: string; text: string }> }) => Promise<{ isError: boolean }>;
    setHostContext?: ReturnType<typeof vi.fn>;
    [key: string]: unknown;
  } }));
vi.mock("../../desktop/runtime", () => ({ isDesktop: () => true, openExternal: mocks.external,
  desktop: () => ({
    mcpAppSandbox: { prepare: mocks.prepare, release: mocks.release },
    preferences: { initializeSidebarWidth: (legacy?: number) => ({ width: legacy ?? 340 }) },
  }) }));
vi.mock("../../overlays/DialogService", () => ({ showConfirm: mocks.confirm }));
vi.mock("./app-host", () => ({
  appHostRequest: mocks.request,
  appHostContext: (_view: unknown, container: HTMLElement, fullscreen: boolean) => {
    const rect = container.getBoundingClientRect();
    const width = Math.round(rect.width) || container.clientWidth;
    const height = Math.round(rect.height) || container.clientHeight;
    return {
      displayMode: fullscreen ? "fullscreen" : "inline",
      containerDimensions: fullscreen ? { width, height } : { width, maxHeight: 600 },
    };
  },
  createAppBridge: () => mocks.bridge,
  AppWebviewTransport: class {},
  AppFrameTransport: class {},
  moveAppContainer: vi.fn(),
}));

const app: McpAppReceipt = { id: "fixture-app", title: "Fixture App", server: "fixture", tool: "fixture",
  resourceUri: "ui://fixture/view", displayMode: "inline", readOnly: false };
beforeEach(() => {
  vi.clearAllMocks();
  mocks.confirm.mockResolvedValue(true);
  mocks.external.mockResolvedValue(true);
  mocks.prepare.mockResolvedValue({ id: "sandbox", src: "minicode-mcp-host://view/fixture", partition: "persist:minicode-mcp-apps" });
  mocks.release.mockResolvedValue(undefined);
  mocks.request.mockImplementation(async (_app, operation) => operation === "open" ? { viewId: "view", frameUrl: "http://mcp-app-fixture.localhost:8000/mcp-app/frame/fixture",
    frameOrigin: "http://mcp-app-fixture.localhost:8000", readOnly: false, csp: {}, prefersBorder: false, toolInput: {}, toolResult: {}, toolDefinition: { name: "fixture" } } : {});
  mocks.bridge = { connect: vi.fn(async () => {}), teardownResource: vi.fn(async () => {}), close: vi.fn(async () => {}),
    setHostContext: vi.fn(), sendToolInput: vi.fn(async () => {}), sendToolResult: vi.fn(async () => {}) };
});
afterEach(async () => { cleanup(); await Promise.resolve(); await Promise.resolve(); });

const openLink = async (url: string) => {
  render(<McpAppRenderer app={app} conversationId="owner" />);
  await waitFor(() => expect(mocks.bridge.onopenlink).toBeTypeOf("function"));
  return mocks.bridge.onopenlink!({ url });
};

it.each(["http://localhost:8080/", "mailto:user@example.com", "codex://threads/fixture", "codex-dev://threads/fixture"])(
  "rejects unsupported MCP link %s before consent or an OS action", async url => {
    expect(await openLink(url)).toEqual({ isError: true });
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.external).not.toHaveBeenCalled();
  });

it("opens an HTTPS MCP link only after the visible consent and returns the native receipt", async () => {
  const url = "https://example.com/docs?from=app";
  expect(await openLink(url)).toEqual({ isError: false });
  expect(mocks.confirm).toHaveBeenCalledWith({ title: "Fixture App", message: `打开此链接？\n${url}`, confirmLabel: "打开" });
  expect(mocks.external).toHaveBeenCalledWith(url);
  expect(mocks.confirm.mock.invocationCallOrder[0]).toBeLessThan(mocks.external.mock.invocationCallOrder[0]);
});

it("keeps a denied HTTPS request from reaching the native opener", async () => {
  mocks.confirm.mockResolvedValue(false);
  expect(await openLink("https://example.com/denied")).toEqual({ isError: true });
  expect(mocks.external).not.toHaveBeenCalled();
});

it("returns a rejected native receipt as an actual MCP link failure", async () => {
  mocks.external.mockResolvedValue(false);
  expect(await openLink("https://example.com/rejected")).toEqual({ isError: true });
});

it("preserves a native opener exception for the App RPC error response", async () => {
  mocks.external.mockRejectedValue(new Error("OS rejected the external URL"));
  await expect(openLink("https://example.com/error")).rejects.toThrow("OS rejected the external URL");
});


it("keeps one overlay host and guest webview without reparenting across inline, panel, resize and hide transitions", async () => {
  const inlineWrapper = document.createElement("div");
  inlineWrapper.style.overflowY = "auto";
  inlineWrapper.getBoundingClientRect = () => new DOMRect(0, 100, 640, 400);

  const panelHost = document.createElement("div");
  panelHost.id = "workbench-right-sidebar";
  let panelRect = new DOMRect(660, 40, 420, 680);
  const panelAnchor = document.createElement("div");
  panelAnchor.getBoundingClientRect = () => panelRect;
  panelHost.appendChild(panelAnchor);
  document.body.append(inlineWrapper, panelHost);

  const inlineSlotRectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this === panelAnchor) return panelRect;
    if (this === inlineWrapper) return new DOMRect(0, 100, 640, 400);
    if (this.classList.contains("mc-mcp-app-inline")) return new DOMRect(20, 140, 580, 320);
    return new DOMRect(0, 0, 0, 0);
  });

  const onDisplayModeChange = vi.fn();
  try {
    const view = (fullscreenContainer: HTMLElement | null) => (
      <McpAppRenderer
        app={app}
        conversationId="owner"
        inlineContainer={null}
        fullscreenContainer={fullscreenContainer}
        onDisplayModeChange={onDisplayModeChange}
      />
    );
    const { rerender, unmount } = render(view(null), { container: inlineWrapper });
    await waitFor(() => expect(mocks.prepare).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.bridge.oninitialized).toBeTypeOf("function"));

    const globalHost = document.body.querySelector<HTMLElement>('[data-mcp-app-global-host="true"]');
    expect(globalHost).not.toBeNull();
    const overlayHost = globalHost!.querySelector<HTMLElement>(`[data-mcp-app-id="${app.id}"]`);
    expect(overlayHost).not.toBeNull();
    const initialFrame = overlayHost!.querySelector("webview");
    expect(initialFrame).not.toBeNull();

    // 1. Expand inline -> right panel: parent must remain globalHost, guest webview must not recreate.
    rerender(view(panelAnchor));
    expect(overlayHost!.parentElement).toBe(globalHost);
    expect(overlayHost!.querySelector("webview")).toBe(initialFrame);
    expect(overlayHost!.classList.contains("mc-mcp-app-fullscreen")).toBe(true);
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect(mocks.release).not.toHaveBeenCalled();
    expect(mocks.bridge.setHostContext).toHaveBeenLastCalledWith({
      displayMode: "fullscreen",
      containerDimensions: { width: 420, height: 680 },
    });

    // 2. Widen panel to main workspace: geometry and hostContext update cleanly, same guest preserved.
    panelRect = new DOMRect(240, 40, 960, 720);
    window.dispatchEvent(new Event("resize"));
    expect(overlayHost!.style.width).toBe("960px");
    expect(mocks.bridge.setHostContext).toHaveBeenLastCalledWith({
      displayMode: "fullscreen",
      containerDimensions: { width: 960, height: 720 },
    });

    // 3. Ancestor hidden (e.g. collapsed right panel) hides overlay WITHOUT detaching or releasing guest.
    panelHost.setAttribute("aria-hidden", "true");
    window.dispatchEvent(new Event("resize"));
    expect(overlayHost!.style.visibility).toBe("hidden");
    expect(overlayHost!.parentElement).toBe(globalHost);
    expect(mocks.release).not.toHaveBeenCalled();
    panelHost.removeAttribute("aria-hidden");

    // 4. Close panel back to inline + App request-display-mode round-trip: still single guest, zero releases.
    await mocks.bridge.onrequestdisplaymode!({ mode: "inline" });
    expect(onDisplayModeChange).toHaveBeenCalledWith("inline", app);
    rerender(view(null));
    expect(overlayHost!.parentElement).toBe(globalHost);
    expect(overlayHost!.querySelector("webview")).toBe(initialFrame);
    expect(overlayHost!.style.visibility).toBe("visible");
    expect(mocks.bridge.setHostContext).toHaveBeenLastCalledWith({
      displayMode: "inline",
      containerDimensions: { width: 580, maxHeight: 600 },
    });
    expect(mocks.prepare).toHaveBeenCalledTimes(1);
    expect(mocks.release).not.toHaveBeenCalled();

    // 5. Partial scroll clipping applies clip-path without removing host.
    vi.spyOn(inlineWrapper.querySelector(".mc-mcp-app-inline")!, "getBoundingClientRect").mockReturnValue(
      new DOMRect(20, 40, 580, 320),
    );
    window.dispatchEvent(new Event("scroll"));
    expect(overlayHost!.style.clipPath).toBe("inset(60px 0px 0px 0px)");

    unmount();
    await waitFor(() => expect(mocks.release).toHaveBeenCalledTimes(1));
  } finally {
    inlineSlotRectSpy.mockRestore();
    inlineWrapper.remove();
    panelHost.remove();
    document.body.querySelector('[data-mcp-app-global-host="true"]')?.remove();
  }
});

it("immediately hides and detaches the top-level overlay on unmount even if teardownResource hangs, and supports retry and inline return", async () => {
  // 1. Hanging teardownResource must hide immediately, dispatch teardown while host is still connected,
  //    and bound DOM removal to the 500ms timeout (zero 30s ghost overlay).
  let hostConnectedDuringTeardown = false;
  mocks.bridge.teardownResource = vi.fn(() => {
    const current = document.body.querySelector<HTMLElement>(`[data-mcp-app-id="${app.id}"]`);
    hostConnectedDuringTeardown = Boolean(current?.isConnected);
    return new Promise(() => {});
  });
  const firstRender = render(<McpAppRenderer app={app} conversationId="owner" />);
  await waitFor(() => expect(mocks.bridge.oninitialized).toBeTypeOf("function"));
  const overlayBeforeUnmount = document.body.querySelector<HTMLElement>(`[data-mcp-app-id="${app.id}"]`);
  expect(overlayBeforeUnmount).not.toBeNull();

  firstRender.unmount();
  // Synchronously hidden so pointer events are never intercepted, while teardownResource
  // ran synchronously before host removal!
  expect(mocks.bridge.teardownResource).toHaveBeenCalledTimes(1);
  expect(hostConnectedDuringTeardown).toBe(true);
  expect(overlayBeforeUnmount!.style.visibility).toBe("hidden");
  expect(overlayBeforeUnmount!.style.pointerEvents).toBe("none");
  // Bounded 500ms timeout removes the host automatically (never lingers 30s)
  await waitFor(() => expect(document.body.querySelector(`[data-mcp-app-id="${app.id}"]`)).toBeNull(), { timeout: 1500 });

  // 2. Open failure shows a retry button that reloads the MCP App cleanly, and fullscreen mode offers return-to-inline.
  mocks.request.mockRejectedValueOnce(new Error("Gateway 502"));
  const panelAnchor = document.createElement("div");
  document.body.appendChild(panelAnchor);
  const onDisplayModeChange = vi.fn();
  try {
    const view = render(
      <McpAppRenderer
        app={app}
        conversationId="owner"
        fullscreenContainer={panelAnchor}
        onDisplayModeChange={onDisplayModeChange}
      />,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("Gateway 502");
    fireEvent.click(screen.getByRole("button", { name: "切回内联" }));
    expect(onDisplayModeChange).toHaveBeenCalledWith("inline", app);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: `切回内联 ${app.title}` })).toBeTruthy());
    view.unmount();
  } finally {
    panelAnchor.remove();
    document.body.querySelector('[data-mcp-app-global-host="true"]')?.remove();
  }
});

it("W11UI-03: opens editable follow-up confirmation modal with 32KB JSON validation, supports raw output toggle and nav controls", async () => {
  const callOrder: string[] = [];
  const onFollowUpMessage = vi.fn(async () => {
    callOrder.push("onFollowUpMessage");
    return true;
  });
  mocks.request.mockImplementation(async (_app, operation, payload) => {
    if (operation === "open") {
      return {
        viewId: "view-w11",
        frameUrl: "http://mcp-app-fixture.localhost:8000/mcp-app/frame/fixture",
        frameOrigin: "http://mcp-app-fixture.localhost:8000",
        readOnly: false,
        csp: {},
        prefersBorder: false,
        toolInput: { query: "hello" },
        toolResult: { ok: true, rows: 2 },
        toolDefinition: { name: "fixture" },
        widgetState: { step: 1 },
      };
    }
    if (operation === "request" && payload && typeof payload === "object" && "method" in payload) {
      callOrder.push(String((payload as { method: string }).method));
    }
    return {};
  });

  const view = render(
    <McpAppRenderer
      app={app}
      conversationId="owner"
      onFollowUpMessage={onFollowUpMessage}
      onDisplayModeChange={vi.fn()}
    />,
  );
  await waitFor(() => expect(mocks.bridge.onmessage).toBeTypeOf("function"));
  await act(async () => {
    (mocks.bridge.oninitialized as (() => void) | undefined)?.();
  });

  // Back / Forward & Raw JSON toggle in header
  expect(screen.getByRole("button", { name: `${app.title} 后退` })).toBeTruthy();
  expect(screen.getByRole("button", { name: `${app.title} 前进` })).toBeTruthy();
  const rawToggle = screen.getByRole("button", { name: `查看 ${app.title} 原始输出` });
  fireEvent.click(rawToggle);
  const rawPanel = view.container.querySelector('[data-mcp-raw-output="true"]');
  expect(rawPanel?.textContent).toContain('"rows": 2');
  fireEvent.click(rawToggle);
  expect(view.container.querySelector('[data-mcp-raw-output="true"]')).toBeNull();

  // Trigger editable follow-up confirmation modal
  let followUpPromise!: Promise<{ isError: boolean }>;
  act(() => {
    followUpPromise = mocks.bridge.onmessage!({
      role: "user",
      content: [{ type: "text", text: "Initial widget prompt" }],
    });
  });

  const modal = await screen.findByRole("dialog");
  expect(modal.getAttribute("data-mcp-followup-modal")).toBe("true");
  const promptInput = screen.getByLabelText("追问内容") as HTMLTextAreaElement;
  expect(promptInput.value).toBe("Initial widget prompt");
  fireEvent.change(promptInput, { target: { value: "Edited widget prompt" } });

  // Expand Widget State JSON editor & test invalid JSON + >= 32KB validation + Reset
  fireEvent.click(screen.getByRole("button", { name: /Widget State JSON/ }));
  const stateInput = screen.getByLabelText("Widget State JSON") as HTMLTextAreaElement;
  const submitBtn = screen.getByRole("button", { name: "发送追问" }) as HTMLButtonElement;

  fireEvent.change(stateInput, { target: { value: "{invalid json" } });
  expect(submitBtn.disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("JSON 语法无效");

  fireEvent.change(stateInput, { target: { value: JSON.stringify({ pad: "x".repeat(33 * 1024) }) } });
  expect(submitBtn.disabled).toBe(true);
  expect(screen.getByRole("alert").textContent).toContain("32 KB");

  fireEvent.click(screen.getByRole("button", { name: "重置状态" }));
  expect(submitBtn.disabled).toBe(false);
  fireEvent.change(stateInput, { target: { value: JSON.stringify({ step: 2 }) } });
  expect(submitBtn.disabled).toBe(false);

  fireEvent.click(submitBtn);
  expect(await followUpPromise).toEqual({ isError: false });
  expect(onFollowUpMessage).toHaveBeenCalledWith("Edited widget prompt");
  expect(mocks.request).toHaveBeenCalledWith(
    app.id,
    "request",
    expect.objectContaining({
      method: "ui/legacy/set-widget-state",
      params: { state: { step: 2 } },
    }),
  );
  expect(mocks.request).toHaveBeenCalledWith(
    app.id,
    "request",
    expect.objectContaining({
      method: "ui/update-model-context",
      params: { structuredContent: { widgetState: { step: 2 } } },
    }),
  );
  expect(callOrder).toEqual(["ui/legacy/set-widget-state", "ui/update-model-context", "onFollowUpMessage"]);

  view.unmount();
  document.body.querySelector('[data-mcp-app-global-host="true"]')?.remove();
});

it("W10FW3-04 & W10FW3-02: guards unmount during pending bridge.connect/follow-up modal and consumes matching mcp-app deep links", async () => {
  // 1. Unmount while bridge.connect is still pending must not leak the 5s init timer or emit timeout error
  vi.useFakeTimers();
  try {
    let resolveConnect!: () => void;
    mocks.bridge.connect = vi.fn(() => new Promise<void>((resolve) => { resolveConnect = resolve; }));
    const onStateChange = vi.fn();
    const view = render(<McpAppRenderer app={app} conversationId="owner" onStateChange={onStateChange} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.bridge.connect).toHaveBeenCalledTimes(1);
    view.unmount();
    await act(async () => {
      resolveConnect();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(onStateChange).not.toHaveBeenCalledWith(expect.objectContaining({ error: expect.stringContaining("5") }));
  } finally {
    vi.useRealTimers();
    mocks.bridge.connect = vi.fn(async () => {});
    document.body.querySelector('[data-mcp-app-global-host="true"]')?.remove();
  }

  // 2. Unmount while follow-up modal is open settles bridge.onmessage Promise cleanly + consumes matching deep-link
  const view2 = render(<McpAppRenderer app={app} conversationId="owner" onFollowUpMessage={vi.fn(async () => true)} />);
  await waitFor(() => expect(mocks.bridge.onmessage).toBeTypeOf("function"));
  await act(async () => {
    (mocks.bridge.oninitialized as (() => void) | undefined)?.();
  });

  act(() => {
    window.dispatchEvent(new CustomEvent("mcp-app:deep-link", {
      detail: { server: app.server, toolName: app.tool, view: "board", tab: "tasks", params: "q=1" },
    }));
  });
  const deepLinkBanner = view2.container.querySelector('[data-mcp-app-deeplink="true"]');
  expect(deepLinkBanner?.textContent).toContain("view=board");
  expect(deepLinkBanner?.textContent).toContain("tab=tasks");
  expect(deepLinkBanner?.textContent).toContain("params=q=1");
  expect(mocks.request).toHaveBeenCalledWith(
    app.id,
    "request",
    expect.objectContaining({
      method: "ui/update-model-context",
      params: { structuredContent: { deepLink: { view: "board", tab: "tasks", params: "q=1" } } },
    }),
  );

  let pendingPromise!: Promise<{ isError: boolean }>;
  act(() => {
    pendingPromise = mocks.bridge.onmessage!({
      role: "user",
      content: [{ type: "text", text: "Will unmount before confirm" }],
    });
  });
  await screen.findByRole("dialog");
  view2.unmount();
  expect(await pendingPromise).toEqual({ isError: true });
  document.body.querySelector('[data-mcp-app-global-host="true"]')?.remove();
});

it("W11UI-03: surfaces 5-second ui/initialize handshake timeout diagnostics with expandable details", async () => {
  vi.useFakeTimers();
  try {
    const view = render(<McpAppRenderer app={app} conversationId="owner" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.bridge.oninitialized).toBeTypeOf("function");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("ui/initialize");
    const detailsToggle = screen.getByRole("button", { name: "超时诊断详情" });
    fireEvent.click(detailsToggle);
    const diagnostics = view.container.querySelector('[data-mcp-timeout-diagnostics="true"]');
    expect(diagnostics?.textContent).toContain("ui/initialize → ui/notifications/initialized (5000ms)");
    expect(diagnostics?.textContent).toContain("awaiting_ui_initialize");
    view.unmount();
  } finally {
    vi.useRealTimers();
    document.body.querySelector('[data-mcp-app-global-host="true"]')?.remove();
  }
});

it("FE8-01 / W10FW5-03: dispatches teardownResource before host.remove() and frame.destroy(), and safely tears down in web mode", async () => {
  const events: string[] = [];
  let hostConnectedAtTeardown = false;
  let destroyCalledAtTeardown = false;
  const destroySpy = vi.fn(() => { events.push("frame.destroy"); });
  mocks.bridge.teardownResource = vi.fn(async () => {
    const current = document.body.querySelector<HTMLElement>(`[data-mcp-app-id="${app.id}"]`);
    hostConnectedAtTeardown = Boolean(current?.isConnected);
    destroyCalledAtTeardown = destroySpy.mock.calls.length > 0;
    events.push("teardownResource");
  });

  // Desktop webview path: teardownResource must run before destroy() and host.remove()
  const desktopView = render(<McpAppRenderer app={app} conversationId="owner" />);
  await waitFor(() => expect(mocks.bridge.oninitialized).toBeTypeOf("function"));
  const overlay = document.body.querySelector<HTMLElement>(`[data-mcp-app-id="${app.id}"]`)!;
  const webview = overlay.querySelector("webview") as HTMLElement & { destroy?: () => void };
  expect(webview).toBeTruthy();
  webview.destroy = destroySpy;
  const origRemove = overlay.remove.bind(overlay);
  overlay.remove = () => { events.push("host.remove"); origRemove(); };

  desktopView.unmount();
  expect(hostConnectedAtTeardown).toBe(true);
  expect(destroyCalledAtTeardown).toBe(false);
  await waitFor(() => expect(document.body.querySelector(`[data-mcp-app-id="${app.id}"]`)).toBeNull());
  expect(destroySpy).toHaveBeenCalledTimes(1);
  expect(events).toEqual(["teardownResource", "frame.destroy", "host.remove"]);

  // Web mode without desktop mcpAppSandbox bridge tears down without throwing or leaking host
  const prevBridge = (window as unknown as { minicodeDesktop?: unknown }).minicodeDesktop;
  (window as unknown as { minicodeDesktop?: unknown }).minicodeDesktop = undefined;
  try {
    const view = render(<McpAppRenderer app={app} conversationId="owner" />);
    await waitFor(() => expect(mocks.bridge.oninitialized).toBeTypeOf("function"));
    expect(document.body.querySelector(`[data-mcp-app-id="${app.id}"]`)).toBeTruthy();
    expect(() => view.unmount()).not.toThrow();
    await waitFor(() => expect(document.body.querySelector(`[data-mcp-app-id="${app.id}"]`)).toBeNull());
  } finally {
    (window as unknown as { minicodeDesktop?: unknown }).minicodeDesktop = prevBridge;
    document.body.querySelector('[data-mcp-app-global-host="true"]')?.remove();
  }
});
