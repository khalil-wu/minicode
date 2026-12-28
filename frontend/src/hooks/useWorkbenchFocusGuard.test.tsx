/* @vitest-environment jsdom */

import { cleanup, render } from "@testing-library/react";
import { StrictMode, useEffect, useLayoutEffect } from "react";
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

  it("keeps #workbench-main-chat inert across simultaneous nested unmount until the inner focus trap cleanup completes", () => {
    const { root, chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const events: string[] = [];
    const inertAtPoint: Record<string, boolean> = {};

    function ChildDialog({ open }: { open: boolean }) {
      const ref = useFocusTrap(open);
      useWorkbenchFocusGuard(open);

      useEffect(() => {
        if (!open) return;
        return () => {
          events.push("child-passive-after-guard");
          inertAtPoint.childAfterGuard = chat.inert;
        };
      }, [open]);

      if (!open) return null;
      return (
        <div ref={ref} tabIndex={-1} data-testid="child-dialog">
          <button type="button">Child action</button>
        </div>
      );
    }

    function ParentDialog({ open }: { open: boolean }) {
      const ref = useFocusTrap(open);
      useWorkbenchFocusGuard(open);

      useEffect(() => {
        if (!open) return;
        return () => {
          events.push("parent-passive-after-guard");
          inertAtPoint.parentAfterGuard = chat.inert;
        };
      }, [open]);

      if (!open) return null;
      return (
        <div ref={ref} tabIndex={-1} data-testid="parent-dialog">
          <button type="button">Parent action</button>
          <ChildDialog open={open} />
        </div>
      );
    }

    const view = render(<ParentDialog open />);
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(events).toEqual(["parent-passive-after-guard", "child-passive-after-guard"]);
    expect(inertAtPoint.parentAfterGuard).toBe(true);
    expect(inertAtPoint.childAfterGuard).toBe(false);
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("protects nested child focus trap when both parent and child rerender open=false simultaneously", () => {
    const { root, chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    let inertAfterParentGuard: boolean | undefined;
    let inertAfterChildGuard: boolean | undefined;

    function NestedPair({ open }: { open: boolean }) {
      return (
        <>
          <OverlayHarness
            open={open}
            onPassiveCleanupAfterGuard={() => {
              inertAfterParentGuard = chat.inert;
            }}
          />
          <OverlayHarness
            open={open}
            onPassiveCleanupAfterGuard={() => {
              inertAfterChildGuard = chat.inert;
            }}
          />
        </>
      );
    }

    const view = render(<NestedPair open />);
    chat.dataset.inputSurface = "workbench";
    view.rerender(<NestedPair open={false} />);

    expect(inertAfterParentGuard).toBe(true);
    expect(inertAfterChildGuard).toBe(false);
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("keeps #workbench-main-chat inert on nested simultaneous unmount when another tracked overlay remains open", () => {
    const { chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <>
        <OverlayHarness open />
        <OverlayHarness open />
      </>,
    );
    chat.dataset.inputSurface = "workbench";
    useAppStore.setState({ commandPaletteOpen: true });
    view.unmount();

    expect(writes).toEqual([true]);
    expect(chat.inert).toBe(true);
  });

  it("does not clobber externally inerted #workbench-main-chat on nested simultaneous unmount", () => {
    const { chat } = mountChatFixture("workbench", true);
    const writes = spyInertWrites(chat);

    const view = render(
      <>
        <OverlayHarness open />
        <OverlayHarness open />
      </>,
    );
    view.unmount();

    expect(writes).toEqual([]);
    expect(chat.inert).toBe(true);
  });

  it("handles sequential child-then-parent close independently without leaking ref-count", () => {
    const { root, chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <>
        <OverlayHarness open />
        <OverlayHarness open />
      </>,
    );

    chat.dataset.inputSurface = "workbench";
    view.rerender(
      <>
        <OverlayHarness open />
        <OverlayHarness open={false} />
      </>,
    );
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    // Parent trap is still open, so focus restores to the remaining trap rather than root.
    expect(chat.contains(document.activeElement)).toBe(false);
    expect(document.activeElement).not.toBe(root);
    expect(document.activeElement?.closest('[data-testid="overlay-dialog"]')).toBeTruthy();

    view.rerender(
      <>
        <OverlayHarness open={false} />
        <OverlayHarness open={false} />
      </>,
    );
    expect(writes).toEqual([true, false, true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("stays balanced across React StrictMode double-invocation and subsequent nested unmount", () => {
    const { root, chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    let inertAfterParentGuard: boolean | undefined;
    let inertAfterChildGuard: boolean | undefined;

    const view = render(
      <StrictMode>
        <OverlayHarness
          open
          onPassiveCleanupAfterGuard={() => {
            inertAfterParentGuard = chat.inert;
          }}
        />
        <OverlayHarness
          open
          onPassiveCleanupAfterGuard={() => {
            inertAfterChildGuard = chat.inert;
          }}
        />
      </StrictMode>,
    );

    expect(chat.inert).toBe(false);
    expect(writes).toEqual([]);

    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(inertAfterParentGuard).toBe(true);
    expect(inertAfterChildGuard).toBe(false);
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("stays balanced across StrictMode mount when inputSurface is already workbench", () => {
    const { root, chat } = mountChatFixture("workbench", false);
    const writes = spyInertWrites(chat);

    const view = render(
      <StrictMode>
        <OverlayHarness open />
      </StrictMode>,
    );

    // StrictMode runs simulated unmount/remount on mount: [true, false], leaving chat un-inerted.
    expect(chat.inert).toBe(false);
    expect(writes).toEqual([true, false]);

    view.unmount();
    expect(writes).toEqual([true, false, true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("does not double-increment or leak ref-count across chat -> workbench re-open cycles", () => {
    const { root, chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(<OverlayHarness open />);
    // Close while chat owns input (no acquire).
    view.rerender(<OverlayHarness open={false} />);
    expect(writes).toEqual([]);

    // Re-open, flip to workbench, close.
    view.rerender(<OverlayHarness open />);
    chat.dataset.inputSurface = "workbench";
    view.rerender(<OverlayHarness open={false} />);
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);

    // Re-open again and unmount while still workbench.
    view.rerender(<OverlayHarness open />);
    view.unmount();
    expect(writes).toEqual([true, false, true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("cleans up the ref-count entry when chat is disconnected on nested unmount so later dialogs respect existing inert state", () => {
    const { chat, textarea } = mountChatFixture("chat", false);
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <>
        <OverlayHarness
          open
          onLayoutCleanupAfterGuard={() => {
            chat.remove();
          }}
        />
        <OverlayHarness open />
      </>,
    );

    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true]);
    expect(chat.inert).toBe(true);

    // Re-attaching the still-inert element must be treated as externally inert (count === 0).
    document.body.appendChild(chat);
    const nextView = render(<OverlayHarness open />);
    nextView.unmount();

    expect(writes).toEqual([true]);
    expect(chat.inert).toBe(true);
  });
});
