// @vitest-environment jsdom
import { sidebarWidthHost } from "../../test/sidebar-width-host";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useFocusTrap } from "../hooks/useFocusTrap";

const runtimeMocks = vi.hoisted(() => ({
  embeddedBrowser: {
    pageCommand: vi.fn(async () => ({
      requestId: 1,
      zoomFactor: 1,
      hostname: "example.com",
      origin: "https://example.com",
      secure: true,
      cookieCount: 2,
    })),
    getSitePolicy: vi.fn(async () => ({ categories: [], defaults: {}, sites: [], devices: [] })),
    setSitePolicy: vi.fn(async () => ({ categories: [], defaults: {}, sites: [], devices: [] })),
    downloads: vi.fn(async () => []),
    onDownloadsChanged: vi.fn(() => () => {}),
    onDownloadPeek: vi.fn(() => () => {}),
    downloadAction: vi.fn(async () => ({ ok: true })),
  },
  cuaPip: {
    getState: vi.fn(async () => ({
      visible: false,
      position: "bottom-right" as const,
      hiddenConversations: [],
      hiddenGlobally: false,
    })),
    onStateChanged: vi.fn(() => () => {}),
    show: vi.fn(async () => ({ visible: true, position: "bottom-right" as const, hiddenConversations: [], hiddenGlobally: false })),
    hide: vi.fn(async () => ({ visible: false, position: "bottom-right" as const, hiddenConversations: [], hiddenGlobally: false })),
    togglePosition: vi.fn(async () => ({ visible: false, position: "top-right" as const, hiddenConversations: [], hiddenGlobally: false })),
    setHiddenForChat: vi.fn(async () => ({ visible: false, position: "bottom-right" as const, hiddenConversations: ["conv-1"], hiddenGlobally: false })),
    setHiddenGlobally: vi.fn(async () => ({ visible: false, position: "bottom-right" as const, hiddenConversations: [], hiddenGlobally: true })),
  },
  settingsListeners: new Set<() => void>(),
}));

vi.mock("../desktop/runtime", () => ({
  desktop: () => ({
    preferences: sidebarWidthHost,
    embeddedBrowser: runtimeMocks.embeddedBrowser,
    cuaPip: runtimeMocks.cuaPip,
  }),
  isDesktop: () => true,
  onEmbeddedBrowserEvent: () => () => {},
  onEmbeddedBrowserSettingsChanged: (listener: () => void) => {
    runtimeMocks.settingsListeners.add(listener);
    return () => runtimeMocks.settingsListeners.delete(listener);
  },
  embeddedBrowserClearSiteData: vi.fn(async () => true),
  embeddedBrowserGetSettings: vi.fn(async () => ({})),
  embeddedBrowserSetSettings: vi.fn(async () => ({})),
}));

import { BrowserSiteInfo } from "./BrowserPageActions";
import { BrowserCuaPipControl } from "./BrowserAgentControlOverlay";
import { BrowserDownloadsControl } from "./BrowserDownloadsPopover";
import { TerminalShellProfilePicker } from "./TerminalShellProfilePicker";
import { PresentationEditorSlideshow } from "../editors/PresentationEditorSlideshow";

function ActiveTrapHarness() {
  const ref = useFocusTrap(true);
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Mock modal">
      <button type="button">Modal button</button>
    </div>
  );
}

function SiteInfoHarness({ onCloseSpy, showTrap = false }: { onCloseSpy: () => void; showTrap?: boolean }) {
  const [anchorEl, setAnchorEl] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(true);
  const handleClose = () => {
    setOpen(false);
    onCloseSpy();
  };
  return (
    <div>
      <button type="button" ref={setAnchorEl}>Site info trigger</button>
      <input type="text" aria-label="External input" />
      <div role="listbox" aria-label="Nested listbox">
        <button type="button">Nested option</button>
      </div>
      {open && anchorEl && (
        <BrowserSiteInfo
          conversationId="conv-1"
          tabId="tab-1"
          url="https://example.com/"
          anchor={anchorEl}
          onClose={handleClose}
        />
      )}
      {showTrap && <ActiveTrapHarness />}
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Non-modal dialog/popover Escape layering and focus restoration", () => {
  it("BrowserSiteInfo stops Escape propagation, restores focus to anchor, and ignores non-scoped/IME/modal Escape", async () => {
    const onClose = vi.fn();
    render(<SiteInfoHarness onCloseSpy={onClose} showTrap={false} />);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "站点信息" })).toBeTruthy());

    // Non-Element pointerdown target (Text node) must not throw
    const textNode = document.createTextNode("outside text");
    document.body.appendChild(textNode);
    expect(() => {
      fireEvent.pointerDown(textNode);
    }).not.toThrow();
    document.body.removeChild(textNode);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Re-mount cleanly for Escape layering checks
    cleanup();
    onClose.mockClear();
    const view2 = render(<SiteInfoHarness onCloseSpy={onClose} showTrap={false} />);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "站点信息" })).toBeTruthy());
    const dialog2 = screen.getByRole("dialog", { name: "站点信息" });
    const trigger2 = screen.getByRole("button", { name: "Site info trigger" });
    const ext2 = screen.getByLabelText("External input");
    const nested2 = screen.getByRole("button", { name: "Nested option" });
    const closeBtn2 = screen.getByRole("button", { name: "关闭" });

    // Escape in external input does not close popover
    ext2.focus();
    fireEvent.keyDown(ext2, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // Escape in nested listbox does not close popover
    nested2.focus();
    fireEvent.keyDown(nested2, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // IME composing Escape inside popover does not close popover
    closeBtn2.focus();
    fireEvent.keyDown(closeBtn2, { key: "Escape", isComposing: true });
    fireEvent.keyDown(closeBtn2, { key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    // defaultPrevented Escape inside popover does not close popover
    const preventedEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    preventedEvent.preventDefault();
    act(() => { closeBtn2.dispatchEvent(preventedEvent); });
    expect(onClose).not.toHaveBeenCalled();

    // Escape while an active modal focus trap exists does not close popover
    view2.rerender(<SiteInfoHarness onCloseSpy={onClose} showTrap={true} />);
    fireEvent.keyDown(closeBtn2, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    // Now without modal trap, Escape closes popover, calls preventDefault, stops propagation, and restores focus to anchor
    view2.rerender(<SiteInfoHarness onCloseSpy={onClose} showTrap={false} />);
    closeBtn2.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { dialog2.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger2);
  });

  it("BrowserSiteInfo close button restores focus to anchor", async () => {
    const onClose = vi.fn();
    render(<SiteInfoHarness onCloseSpy={onClose} />);
    await waitFor(() => expect(screen.getByRole("dialog", { name: "站点信息" })).toBeTruthy());
    const trigger = screen.getByRole("button", { name: "Site info trigger" });
    const closeBtn = screen.getByRole("button", { name: "关闭" });
    closeBtn.focus();
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
  });

  it("BrowserCuaPipControl scopes Escape, ignores modal/IME/external Escape, and restores focus to trigger", async () => {
    const { rerender } = render(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserCuaPipControl conversationId="conv-1" />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "画中画实时预览" });
    const externalInput = screen.getByLabelText("External input");
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();

    // External focused input Escape does not close PiP popover
    externalInput.focus();
    fireEvent.keyDown(externalInput, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();

    // IME composing Escape inside PiP popover does not close
    const closeBtn = screen.getByRole("button", { name: "关闭画中画控制" });
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: "Escape", isComposing: true });
    fireEvent.keyDown(closeBtn, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();

    // Modal focus trap active -> Escape ignored
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserCuaPipControl conversationId="conv-1" />
        <ActiveTrapHarness />
      </div>,
    );
    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();

    // Remove modal trap -> Escape closes, calls preventDefault, restores focus to trigger
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserCuaPipControl conversationId="conv-1" />
      </div>,
    );
    closeBtn.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { closeBtn.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(screen.queryByRole("dialog", { name: "画中画实时预览控制" })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Close button also restores focus to trigger
    fireEvent.click(trigger);
    const closeBtn2 = screen.getByRole("button", { name: "关闭画中画控制" });
    closeBtn2.focus();
    fireEvent.click(closeBtn2);
    expect(document.activeElement).toBe(trigger);

    // Outside click closes without stealing focus from external input
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "画中画实时预览控制" })).toBeTruthy();
    externalInput.focus();
    fireEvent.pointerDown(externalInput);
    expect(screen.queryByRole("dialog", { name: "画中画实时预览控制" })).toBeNull();
    expect(document.activeElement).toBe(externalInput);
  });

  it("BrowserDownloadsControl scopes Escape, ignores modal/IME/external Escape, and restores focus to trigger", () => {
    const { rerender } = render(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserDownloadsControl />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "下载" });
    const externalInput = screen.getByLabelText("External input");
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "浏览器下载" })).toBeTruthy();

    // External input Escape does not close downloads popover or steal focus
    externalInput.focus();
    fireEvent.keyDown(externalInput, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "浏览器下载" })).toBeTruthy();
    expect(document.activeElement).toBe(externalInput);

    // IME Escape ignored
    const closeBtn = screen.getByRole("button", { name: "关闭下载列表" });
    closeBtn.focus();
    fireEvent.keyDown(closeBtn, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "浏览器下载" })).toBeTruthy();

    // Modal focus trap active -> Escape ignored
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserDownloadsControl />
        <ActiveTrapHarness />
      </div>,
    );
    fireEvent.keyDown(closeBtn, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "浏览器下载" })).toBeTruthy();

    // Without modal trap -> Escape closes, calls preventDefault, restores focus
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <BrowserDownloadsControl />
      </div>,
    );
    closeBtn.focus();
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { closeBtn.dispatchEvent(esc); });
    expect(esc.defaultPrevented).toBe(true);
    expect(screen.queryByRole("dialog", { name: "浏览器下载" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("TerminalShellProfilePicker does not intercept Escape in capture phase when modal trap or external focus is active", () => {
    const onSelect = vi.fn();
    const { rerender } = render(
      <div>
        <input type="text" aria-label="External input" />
        <TerminalShellProfilePicker platform="darwin" onSelectProfile={onSelect} />
      </div>,
    );
    const trigger = screen.getByRole("button", { name: "选择终端配置" });
    const externalInput = screen.getByLabelText("External input");
    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "选择终端配置" })).toBeTruthy();

    // External input Escape does not close profile picker
    externalInput.focus();
    fireEvent.keyDown(externalInput, { key: "Escape" });
    expect(screen.getByRole("menu", { name: "选择终端配置" })).toBeTruthy();

    // Modal focus trap active -> Escape must reach modal, not be swallowed by capture listener
    const modalKeySpy = vi.fn();
    rerender(
      <div onKeyDown={modalKeySpy}>
        <input type="text" aria-label="External input" />
        <TerminalShellProfilePicker platform="darwin" onSelectProfile={onSelect} />
        <ActiveTrapHarness />
      </div>,
    );
    const modalBtn = screen.getByRole("button", { name: "Modal button" });
    modalBtn.focus();
    fireEvent.keyDown(modalBtn, { key: "Escape" });
    expect(modalKeySpy).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("menu", { name: "选择终端配置" })).toBeTruthy();

    // Without modal trap -> Escape inside menu closes menu and restores focus to trigger
    rerender(
      <div>
        <input type="text" aria-label="External input" />
        <TerminalShellProfilePicker platform="darwin" onSelectProfile={onSelect} />
      </div>,
    );
    const menu = screen.getByRole("menu", { name: "选择终端配置" });
    const firstItem = screen.getAllByRole("menuitem")[0];
    firstItem.focus();
    fireEvent.keyDown(firstItem, { key: "Escape", isComposing: true });
    expect(screen.getByRole("menu", { name: "选择终端配置" })).toBeTruthy();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "选择终端配置" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("PresentationEditorSlideshow guards Escape against IME, defaultPrevented, and nested modal dialogs", () => {
    const onClose = vi.fn();
    const onStep = vi.fn();
    const onToggleNotes = vi.fn();
    render(
      <div>
        <div role="dialog" aria-modal="true" aria-label="Nested modal">
          <button type="button">Nested modal btn</button>
        </div>
        <PresentationEditorSlideshow
          title="Deck"
          slides={[]}
          currentSlideIndex={0}
          withNotes={false}
          fullscreen={false}
          isEn
          onStep={onStep}
          onToggleNotes={onToggleNotes}
          onClose={onClose}
        />
      </div>,
    );
    const nestedBtn = screen.getByRole("button", { name: "Nested modal btn" });
    nestedBtn.focus();
    fireEvent.keyDown(nestedBtn, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    const stage = screen.getByTestId("presentation-slideshow-stage");
    stage.focus();
    fireEvent.keyDown(stage, { key: "Escape", isComposing: true });
    fireEvent.keyDown(stage, { key: "Escape", keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();

    const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => { stage.dispatchEvent(prevented); });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(stage, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
