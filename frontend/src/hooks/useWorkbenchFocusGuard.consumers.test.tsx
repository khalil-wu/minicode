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
import { useKeyboardShortcuts } from "./useKeyboardShortcuts";
import { getWebSocketSender, registerWebSocketSender } from "../protocol/ws-outbox";
import { ImagePreviewOverlay } from "../components/image-preview/ImagePreviewOverlay";
import { ImageViewDialog } from "../components/image-preview/ImageViewDialog";
import { ImageEraseLayer } from "../components/image-preview/ImageEraseLayer";
import { ImageMarkupEditor } from "../components/image-preview/ImageMarkupEditor";
import { ImagePreviewWorkspace } from "../components/image-preview/ImagePreviewWorkspace";
import { closeImagePreviewOverlay, openImagePreviewOverlay } from "../components/image-preview/image-preview-state";
import { codeThemesForVariant } from "../lib/code-themes";
import { AppearanceThemeSharing } from "../overlays/AppearanceThemeSharing";
import { AutomationFrequencySection } from "../overlays/AutomationFrequencySection";
import { BrowserIntegrationTab } from "../overlays/BrowserIntegrationTab";
import { BrowserPersonalDataSettings } from "../overlays/BrowserPersonalDataSettings";
import { BrowserUsePermissions } from "../overlays/BrowserUsePermissions";
import { ClearBrowsingDataDialog } from "../overlays/ClearBrowsingDataDialog";
import { ConnectionsTab } from "../overlays/ConnectionsTab";
import { DefaultProviderDeleteDialog } from "../overlays/DefaultProviderDeleteDialog";
import { SkillDetailsDialog } from "../overlays/SkillDetailsDialog";
import { SourcePetsTab } from "../overlays/SourcePetsTab";
import { StorageTab } from "../overlays/StorageTab";
import { DebugModal } from "../overlays/DebugSettingsTab";
import { GitBranchSwitcherModal } from "../overlays/GitBranchSwitcherModal";
import PluginInstallModal from "../overlays/PluginInstallModal";
import { EditorEncodingPicker } from "../panels/EditorEncodingPicker";
import { FileTimelineModal } from "../panels/FileTimelineModal";
import { SidebarRenameDialog } from "../shell/SidebarRenameDialog";
import { showTabCloseConfirmation } from "../shell/TabCloseConfirmationDialog";
import { SidebarRemoteHostEditorModal } from "../shell/SidebarSecondaryOverlays";
import { PullRequestMergeModal, PullRequestSubmitReviewModal } from "../overlays/PullRequestWorkflowWidgets";
import { ComposerSketchModal, ManagedWorktreeGuideModal, RemoteHostErrorModal } from "../composer/ComposerExtendedModals";
import RealtimeVoiceOnboardingModal from "../composer/RealtimeVoiceOnboardingModal";
import { PresentationEditor } from "../editors/PresentationEditor";
import { WorkbookEditor } from "../editors/WorkbookEditor";
import { WorkspaceTabsOverview } from "../workbench/WorkspaceTabsOverview";
import { McpAppRenderer } from "../chat/mcp-apps/McpAppRenderer";
import { browserUseSettings, embeddedBrowserSettings } from "../../tests/support/browser-settings";
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";

const consumerMocks = vi.hoisted(() => ({
  fetchWithTimeout: vi.fn(),
  sessionId: undefined as string | undefined,
  mcpBridge: null as null | { onmessage?: (payload: { content: Array<{ type: string; text: string }> }) => Promise<{ isError?: boolean }>; oninitialized?: () => void },
}));

vi.mock("../chat/mcp-apps/app-host", async (load) => {
  const actual = await load<typeof import("../chat/mcp-apps/app-host")>();
  return {
    ...actual,
    appHostRequest: vi.fn(async (_appId: string, action: string) => {
      if (action === "open") {
        return {
          viewId: "view-1",
          frameUrl: "https://example.invalid/mcp-app",
          frameOrigin: "https://example.invalid",
          readOnly: false,
          prefersBorder: false,
          toolInput: {},
          toolResult: { content: [] },
          widgetState: { count: 1 },
        };
      }
      return {};
    }),
    createAppBridge: vi.fn(() => {
      const bridge = {
        oninitialized: undefined as undefined | (() => void),
        onsizechange: undefined as undefined | ((size: { height?: number }) => void),
        onrequestdisplaymode: undefined as undefined | ((arg: { mode: string }) => Promise<{ mode: string }>),
        onopenlink: undefined as undefined | ((arg: { url: string }) => Promise<{ isError: boolean }>),
        onmessage: undefined as undefined | ((payload: { content: Array<{ type: string; text: string }> }) => Promise<{ isError?: boolean }>),
        connect: vi.fn(async () => {}),
        close: vi.fn(async () => {}),
        sendToolInput: vi.fn(async () => {}),
        sendToolResult: vi.fn(async () => {}),
        sendHostContextChanged: vi.fn(async () => {}),
        setHostContext: vi.fn(),
      };
      consumerMocks.mcpBridge = bridge;
      return bridge;
    }),
    AppFrameTransport: class {
      async start() {}
      async send() {}
      async close() {}
    },
    AppWebviewTransport: class {
      async start() {}
      async send() {}
      async close() {}
    },
  };
});

vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => (consumerMocks.sessionId ? { sessionId: consumerMocks.sessionId } : undefined),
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

  it("branches in the existing worktree directly and cancels a backdrop click without a target", () => {
    const result = vi.fn();
    const { unmount } = render(
      <LanguageProvider locale="en-US">
        <ForkFromTurnDialog isWorktree isGitRepo onResult={result} />
      </LanguageProvider>,
    );
    const dialog = screen.getByRole("dialog", { name: "Branch chat from here" });
    fireEvent.click(dialog);
    expect(result).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: /Use this worktree.*Both chats work on the same files/ }));
    expect(result).toHaveBeenCalledExactlyOnceWith("same");
    unmount();
    result.mockClear();
    render(
      <LanguageProvider locale="en-US">
        <ForkFromTurnDialog isWorktree={false} isGitRepo={false} onResult={result} />
      </LanguageProvider>,
    );
    const localOnly = screen.getByRole("dialog", { name: "Branch chat from here" });
    expect(within(localOnly).getAllByRole("button")).toHaveLength(1);
    expect(within(localOnly).getByRole("button", { name: /Use this workspace/ })).toBeTruthy();
    fireEvent.click(localOnly.parentElement!);
    expect(result).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("guards ForkFromTurnDialog on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <ForkFromTurnDialog isWorktree={false} isGitRepo={true} onResult={() => {}} />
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

  it("closes the queued text preview on Escape without taking workbench focus or interrupting the turn", () => {
    const { root, chat } = mountChatFixture();
    const writes = spyInertWrites(chat);
    const host = document.createElement("div");
    chat.appendChild(host);
    const previousSender = getWebSocketSender();
    const send = vi.fn(() => true);
    const oldState = useAppStore.getState();
    useAppStore.setState({
      isConnected: true,
      isStreaming: true,
      conversationId: "conv-q",
      messages: [{ id: "active-q", role: "assistant", turnId: "turn-q", isStreaming: true, content: "Working", timestamp: 1 }, {
        id: "q-1",
        role: "user",
        content: "Queued follow-up\nmessage",
        timestamp: 2,
        queueState: "queued",
        queueMessageId: "qm-1",
      }],
    });
    function QueueWithShortcuts() {
      useKeyboardShortcuts();
      return <QueuedMessageList />;
    }
    registerWebSocketSender(send);
    try {
      render(<LanguageProvider locale="en-US"><QueueWithShortcuts /></LanguageProvider>, { container: host });
      const trigger = screen.getByRole("group", { name: "Preview queued message 1: Queued follow-up message" });
      act(() => trigger.focus());
      const dialog = screen.getByRole("dialog", { name: "Queued message preview" });
      fireEvent.keyDown(trigger, { key: "Tab" });
      const focused = document.activeElement!;
      expect(dialog.contains(focused)).toBe(true);
      const restored = vi.spyOn(trigger, "focus");

      chat.dataset.inputSurface = "workbench";
      expect(fireEvent.keyDown(focused, { key: "Escape" })).toBe(false);
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(writes).toEqual([]);
      expect(chat.inert).toBe(false);
      expect(restored).not.toHaveBeenCalled();
      expect(root.contains(document.activeElement)).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(useAppStore.getState().isStreaming).toBe(true);
    } finally {
      registerWebSocketSender(previousSender);
      act(() => useAppStore.setState({ isConnected: oldState.isConnected, isStreaming: oldState.isStreaming,
        conversationId: oldState.conversationId, messages: oldState.messages }));
    }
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
    // Committing a comment restores focus to .mc-image-comment-surface (outside chat);
    // re-focus chat textarea so this test verifies the chat -> workbench inert guard.
    textarea.focus();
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

describe("useWorkbenchFocusGuard Batch 14 overlay consumers", () => {
  let prevRuntime: typeof window.__MINICODE_RUNTIME__;

  beforeEach(() => {
    prevRuntime = window.__MINICODE_RUNTIME__;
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
  });

  afterEach(() => {
    consumerMocks.sessionId = undefined;
    window.__MINICODE_RUNTIME__ = prevRuntime;
    cleanup();
    resetOverlayFlags();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("guards AppearanceThemeSharing ThemeImportDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    render(
      <LanguageProvider locale="en-US">
        <AppearanceThemeSharing
          variant="light"
          snapshot={{
            codeThemeId: codeThemesForVariant("light")[0].id,
            theme: {
              accent: "#236abc",
              accentSource: "custom",
              contrast: 45,
              ink: "#123456",
              opaqueWindows: false,
              semanticColors: { diffAdded: "#00a240", diffRemoved: "#ba2623", skill: "#924ff7" },
              surface: "#f3e8d7",
            },
          }}
          onImport={() => true}
        />
      </LanguageProvider>,
    );

    const trigger = screen.getByRole("button", { name: "Import Light theme" });
    await act(async () => {
      fireEvent.click(trigger);
    });
    const dialog = screen.getByRole("dialog");
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards AutomationFrequencySection AutomationRuleDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    render(
      <LanguageProvider locale="en-US">
        <AutomationFrequencySection
          draft={{ mode: "custom", intervalMinutes: "60", weekdays: ["MO"], time: "09:00", customRrule: "RRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0" }}
          custom={{ frequency: "daily", interval: "1", weekdays: ["MO"], month: 1, monthDays: [1], minute: "0", time: "09:00" }}
          onChange={() => {}}
          onCustomChange={() => {}}
          onRuleSave={() => {}}
        />
      </LanguageProvider>,
    );

    const editBtn = screen.getByRole("button", { name: "Edit schedule rule" });
    await act(async () => {
      fireEvent.click(editBtn);
    });
    const dialog = screen.getByRole("dialog");
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards BrowserUsePermissions PermissionDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    render(
      <LanguageProvider locale="en-US">
        <BrowserUsePermissions
          settings={browserUseSettings()}
          active
          saving={false}
          onChange={async () => {}}
        />
      </LanguageProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
    });
    const dialog = screen.getByRole("dialog");
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards ClearBrowsingDataDialog on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <ClearBrowsingDataDialog
          initialSummary={{
            history: { siteCount: 0, firstSite: null },
            siteData: { siteCount: 0 },
            cache: { sizeBytes: 0 },
            downloads: { count: 0 },
          }}
          onResult={() => {}}
        />
      </LanguageProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards DefaultProviderDeleteDialog on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <DefaultProviderDeleteDialog
          target={{
            profileId: "custom-a",
            label: "Provider A",
            provider: "custom",
            model: "model-a",
            isCustom: true,
          }}
          candidates={[{
            profileId: "custom-b",
            label: "Provider B",
            provider: "custom",
            model: "model-b",
          }]}
          onConfirm={async () => ({ ok: true })}
          onClose={() => {}}
        />
      </LanguageProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards SkillDetailsDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    const onClose = vi.fn();
    consumerMocks.fetchWithTimeout.mockResolvedValueOnce(new Response(JSON.stringify({
      content: "# Skill",
      raw_content: "# Skill",
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const view = render(
      <LanguageProvider locale="en-US">
        <SkillDetailsDialog
          skill={{
            name: "demo-skill",
            description: "Demo skill",
            path: "/work/skills/demo/SKILL.md",
            enabled: true,
            source: "project",
          }}
          workspaceRoot="/work/repo"
          pending={false}
          canOpen={false}
          canReveal={false}
          onOpen={() => {}}
          onReveal={() => {}}
          onToggle={() => {}}
          onTry={() => {}}
          onClose={onClose}
        />
      </LanguageProvider>,
    );
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards BrowserIntegrationTab BrowserProfileImportDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    useAppStore.setState({ browserSettingsSection: "general" });
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin" },
        preferences: sidebarWidthHost,
        embeddedBrowser: {
          getSettings: async () => embeddedBrowserSettings(),
          setSettings: async () => embeddedBrowserSettings(),
          onSettingsChanged: () => () => {},
        },
        browserProfileImport: {
          isImportAllowed: async () => true,
          listImportableBrowserProfiles: async () => [],
          importBrowserProfile: async () => ({}),
        },
      } as unknown as NonNullable<typeof window.__MINICODE_RUNTIME__>["desktop"],
    };

    render(
      <LanguageProvider locale="en-US">
        <BrowserIntegrationTab active />
      </LanguageProvider>,
    );

    const importBtn = await screen.findByRole("button", { name: /Import…|导入…/ });
    await act(async () => {
      fireEvent.click(importBtn);
    });
    const dialog = await screen.findByRole("dialog");
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards BrowserPersonalDataSettings dialogs (PasswordDetailsDialog and PersonalDataDialog) on Escape", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin" },
        browserPersonalData: {
          listPasswords: async () => ({
            available: true,
            passwordAutofillEnabled: true,
            contactAutofillEnabled: true,
            items: [{ id: "pw-1", origin: "https://example.com", username: "alice", password: "secret", note: "" }],
          }),
          listContacts: async () => [],
        },
      } as unknown as NonNullable<typeof window.__MINICODE_RUNTIME__>["desktop"],
    };

    render(
      <LanguageProvider locale="en-US">
        <BrowserPersonalDataSettings section="passwords" active breadcrumb={(current) => <span>{current}</span>} />
      </LanguageProvider>,
    );

    const addBtn = await screen.findByRole("button", { name: /Add/i });
    await act(async () => {
      fireEvent.click(addBtn);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(addBtn);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards ConnectionsTab ConnectionEditor and nested ConnectionColorPicker on simultaneous unmount", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    useAppStore.setState({ resolvedTheme: "light" });
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: "darwin" },
        preferences: sidebarWidthHost,
        connections: {
          list: async () => [{ id: "host-1", kind: "ssh", displayName: "Build", sshHost: "user@build", status: "disconnected" }],
          discover: async () => ({ sshAliases: [], wslDistributions: [] }),
          save: async (c: unknown) => c,
          saveMany: async (c: unknown[]) => c,
          connect: async () => {},
          open: async () => {},
          remove: async () => {},
          disconnect: async () => {},
          logout: async () => {},
          authStatus: async () => ({}),
          onChanged: () => () => {},
        },
      } as unknown as NonNullable<typeof window.__MINICODE_RUNTIME__>["desktop"],
    };

    const view = render(
      <LanguageProvider locale="en-US">
        <ConnectionsTab active />
      </LanguageProvider>,
    );

    await screen.findByText("Build");
    const addBtn = screen.getByRole("button", { name: "Add" });
    await act(async () => {
      fireEvent.click(addBtn);
    });
    const manualBtn = await screen.findByRole("button", { name: /Add manually/i });
    await act(async () => {
      fireEvent.click(manualBtn);
    });
    expect(screen.getAllByRole("dialog").length).toBeGreaterThanOrEqual(1);
    const colorTrigger = screen.getByRole("button", { name: /color|颜色/i });
    await act(async () => {
      fireEvent.click(colorTrigger);
    });
    expect(screen.getAllByRole("dialog").length).toBeGreaterThanOrEqual(2);

    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards SourcePetsTab PetCustomizeDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    const petState = {
      pets: [{ id: "codex", displayName: "Codex", description: "The original Codex companion.", assetRef: "codex", spriteVersionNumber: 2, updatedAt: 0 }],
      selectedPetId: "codex",
      size: 112,
      miniOpen: false,
      petVisible: true,
      petVisibility: "always-visible",
      openAvatarOverlayShortcut: null,
      openAvatarOverlayShortcutActive: false,
      openAvatarOverlayShortcutError: "",
      petDirectory: "/work/pets",
      reducedMotion: false,
      mutedConversationIds: [],
      activity: { running: false, waiting: false, failed: false, review: false, tasks: [] },
      issues: [],
    };
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        pets: {
          getState: async () => petState,
          refresh: async () => petState,
          update: async () => petState,
          setOpenAvatarOverlayShortcut: async () => petState,
          toggleMini: async () => petState,
          openFolder: async () => {},
          getSprite: async () => "data:image/webp;base64,fixture",
          onStateChanged: () => () => {},
        },
      } as unknown as NonNullable<typeof window.__MINICODE_RUNTIME__>["desktop"],
    };

    render(
      <LanguageProvider locale="en-US">
        <SourcePetsTab onCreatePet={async () => {}} />
      </LanguageProvider>,
    );

    const customizeBtn = await screen.findByRole("button", { name: "Customize" });
    await act(async () => {
      fireEvent.click(customizeBtn);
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

  it("guards StorageTab StorageReviewDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    consumerMocks.sessionId = "focus-guard-storage-session";
    useAppStore.setState({ isConnected: true, workingDirectory: "/work/repo" });
    const storageUsage = {
      path: "/work/storage",
      root_bytes: 1024,
      total_bytes: 1024,
      cleanup_supported: true,
      categories: [
        { name: "chats", bytes: 0 },
        { name: "subagents", bytes: 0 },
        { name: "archived", bytes: 1024 },
      ],
    };
    const storageReview = {
      cutoff: new Date(Date.now() - 90 * 86_400_000).toISOString(),
      days: 90,
      archived_only: true,
      chats: [{ id: "c-old", title: "Old chat", archived: true, bytes: 1024, subagent_count: 0, updated_at: "2020-01-01T00:00:00Z", snapshot: { revision: 1, runs: [], subagents: [] } }],
      inventory: [{ id: "c-old", title: "Old chat", archived: true, bytes: 1024, subagent_count: 0, updated_at: "2020-01-01T00:00:00Z", snapshot: { revision: 1, runs: [], subagents: [] } }],
    };
    const respondStorage = async (url: RequestInfo | URL) => {
      const pathname = new URL(String(url), "http://localhost:8765").pathname;
      if (pathname === "/api/settings/storage") {
        return new Response(JSON.stringify(storageUsage), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (pathname === "/api/settings/storage/review") {
        return new Response(JSON.stringify(storageReview), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    vi.stubGlobal("fetch", vi.fn(respondStorage));
    consumerMocks.fetchWithTimeout.mockImplementation(respondStorage);

    render(
      <LanguageProvider locale="en-US">
        <StorageTab />
      </LanguageProvider>,
    );

    const reviewBtn = await screen.findByRole("button", { name: /Clean up old chats|Review old chats/i });
    await waitFor(() => expect(reviewBtn).toHaveProperty("disabled", false));
    await act(async () => {
      fireEvent.click(reviewBtn);
    });
    const dialog = await screen.findByRole("dialog");
    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(reviewBtn);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards DebugModal and wires Escape + focus restoration on chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    const onClose = vi.fn();

    const view = render(
      <LanguageProvider locale="en-US">
        <DebugModal onClose={onClose} />
      </LanguageProvider>,
    );
    const dialog = screen.getByRole("dialog", { name: "Debug panel" });
    expect(dialog).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    expect(chat.contains(document.activeElement)).toBe(false);
  });

  it("guards GitBranchSwitcherModal on unmount after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    useAppStore.setState({ workingDirectory: "/work/repo" });
    consumerMocks.fetchWithTimeout.mockResolvedValue(new Response(JSON.stringify({
      branches: ["main"],
      current: "main",
      detached: false,
      is_git_repo: true,
    }), { status: 200, headers: { "Content-Type": "application/json" } }));

    const view = render(
      <LanguageProvider locale="en-US">
        <GitBranchSwitcherModal workspaceRoot="/work/repo" onClose={() => {}} />
      </LanguageProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards PluginInstallModal on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <PluginInstallModal
          mode="install"
          plugin={{ id: "demo-plugin", name: "Demo Plugin", description: "Test plugin" }}
          source={{ name: "local", status: "ready", source: { type: "local" }, plugins: [] }}
          workspaceRoot="/work/repo"
          installing={false}
          onConfirmInstall={async () => null}
          onOpenConnectors={() => {}}
          onClose={() => {}}
        />
      </LanguageProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards SidebarRenameDialog on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <SidebarRenameDialog
          initialValue="Old Name"
          requireNonEmpty
          trimOnSave
          messages={{
            title: { id: "rename.title", defaultMessage: "Rename" },
            subtitle: { id: "rename.subtitle", defaultMessage: "Enter a new name." },
            placeholder: { id: "rename.placeholder", defaultMessage: "Name" },
            ariaLabel: { id: "rename.aria", defaultMessage: "Name" },
            submit: { id: "rename.submit", defaultMessage: "Save" },
          }}
          onSave={() => true}
          onClose={() => {}}
        />
      </LanguageProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards TabCloseConfirmationDialog on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    let resultPromise!: Promise<boolean>;
    await act(async () => {
      resultPromise = showTabCloseConfirmation("Pinned Tab");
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
  });

  it("guards EditorEncodingPicker on unmount after chat -> workbench flip", () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();

    const view = render(
      <LanguageProvider locale="en-US">
        <EditorEncodingPicker currentEncoding="utf8" readOnly={false} onPick={() => {}} onClose={() => {}} />
      </LanguageProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards FileTimelineModal on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    consumerMocks.fetchWithTimeout.mockResolvedValueOnce(new Response(JSON.stringify({
      available: true,
      snapshots: [],
    }), { status: 200, headers: { "Content-Type": "application/json" } }));
    const onClose = vi.fn();

    const view = render(
      <LanguageProvider locale="en-US">
        <FileTimelineModal
          filePath="README.md"
          workingDirectory="/work/repo"
          readOnly={false}
          onCompareWithCurrent={() => {}}
          onRestoreSnapshot={() => {}}
          onClose={onClose}
        />
      </LanguageProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards McpAppRenderer follow-up modal on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    consumerMocks.mcpBridge = null;
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true },
        mcpAppSandbox: {
          prepare: async () => ({ id: "sb-1", src: "minicode-mcp-host://view/demo", partition: "persist:minicode-mcp-apps" }),
          release: async () => {},
        },
      } as unknown as NonNullable<typeof window.__MINICODE_RUNTIME__>["desktop"],
    };

    const view = render(
      <LanguageProvider locale="en-US">
        <McpAppRenderer
          app={{
            id: "mcp-app-1",
            server: "demo",
            tool: "inspect",
            title: "Demo App",
            resourceUri: "ui://demo/app",
            displayMode: "inline",
            readOnly: false,
          }}
          conversationId="conv-1"
          onFollowUpMessage={async () => true}
        />
      </LanguageProvider>,
    );

    await waitFor(() => expect(consumerMocks.mcpBridge?.onmessage).toBeTruthy());
    let followUpPromise!: Promise<{ isError?: boolean }>;
    await act(async () => {
      followUpPromise = consumerMocks.mcpBridge!.onmessage!({ content: [{ type: "text", text: "Follow up text" }] });
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });

    expect(await followUpPromise).toEqual({ isError: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
    view.unmount();
  });

  it("guards SidebarRemoteHostEditorModal on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    const onClose = vi.fn();

    const view = render(
      <LanguageProvider locale="en-US">
        <SidebarRemoteHostEditorModal
          hostKey="ssh:dev"
          label="Dev Box"
          color="#2563eb"
          swatches={["#2563eb", "#16a34a"]}
          onLabelChange={() => {}}
          onColorChange={() => {}}
          onClose={onClose}
          onSave={() => {}}
        />
      </LanguageProvider>,
    );
    expect(screen.getByRole("dialog")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards PullRequestMergeModal and PullRequestSubmitReviewModal on Escape after chat -> workbench flip", async () => {
    const prDetail = {
      provider: "github" as const,
      number: 42,
      title: "Fix focus guard",
      state: "OPEN",
      url: "https://github.com/org/repo/pull/42",
      headRefName: "feat/guard",
      baseRefName: "main",
      headRefOid: "abc1234",
      mergeable: "MERGEABLE",
    };

    // Merge modal
    {
      const { root, chat, textarea } = mountChatFixture();
      const writes = spyInertWrites(chat);
      textarea.focus();
      const onClose = vi.fn();
      const view = render(
        <LanguageProvider locale="en-US">
          <PullRequestMergeModal
            open
            detail={prDetail}
            onClose={onClose}
            onMerge={async () => ({ ok: true })}
            onToggleAutoMerge={async () => ({ ok: true })}
            onSendCliToChat={() => {}}
          />
        </LanguageProvider>,
      );
      expect(screen.getByTestId("pr-merge-modal")).toBeTruthy();
      chat.dataset.inputSurface = "workbench";
      await act(async () => {
        fireEvent.keyDown(document, { key: "Escape" });
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      view.unmount();
      expect(writes).toEqual([true, false]);
      expect(chat.inert).toBe(false);
      expect(document.activeElement).toBe(root);
      chat.remove();
      root.remove();
    }

    // Submit review modal
    {
      const { root, chat, textarea } = mountChatFixture();
      const writes = spyInertWrites(chat);
      textarea.focus();
      const onClose = vi.fn();
      const view = render(
        <LanguageProvider locale="en-US">
          <PullRequestSubmitReviewModal
            open
            detail={prDetail}
            pendingCommentsCount={0}
            onClose={onClose}
            onSubmit={async () => ({ ok: true })}
            onDiscardPending={() => true}
            onSendCliToChat={() => {}}
          />
        </LanguageProvider>,
      );
      expect(screen.getByTestId("pr-submit-review-modal")).toBeTruthy();
      chat.dataset.inputSurface = "workbench";
      await act(async () => {
        fireEvent.keyDown(document, { key: "Escape" });
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      view.unmount();
      expect(writes).toEqual([true, false]);
      expect(chat.inert).toBe(false);
      expect(document.activeElement).toBe(root);
    }
  });

  it("guards ComposerSketchModal, ManagedWorktreeGuideModal, and RemoteHostErrorModal on Escape after chat -> workbench flip", async () => {
    const cases: Array<{ name: string; testId: string; renderNode: (onClose: () => void) => JSX.Element }> = [
      {
        name: "ComposerSketchModal",
        testId: "composer-sketch-modal",
        renderNode: (onClose) => <ComposerSketchModal onClose={onClose} onAttach={() => {}} />,
      },
      {
        name: "ManagedWorktreeGuideModal",
        testId: "managed-worktree-guide-modal",
        renderNode: (onClose) => <ManagedWorktreeGuideModal onClose={onClose} onCreateWorktree={() => {}} />,
      },
      {
        name: "RemoteHostErrorModal",
        testId: "remote-host-error-modal",
        renderNode: (onClose) => <RemoteHostErrorModal hostLabel="dev-box" detail="Connection timed out" onClose={onClose} onReconnect={() => {}} />,
      },
    ];

    for (const item of cases) {
      const { root, chat, textarea } = mountChatFixture();
      const writes = spyInertWrites(chat);
      textarea.focus();
      const onClose = vi.fn();
      const view = render(<LanguageProvider locale="en-US">{item.renderNode(onClose)}</LanguageProvider>);
      expect(screen.getByTestId(item.testId), item.name).toBeTruthy();
      chat.dataset.inputSurface = "workbench";
      await act(async () => {
        fireEvent.keyDown(document, { key: "Escape" });
      });
      expect(onClose, item.name).toHaveBeenCalledTimes(1);
      view.unmount();
      expect(writes, item.name).toEqual([true, false]);
      expect(chat.inert, item.name).toBe(false);
      expect(document.activeElement, item.name).toBe(root);
      chat.remove();
      root.remove();
    }
  });

  it("guards RealtimeVoiceOnboardingModal on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    const onClose = vi.fn();

    const view = render(
      <LanguageProvider locale="en-US">
        <RealtimeVoiceOnboardingModal
          open
          previewEnabled={false}
          voices={[{ id: "alloy", slug: "alloy", label: "Alloy", name: "Alloy" }]}
          onClose={onClose}
          onComplete={() => {}}
        />
      </LanguageProvider>,
    );
    expect(screen.getByTestId("realtime-voice-onboarding-modal")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });

  it("guards PresentationEditor and WorkbookEditor on Escape after chat -> workbench flip", async () => {
    // PresentationEditor
    {
      const { root, chat, textarea } = mountChatFixture();
      const writes = spyInertWrites(chat);
      textarea.focus();
      const onClose = vi.fn();
      const view = render(
        <LanguageProvider locale="en-US">
          <PresentationEditor title="Deck" onClose={onClose} />
        </LanguageProvider>,
      );
      expect(screen.getByTestId("presentation-editor")).toBeTruthy();
      chat.dataset.inputSurface = "workbench";
      await act(async () => {
        fireEvent.keyDown(document, { key: "Escape" });
      });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      view.unmount();
      expect(writes).toEqual([true, false]);
      expect(chat.inert).toBe(false);
      expect(document.activeElement).toBe(root);
      chat.remove();
      root.remove();
    }

    // WorkbookEditor
    {
      const { root, chat, textarea } = mountChatFixture();
      const writes = spyInertWrites(chat);
      textarea.focus();
      const onClose = vi.fn();
      const view = render(
        <LanguageProvider locale="en-US">
          <WorkbookEditor title="Sheet" initialCsvContent="a,b\n1,2" onClose={onClose} />
        </LanguageProvider>,
      );
      expect(screen.getByTestId("workbook-editor")).toBeTruthy();
      chat.dataset.inputSurface = "workbench";
      await act(async () => {
        fireEvent.keyDown(document, { key: "Escape" });
      });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      view.unmount();
      expect(writes).toEqual([true, false]);
      expect(chat.inert).toBe(false);
      expect(document.activeElement).toBe(root);
    }
  });

  it("guards WorkspaceTabsOverview on Escape after chat -> workbench flip", async () => {
    const { root, chat, textarea } = mountChatFixture();
    const writes = spyInertWrites(chat);
    textarea.focus();
    const onClose = vi.fn();

    const view = render(
      <LanguageProvider locale="en-US">
        <WorkspaceTabsOverview onClose={onClose} extraThumbnails={[]} />
      </LanguageProvider>,
    );
    expect(screen.getByTestId("workspace-tabs-overview")).toBeTruthy();

    chat.dataset.inputSurface = "workbench";
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    view.unmount();

    expect(writes).toEqual([true, false]);
    expect(chat.inert).toBe(false);
    expect(document.activeElement).toBe(root);
  });
});
