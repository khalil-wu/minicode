/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sendChatMessage, resetPendingUserMessagesForTests } from "../chat/send-chat-message";
import { sendClientCommandAwaitResult } from "../protocol/ws-outbox";
import { useAppStore } from "../stores";
import { activateWorkspaceFolder, openWorkspaceFolder } from "./open-workspace-folder";
import { pushToast } from "../overlays/ToastContainer";
import { handlePeripheralEvent } from "../chat/peripheral-events";

const sent: unknown[] = [];

const runtimeMocks = vi.hoisted(() => ({
  pickWorkspaceDirectory: vi.fn(),
  trustWorkspace: vi.fn(async (path: string) => path),
  isDesktop: vi.fn(() => true),
  showPrompt: vi.fn(),
}));

vi.mock("../desktop/runtime", () => ({
  runtime: () => (typeof window !== "undefined" ? window.__MINICODE_RUNTIME__ : undefined),
  desktop: () => ({
    preferences: sidebarWidthHost,
    pickWorkspaceDirectory: runtimeMocks.pickWorkspaceDirectory,
    trustWorkspace: runtimeMocks.trustWorkspace,
  }),
  pickWorkspaceDirectory: runtimeMocks.pickWorkspaceDirectory,
  trustWorkspace: runtimeMocks.trustWorkspace,
  isDesktop: runtimeMocks.isDesktop,
}));

vi.mock("../overlays/DialogService", () => ({ showPrompt: runtimeMocks.showPrompt }));

vi.mock("../hooks/useWebSocket", () => ({
  getWebSocket: () => ({
    send: (command: unknown) => {
      sent.push(command);
      return true;
    },
    sessionId: "session-test",
  }),
}));

vi.mock("../overlays/ToastContainer", () => ({
  pushToast: vi.fn(),
}));

vi.mock("../protocol/ws-outbox", () => ({
  createClientCommandId: vi.fn(() => "test-client-command-id"),
  sendClientCommand: vi.fn(() => true),
  sendClientCommandAwaitResult: vi.fn(async () => ({ command: "workspace.set", level: "success", message: "Workspace activated.", data: {} })),
  commandResultSucceeded: vi.fn((event: { level?: string }) => event.level !== "error" && event.level !== "failed"),
}));

describe("openWorkspaceFolder", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  beforeEach(() => {
    sent.length = 0;
    resetPendingUserMessagesForTests();
    vi.clearAllMocks();
    runtimeMocks.isDesktop.mockReturnValue(true);
    runtimeMocks.pickWorkspaceDirectory.mockResolvedValue("C:\\Desktop\\MiniCode");
    useAppStore.setState({
      appMode: "chat",
      conversationId: "conv-project",
      conversations: [
        {
          id: "conv-project",
          title: "Project",
          updatedAt: "2026-06-15T00:00:00.000Z",
        },
      ],
      workingDirectory: "",
      messages: [],
      conversationMessages: {},
      conversationStreaming: {},
      isConnected: true,
      isStreaming: false,
      pendingApproval: null,
      pendingDiffReview: null,
      pendingAskUser: null,
      runtimeSession: null,
      permissionMode: "confirm",
      activeTabPath: null,
      activeEditorPath: null,
    });
  });

  it("opens a new conversation and keeps the previous project's history", async () => {
    const original = { id: "old-message", role: "user" as const, content: "Keep this with Alpha", timestamp: 1, blocks: [], artifacts: [] };
    useAppStore.setState({ workingDirectory: "C:/Alpha", messages: [original], conversations: [{
      id: "conv-project", title: "Alpha", workspaceRoot: "C:/Alpha", updatedAt: "2026-06-15T00:00:00Z",
    }] });
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(async () => {
      useAppStore.setState((state) => ({ conversations: [...state.conversations, {
        id: "conv-new-project", title: "New chat", workspaceRoot: "C:\\Desktop\\MiniCode", updatedAt: "2026-06-15T00:00:01Z",
      }] }));
      useAppStore.getState().applyConversationSwitched({ conversationId: "conv-new-project" });
      return { command: "workspace.set", level: "success", message: "Conversation created.", data: { conversation_id: "conv-new-project", workspace_root: "C:\\Desktop\\MiniCode" } };
    });
    const opened = await openWorkspaceFolder();

    expect(opened).toBe("C:\\Desktop\\MiniCode");
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith({
      type: "workspace.set",
      path: "C:\\Desktop\\MiniCode",
      permission_mode: "confirm",
    }, "workspace.set");

    const state = useAppStore.getState();
    expect(state.appMode).toBe("code");
    expect(state.workingDirectory).toBe("C:\\Desktop\\MiniCode");

    handlePeripheralEvent({
      type: "workspace.imported",
      conversation_id: "conv-new-project",
      workspace_root: "C:\\Desktop\\MiniCode",
      project: {
        root_path: "C:\\Desktop\\MiniCode",
        project_type: "typescript",
        name: "MiniCode",
        description: "Desktop coding agent",
        file_count: 420,
        total_size: 1_234_567,
        has_project_instructions: false,
        index_truncated: false,
      },
      summary: "TypeScript project",
      file_count: 420,
    } as never);
    const confirmedState = useAppStore.getState();
    expect(confirmedState.workingDirectory).toBe("C:\\Desktop\\MiniCode");
    expect(confirmedState.conversations[1]).toMatchObject({
      id: "conv-new-project",
      workspaceRoot: "C:\\Desktop\\MiniCode",
    });
    expect(confirmedState.messages).toEqual([]);
    expect(confirmedState.conversationMessages["conv-project"]).toEqual([original]);
    expect(confirmedState.conversations[0].workspaceRoot).toBe("C:/Alpha");

    // workspace.set established confirm on conv-new-project. A stale visible
    // picker value must not replace that stored mode on the first user turn.
    useAppStore.setState({ permissionMode: "bypass" });
    expect(sendChatMessage({
      displayContent: "change the app title",
      backendContent: "change the app title",
    })).toBe(true);

    expect(sent[0]).toMatchObject({
      type: "user_message",
      content: "change the app title",
      workspace_root: "C:\\Desktop\\MiniCode",
      conversation_id: "conv-new-project",
    });
    expect(sent[0]).not.toHaveProperty("permission_mode");
  });

  it("does not overwrite a newer selection when an open-folder result arrives late", async () => {
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(async () => {
      useAppStore.getState().setWorkingDirectory("C:/ThirdProject");
      return { command: "workspace.set", level: "success", message: "created", data: { workspace_root: "C:/SecondProject" } };
    });
    await openWorkspaceFolder();
    expect(useAppStore.getState().workingDirectory).toBe("C:/ThirdProject");
  });

  it("leaves the current conversation untouched when the folder picker is cancelled", async () => {
    runtimeMocks.pickWorkspaceDirectory.mockResolvedValueOnce(null);
    expect(await openWorkspaceFolder()).toBeNull();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
    expect(useAppStore.getState().conversationId).toBe("conv-project");
  });
  it("lets browser users select a backend workspace explicitly", async () => {
    runtimeMocks.isDesktop.mockReturnValue(false);
    runtimeMocks.showPrompt.mockResolvedValue("  C:/browser-project  ");
    expect(await openWorkspaceFolder()).toBe("C:/browser-project");
    expect(runtimeMocks.pickWorkspaceDirectory).not.toHaveBeenCalled();
    expect(runtimeMocks.showPrompt).toHaveBeenCalledWith(expect.objectContaining({ title: "打开项目" }));
    expect(sendClientCommandAwaitResult).toHaveBeenCalledWith(
      expect.objectContaining({ type: "workspace.set", path: "C:/browser-project" }), "workspace.set",
    );
  });

  it("surfaces a native picker failure instead of treating it as cancellation", async () => {
    runtimeMocks.pickWorkspaceDirectory.mockRejectedValueOnce(new Error("Picker disconnected"));
    expect(await openWorkspaceFolder()).toBeNull();
    expect(pushToast).toHaveBeenCalledWith("Picker disconnected", "error", 5000);
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("does not activate a cancelled or empty browser path", async () => {
    runtimeMocks.isDesktop.mockReturnValue(false);
    runtimeMocks.showPrompt.mockResolvedValueOnce(null).mockResolvedValueOnce("   ");
    expect(await openWorkspaceFolder()).toBeNull();
    expect(await openWorkspaceFolder()).toBeNull();
    expect(sendClientCommandAwaitResult).not.toHaveBeenCalled();
  });

  it("explains the authoritative desktop trust boundary without bypassing it", async () => {
    runtimeMocks.isDesktop.mockReturnValue(false);
    runtimeMocks.showPrompt.mockResolvedValueOnce("C:/untrusted");
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({ command: "workspace.set", level: "error",
      message: "Workspace is not trusted", data: { error_code: "workspace_untrusted" } } as never);
    expect(await openWorkspaceFolder()).toBeNull();
    expect(pushToast).toHaveBeenCalledWith(expect.stringContaining("请先在桌面端打开并信任"), "error", 5000);
    expect(useAppStore.getState().workingDirectory).toBe("");
  });

  it("prompts desktop users to trust or open in restricted mode when workspace is untrusted (W11UI-17)", async () => {
    runtimeMocks.isDesktop.mockReturnValue(true);
    runtimeMocks.pickWorkspaceDirectory.mockResolvedValueOnce("C:/untrusted-local");
    runtimeMocks.trustWorkspace.mockResolvedValueOnce("C:/untrusted-local");
    vi.mocked(sendClientCommandAwaitResult)
      .mockResolvedValueOnce({
        command: "workspace.set",
        level: "error",
        message: "Workspace is not trusted",
        data: { error_code: "workspace_untrusted" },
      } as never)
      .mockResolvedValueOnce({
        command: "workspace.set",
        level: "success",
        message: "Workspace activated",
        data: { conversation_id: "conv-project", workspace_root: "C:/untrusted-local" },
      } as never);

    vi.stubGlobal("fetch", vi.fn(async input => Response.json({
      path: new URL(input).searchParams.get("path"), trustLevel: null, trusted: false,
    })));
    const openPromise = openWorkspaceFolder();
    const trustBtn = await vi.waitFor(() => {
      const btn = document.querySelector(".mc-folder-trust-btn[data-primary='true']") as HTMLButtonElement | null;
      if (!btn || btn.disabled) throw new Error("waiting for trust dialog");
      return btn;
    });
    trustBtn.click();
    expect(await openPromise).toBe("C:/untrusted-local");
    expect(runtimeMocks.trustWorkspace).toHaveBeenCalledWith("C:/untrusted-local", { consent: true });

    // Restricted mode path: config.toml marks the folder untrusted, so Codex's
    // untrusted consent variant offers "Open restricted" instead of trusting.
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const declared = String(input).includes("restricted-dir");
      return Response.json({ path: "C:/restricted-dir", trustLevel: declared ? "untrusted" : null, trusted: false });
    }));
    runtimeMocks.pickWorkspaceDirectory.mockResolvedValueOnce("C:/restricted-dir");
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({
      command: "workspace.set",
      level: "error",
      message: "Workspace is not trusted",
      data: { error_code: "workspace_untrusted" },
    } as never);
    const restrictedPromise = openWorkspaceFolder();
    const restrictedBtn = await vi.waitFor(() => {
      const buttons = Array.from(document.querySelectorAll(".mc-folder-trust-btn")) as HTMLButtonElement[];
      const match = buttons.find((b) => b.textContent?.includes("受限模式"));
      if (!match) throw new Error("waiting for restricted button");
      return match;
    });
    restrictedBtn.click();
    expect(await restrictedPromise).toBeNull();
    expect(runtimeMocks.trustWorkspace).toHaveBeenCalledTimes(1);
    expect(useAppStore.getState().permissionMode).toBe("plan");
  });

  it("never forwards consent or retries activation when the trust state cannot be read", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({ command: "workspace.set", level: "error",
      message: "Workspace is not trusted", data: { error_code: "workspace_untrusted" } } as never);
    const pending = activateWorkspaceFolder("C:/unreachable", "code");
    await vi.waitFor(() => expect(document.querySelector(".mc-folder-trust-reason")).toBeTruthy());
    const form = document.querySelector<HTMLFormElement>(".mc-folder-trust-dialog")!;
    expect(form.querySelector<HTMLButtonElement>("button[type=submit]")?.disabled).toBe(true);
    form.requestSubmit();
    form.querySelector<HTMLButtonElement>(".mc-folder-trust-close")!.click();
    expect(await pending).toBeNull();
    expect(runtimeMocks.trustWorkspace).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
    expect(document.querySelector(".mc-folder-trust-dialog")).toBeNull();
  });

  it("does not trust or retry when the workspace.set result arrives after the source owner is revoked", async () => {
    let resolveResult!: (value: unknown) => void;
    let current = true;
    vi.mocked(sendClientCommandAwaitResult).mockImplementationOnce(() => new Promise(resolve => { resolveResult = resolve; }) as never);
    const pending = activateWorkspaceFolder("C:/late-owner", "code", undefined, false, () => current);
    await vi.waitFor(() => expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce());
    current = false;
    resolveResult({ command: "workspace.set", level: "error", message: "Workspace is not trusted", data: { error_code: "workspace_untrusted" } });
    expect(await pending).toBeNull();
    expect(document.querySelector(".mc-folder-trust-btn")).toBeNull();
    expect(runtimeMocks.trustWorkspace).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
  });

  it("does not trust or retry when the source owner is revoked while the existing trust dialog is open", async () => {
    let current = true;
    vi.mocked(sendClientCommandAwaitResult).mockResolvedValueOnce({ command: "workspace.set", level: "error",
      message: "Workspace is not trusted", data: { error_code: "workspace_untrusted" } } as never);
    vi.stubGlobal("fetch", vi.fn(async input => Response.json({
      path: new URL(input).searchParams.get("path"), trustLevel: null, trusted: false,
    })));
    const pending = activateWorkspaceFolder("C:/dialog-owner", "code", undefined, false, () => current);
    // The folder trust UI is rendered by the real dialog service, so wait for
    // the trust action surface before revoking the source owner.
    const trustBtn = await vi.waitFor(() => {
      const btn = document.querySelector(".mc-folder-trust-btn[data-primary='true']") as HTMLButtonElement | null;
      if (!btn || btn.disabled) throw new Error("waiting for trust dialog");
      return btn;
    });
    current = false; trustBtn.click();
    expect(await pending).toBeNull();
    expect(runtimeMocks.trustWorkspace).not.toHaveBeenCalled();
    expect(sendClientCommandAwaitResult).toHaveBeenCalledOnce();
  });

});
