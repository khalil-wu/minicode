/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  openPreferredPath: vi.fn(),
  saveProject: vi.fn(),
  pin: vi.fn(),
}));

vi.mock("../desktop/runtime", () => ({
  isDesktop: () => true,
  desktop: () => ({
    openPreferredPath: mocks.openPreferredPath,
    preferences: { initializeSidebarWidth: (width: number | undefined) => ({ width: width ?? 260 }) },
  }),
  runtime: () => undefined,
  revealPath: vi.fn(),
}));
vi.mock("../lib/project-pin", () => ({ setProjectPinned: mocks.pin }));
vi.mock("../lib/project-registry", () => ({ saveProject: mocks.saveProject }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import { SidebarProjectHoverCard } from "./SidebarSecondaryOverlays";

const baseProps = () => ({
  left: 20,
  top: 20,
  label: "Alpha",
  path: "/Users/alice/repo",
  totalCount: 3,
  activeCount: 4,
  unreadCount: 1,
  waitingCount: 2,
  sourceFolders: ["/Users/alice/repo", "/tmp/other"],
  pinned: false,
  renaming: false,
  renameValue: "Alpha",
  onRenameValueChange: vi.fn(),
  onStartRename: vi.fn(),
  onCancelRename: vi.fn(),
  onKeepOpen: vi.fn(),
  onScheduleClose: vi.fn(),
  onClose: vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.openPreferredPath.mockResolvedValue(undefined);
  mocks.saveProject.mockResolvedValue({ path: "/Users/alice/repo", name: "Beta" });
  useAppStore.setState({ projectEditTarget: null });
});
afterEach(cleanup);

it("uses Codex projectHoverCard copy, summary separators, pin label and source rows", () => {
  const props = baseProps();
  render(<SidebarProjectHoverCard {...props} />);
  const card = screen.getByTestId("project-hover-card");
  expect(card.getAttribute("aria-label")).toBe("Alpha");
  expect(screen.getByTestId("project-hover-card-summary").textContent)
    .toBe("3 次聊天 · 2 个等待中 · 1 条未读 · 4 个活跃聊天");

  fireEvent.click(screen.getByRole("button", { name: "置顶项目" }));
  expect(mocks.pin).toHaveBeenCalledWith("/Users/alice/repo", true, expect.any(Function));

  const repoSource = screen.getByRole("button", { name: "打开 ~/repo" });
  expect(screen.getByRole("button", { name: "打开 /tmp/other" })).toBeTruthy();
  fireEvent.click(repoSource);
  expect(mocks.openPreferredPath).toHaveBeenCalledWith("/Users/alice/repo", undefined, {
    targetId: "fileManager", workspaceRoot: "/Users/alice/repo",
  });
  expect(props.onClose).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "编辑项目" }));
  expect(useAppStore.getState().projectEditTarget).toBe("/Users/alice/repo");
});

it("shows the unpin label for pinned projects and the host connection action", () => {
  const props = baseProps();
  const onManageConnection = vi.fn();
  render(<SidebarProjectHoverCard {...props} pinned hostLabel="box" onManageConnection={onManageConnection} />);
  expect(screen.getByRole("button", { name: "取消置顶项目" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "管理 box 的连接" }));
  expect(props.onClose).toHaveBeenCalledTimes(1);
  expect(onManageConnection).toHaveBeenCalledTimes(1);
});

it("toasts renameError and keeps the card open when saving a project name fails", async () => {
  const props = baseProps();
  render(<SidebarProjectHoverCard {...props} renaming renameValue="Beta" />);
  mocks.saveProject.mockRejectedValueOnce(new Error("denied"));
  const input = screen.getByRole("textbox", { name: "项目名称" });
  fireEvent.submit(input.closest("form")!);
  await waitFor(() => expect(pushToast).toHaveBeenCalledWith("重命名项目未成功", "error"));
  expect(props.onCancelRename).toHaveBeenCalledTimes(1);
  expect(props.onClose).not.toHaveBeenCalled();
});
