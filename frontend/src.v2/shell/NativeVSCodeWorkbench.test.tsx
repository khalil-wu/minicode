/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorOpenRequest } from "../stores/types";

const fixture = vi.hoisted(() => ({
  available: true,
  zoom: 1,
  state: { appMode: "code", conversationId: "owned-conversation", workingDirectory: "/workspace", editorOpenRequests: [] as EditorOpenRequest[],
    activeEditorOpenRequestId: null as string | null, consumeEditorOpenRequest: vi.fn(),
    editorTabs: [{ id: "dirty", path: "draft.ts", content: "unsaved source" }], activeTabPath: "draft.ts", activeEditorPath: "draft.ts" },
  show: vi.fn(), hide: vi.fn(), resize: vi.fn(), openFile: vi.fn(), getState: vi.fn(), persist: vi.fn(), flush: vi.fn(), openFolder: vi.fn(),
}));
vi.mock("../desktop/runtime", () => ({
  runtime: () => ({ vscodeWorkbench: { available: fixture.available } }),
  desktop: () => ({ vscodeWorkbench: { show: fixture.show, hide: fixture.hide, resize: fixture.resize, openFile: fixture.openFile, getState: fixture.getState },
    windowControls: { getState: async () => ({ zoomFactor: fixture.zoom }), onStateChanged: () => () => {} } }),
  subscribeRuntimeUpdates: () => () => {},
}));
vi.mock("../stores", () => ({ useAppStore: Object.assign((selector: (state: typeof fixture.state) => unknown) => selector(fixture.state), { getState: () => fixture.state }) }));
vi.mock("../protocol/workspace-owner", () => ({ workspaceRequestOwner: () => ({ session_id: "owned-session", conversation_id: fixture.state.conversationId }), workspaceViewRoot: () => fixture.state.workingDirectory }));
vi.mock("../stores/shared-helpers", () => ({ persistEditorTabs: fixture.persist }));
vi.mock("../stores/editor-drafts", () => ({ flushEditorDrafts: fixture.flush, resetEditorDraftStorageForTests: async () => {} }));
vi.mock("../workspace/openWorkspaceFolder", () => ({ openWorkspaceFolder: fixture.openFolder }));
vi.mock("../i18n", () => ({ useI18n: () => ({ t: (text: string) => text, locale: "en-US" }) }));

import { NativeVSCodeWorkbench } from "./NativeVSCodeWorkbench";

beforeEach(() => {
  vi.clearAllMocks();
  fixture.available = true; fixture.zoom = 1;
  fixture.state.workingDirectory = "/workspace"; fixture.state.conversationId = "owned-conversation";
  fixture.state.editorOpenRequests = []; fixture.state.activeEditorOpenRequestId = null;
  fixture.state.consumeEditorOpenRequest.mockImplementation((id: string) => { fixture.state.editorOpenRequests = fixture.state.editorOpenRequests.filter(request => request.id !== id); });
  fixture.show.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42, reused: true });
  fixture.hide.mockResolvedValue(undefined); fixture.resize.mockResolvedValue(undefined);
  fixture.getState.mockResolvedValue({ status: "ready", visible: true, serverPid: 42 });
  fixture.flush.mockResolvedValue(undefined);
  fixture.openFile.mockResolvedValue({ workspaceRoot: "/workspace", status: "ready", visible: true, serverPid: 42 });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 40, width: 1440, height: 860, top: 40, left: 0, right: 1440, bottom: 900, toJSON() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("complete source workbench presentation", () => {
  it("consumes the existing file-intent queue only after the original source consumer succeeds", async () => {
    const request: EditorOpenRequest = { id: "open-owned", path: "src/a.ts", line: 3, column: 2, endLine: 4, endColumn: 7, preview: false,
      workspaceOwner: { session_id: "owned-session", conversation_id: "owned-conversation" } };
    fixture.state.editorOpenRequests = [request]; fixture.state.activeEditorOpenRequestId = request.id;
    let release!: () => void;
    fixture.openFile.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.openFile).toHaveBeenCalledWith({ workspaceRoot: "/workspace", path: "src/a.ts", line: 3, column: 2,
      endLine: 4, endColumn: 7, preview: false, preserveFocus: false }));
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    await act(async () => release());
    await waitFor(() => expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledWith(request.id));
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("retains foreign and late file intents instead of consuming them under a new source owner", async () => {
    const foreign: EditorOpenRequest = { id: "foreign", path: "a.ts", workspaceOwner: { session_id: "foreign-session", conversation_id: "owned-conversation" } };
    const request: EditorOpenRequest = { id: "owned", path: "b.ts" };
    fixture.state.editorOpenRequests = [foreign, request]; fixture.state.activeEditorOpenRequestId = request.id;
    let release!: () => void;
    fixture.openFile.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.openFile).toHaveBeenCalledOnce());
    expect(fixture.openFile.mock.calls[0][0].path).toBe("b.ts");
    fixture.state.workingDirectory = "/other"; fixture.state.conversationId = "other-conversation";
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/other" />);
    await act(async () => release());
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    expect(fixture.state.editorOpenRequests).toEqual([foreign, request]);
    expect(fixture.openFile).toHaveBeenCalledOnce();
  });

  it("appending a file intent does not replay the in-flight original source command", async () => {
    const first: EditorOpenRequest = { id: "first", path: "first.ts" }, second: EditorOpenRequest = { id: "second", path: "second.ts" };
    fixture.state.editorOpenRequests = [first]; fixture.state.activeEditorOpenRequestId = first.id;
    let release!: () => void;
    fixture.openFile.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.openFile).toHaveBeenCalledOnce());
    fixture.state.editorOpenRequests = [first, second]; fixture.state.activeEditorOpenRequestId = second.id;
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    expect(fixture.openFile).toHaveBeenCalledOnce();
    await act(async () => release());
    await waitFor(() => expect(fixture.state.consumeEditorOpenRequest).toHaveBeenCalledWith(second.id));
    expect(fixture.openFile.mock.calls.map(call => call[0].path)).toEqual(["first.ts", "second.ts"]);
    expect(fixture.state.consumeEditorOpenRequest.mock.calls.map(call => call[0])).toEqual(["first", "second"]);
  });

  it("retains a rejected original file request for explicit retry", async () => {
    const request: EditorOpenRequest = { id: "failed", path: "missing.ts" };
    fixture.state.editorOpenRequests = [request];
    fixture.openFile.mockRejectedValue(new Error("Original file owner rejected"));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Original file owner rejected"));
    expect(fixture.state.consumeEditorOpenRequest).not.toHaveBeenCalled();
    expect(fixture.state.editorOpenRequests).toEqual([request]);
  });

  it("shows the original empty-window Welcome without requiring or granting a folder", async () => {
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="" />);
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    expect(fixture.show).toHaveBeenCalledWith({ workspaceRoot: "", bounds: { x: 0, y: 40, width: 1440, height: 860 } });
    expect(fixture.flush).toHaveBeenCalled();
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(fixture.openFolder).not.toHaveBeenCalled();
    expect(container.querySelector(".mc-native-vscode-status button")).toBeNull();
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("preserves existing unsaved tabs before showing the original native view", async () => {
    let release!: () => void;
    fixture.flush.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.persist).toHaveBeenCalledWith(fixture.state.editorTabs, "/workspace", fixture.state));
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
    await act(async () => { release(); });
    await waitFor(() => expect(container.firstElementChild?.getAttribute("data-source-status")).toBe("ready"));
    expect(fixture.show).toHaveBeenCalledWith({ workspaceRoot: "/workspace", bounds: { x: 0, y: 40, width: 1440, height: 860 } });
    expect(container.querySelector(".monaco-editor,.file-tree-code-pane,.mc-code-command-center")).toBeNull();
  });

  it("hides for renderer menus and reuses the source session when the menu closes", async () => {
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledTimes(1));
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible={false} />);
    await waitFor(() => expect(fixture.hide).toHaveBeenCalled());
    expect(fixture.show).toHaveBeenCalledTimes(1);
    view.rerender(<NativeVSCodeWorkbench workspaceRoot="/workspace" visible />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalledTimes(2));
    view.unmount();
    expect(fixture.hide).toHaveBeenCalledTimes(4);
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("does not show a source view after its mounting owner leaves during draft preservation", async () => {
    let release!: () => void;
    fixture.flush.mockReturnValue(new Promise<void>(resolve => { release = resolve; }));
    const view = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.flush).toHaveBeenCalled());
    view.unmount();
    await act(async () => { release(); });
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.hide).toHaveBeenCalledOnce();
  });

  it("reports a missing prepared source instead of creating a replacement editor", async () => {
    fixture.available = false;
    const { container } = render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    expect(screen.getByRole("status").textContent).toContain("not available");
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.persist).not.toHaveBeenCalled();
    expect(container.querySelector("textarea,.monaco-editor")).toBeNull();
  });

  it("stops source startup if the original recovery store fails", async () => {
    fixture.flush.mockRejectedValue(new Error("IndexedDB failure"));
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("preserve the current editor drafts"));
    expect(fixture.show).not.toHaveBeenCalled();
    expect(fixture.state.editorTabs[0].content).toBe("unsaved source");
  });

  it("converts renderer zoom to native DIP without multiplying by devicePixelRatio", async () => {
    fixture.zoom = 1.25;
    Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });
    render(<NativeVSCodeWorkbench workspaceRoot="/workspace" />);
    await waitFor(() => expect(fixture.show).toHaveBeenCalled());
    const bounds = { x: 0, y: 50, width: 1800, height: 1075 };
    expect(fixture.show).toHaveBeenCalledWith({ workspaceRoot: "/workspace", bounds });
    fireEvent(window, new Event("resize"));
    expect(fixture.resize).toHaveBeenLastCalledWith(bounds);
  });
});
