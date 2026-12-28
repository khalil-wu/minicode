/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { projectBrowserRequestEvent } from "../chat/open-web-in-browser";
import { readBrowserWorkbench, reconcilePersistedBrowserWorkbench, writeBrowserWorkbench } from "./browser-workbench";

const native = vi.hoisted(() => ({ getPageRestoreResults: vi.fn() }));
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  desktop: () => ({ embeddedBrowser: { getPageRestoreResults: native.getPageRestoreResults },
    preferences: { ...sidebarWidthHost, get: async () => ({ defaultTaskDirectory: "", defaultPermissionMode: "confirm" }) },
  }),
}));

beforeEach(() => {
  localStorage.clear();
  native.getPageRestoreResults.mockReset().mockResolvedValue([]);
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "browser-close-test-window" };
});

it("does not restore an explicitly closed last native page from persisted browser state", async () => {
  writeBrowserWorkbench("conversation-closed", {
    tabs: [{ id: "last-page", title: "Last page", url: "https://closed.example/", draftUrl: "https://closed.example/",
      browserStorageId: "snapshot-last-page" }],
    activeId: "last-page",
    layout: { rightPanelOpen: true, rightPanelExpanded: false, rightStackTab: "browser", rightStackTabLocked: true },
  });

  // Mirrors the global onEmbeddedBrowserEvent -> projectBrowserRequestEvent path.
  projectBrowserRequestEvent({
    id: "last-page",
    conversationId: "conversation-closed",
    type: "closed",
    url: "https://closed.example/",
    title: "Last page",
    loading: false,
    canGoBack: false,
    canGoForward: false,
  });

  expect(readBrowserWorkbench("conversation-closed")).toMatchObject({ tabs: [], activeId: "" });
  const afterRestart = await reconcilePersistedBrowserWorkbench("conversation-closed");
  expect(afterRestart.snapshot).toMatchObject({ tabs: [], activeId: "" });
  expect(native.getPageRestoreResults).not.toHaveBeenCalled();
});
