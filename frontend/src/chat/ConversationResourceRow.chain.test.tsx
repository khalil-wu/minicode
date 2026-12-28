/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ConversationResourceRow } from "./ConversationResourceRow";
import { ConversationResourcesSection } from "./ConversationResourcesSection";
import { collectConversationResourceProvenance, type ConversationResourceItem } from "./conversation-sources";
import { __resetOpenWebInBrowserForTests, projectBrowserRequestEvent, subscribeBrowserRequests } from "./open-web-in-browser";
import { readBrowserWorkbench } from "../stores/browser-workbench";
import { useMcpAppSurfaces } from "./mcp-apps/app-surfaces";
import * as preview from "./open-attachment-preview";
import * as toastModule from "../overlays/ToastContainer";

beforeEach(() => {
  localStorage.clear();
  delete (window as { __MINICODE_RUNTIME__?: unknown }).__MINICODE_RUNTIME__;
  __resetOpenWebInBrowserForTests();
  useMcpAppSurfaces.setState({ entries: [] });
  useAppStore.setState({
    conversationId: "different-active",
    conversations: [],
    workingDirectory: "/different",
    isConnected: false,
    resolvedTheme: "light",
    rightStackTab: "tasks",
    pendingConversationSwitchId: null,
    toasts: [],
  });
});
afterEach(() => {
  localStorage.clear();
  delete (window as { __MINICODE_RUNTIME__?: unknown }).__MINICODE_RUNTIME__;
  __resetOpenWebInBrowserForTests();
  cleanup();
  vi.restoreAllMocks();
});

describe("resource row ownership and actual targets", () => {
  it("keeps captured file roots and exact selection ranges after a workspace switch", () => {
    const [item] = collectConversationResourceProvenance([{ id: "input", role: "user", content: "", timestamp: 1,
      contextRefs: [{ kind: "file", name: "a.ts", path: "src/a.ts", workspaceRoot: "/captured",
        range: { startLineNumber: 7, startColumn: 3, endLineNumber: 10, endColumn: 1 } }] }], { conversationId: "owner", workspaceRoot: "/captured" }).sources;
    useAppStore.setState({ conversations: [{ id: "owner", title: "Owner", updatedAt: "", executionCwd: "/moved", projectlessBrowserRoot: "/moved-browser" }] });
    const open = vi.spyOn(preview, "openWorkspaceFilePreview").mockReturnValue(true);
    render(<ConversationResourceRow item={item} />);
    fireEvent.click(screen.getByText("a.ts:7–9"));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: "src/a.ts", conversationId: "owner", workspaceRoot: "/captured", pathRoot: "/captured",
      fileOwner: { scopeId: "conversation:owner", conversationId: "owner", executionCwd: "/captured", browserRoot: "/captured" },
      line: 7, column: 3, endLine: 10, endColumn: 1 }));
  });

  it("retains a projectless browser namespace while resolving files from the frozen execution cwd", () => {
    useAppStore.setState({ conversations: [{ id: "owner", title: "Owner", updatedAt: "", executionCwd: "/captured", projectlessBrowserRoot: "/projectless/browser" }] });
    const [item] = collectConversationResourceProvenance([{ id: "answer", role: "assistant", content: "", timestamp: 1, terminalStatus: "completed",
      replyAttachments: [{ path: "reports/final.txt", size: 1, isImage: false, purpose: "output" }] }], { conversationId: "owner", workspaceRoot: "/captured" }).outputs;
    const open = vi.spyOn(preview, "openWorkspaceFilePreview").mockReturnValue(true);
    render(<ConversationResourceRow item={item} output />);
    fireEvent.click(screen.getByText("final.txt"));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ pathRoot: "/captured", fileOwner: {
      scopeId: "conversation:owner", conversationId: "owner", executionCwd: "/captured", browserRoot: "/projectless/browser",
    } }));
  });

  it("keeps ordinary MCP rows static and opens only a genuine app registered for that owner", () => {
    const app = { id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", server: "actual", tool: "read", resourceUri: "ui://actual/report", displayMode: "inline" as const, title: "Actual app", readOnly: false };
    const item: ConversationResourceItem = { id: "mcp:actual", label: "Actual provider", kind: "mcp", source: "mcp", detail: "actual.read", messageId: "answer", conversationId: "owner",
      references: [{ messageId: "answer", toolCallId: "call" }], mcpAppId: app.id };
    render(<ConversationResourceRow item={item} details />);
    expect(screen.queryByRole("button", { name: "Actual provider" })).toBeNull();
    const entry = { app, conversationId: "other-owner", scopeId: "different-active", readOnly: false, inlineTarget: null, panelTarget: null, panelOpen: false };
    act(() => useMcpAppSurfaces.setState({ entries: [entry] }));
    expect(screen.queryByRole("button", { name: "Actual provider" })).toBeNull();
    act(() => useMcpAppSurfaces.setState({ entries: [{ ...entry, conversationId: "owner" }] }));
    fireEvent.click(screen.getByRole("button", { name: "Actual provider" }));
    expect(useAppStore.getState().rightStackTab).toBe(`mcp-app:${app.id}`);
    expect(useMcpAppSurfaces.getState().entries[0].panelOpen).toBe(true);
  });

  it("selects declared light/dark artwork and falls back after a real load failure without inferring a brand", () => {
    const item: ConversationResourceItem = { id: "mcp:actual", label: "OpenAI-looking name", kind: "mcp", source: "mcp", detail: "actual.read", messageId: "answer",
      references: [], provider: { id: "actual", title: "Actual", icons: [{ src: "https://actual.test/light.svg", theme: "light" }, { src: "https://actual.test/dark.svg", theme: "dark" }] } };
    const { container } = render(<ConversationResourceRow item={item} details />);
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://actual.test/light.svg");
    act(() => useAppStore.setState({ resolvedTheme: "dark" }));
    const dark = container.querySelector("img")!;
    expect(dark.getAttribute("src")).toBe("https://actual.test/dark.svg");
    fireEvent.error(dark);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".brand-icon")?.getAttribute("data-brand")).toBe("generic");
    expect(container.querySelector("svg")).toBeTruthy();
  });

  it.each([
    { platform: "MacIntel", mod: { metaKey: true, ctrlKey: false } },
    { platform: "Win32", mod: { metaKey: false, ctrlKey: true } },
  ])("FE-SOURCES-LINK-PRIMARY-DISPOSITION ($platform): opens summary URL source in background on primary click and foreground on Shift+primary", async ({ platform, mod }) => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const openExternal = vi.fn(async () => true);
    const browserNavigate = vi.fn(async (conversationId: string, targetId: string, url: string) => ({
      id: targetId, conversationId, type: "page" as const, url, title: "Background", active: false, loading: false, canGoBack: false, canGoForward: false,
    }));
    let externalBrowserLinkShortcut: "unassigned" | "primary" = "unassigned";
    let urlOpenTarget: "in-app-browser" | "external-browser" = "in-app-browser";
    (window as unknown as { __MINICODE_RUNTIME__: unknown }).__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true, platform: platform === "MacIntel" ? "darwin" : "win32", arch: "arm64" },
        openExternal,
        preferences: {
          get: async () => ({ urlOpenTarget, localUrlOpenTarget: "in-app-browser", externalBrowserLinkShortcut }),
          set: async () => ({}),
          onChanged: () => () => {},
        },
        embeddedBrowser: {
          navigate: ({ id, url, conversationId }: { id: string; url: string; conversationId: string }) => browserNavigate(conversationId, id, url),
          close: async () => true,
        },
      },
    };

    const requests: string[] = [];
    const unsubscribe = subscribeBrowserRequests((request) => {
      requests.push(request.kind === "background" ? `${request.kind}:${request.phase}` : request.kind);
    });

    try {
      useAppStore.setState({
        conversationId: "owner",
        conversations: [{ id: "owner", title: "Owner", updatedAt: "", executionCwd: "/captured" }],
        rightStackTab: "tasks",
        pendingConversationSwitchId: null,
      });
      projectBrowserRequestEvent({
        id: "existing-1", conversationId: "owner", type: "page", url: "https://existing.test/", title: "Existing",
        active: true, loading: false, canGoBack: false, canGoForward: false,
      });

      const urlItem: ConversationResourceItem = {
        id: "url:https://source.example/docs",
        label: "source.example/docs",
        kind: "url",
        source: "web",
        url: "https://source.example/docs",
        detail: "https://source.example/docs",
        activities: ["provided"],
        messageId: "m1",
        conversationId: "owner",
        references: [{ messageId: "m1" }],
      };

      render(<ConversationResourcesSection section="sources" items={[urlItem]} conversationId="owner" />);
      const button = screen.getByRole("button", { name: "打开来源：source.example/docs" });

      // 1. Primary modifier click -> new background tab; active tab & rightStackTab remain unchanged.
      fireEvent.click(button, mod);
      await waitFor(() => expect(browserNavigate).toHaveBeenCalledTimes(1));
      expect(browserNavigate.mock.calls[0][0]).toBe("owner");
      expect(browserNavigate.mock.calls[0][2]).toBe("https://source.example/docs");
      expect(useAppStore.getState().rightStackTab).toBe("tasks");
      expect(readBrowserWorkbench("owner")?.activeId).toBe("existing-1");
      expect(readBrowserWorkbench("owner")?.tabs).toHaveLength(2);
      expect(requests).not.toContain("open");

      // 2. Repeating primary click on the same URL creates a second independent background target.
      fireEvent.click(button, mod);
      await waitFor(() => expect(browserNavigate).toHaveBeenCalledTimes(2));
      expect(readBrowserWorkbench("owner")?.tabs).toHaveLength(3);

      // 3. Shift + Primary -> new foreground tab and switches right panel to browser.
      fireEvent.click(button, { ...mod, shiftKey: true });
      await waitFor(() => expect(requests).toContain("open"));
      expect(useAppStore.getState().rightStackTab).toBe("browser");

      // 4. Right auxiliary click must not trigger navigation; middle click (button: 1) opens background tab.
      fireEvent(button, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }));
      await waitFor(() => expect(browserNavigate).toHaveBeenCalledTimes(2));
      fireEvent(button, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
      await waitFor(() => expect(browserNavigate).toHaveBeenCalledTimes(3));

      // 5. Ordinary click follows urlOpenTarget (in-app vs external).
      urlOpenTarget = "external-browser";
      fireEvent.click(button);
      await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://source.example/docs"));

      // 6. Configured external shortcut precedes background tab open.
      externalBrowserLinkShortcut = "primary";
      urlOpenTarget = "in-app-browser";
      openExternal.mockClear();
      fireEvent.click(button, mod);
      await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://source.example/docs"));
      expect(browserNavigate).toHaveBeenCalledTimes(3);

      // 7. Pending conversation switch fence blocks stale open.
      const pushToastSpy = vi.spyOn(toastModule, "pushToast");
      externalBrowserLinkShortcut = "unassigned";
      useAppStore.setState({ pendingConversationSwitchId: "next-conv" });
      fireEvent.click(button, mod);
      await waitFor(() => expect(pushToastSpy).toHaveBeenCalledWith(expect.stringContaining("会话已切换"), "error"));
      expect(browserNavigate).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
    }
  });
});
