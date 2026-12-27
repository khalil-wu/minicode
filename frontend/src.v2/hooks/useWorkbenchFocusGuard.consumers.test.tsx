/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { ForkFromTurnDialog } from "../chat/ForkFromTurnDialog";
import { FolderTrustDialog } from "../workspace/FolderTrustDialog";
import { AssistantMarkdownCell } from "../chat/cells/AssistantMarkdownCell";
import { MarkdownRenderer } from "../chat/messages/MarkdownRenderer";
import { ComposerHookReview } from "../composer/ComposerHookReview";
import { QueuedMessageList } from "../composer/QueuedMessageList";
import { ImagePreviewOverlay } from "../components/image-preview/ImagePreviewOverlay";
import { ImageViewDialog } from "../components/image-preview/ImageViewDialog";
import { ImageEraseLayer } from "../components/image-preview/ImageEraseLayer";
import { ImageMarkupEditor } from "../components/image-preview/ImageMarkupEditor";
import { ImagePreviewWorkspace } from "../components/image-preview/ImagePreviewWorkspace";
import { closeImagePreviewOverlay, openImagePreviewOverlay } from "../components/image-preview/image-preview-state";

const consumerMocks = vi.hoisted(() => ({
  fetchWithTimeout: vi.fn(),
}));

vi.mock("mermaid", () => ({
  default: {
    initialize: vi.fn(),
    registerLayoutLoaders: vi.fn(),
    render: vi.fn(async (id: string) => ({
      svg: `<svg id="${id}" viewBox="0 0 100 60" role="img"><text>Rendered Mermaid</text></svg>`,
    })),
  },
}));

vi.mock("../protocol/api", async (load) => ({
  ...await load<typeof import("../protocol/api")>(),
  apiBase: () => "http://localhost:8765",
  authHeaders: () => ({}),
  fetchWithTimeout: consumerMocks.fetchWithTimeout,
}));

const SAMPLE_IMAGE_SRC = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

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
    consumerMocks.fetchWithTimeout.mockReset();
    consumerMocks.fetchWithTimeout.mockImplementation(async () => new Response(JSON.stringify({}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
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
    closeImagePreviewOverlay({ restoreFocus: false });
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

  it("guards ForkFromTurnDialog on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <ForkFromTurnDialog isWorktree={false} isGitRepo={true} currentBranch="main" onResult={() => {}} />
      </LanguageProvider>,
    );
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards FolderTrustDialog on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <FolderTrustDialog folderPath="/work/repo" onDecision={() => {}} />
      </LanguageProvider>,
    );
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards AssistantMarkdownCell HookStatsDialogContent on Escape after chat -> workbench flip", async () => {
    const { root, chat } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const host = document.createElement("div");
    chat.appendChild(host);

    render(
      <LanguageProvider locale="en-US">
        <AssistantMarkdownCell
          conversationId="conv-hook-stats"
          workspaceRoot="/work/repo"
          cell={{
            kind: "assistant-markdown",
            id: "a-hook-stats",
            messageId: "m-hook-stats",
            markdownSource: "hello",
            streaming: false,
            copyable: true,
            createdAt: 1000,
            completedAt: 2000,
            turnDiagnostics: {
              autoReviews: [],
              hooks: [{ title: "lint", status: "ok" }],
              memoryCitations: [],
              skills: [],
            },
          }}
        />
      </LanguageProvider>,
      { container: host },
    );

    const moreButton = screen.getByRole("button", { name: "More actions" });
    await act(async () => {
      fireEvent.click(moreButton);
    });
    const hooksItem = await screen.findByRole("menuitem", { name: /Hook stats/i });
    await act(async () => {
      fireEvent.click(hooksItem);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards MarkdownRenderer MermaidPreview on Escape after chat -> workbench flip", async () => {
    const { root, chat } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const host = document.createElement("div");
    chat.appendChild(host);
    // renderMermaidInStaging references `fallback` inside the rAF callback.
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      const id = window.setTimeout(() => cb(0), 0);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      window.clearTimeout(id);
    });

    render(
      <LanguageProvider locale="en-US">
        <MarkdownRenderer content={"```mermaid\ngraph TD\n  A-->B\n```"} />
      </LanguageProvider>,
      { container: host },
    );
    const expandButton = await screen.findByRole("button", { name: "Expand diagram" }, { timeout: 3000 });
    expandButton.focus();
    await act(async () => {
      fireEvent.click(expandButton);
    });
    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    chat.dataset.inputSurface = "workbench";
    // First Escape dismisses the auto-focused Download button's Tooltip; second closes the dialog.
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards MarkdownRenderer MarkdownImageConsent on Escape after chat -> workbench flip", async () => {
    const { root, chat } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const host = document.createElement("div");
    chat.appendChild(host);

    render(
      <LanguageProvider locale="en-US">
        <MarkdownRenderer content="![chart](https://assets.example/one.png)" conversationId="c1" turnId="t1" />
      </LanguageProvider>,
      { container: host },
    );
    const trigger = screen.getByRole("button", { name: /Load image|加载图片/i });
    trigger.focus();
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards MarkdownRenderer MarkdownTablePreview on Escape after chat -> workbench flip", async () => {
    const { root, chat } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const host = document.createElement("div");
    chat.appendChild(host);

    render(
      <LanguageProvider locale="en-US">
        <MarkdownRenderer content={"| A | B |\n| - | - |\n| 1 | 2 |"} allowWideBlocks />
      </LanguageProvider>,
      { container: host },
    );
    const expandButton = screen.getByRole("button", { name: "Expand table" });
    expandButton.focus();
    await act(async () => {
      fireEvent.click(expandButton);
    });
    expect(screen.getByRole("dialog", { name: "Table preview" })).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards ComposerHookReview HookReviewDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const host = document.createElement("div");
    chat.appendChild(host);
    useAppStore.setState({ workingDirectory: "/work/repo", isConnected: true });
    consumerMocks.fetchWithTimeout.mockResolvedValueOnce(new Response(JSON.stringify({
      hooks: [{
        key: "hook-1",
        event: "pre_tool_use",
        handler_type: "command",
        matcher: "Bash",
        command: "echo test",
        prompt: null,
        url: null,
        source_path: "/work/repo/.minicode/hooks.json",
        source: "project",
        plugin_id: null,
        enabled: true,
        is_managed: false,
        current_hash: "hash-1",
        trust_status: "untrusted",
        timeout_seconds: 10,
      }],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    render(
      <LanguageProvider locale="en-US">
        <ComposerHookReview />
      </LanguageProvider>,
      { container: host },
    );
    const trigger = await screen.findByRole("button", { name: /Review hooks|审查钩子/i });
    trigger.focus();
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards QueuedMessageList QueuedMessagePreviewModal on Escape after chat -> workbench flip", async () => {
    const { root, chat } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const host = document.createElement("div");
    chat.appendChild(host);
    useAppStore.setState({
      isConnected: true,
      isStreaming: false,
      conversationId: "conv-q",
      messages: [{
        id: "q-1",
        role: "user",
        content: "Queued follow-up message",
        timestamp: Date.now(),
        queueState: "queued",
        queueMessageId: "qm-1",
      }],
    });

    render(
      <LanguageProvider locale="en-US">
        <QueuedMessageList />
      </LanguageProvider>,
      { container: host },
    );
    const trigger = screen.getByRole("button", { name: "Preview queued message 1" });
    trigger.focus();
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(screen.getByRole("dialog", { name: "Queued message preview" })).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards ImagePreviewOverlay on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    render(
      <LanguageProvider locale="en-US">
        <ImagePreviewOverlay />
      </LanguageProvider>,
    );
    await act(async () => {
      openImagePreviewOverlay({
        ownerId: "test-overlay",
        items: [{ id: "img-1", src: SAMPLE_IMAGE_SRC, alt: "Sample" }],
      });
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards ImageViewDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    const onClose = vi.fn();

    const view = render(
      <LanguageProvider locale="en-US">
        <ImageViewDialog
          occurrenceKey="occ-1"
          src={SAMPLE_IMAGE_SRC}
          alt="Sample"
          downloadFileName="sample.png"
          onClose={onClose}
          onImageError={() => {}}
        />
      </LanguageProvider>,
    );
    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    // First Escape dismisses the auto-focused Download button's Tooltip; second closes the dialog.
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards ImageEraseLayer discard confirmation dialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const toolbarHost = document.createElement("div");
    document.body.appendChild(toolbarHost);
    textarea.focus();

    render(
      <LanguageProvider locale="en-US">
        <ImageEraseLayer
          item={{ id: "img-e", src: SAMPLE_IMAGE_SRC, alt: "Erase sample" }}
          naturalSize={{ width: 100, height: 100 }}
          capabilities={{ localMarkup: true, localComment: true, serverEraseInpaint: false, serverRemoveBackground: false }}
          toolbarPortalTarget={toolbarHost}
          onCancel={() => {}}
          onSubmitServerErase={() => {}}
        />
      </LanguageProvider>,
    );
    const canvas = document.querySelector(".mc-image-erase-canvas") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100, x: 0, y: 0, toJSON: () => ({}),
    });
    await act(async () => {
      fireEvent.pointerDown(canvas, { isPrimary: true, pointerId: 1, button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(canvas, { isPrimary: true, pointerId: 1, clientX: 30, clientY: 30 });
      fireEvent.pointerUp(canvas, { isPrimary: true, pointerId: 1, clientX: 30, clientY: 30 });
    });
    const cancelBtn = within(toolbarHost).getByRole("button", { name: "Cancel" });
    await act(async () => {
      fireEvent.click(cancelBtn);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards ImageMarkupEditor discard confirmation dialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const toolbarHost = document.createElement("div");
    document.body.appendChild(toolbarHost);
    textarea.focus();

    render(
      <LanguageProvider locale="en-US">
        <ImageMarkupEditor
          item={{ id: "img-m", src: SAMPLE_IMAGE_SRC, alt: "Markup sample" }}
          imageElement={null}
          naturalSize={{ width: 100, height: 100 }}
          toolbarPortalTarget={toolbarHost}
          onCancel={() => {}}
          onSaved={() => {}}
        />
      </LanguageProvider>,
    );
    const svg = document.querySelector(".mc-image-markup-svg") as SVGSVGElement;
    vi.spyOn(svg, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100, x: 0, y: 0, toJSON: () => ({}),
    });
    await act(async () => {
      fireEvent.pointerDown(svg, { isPrimary: true, pointerId: 1, button: 0, clientX: 10, clientY: 10 });
      fireEvent.pointerMove(svg, { isPrimary: true, pointerId: 1, clientX: 60, clientY: 60 });
      fireEvent.pointerUp(svg, { isPrimary: true, pointerId: 1, clientX: 60, clientY: 60 });
    });
    const cancelBtn = within(toolbarHost).getByRole("button", { name: "Cancel" });
    await act(async () => {
      fireEvent.click(cancelBtn);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards ImagePreviewWorkspace comment discard dialog in panel mode on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    render(
      <LanguageProvider locale="en-US">
        <ImagePreviewWorkspace
          item={{ id: "img-ws", src: SAMPLE_IMAGE_SRC, alt: "Panel sample" }}
          presentation="panel"
        />
      </LanguageProvider>,
    );
    const commentBtn = await screen.findByRole("button", { name: "Add comment" });
    await act(async () => {
      fireEvent.click(commentBtn);
    });
    const surface = await screen.findByRole("button", { name: "Image comment surface" }, { timeout: 3000 });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200, x: 0, y: 0, toJSON: () => ({}),
    });
    await act(async () => {
      fireEvent.click(surface, { detail: 0, clientX: 0, clientY: 0 });
    });
    const input = await screen.findByPlaceholderText("Add a comment...");
    await act(async () => {
      fireEvent.change(input, { target: { value: "Check alignment" } });
      fireEvent.keyDown(input, { key: "Enter" });
    });
    const cancelBtn = screen.getByRole("button", { name: "Cancel" });
    await act(async () => {
      fireEvent.click(cancelBtn);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });
});
