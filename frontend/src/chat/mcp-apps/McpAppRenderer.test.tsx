/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasActiveFocusTrap, hasOtherActiveFocusTrap } from "../../hooks/useFocusTrap";
import type { McpAppReceipt } from "../../protocol/mcp-app-types";
import { MCP_APP_MAX_WIDGET_STATE_BYTES, McpAppRenderer } from "./McpAppRenderer";

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  external: vi.fn(),
  request: vi.fn(),
  prepare: vi.fn(),
  release: vi.fn(),
  bridge: {} as {
    oninitialized?: () => void;
    onmessage?: (request: { role: string; content: Array<{ type: string; text: string }> }) => Promise<{ isError: boolean }>;
    [key: string]: unknown;
  },
}));

vi.mock("../../desktop/runtime", () => ({
  isDesktop: () => true,
  openExternal: mocks.external,
  desktop: () => ({
    mcpAppSandbox: { prepare: mocks.prepare, release: mocks.release },
    preferences: { initializeSidebarWidth: (legacy?: number) => ({ width: legacy ?? 340 }) },
  }),
}));

vi.mock("../../overlays/DialogService", () => ({ showConfirm: mocks.confirm }));

vi.mock("./app-host", () => ({
  appHostRequest: mocks.request,
  appHostContext: () => ({
    displayMode: "inline",
    containerDimensions: { width: 480, maxHeight: 600 },
  }),
  createAppBridge: () => mocks.bridge,
  AppWebviewTransport: class {},
  AppFrameTransport: class {},
  moveAppContainer: vi.fn(),
}));

const app: McpAppReceipt = {
  id: "renderer-followup-app",
  title: "FollowUp Fixture",
  server: "fixture",
  tool: "fixture",
  resourceUri: "ui://fixture/followup",
  displayMode: "inline",
  readOnly: false,
};

async function mountReadyRenderer(onFollowUpMessage = vi.fn(async () => true)) {
  const view = render(
    <McpAppRenderer
      app={app}
      conversationId="conv-followup"
      onFollowUpMessage={onFollowUpMessage}
    />,
  );
  await waitFor(() => expect(mocks.bridge.onmessage).toBeTypeOf("function"));
  await act(async () => {
    mocks.bridge.oninitialized?.();
  });
  return { view, onFollowUpMessage };
}

function triggerFollowUp(text = "Inspect the selected row") {
  let promise!: Promise<{ isError: boolean }>;
  act(() => {
    promise = mocks.bridge.onmessage!({
      role: "user",
      content: [{ type: "text", text }],
    });
  });
  return promise;
}

describe("McpAppRenderer pendingFollowUp portal focus trap & widget state validation", () => {
  let prevOverflow = "";

  beforeEach(() => {
    prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "auto";
    vi.clearAllMocks();
    mocks.confirm.mockResolvedValue(true);
    mocks.external.mockResolvedValue(true);
    mocks.prepare.mockResolvedValue({
      id: "sandbox-followup",
      src: "minicode-mcp-host://view/followup",
      partition: "persist:minicode-mcp-apps",
    });
    mocks.release.mockResolvedValue(undefined);
    mocks.request.mockImplementation(async (_appId, operation) => {
      if (operation === "open") {
        return {
          viewId: "view-followup",
          frameUrl: "http://mcp-app-fixture.localhost:8000/mcp-app/frame/followup",
          frameOrigin: "http://mcp-app-fixture.localhost:8000",
          readOnly: false,
          csp: {},
          prefersBorder: false,
          toolInput: { ok: true },
          toolResult: { items: 1 },
          toolDefinition: { name: "fixture" },
          widgetState: { step: 1, label: "init" },
        };
      }
      return {};
    });
    mocks.bridge = {
      connect: vi.fn(async () => {}),
      teardownResource: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      setHostContext: vi.fn(),
      sendToolInput: vi.fn(async () => {}),
      sendToolResult: vi.fn(async () => {}),
    };
  });

  afterEach(async () => {
    cleanup();
    await Promise.resolve();
    await Promise.resolve();
    document.body.querySelector('[data-mcp-app-global-host="true"]')?.remove();
    document.body.style.overflow = prevOverflow;
  });

  it("traps focus inside the document.body portal, restores overflow and trigger focus on Escape, and ignores IME Escape", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "External Trigger";
    document.body.appendChild(trigger);
    try {
      const { view, onFollowUpMessage } = await mountReadyRenderer();
      trigger.focus();
      expect(document.activeElement).toBe(trigger);
      expect(hasActiveFocusTrap()).toBe(false);

      const pending = triggerFollowUp("Draft follow-up");
      const dialog = await screen.findByRole("dialog");
      const backdrop = dialog.parentElement as HTMLElement;

      expect(view.container.contains(backdrop)).toBe(false);
      expect(backdrop.parentElement).toBe(document.body);
      expect(hasActiveFocusTrap()).toBe(true);
      expect(hasOtherActiveFocusTrap(backdrop)).toBe(false);
      expect(document.body.style.overflow).toBe("hidden");

      const promptInput = within(dialog).getByLabelText("追问内容") as HTMLTextAreaElement;
      const sendButton = within(dialog).getByRole("button", { name: "发送追问" }) as HTMLButtonElement;
      await waitFor(() => expect(document.activeElement).toBe(promptInput));

      // Shift+Tab from first focusable wraps to last focusable; Tab from last wraps to first.
      fireEvent.keyDown(promptInput, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(sendButton);
      fireEvent.keyDown(sendButton, { key: "Tab" });
      expect(document.activeElement).toBe(promptInput);

      // IME-composing Escape must not dismiss the modal.
      fireEvent.keyDown(promptInput, { key: "Escape", isComposing: true });
      expect(screen.getByRole("dialog")).toBe(dialog);
      fireEvent.keyDown(promptInput, { key: "Escape", keyCode: 229 });
      expect(screen.getByRole("dialog")).toBe(dialog);

      // Real Escape cancels follow-up, releases trap, restores overflow and original trigger focus.
      fireEvent.keyDown(promptInput, { key: "Escape" });
      expect(await pending).toEqual({ isError: true });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(hasActiveFocusTrap()).toBe(false);
      expect(document.body.style.overflow).toBe("auto");
      expect(document.activeElement).toBe(trigger);
      expect(onFollowUpMessage).not.toHaveBeenCalled();

      view.unmount();
    } finally {
      trigger.remove();
    }
  });

  it("closes on backdrop click and Cancel button while preventing panel clicks from dismissing", async () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Invoker";
    document.body.appendChild(trigger);
    try {
      const { view, onFollowUpMessage } = await mountReadyRenderer();

      trigger.focus();
      const first = triggerFollowUp("Backdrop test");
      const firstDialog = await screen.findByRole("dialog");
      fireEvent.click(firstDialog);
      expect(screen.getByRole("dialog")).toBe(firstDialog);
      fireEvent.click(firstDialog.parentElement as HTMLElement);
      expect(await first).toEqual({ isError: true });
      expect(document.activeElement).toBe(trigger);

      trigger.focus();
      const second = triggerFollowUp("Cancel test");
      const secondDialog = await screen.findByRole("dialog");
      fireEvent.click(within(secondDialog).getByRole("button", { name: "取消" }));
      expect(await second).toEqual({ isError: true });
      expect(document.activeElement).toBe(trigger);
      expect(onFollowUpMessage).not.toHaveBeenCalled();

      view.unmount();
    } finally {
      trigger.remove();
    }
  });

  it("validates prompt emptiness, JSON syntax, exact UTF-8 32 KB limit, and reset behavior", async () => {
    const { view, onFollowUpMessage } = await mountReadyRenderer();
    const pending = triggerFollowUp("Initial prompt");
    const dialog = await screen.findByRole("dialog");
    const promptInput = within(dialog).getByLabelText("追问内容") as HTMLTextAreaElement;
    const submitBtn = within(dialog).getByRole("button", { name: "发送追问" }) as HTMLButtonElement;

    // Whitespace-only prompt disables submission.
    fireEvent.change(promptInput, { target: { value: "   \n\t  " } });
    expect(submitBtn.disabled).toBe(true);
    fireEvent.change(promptInput, { target: { value: "Valid prompt" } });
    expect(submitBtn.disabled).toBe(false);

    // Open widget state JSON editor.
    fireEvent.click(within(dialog).getByRole("button", { name: /Widget State JSON/ }));
    const stateInput = within(dialog).getByLabelText("Widget State JSON") as HTMLTextAreaElement;
    const byteCounter = dialog.querySelector("[data-widget-state-bytes]") as HTMLElement;
    expect(stateInput.value).toBe(JSON.stringify({ step: 1, label: "init" }, null, 2));

    // Invalid JSON shows alert and blocks submit.
    fireEvent.change(stateInput, { target: { value: "{broken" } });
    expect(submitBtn.disabled).toBe(true);
    expect(within(dialog).getByRole("alert").textContent).toContain("JSON 语法无效");

    // Exact UTF-8 boundary: 32767 bytes (ASCII) passes, 32768 bytes fails (code checks >= 32 * 1024).
    const prefix = '{"v":"';
    const suffix = '"}';
    const overhead = prefix.length + suffix.length;
    const exactlyUnder = `${prefix}${"a".repeat(MCP_APP_MAX_WIDGET_STATE_BYTES - overhead - 1)}${suffix}`;
    const exactlyAtLimit = `${prefix}${"a".repeat(MCP_APP_MAX_WIDGET_STATE_BYTES - overhead)}${suffix}`;

    fireEvent.change(stateInput, { target: { value: exactlyUnder } });
    expect(Number(byteCounter.getAttribute("data-widget-state-bytes"))).toBe(MCP_APP_MAX_WIDGET_STATE_BYTES - 1);
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(submitBtn.disabled).toBe(false);

    fireEvent.change(stateInput, { target: { value: exactlyAtLimit } });
    expect(Number(byteCounter.getAttribute("data-widget-state-bytes"))).toBe(MCP_APP_MAX_WIDGET_STATE_BYTES);
    expect(within(dialog).getByRole("alert").textContent).toContain("32 KB");
    expect(submitBtn.disabled).toBe(true);

    // Multi-byte UTF-8: 11000 Chinese characters is 11008 JS chars (< 32768) but 33008 UTF-8 bytes (>= 32768).
    const multiByte = `${prefix}${"中".repeat(11_000)}${suffix}`;
    expect(multiByte.length).toBeLessThan(MCP_APP_MAX_WIDGET_STATE_BYTES);
    fireEvent.change(stateInput, { target: { value: multiByte } });
    expect(Number(byteCounter.getAttribute("data-widget-state-bytes"))).toBeGreaterThanOrEqual(MCP_APP_MAX_WIDGET_STATE_BYTES);
    expect(within(dialog).getByRole("alert").textContent).toContain("32 KB");
    expect(submitBtn.disabled).toBe(true);

    // Reset restores initial JSON and re-enables submit.
    fireEvent.click(within(dialog).getByRole("button", { name: "重置状态" }));
    expect(stateInput.value).toBe(JSON.stringify({ step: 1, label: "init" }, null, 2));
    expect(within(dialog).queryByRole("alert")).toBeNull();
    expect(submitBtn.disabled).toBe(false);

    // Unchanged widget state skips set-widget-state / update-model-context RPCs.
    fireEvent.click(submitBtn);
    expect(await pending).toEqual({ isError: false });
    expect(onFollowUpMessage).toHaveBeenCalledWith("Valid prompt");
    const requestMethods = mocks.request.mock.calls
      .filter((call) => call[1] === "request")
      .map((call) => (call[2] as { method?: string })?.method);
    expect(requestMethods).toEqual([]);

    view.unmount();
  });

  it("propagates widget state update failure cleanly without invoking onFollowUpMessage", async () => {
    mocks.request.mockImplementation(async (_appId, operation, payload) => {
      if (operation === "open") {
        return {
          viewId: "view-fail",
          frameUrl: "http://mcp-app-fixture.localhost:8000/mcp-app/frame/followup",
          frameOrigin: "http://mcp-app-fixture.localhost:8000",
          readOnly: false,
          csp: {},
          prefersBorder: false,
          toolInput: {},
          toolResult: {},
          toolDefinition: { name: "fixture" },
          widgetState: { step: 1 },
        };
      }
      if (operation === "request" && (payload as { method?: string })?.method === "ui/legacy/set-widget-state") {
        throw new Error("widget state rejected");
      }
      return {};
    });

    const { view, onFollowUpMessage } = await mountReadyRenderer();
    const pending = triggerFollowUp("Update state and send");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /Widget State JSON/ }));
    fireEvent.change(within(dialog).getByLabelText("Widget State JSON"), {
      target: { value: JSON.stringify({ step: 2 }) },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "发送追问" }));

    expect(await pending).toEqual({ isError: true });
    expect(onFollowUpMessage).not.toHaveBeenCalled();
    expect((await screen.findByRole("alert")).textContent).toContain("widget state rejected");

    view.unmount();
  });
});
