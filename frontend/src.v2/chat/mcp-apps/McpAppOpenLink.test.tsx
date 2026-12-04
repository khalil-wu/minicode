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
  desktop: () => ({ mcpAppSandbox: { prepare: mocks.prepare, release: mocks.release } }) }));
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
  // 1. Hanging teardownResource must never leave a blocking overlay in document.body on unmount.
  mocks.bridge.teardownResource = vi.fn(() => new Promise(() => {}));
  const firstRender = render(<McpAppRenderer app={app} conversationId="owner" />);
  await waitFor(() => expect(mocks.bridge.oninitialized).toBeTypeOf("function"));
  const overlayBeforeUnmount = document.body.querySelector<HTMLElement>(`[data-mcp-app-id="${app.id}"]`);
  expect(overlayBeforeUnmount).not.toBeNull();

  firstRender.unmount();
  // Synchronous removal — zero 30s ghost overlay!
  expect(document.body.querySelector(`[data-mcp-app-id="${app.id}"]`)).toBeNull();
  expect(overlayBeforeUnmount!.style.visibility).toBe("hidden");
  expect(overlayBeforeUnmount!.style.pointerEvents).toBe("none");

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
  const onFollowUpMessage = vi.fn(async () => true);
  mocks.request.mockImplementation(async (_app, operation) => operation === "open"
    ? {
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
    }
    : {});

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
      method: "ui/update-model-context",
      params: { widgetState: { step: 2 } },
    }),
  );

  view.unmount();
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
