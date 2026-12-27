/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../../stores";
import { useSpotlightStore } from "../../overlays/spotlight-store";
import { VisualizationConfirmationController } from "./visualization-confirmation";
import { VisualizationConfirmationDialog } from "./VisualizationConfirmationDialog";
import { nativeVisualizationLabelsForLocale } from "./visualization-labels";
import { createVisualizationPromptCodec } from "./visualization-prompt-codec";

const testPromptCodec = createVisualizationPromptCodec({
  locale: "en-US",
  openExternal: async () => true,
});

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

function mountChatFixture() {
  const root = document.createElement("div");
  root.setAttribute("data-focus-restore-root", "true");
  root.tabIndex = -1;

  const chat = document.createElement("aside");
  chat.id = "workbench-main-chat";
  chat.dataset.inputSurface = "chat";
  chat.inert = false;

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

describe("VisualizationConfirmationDialog workbench focus guard", () => {
  beforeEach(() => {
    resetOverlayFlags();
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      disconnect() {}
      unobserve() {}
    });
  });

  afterEach(() => {
    cleanup();
    resetOverlayFlags();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("guards #workbench-main-chat on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const controller = new VisualizationConfirmationController();
    const labels = nativeVisualizationLabelsForLocale("en-US");
    render(
      <VisualizationConfirmationDialog
        controller={controller}
        windowZoom={1}
        labels={labels}
        promptCodec={testPromptCodec}
      />,
    );

    let pending!: Promise<string>;
    await act(async () => {
      pending = controller.request({ prompt: "Follow up prompt" }, new AbortController().signal);
    });
    const settled = expect(pending).rejects.toThrow("Follow-up message was not confirmed");
    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    await settled;

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards #workbench-main-chat on Cancel button click after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const controller = new VisualizationConfirmationController();
    const labels = nativeVisualizationLabelsForLocale("en-US");
    render(
      <VisualizationConfirmationDialog
        controller={controller}
        windowZoom={1}
        labels={labels}
        promptCodec={testPromptCodec}
      />,
    );

    let pending!: Promise<string>;
    await act(async () => {
      pending = controller.request({ prompt: "Follow up prompt" }, new AbortController().signal);
    });
    const settled = expect(pending).rejects.toThrow("Follow-up message was not confirmed");

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: labels.cancel }));
    });
    await settled;

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });
});
