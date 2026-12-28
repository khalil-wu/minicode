/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as monaco from "../panels/monaco-runtime";
import { registerWorkspaceEditorSurface } from "../panels/apply-workspace-buffer-edits";
import type { EditorTextSurface } from "../panels/editor-text-surface";
import { ComposerTextarea } from "../composer/ComposerTextarea";
import { useAppStore } from "../stores";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useFocusTrap } from "../hooks/useFocusTrap";
import { MainSlots } from "../shell/MainSlots";
import { CommandPalette } from "./CommandPalette";

vi.hoisted(() => {
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: () => false });
  Object.defineProperty(navigator, "platform", { configurable: true, value: "Win32" });
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, media: "",
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) });
  HTMLCanvasElement.prototype.getContext = (() => ({ font: "", measureText: (text: string) => ({ width: text.length * 8 }),
    clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {} })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
});

vi.mock("../chat/ChatPane", () => ({ ChatPane: PrimaryComposerFixture }));
vi.mock("../panels/EditorPanel", () => ({ EditorPanel: NativeEditorFixture }));
vi.mock("../shell/ChatActionsButton", () => ({ ChatActionsButton: () => null }));
vi.mock("../shell/LocalEnvironmentActions", () => ({ LocalEnvironmentActions: () => null }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: vi.fn(() => true) }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => null }));
vi.mock("../chat/send-chat-message", () => ({ sendChatMessage: vi.fn() }));

let width = 1200;
let delaySurface = false;
let currentEditor: monaco.editor.IStandaloneCodeEditor | null = null;
let releaseSurface: (() => void) | null = null;
const root = "/palette-focus-workspace";
const path = "owned.txt";

function PrimaryComposerFixture() {
  const draft = useAppStore(state => state.draft);
  return <ComposerTextarea value={draft} onChange={value => useAppStore.getState().setDraft(value)}
    workspaceRoot={root} onSubmit={() => {}} documentKey="primary-focus-draft" ariaLabel="Primary composer" />;
}

function NativeEditorFixture() {
  const host = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(!delaySurface);
  useEffect(() => {
    if (!ready) releaseSurface = () => setReady(true);
    return () => { releaseSurface = null; };
  }, [ready]);
  useEffect(() => {
    if (!ready) return;
    const state = useAppStore.getState();
    const tab = state.editorTabs.find(item => item.path === state.activeTabPath)!;
    const model = monaco.editor.createModel(tab.content, "plaintext", monaco.Uri.parse(`file://${root}/${tab.path}`));
    const editor = monaco.editor.create(host.current!, { model, dimension: { width: 800, height: 420 },
      minimap: { enabled: false }, automaticLayout: false, ariaLabel: "Native editor" });
    currentEditor = editor;
    const unregister = registerWorkspaceEditorSurface(state.workingDirectory, tab.path, editor as unknown as EditorTextSurface);
    const changed = model.onDidChangeContent(() => useAppStore.getState().updateTabContent(tab.path, model.getValue()));
    return () => {
      unregister(); changed.dispose(); editor.dispose(); model.dispose();
      if (currentEditor === editor) currentEditor = null;
    };
  }, [ready]);
  return <div ref={host} data-testid="native-editor-host">{!ready && <span>Loading native editor</span>}</div>;
}

function ShellFixture() {
  useKeyboardShortcuts();
  const layout = useAppStore(state => state.workbenchLayout);
  const palette = useAppStore(state => state.commandPaletteOpen);
  const guarded = useAppStore(state => state.settingsOpen);
  return <div data-focus-restore-root tabIndex={-1}><MainSlots mode={layout} />{palette && <CommandPalette />}{guarded && <GuardDialog />}</div>;
}

function GuardDialog() {
  const ref = useFocusTrap(true);
  return <div ref={ref} role="dialog" aria-label="New modal" tabIndex={-1}><input autoFocus aria-label="New modal input" /></div>;
}

async function editorInput() {
  return await screen.findByRole("textbox", { name: "Native editor", hidden: true }) as HTMLTextAreaElement;
}
const composerInput = () => screen.getByRole("textbox", { name: "Primary composer", hidden: true }) as HTMLTextAreaElement;
const focusedSlot = () => useAppStore.getState().panelSlots.find(slot => slot.focused)?.kind;
async function focusSource(kind: "chat" | "editor") {
  const input = kind === "chat" ? composerInput() : await editorInput();
  act(() => input.focus());
  return input;
}
async function openPalette(source: HTMLElement) {
  fireEvent.keyDown(source, { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true });
  const query = await screen.findByRole("combobox");
  await waitFor(() => expect(document.activeElement).toBe(query));
  return query;
}
async function runFocus(kind: "chat" | "editor", source: HTMLElement) {
  const query = await openPalette(source);
  fireEvent.change(query, { target: { value: kind === "editor" ? "聚焦编辑器" : "聚焦对话" } });
  fireEvent.keyDown(query, { key: "Enter", code: "Enter" });
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "命令面板" })).toBeNull());
}
async function reached(kind: "chat" | "editor") {
  const input = kind === "chat" ? composerInput() : await editorInput();
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(focusedSlot()).toBe(kind);
  return input;
}

beforeEach(() => {
  width = 1200; delaySurface = false; currentEditor = null; releaseSurface = null;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, width, 800));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
  const shortcuts = useAppStore.getState().shortcutBindings;
  useAppStore.setState({ appMode: "code", workbenchLayout: "split", commandPaletteOpen: false,
    shortcutBindings: { ...shortcuts, commandPalette: ["Mod+Shift+P"] }, settingsOpen: false,
    runtimeSession: null, runtimeCapabilities: null, conversationId: "conv_palette_focus_owner_01",
    pendingConversationSwitchId: null, activeConversationDraftId: null, workingDirectory: root,
    conversations: [], draft: "Keep primary draft", composerDraftsReady: true, messages: [],
    rightPanelOpen: false, rightPanelExpanded: false, rightStackTab: "preview", workspaceFileTabs: [],
    panelSlots: [{ id: "main-chat", kind: "chat", focused: true }, { id: "editor", kind: "editor" }],
    editorTabs: [{ id: "native-owned-file", path, content: "Keep dirty code", original: "Saved code", loading: false, language: "plaintext" }],
    activeTabPath: path, activeEditorPath: path, pendingApproval: null, pendingAskUser: null, pendingDiffReview: null,
    slashCommands: [], contextCardCollapsed: true, contextCardPinned: false });
});
afterEach(() => {
  cleanup();
  useAppStore.setState({ commandPaletteOpen: false, conversationId: null, panelSlots: [{ id: "main-chat", kind: "chat", focused: true }] });
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("real palette, shell, focus trap, native Monaco and Composer focus", () => {
  it("runs File: Revert File from the actual palette through the registered native command", async () => {
    const { CommandsRegistry } = await import("monaco-editor/platform/commands/common/commands.js");
    const run = vi.fn(), registration = CommandsRegistry.registerCommand("workbench.action.files.revert", run);
    try {
      render(<ShellFixture />); const editor = await focusSource("editor");
      const query = await openPalette(editor); fireEvent.change(query, { target: { value: "还原文件" } });
      await screen.findByRole("option", { name: "文件: 还原文件" }); fireEvent.keyDown(query, { key: "Enter", code: "Enter" });
      await waitFor(() => expect(run).toHaveBeenCalledOnce()); await reached("editor");
      expect(useAppStore.getState().draft).toBe("Keep primary draft");
    } finally { registration.dispose(); }
  });
  it.each(["chat", "editor"] as const)("moves from %s to the other visible text input and preserves draft/selection/Undo", async sourceKind => {
    render(<ShellFixture />);
    const editor = await editorInput();
    currentEditor!.setSelection(new monaco.Range(1, 2, 1, 5));
    const selection = { ...currentEditor!.getSelection()! };
    const composer = composerInput(); composer.setSelectionRange(2, 7);
    const source = await focusSource(sourceKind);
    const targetKind = sourceKind === "chat" ? "editor" : "chat";
    await runFocus(targetKind, source);
    await reached(targetKind);
    expect(useAppStore.getState().draft).toBe("Keep primary draft");
    expect(useAppStore.getState().editorTabs[0].content).toBe("Keep dirty code");
    expect({ ...currentEditor!.getSelection()! }).toEqual(selection);
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([2, 7]);
    if (targetKind === "editor") {
      act(() => currentEditor!.trigger("keyboard", "type", { text: "EDITOR_ONLY" }));
      expect(useAppStore.getState().editorTabs[0].content).toContain("EDITOR_ONLY");
      expect(useAppStore.getState().draft).toBe("Keep primary draft");
      await currentEditor!.getModel()!.undo();
      expect(useAppStore.getState().editorTabs[0].content).toBe("Keep dirty code");
    } else {
      fireEvent.change(composer, { target: { value: "CHAT_ONLY" } });
      expect(useAppStore.getState().draft).toBe("CHAT_ONLY");
      expect(useAppStore.getState().editorTabs[0].content).toBe("Keep dirty code");
      expect(document.activeElement).toBe(composer);
    }
    expect(editor.closest("[data-panel-slot-id]")!.getAttribute("style")).toContain("display: flex");
  });

  it.each(["chat", "editor"] as const)("reveals a hidden target from compact %s and focuses its real text input", async sourceKind => {
    width = 700;
    useAppStore.setState({ panelSlots: [{ id: "main-chat", kind: "chat", focused: sourceKind === "chat" },
      { id: "editor", kind: "editor", focused: sourceKind === "editor" }] });
    render(<ShellFixture />);
    await editorInput();
    const targetKind = sourceKind === "chat" ? "editor" : "chat";
    const source = await focusSource(sourceKind);
    const target = targetKind === "chat" ? composerInput() : await editorInput();
    expect(getComputedStyle(target.closest<HTMLElement>("[data-panel-slot-id]")!).display).toBe("none");
    await runFocus(targetKind, source);
    await reached(targetKind);
    expect(getComputedStyle(target.closest<HTMLElement>("[data-panel-slot-id]")!).display).toBe("flex");
  });

  it.each(["tabs", "right-tool"] as const)("reveals the primary composer hidden by %s through the existing chat layout path", async mode => {
    useAppStore.setState({ workbenchLayout: mode === "tabs" ? "tabs" : "split", rightPanelOpen: mode === "right-tool",
      panelSlots: [{ id: "main-chat", kind: "chat" }, { id: "editor", kind: "editor", focused: true }] });
    render(<ShellFixture />);
    const editor = await editorInput();
    expect(getComputedStyle(composerInput().closest<HTMLElement>("[data-panel-slot-id]")!).display).toBe("none");
    act(() => editor.focus());
    await runFocus("chat", editor);
    await reached("chat");
    expect(useAppStore.getState().workbenchLayout).toBe("split");
    if (mode === "right-tool") expect(useAppStore.getState().rightPanelOpen).toBe(false);
  });

  it("keeps the first editor focus request until the actual surface registers", async () => {
    delaySurface = true;
    useAppStore.setState({ panelSlots: [{ id: "main-chat", kind: "chat", focused: true }] });
    render(<ShellFixture />);
    const composer = await focusSource("chat");
    await runFocus("editor", composer);
    await screen.findByText("Loading native editor");
    await waitFor(() => expect(document.activeElement?.getAttribute("data-panel-slot-kind")).toBe("editor"));
    const pendingPane = document.activeElement as HTMLElement;
    expect(pendingPane.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).not.toBe(composer);
    act(() => releaseSurface!());
    await reached("editor");
    expect(pendingPane.hasAttribute("tabindex")).toBe(false);
    expect(useAppStore.getState().draft).toBe("Keep primary draft");
  });

  it.each(["chat", "editor"] as const)("Escape cancellation returns to the original %s input and keeps its selection", async kind => {
    render(<ShellFixture />); await editorInput();
    const source = await focusSource(kind);
    if (kind === "chat") (source as HTMLTextAreaElement).setSelectionRange(2, 7);
    else currentEditor!.setSelection(new monaco.Range(1, 2, 1, 5));
    const query = await openPalette(source);
    fireEvent.keyDown(query, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(source));
    expect(focusedSlot()).toBe(kind);
    expect(useAppStore.getState().draft).toBe("Keep primary draft");
    expect(useAppStore.getState().editorTabs[0].content).toBe("Keep dirty code");
  });

  it.each(["chat-navigation", "owner-switch"] as const)("retires delayed editor focus on %s before later registration", async interruption => {
    delaySurface = true;
    useAppStore.setState({ panelSlots: [{ id: "main-chat", kind: "chat", focused: true }] });
    render(<ShellFixture />);
    const composer = await focusSource("chat");
    await runFocus("editor", composer);
    await screen.findByText("Loading native editor");
    const pendingPane = document.querySelector<HTMLElement>('[data-panel-slot-kind="editor"]')!;
    if (interruption === "chat-navigation") {
      await runFocus("chat", pendingPane);
      await reached("chat");
    } else {
      act(() => useAppStore.setState({ conversationId: "conv_palette_other_owner_01", workingDirectory: "/other-owner",
        panelSlots: [{ id: "main-chat", kind: "chat", focused: true }, { id: pendingPane.dataset.panelSlotId!, kind: "editor" }] }));
      act(() => composer.focus());
    }
    act(() => releaseSurface!());
    await editorInput();
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(composer);
    expect(focusedSlot()).toBe("chat");
  });

  it.each(["chat", "editor"] as const)("keeps a newly opened focus trap above pending %s navigation", async targetKind => {
    render(<ShellFixture />); await editorInput();
    const source = await focusSource(targetKind === "chat" ? "editor" : "chat");
    const query = await openPalette(source);
    fireEvent.change(query, { target: { value: targetKind === "editor" ? "聚焦编辑器" : "聚焦对话" } });
    fireEvent.keyDown(query, { key: "Enter", code: "Enter" });
    act(() => useAppStore.setState({ settingsOpen: true }));
    const guardInput = screen.getByRole("textbox", { name: "New modal input" });
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    expect(document.activeElement).toBe(guardInput);
    expect(useAppStore.getState().draft).toBe("Keep primary draft");
    expect(useAppStore.getState().editorTabs[0].content).toBe("Keep dirty code");
  });
});
