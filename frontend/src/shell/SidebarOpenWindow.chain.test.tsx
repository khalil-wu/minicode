// @vitest-environment jsdom
import { sidebarWidthHost } from "../../tests/support/sidebar-width-host";
import { loadConversationMenu } from "./ConversationMenu";

// These action suites use a ready interaction module; cold ownership is covered separately.
beforeAll(async () => { await loadConversationMenu(); });
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationMenu } from "./sidebar-components";
import { SessionRow } from "./SessionRow";
import { useAppStore } from "../stores";

const native = vi.hoisted(() => ({ openWindow: vi.fn(), platform: "win32" }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => true,
  desktop: () => ({ preferences: sidebarWidthHost, windowControls: { openConversation: native.openWindow }, platformInfo: { platform: native.platform } }),
}));
let anchor: HTMLButtonElement;
const menuProps = () => ({ anchor, menuId: "sidebar-source", conversationId: "background-original", workspaceRoot: "C:/execution/worktree",
  archived: false, isIsolated: true, canCopy: true, canHandoff: true, onRename: vi.fn(), onCopy: vi.fn(), onCopyLink: vi.fn(),
  onCopyMarkdown: vi.fn(), onHandoff: vi.fn(), onArchive: vi.fn(), onClose: vi.fn(), onPin: vi.fn(), onReadState: vi.fn(), onProjectChange: vi.fn() });

beforeEach(() => {
  vi.clearAllMocks();
  native.platform = "win32";
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  native.openWindow.mockResolvedValue({ windowOwnerId: "secondary-1", windowInstanceId: "native-created" });
  anchor = document.createElement("button"); document.body.append(anchor);
  useAppStore.setState({ appMode: "code", conversationId: "front-reader", workingDirectory: "C:/front", draft: "reader-unsent", attachments: [], messages: [] });
});
afterEach(() => { cleanup(); anchor.remove(); vi.unstubAllGlobals(); });

it("requests a new native window for the background owner without create, switch or send actions", async () => {
  const state = useAppStore.getState(); render(<ConversationMenu {...menuProps()} />);
  expect(await screen.findByRole("menuitem", { name: "在新窗口中打开" })).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "打开方式" })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "在新窗口中打开" }));
  await waitFor(() => expect(native.openWindow).toHaveBeenCalledWith("background-original"));
  expect(useAppStore.getState()).toMatchObject({ conversationId: state.conversationId, workingDirectory: state.workingDirectory, draft: state.draft });
  expect(useAppStore.getState().attachments).toBe(state.attachments);
  expect(useAppStore.getState().messages).toBe(state.messages);
});

it.each([{ archived: true }, { conversationType: "side_chat" as const }, { environment: "remote" as const }])("does not expose an unsupported new-window owner %j", props => {
  render(<ConversationMenu {...menuProps()} {...props} />); expect(screen.queryByRole("menuitem", { name: "在新窗口中打开" })).toBeNull();
});

it.each(["win32", "darwin"])("routes only the Source platform modifier on %s from the actual row to a native window", platform => {
  native.platform = platform;
  const onSwitch = vi.fn(); const callbacks = { onSwitch, onSetMenuFor: vi.fn(), onStartRename: vi.fn(), onCommitRename: vi.fn(),
    onCancelRename: vi.fn(), onSetRenameValue: vi.fn(), onArchive: vi.fn(), onCopyLink: vi.fn(), onCopyMarkdown: vi.fn(), onHandoff: vi.fn(),
    onCopy: vi.fn(), onPin: vi.fn(), onReadState: vi.fn(), onProjectChange: vi.fn(), currentProject: "", projectOptions: [] };
  render(<SessionRow conversation={{ id: "row-task", title: "Actual row", updatedAt: "today" }} sessionStatus="running" active={false}
    menuOpen={false} renaming={false} renameValue="" waitingLabel={null} {...callbacks} />);
  const row = screen.getByRole("button", { name: "Actual row" });
  fireEvent.click(row, { ctrlKey: true }); fireEvent.click(row, { metaKey: true }); fireEvent.click(row);
  expect(native.openWindow.mock.calls).toEqual([["row-task"]]); expect(onSwitch.mock.calls).toEqual([["row-task", "row-task"], ["row-task", "row-task"]]);
});
