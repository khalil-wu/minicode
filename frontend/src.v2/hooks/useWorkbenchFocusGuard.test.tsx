/* @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react";
import { useEffect, useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { useSpotlightStore } from "../overlays/spotlight-store";
import { useFocusTrap } from "./useFocusTrap";
import { useWorkbenchFocusGuard } from "./useWorkbenchFocusGuard";

function OverlayHarness({
  open,
  onLayoutCleanupAfterGuard,
  onPassiveCleanupAfterGuard,
}: {
  open: boolean;
  onLayoutCleanupAfterGuard?: () => void;
  onPassiveCleanupAfterGuard?: () => void;
}) {
  const ref = useFocusTrap(open);
  useWorkbenchFocusGuard(open);

  useLayoutEffect(() => {
    if (!open || !onLayoutCleanupAfterGuard) return;
    return onLayoutCleanupAfterGuard;
  }, [open, onLayoutCleanupAfterGuard]);

  useEffect(() => {
    if (!open || !onPassiveCleanupAfterGuard) return;
    return onPassiveCleanupAfterGuard;
  }, [open, onPassiveCleanupAfterGuard]);

  if (!open) return null;
  return (
    <div ref={ref} tabIndex={-1} data-testid="overlay-dialog">
      <button type="button">Overlay action</button>
    </div>
  );
}

function resetOverlayFlags() {
  useAppStore.setState({
    commandPaletteOpen: false,
    quickOpenVisible: false,
    shortcutsHelpOpen: false,
    liveArtifactsOpen: false,
    taskRunnerOpen: false,
    testExplorerOpen: false,
    pullRequestsOpen: false,
  });
  useSpotlightStore.setState({ open: false });
}

function mountChatFixture(inputSurface: "chat" | "workbench", initialInert = false) {
  const root = document.createElement("div");
  root.setAttribute("data-focus-restore-root", "true");
  root.tabIndex = -1;

  const chat = document.createElement("aside");
  chat.id = "workbench-main-chat";
  chat.dataset.inputSurface = inputSurface;
  chat.inert = initialInert;
  if (initialInert) chat.setAttribute("inert", "");

  const textarea = document.createElement("textarea");
  chat.appendChild(textarea);

  root.appendChild(chat);
  document.body.appendChild(root);
  return { root, chat, textarea };
}

function spyInertWrites(el: HTMLElement) {
  const writes: boolean[] = [];
  const origDescriptor =
    Object.getOwnPropertyDescriptor(HTMLElement.prototype, "inert")
    ?? Object.getOwnPropertyDescriptor(el, "inert");
  let value = origDescriptor?.get
    ? Boolean(origDescriptor.get.call(el))
    : Boolean(origDescriptor?.value || el.hasAttribute("inert"));
  Object.defineProperty(el, "inert", {
    configurable: true,
    get: () => (origDescriptor?.get ? Boolean(origDescriptor.get.call(el)) : value),
    set: (next: boolean) => {
      value = Boolean(next);
      writes.push(value);
      if (origDescriptor?.set) {
        origDescriptor.set.call(el, value);
      } else {
        el.toggleAttribute("inert", value);
      }
    },
  });
  return writes;
}

describe("useWorkbenchFocusGuard", () => {
  beforeEach(() => {
    resetOverlayFlags();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
  });

  afterEach(() => {
    cleanup();
    resetOverlayFlags();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("does not inert #workbench-main-chat when closing normally while chat owns input", () => {
    const { chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();
    expect(document.activeElement).toBe(textarea);

    const view = render(<OverlayHarness open />);
    expect(document.activeElement).not.toBe(textarea);

    view.rerender(<OverlayHarness open={false} />);
    expect(writes).toEqual([]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(textarea);
  });

  it("inerts on layout cleanup before useFocusTrap restores focus on chat -> workbench flip, then restores inert=false in passive cleanup", () => {
    const { root, chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    let inertDuringLayoutCleanup: boolean | undefined;
    let inertAfterPassiveCleanup: boolean | undefined;
    const view = render(
      <OverlayHarness
        open
        onLayoutCleanupAfterGuard={() => {
          inertDuringLayoutCleanup = chat.inert;
        }}
        onPassiveCleanupAfterGuard={() => {
          inertAfterPassiveCleanup = chat.inert;
        }}
      />,
    );

    chat.dataset.inputSurface = "workbench";
    view.rerender(<OverlayHarness open={false} />);

    expect(inertDuringLayoutCleanup).toBe(true);
    expect(inertAfterPassiveCleanup).toBe(false);
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("also guards and restores when the overlay unmounts while open", () => {
    const { root, chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(<OverlayHarness open />);
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it.each([
    ["commandPaletteOpen", () => useAppStore.setState({ commandPaletteOpen: true })],
    ["quickOpenVisible", () => useAppStore.setState({ quickOpenVisible: true })],
    ["shortcutsHelpOpen", () => useAppStore.setState({ shortcutsHelpOpen: true })],
    ["liveArtifactsOpen", () => useAppStore.setState({ liveArtifactsOpen: true })],
    ["taskRunnerOpen", () => useAppStore.setState({ taskRunnerOpen: true })],
    ["testExplorerOpen", () => useAppStore.setState({ testExplorerOpen: true })],
    ["pullRequestsOpen", () => useAppStore.setState({ pullRequestsOpen: true })],
    ["spotlightStore.open", () => useSpotlightStore.setState({ open: true })],
  ])("keeps #workbench-main-chat inert when %s is still open", (_label, activateOther) => {
    const { chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(<OverlayHarness open />);
    chat.dataset.inputSurface = "workbench";
    activateOther();
    view.rerender(<OverlayHarness open={false} />);

    expect(writes).toEqual([true]);
    expect(chat.inert).toBe(true);
  });

  it("does not clobber an already-inert #workbench-main-chat", () => {
    const { chat } = mountChatFixture("workbench", true);
    const writes = spyInertWrites(chat);

    const view = render(<OverlayHarness open />);
    view.rerender(<OverlayHarness open={false} />);

    expect(writes).toEqual([]);
    expect(chat.inert).toBe(true);
  });

  it("does not clear inert when #workbench-main-chat is disconnected before passive cleanup", () => {
    const { chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <OverlayHarness
        open
        onLayoutCleanupAfterGuard={() => {
          chat.remove();
        }}
      />,
    );

    chat.dataset.inputSurface = "workbench";
    view.rerender(<OverlayHarness open={false} />);

    expect(writes).toEqual([true]);
    expect(chat.inert).toBe(true);
    expect(chat.isConnected).toBe(false);
  });

  it("does not clear inert when #workbench-main-chat is hidden before passive cleanup", () => {
    const { chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <OverlayHarness
        open
        onLayoutCleanupAfterGuard={() => {
          chat.hidden = true;
        }}
      />,
    );

    chat.dataset.inputSurface = "workbench";
    view.rerender(<OverlayHarness open={false} />);

    expect(writes).toEqual([true]);
    expect(chat.inert).toBe(true);
    expect(chat.hidden).toBe(true);
  });
});
