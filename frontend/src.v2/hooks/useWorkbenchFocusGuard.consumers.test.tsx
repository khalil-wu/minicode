/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { useSpotlightStore } from "../overlays/spotlight-store";
import { showAlert, showConfirm } from "../overlays/DialogService";
import { ProjectDialog } from "../overlays/ProjectDialog";
import { AgentEditor } from "../overlays/AgentEditor";
import { FeedbackDiagnosticsModal } from "../overlays/FeedbackDiagnosticsModal";
import { openThreadHandoffModal } from "../overlays/ThreadHandoffModal";
import { RemoteFilePicker } from "../overlays/RemoteFilePicker";
import { RemoteDirectoryPicker } from "../overlays/RemoteDirectoryPicker";
import { McpSourceCallDetails } from "../shell/tabs/sources/McpSourceCallDetails";

function resetOverlayFlags() {
  useAppStore.setState({
    commandPaletteOpen: false,
    quickOpenVisible: false,
    shortcutsHelpOpen: false,
    liveArtifactsOpen: false,
    taskRunnerOpen: false,
    testExplorerOpen: false,
    pullRequestsOpen: false,
    agentEditorOpen: false,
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

describe("useWorkbenchFocusGuard consumer overlays", () => {
  beforeEach(() => {
    resetOverlayFlags();
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));
  });

  afterEach(() => {
    cleanup();
    resetOverlayFlags();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("guards DialogService showConfirm/showAlert on chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    let resultPromise!: Promise<boolean>;
    await act(async () => {
      resultPromise = showConfirm({ title: "Confirm", message: "Proceed?" });
    });
    chat.dataset.inputSurface = "workbench";
    const dialog = screen.getByRole("dialog");
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    expect(await resultPromise).toBe(false);
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);

    textarea.focus();
    chat.dataset.inputSurface = "chat";
    let alertPromise!: Promise<void>;
    await act(async () => {
      alertPromise = showAlert({ title: "Notice", message: "Done" });
    });
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    });
    await alertPromise;
    expect(writes).toEqual([true, false, true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards ProjectDialog on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <ProjectDialog onClose={() => {}} onSaved={() => {}} />
      </LanguageProvider>,
    );
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards AgentEditor when open toggles false after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    useAppStore.setState({ agentEditorOpen: true });

    const view = render(
      <LanguageProvider locale="en-US">
        <AgentEditor />
      </LanguageProvider>,
    );
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      useAppStore.setState({ agentEditorOpen: false });
    });
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards FeedbackDiagnosticsModal on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <FeedbackDiagnosticsModal onClose={() => {}} />
      </LanguageProvider>,
    );
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards ThreadHandoffModal on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    let outcomePromise!: ReturnType<typeof openThreadHandoffModal>;
    await act(async () => {
      outcomePromise = openThreadHandoffModal({
        conversationId: "conv-1",
        taskName: "Test task",
        initialTarget: "worktree",
        initialPreflight: { allowed: true, fingerprint: "fp-1", checks: [] },
        onPreflight: async () => ({ data: { allowed: true, fingerprint: "fp-1", checks: [] }, message: "" }),
        onExecute: async () => ({ ok: true, message: "" }),
      });
    });
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    });
    const outcome = await outcomePromise;
    expect(outcome.cancelled).toBe(true);
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards RemoteFilePicker on unmount after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <RemoteFilePicker
          initialDirectoryPath="/work"
          platform="darwin"
          listDirectory={async () => ({ directoryPath: "/work", parentPath: "/", entries: [] })}
          onResult={() => {}}
        />
      </LanguageProvider>,
    );
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards RemoteDirectoryPicker on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <RemoteDirectoryPicker
          initialDirectoryPath="/work"
          platform="darwin"
          listDirectory={async () => ({ directoryPath: "/work", parentPath: "/", entries: [] })}
          onResult={() => {}}
        />
      </LanguageProvider>,
    );
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards McpSourceCallDetails RawOutputDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const host = document.createElement("div");
    chat.appendChild(host);

    render(
      <LanguageProvider locale="en-US">
        <McpSourceCallDetails
          conversationId="conv-1"
          record={{
            id: "call-1",
            name: "mcp__srv__tool",
            args: {},
            status: "completed",
            mcpSource: { server: "srv", tool: "tool" },
            mcpResult: { content: [{ type: "text", text: "ok" }] },
          }}
        />
      </LanguageProvider>,
      { container: host },
    );
    const trigger = screen.getByRole("button", { name: /raw/i });
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(chat.contains(trigger)).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });
});
