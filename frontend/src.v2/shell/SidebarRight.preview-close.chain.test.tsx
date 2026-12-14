/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleArtifactEvent } from "../chat/artifactEvents";
import { openArtifactPreview, openLocalFilePreview } from "../chat/openAttachmentPreview";
import { resetPreviewRequestScopesForTests } from "../chat/previewRequestScope";
import { useKeyboardShortcuts } from "../hooks/useKeyboardShortcuts";
import { useAppStore } from "../stores";
import { SidebarRight } from "./SidebarRight";

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "preview-close" }) }));
vi.mock("../protocol/ws-outbox", async load => ({
  ...await load<typeof import("../protocol/ws-outbox")>(),
  createClientCommandId: () => "pending-read",
  sendClientCommandAwaitResult: async () => ({ status: "ok" }),
}));

const state = useAppStore.getState;
const tab = (id: string) => document.querySelector<HTMLButtonElement>(
  `[data-panel-tab-present="true"] button[data-sidebar-tab="${id}"]`,
);
const open = (conversationId: string) => act(() => {
  openLocalFilePreview({ conversationId, id: conversationId, name: `${conversationId}.txt`, mediaType: "text/plain" });
});
const switchTo = (conversationId: string) => act(() => state().applyConversationSwitched({ conversationId }));

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({
    conversationId: "A", conversations: ["A", "B"].map(id => ({ id, title: id, updatedAt: "" })),
    conversationWorkbenchStates: {}, previewOwnerConversationId: null, previewArtifact: null,
    rightStackTab: "tasks", rightPanelOpen: true, livePreviewUrl: null,
  });
});

afterEach(() => {
  cleanup();
  localStorage.removeItem("minicode:right-pinned-tabs:v1");
  resetPreviewRequestScopesForTests();
  vi.unstubAllGlobals();
});

it.each(["close button", "background Delete"])("keeps A closed after A → B → A via %s and allows explicit reopen", via => {
  render(<SidebarRight />);
  open("A");
  switchTo("B");
  open("B");
  switchTo("A");
  expect(tab("preview")?.getAttribute("aria-selected")).toBe("true");
  if (via === "close button") {
    fireEvent.click(tab("preview")!.parentElement!.querySelector("[data-panel-tab-close]")!);
  } else {
    fireEvent.click(tab("tasks")!);
    fireEvent.keyDown(tab("preview")!, { key: "Delete" });
  }
  expect(tab("preview")).toBeNull();
  switchTo("B");
  expect(state().previewArtifact?.name).toBe("B.txt");
  expect(tab("preview")?.getAttribute("aria-selected")).toBe("true");
  switchTo("A");
  expect(tab("tasks")?.getAttribute("aria-selected")).toBe("true");
  expect(tab("preview")).toBeNull();
  expect(state().previewArtifact).toBeNull();
  open("A");
  expect(tab("preview")?.getAttribute("aria-selected")).toBe("true");
  expect(state().previewArtifact?.name).toBe("A.txt");
});

it("ignores a pending artifact response after closing its tab", async () => {
  render(<SidebarRight />);
  await act(async () => {
    openArtifactPreview({ conversationId: "A", artifactId: "doc", name: "doc.md", mediaType: "text/markdown" });
  });
  expect(state().previewArtifact?.loading).toBe(true);
  fireEvent.keyDown(tab("preview")!, { key: "Delete" });
  act(() => {
    handleArtifactEvent({ type: "artifact_content", conversation_id: "A", workspace_root: "", artifact_id: "doc",
      request_id: "pending-read", content: "late" });
  });
  expect(state().conversationWorkbenchStates.A.previewArtifact).toBeNull();
  expect(tab("preview")).toBeNull();
});

it("preserves an unclosed background preview when hiding the sidebar and switching conversations", () => {
  render(<SidebarRight />);
  open("A");
  fireEvent.click(tab("tasks")!);
  act(() => state().toggleRightPanel());
  switchTo("B");
  switchTo("A");
  act(() => state().toggleRightPanel());
  expect(tab("preview")?.getAttribute("aria-selected")).toBe("false");
  expect(state().previewArtifact?.name).toBe("A.txt");
});

it("closes the side-chat surface without discarding the primary owner's cached file or restoring its tab", () => {
  render(<SidebarRight />);
  open("A");
  open("side");
  fireEvent.keyDown(tab("preview")!, { key: "Delete" });
  switchTo("B");
  switchTo("A");
  expect(state().previewArtifact?.name).toBe("A.txt");
  expect(state().conversationWorkbenchStates.side.previewArtifact).toBeNull();
  expect(tab("preview")).toBeNull();
});

it("routes global close-tab from Mod+W and the menu through pinned preview confirmation", async () => {
  const pins = "minicode:right-pinned-tabs:v1";
  localStorage.setItem(pins, JSON.stringify({ A: ["preview"] }));
  renderHook(useKeyboardShortcuts);
  render(<SidebarRight />);
  open("A");
  const mod = navigator.platform.startsWith("Mac") ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(tab("preview")!, { key: "w", code: "KeyW", ...mod });
  expect(state().previewArtifact?.name).toBe("A.txt");
  const dialog = screen.getByRole("dialog", { name: /关闭已固定的标签页|Close pinned tab/ });
  await act(async () => { fireEvent.click(within(dialog).getByRole("button", { name: /取消|Cancel/ })); });
  expect(tab("preview")?.getAttribute("aria-selected")).toBe("true");
  expect(state().previewArtifact?.name).toBe("A.txt");
  expect(JSON.parse(localStorage.getItem(pins)!)).toEqual({ A: ["preview"] });

  fireEvent(window, new CustomEvent("close-tab", { detail: { source: "button" } }));
  const confirm = within(screen.getByRole("dialog")).getByRole("button", { name: /^(关闭|Close)$/ });
  await act(async () => { fireEvent.click(confirm); });
  expect(tab("preview")).toBeNull();
  expect(tab("tasks")?.getAttribute("aria-selected")).toBe("true");
  expect(state().conversationWorkbenchStates.A.previewArtifact).toBeNull();
  expect(JSON.parse(localStorage.getItem(pins)!)).toEqual({ A: [] });
});

it("does not apply a pending pinned close to another conversation", async () => {
  localStorage.setItem("minicode:right-pinned-tabs:v1", JSON.stringify({ A: ["preview"] }));
  render(<SidebarRight />);
  open("A");
  fireEvent.keyDown(tab("preview")!, { key: "Delete" });
  const confirm = document.querySelector<HTMLButtonElement>('.mc-dialog-btn[data-variant="danger"]')!;
  switchTo("B");
  open("B");
  await act(async () => { fireEvent.click(confirm); });
  expect(tab("preview")?.getAttribute("aria-selected")).toBe("true");
  expect(state().previewArtifact?.name).toBe("B.txt");
});

it.each(["A", "side"])("does not let a stale pinned close discard the replacement preview for %s", async owner => {
  localStorage.setItem("minicode:right-pinned-tabs:v1", JSON.stringify({ A: ["preview"] }));
  render(<SidebarRight />);
  open("A");
  fireEvent.keyDown(tab("preview")!, { key: "Delete" });
  const confirm = document.querySelector<HTMLButtonElement>('.mc-dialog-btn[data-variant="danger"]')!;
  act(() => {
    openLocalFilePreview({ conversationId: owner, id: "replacement", name: "replacement.txt", mediaType: "text/plain" });
  });
  await act(async () => { fireEvent.click(confirm); });
  expect(tab("preview")?.getAttribute("aria-selected")).toBe("true");
  expect(state().conversationWorkbenchStates[owner].previewArtifact?.name).toBe("replacement.txt");
  expect(JSON.parse(localStorage.getItem("minicode:right-pinned-tabs:v1")!)).toEqual({ A: ["preview"] });
});

it("retains the new read when the same file is reopened during a pinned confirmation", async () => {
  localStorage.setItem("minicode:right-pinned-tabs:v1", JSON.stringify({ A: ["preview"] }));
  render(<SidebarRight />);
  open("A");
  fireEvent.keyDown(tab("preview")!, { key: "Delete" });
  const confirm = document.querySelector<HTMLButtonElement>('.mc-dialog-btn[data-variant="danger"]')!;
  open("A");
  await act(async () => { fireEvent.click(confirm); });
  expect(tab("preview")?.getAttribute("aria-selected")).toBe("true");
  expect(state().previewArtifact?.name).toBe("A.txt");
});

it("can still confirm a pinned close when its pending read completes", async () => {
  localStorage.setItem("minicode:right-pinned-tabs:v1", JSON.stringify({ A: ["preview"] }));
  render(<SidebarRight />);
  await act(async () => {
    openArtifactPreview({ conversationId: "A", artifactId: "doc", name: "doc.md", mediaType: "text/markdown" });
  });
  fireEvent.keyDown(tab("preview")!, { key: "Delete" });
  const confirm = document.querySelector<HTMLButtonElement>('.mc-dialog-btn[data-variant="danger"]')!;
  act(() => {
    handleArtifactEvent({ type: "artifact_content", conversation_id: "A", workspace_root: "", artifact_id: "doc",
      request_id: "pending-read", content: "ready" });
  });
  expect(state().previewArtifact?.content).toBe("ready");
  await act(async () => { fireEvent.click(confirm); });
  expect(tab("preview")).toBeNull();
  expect(state().conversationWorkbenchStates.A.previewArtifact).toBeNull();
  expect(JSON.parse(localStorage.getItem("minicode:right-pinned-tabs:v1")!)).toEqual({ A: [] });
});
