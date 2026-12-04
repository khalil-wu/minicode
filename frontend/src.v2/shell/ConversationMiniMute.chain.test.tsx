/* @vitest-environment jsdom */
import { sidebarWidthHost } from "../../test/sidebar-width-host";
import { loadConversationMenu } from "./ConversationMenu";

// These action suites use a ready interaction module; cold ownership is covered separately.
beforeAll(async () => { await loadConversationMenu(); });
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, afterEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ConversationMenu } from "./sidebarComponents";

const native = vi.hoisted(() => ({
  changed: null as ((state: { mutedConversationIds: string[] }) => void) | null,
  mutedThreadsChanged: null as ((ids: string[]) => void) | null,
  unmute: vi.fn(async () => ({ mutedConversationIds: [] })),
  muteThread: vi.fn(async () => ({ muted: true })),
  unmuteThread: vi.fn(async () => ({ muted: false })),
  getMutedThreads: vi.fn(async () => [] as string[]),
  unsubscribe: vi.fn(),
  unsubscribeThreads: vi.fn(),
  includeThreadMuteApi: false,
}));
vi.mock("../desktop/runtime", async load => ({ ...await load<Record<string, unknown>>(), desktop: () => ({
  preferences: sidebarWidthHost,
  pets: {
    getState: async () => ({ mutedConversationIds: [] }), setNotificationMuted: native.unmute,
    onStateChanged: (callback: typeof native.changed) => { native.changed = callback; return native.unsubscribe; },
  },
  ...(native.includeThreadMuteApi ? {
    muteThread: native.muteThread,
    unmuteThread: native.unmuteThread,
    getMutedThreads: native.getMutedThreads,
    onMutedThreadsChanged: (callback: typeof native.mutedThreadsChanged) => { native.mutedThreadsChanged = callback; return native.unsubscribeThreads; },
  } : {}),
}) }));
vi.mock("./threadWindowActions", () => ({ canOpenThreadWindow: () => false, openThreadWindow: vi.fn() }));
vi.mock("./useWorkspaceOpenMenu", () => ({ useWorkspaceOpenMenu: () => [] }));

afterEach(() => { cleanup(); vi.clearAllMocks(); native.includeThreadMuteApi = false; native.mutedThreadsChanged = null; });

it("offers Unmute only for the actual muted chat and sends its owner id without touching the draft", async () => {
  useAppStore.setState({ conversationId: "other-active-chat", draft: "Keep this unsent draft" });
  const anchor = document.createElement("button");
  document.body.appendChild(anchor);
  const view = render(<ConversationMenu anchor={anchor} menuId="fixture-menu" conversationId="muted-chat"
    archived={false} isIsolated={false} canCopy={false} canHandoff={false}
    onPin={vi.fn()} onReadState={vi.fn()} onProjectChange={vi.fn()} onRename={vi.fn()}
    onCopy={vi.fn()} onCopyLink={vi.fn()} onCopyMarkdown={vi.fn()} onHandoff={vi.fn()} onArchive={vi.fn()} onClose={vi.fn()} />);
  await waitFor(() => expect(native.changed).toBeTypeOf("function"));
  expect(screen.queryByRole("menuitem", { name: "取消静音聊天" })).toBeNull();
  act(() => native.changed!({ mutedConversationIds: ["muted-chat"] }));
  const unmute = screen.getByRole("menuitem", { name: "取消静音聊天" });
  expect(unmute.querySelector("svg")).toBeNull();
  fireEvent.click(unmute);
  await waitFor(() => expect(native.unmute).toHaveBeenCalledWith({ conversationId: "muted-chat", muted: false }));
  expect(useAppStore.getState()).toMatchObject({ conversationId: "other-active-chat", draft: "Keep this unsent draft" });
  view.unmount(); anchor.remove();
  expect(native.unsubscribe).toHaveBeenCalledOnce();
});

it("W10UX-11 & W10APP-04: supports bidirectional mute/unmute via Desktop mutedThreadIds IPC and Copy session ID", async () => {
  native.includeThreadMuteApi = true;
  let mutedIds: string[] = [];
  native.getMutedThreads.mockImplementation(async () => [...mutedIds]);
  native.muteThread.mockImplementation(async (id: string) => {
    if (!mutedIds.includes(id)) mutedIds.push(id);
    return { muted: true };
  });
  native.unmuteThread.mockImplementation(async (id: string) => {
    mutedIds = mutedIds.filter((item) => item !== id);
    return { muted: false };
  });
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const anchor = document.createElement("button");
  document.body.appendChild(anchor);
  const renderMenu = (menuId: string) => render(
    <ConversationMenu anchor={anchor} menuId={menuId} conversationId="thread-42"
      archived={false} isIsolated={false} canCopy={false} canHandoff={false}
      onPin={vi.fn()} onReadState={vi.fn()} onProjectChange={vi.fn()} onRename={vi.fn()}
      onCopy={vi.fn()} onCopyLink={vi.fn()} onCopyMarkdown={vi.fn()} onHandoff={vi.fn()} onArchive={vi.fn()} onClose={vi.fn()} />,
  );

  // 1. Unmuted -> Mute chat persists through muteThread and pets.setNotificationMuted
  const view1 = renderMenu("fixture-menu-mute");
  await waitFor(() => expect(native.getMutedThreads).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("menuitem", { name: "静音聊天" }));
  await waitFor(() => expect(native.muteThread).toHaveBeenCalledWith("thread-42"));
  expect(native.unmute).toHaveBeenCalledWith({ conversationId: "thread-42", muted: true });
  view1.unmount();

  // 2. Reopen menu -> reads persisted mutedThreadIds -> shows Unmute chat -> clicking unmutes
  const view2 = renderMenu("fixture-menu-unmute");
  const unmuteItem = await screen.findByRole("menuitem", { name: "取消静音聊天" });
  expect(unmuteItem.querySelector("svg")).toBeNull();
  fireEvent.click(unmuteItem);
  await waitFor(() => expect(native.unmuteThread).toHaveBeenCalledWith("thread-42"));
  expect(native.unmute).toHaveBeenCalledWith({ conversationId: "thread-42", muted: false });
  view2.unmount();
  expect(native.unsubscribeThreads).toHaveBeenCalledTimes(2);

  // 3. Reopen menu -> Copy submenu exposes Copy session ID
  const view3 = renderMenu("fixture-menu-copy-id");
  fireEvent.click(screen.getByRole("menuitem", { name: "复制" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "复制会话 ID" }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith("thread-42"));
  view3.unmount();
  anchor.remove();
});
