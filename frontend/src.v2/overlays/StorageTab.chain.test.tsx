// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { useSettingsHostStore } from "../hooks/useSettingsHost";
import { StorageTab } from "./StorageTab";

const session = vi.hoisted(() => ({ id: "storage-review-session" }));
const runtime = vi.hoisted(() => {
  const value = { apiBaseUrl: "http://127.0.0.1:9187", wsBaseUrl: "ws://127.0.0.1:9187", runtimeToken: "storage-fixture-token" };
  vi.stubGlobal("__MINICODE_RUNTIME__", value);
  return value;
});
const command = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ push: vi.fn(() => "storage-pending-toast"), dismiss: vi.fn() }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: session.id }) }));
vi.mock("./ToastContainer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ToastContainer")>()),
  pushToast: toast.push,
  dismissToast: toast.dismiss,
}));
vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommandAwaitResult: (...args: unknown[]) => command(...args),
  commandResultSucceeded: (event: { level?: string }) => event.level !== "error",
  LONG_COMMAND_RESULT_TIMEOUT_MS: 300_000,
}));

const usage = { path: "C:/storage-fixture", root_bytes: 7_000, total_bytes: 10_000, categories: [
  { name: "chats", bytes: 3000 }, { name: "archived", bytes: 4000 }, { name: "subagents", bytes: 1000 },
  { name: "unclassified", bytes: 0 }, { name: "worktrees", bytes: 0 }, { name: "other", bytes: 2000 },
] };
const review = () => {
  const chat = (id: string, age: number, archived: boolean, size: number, descendants: number) => ({
    id, title: id, archived, bytes: size, subagent_count: descendants,
    updated_at: new Date(Date.now() - age * 86_400_000).toISOString(), snapshot: { revision: 7, runs: [], subagents: [] },
  });
  const inventory = [chat("Archived parent", 200, true, 1234, 2), chat("Unarchived parent", 200, false, 2048, 0), chat("Recent archive", 50, true, 3456, 1)];
  return { cutoff: new Date(Date.now() - 90 * 86_400_000).toISOString(), days: 90, archived_only: true,
    chats: inventory.slice(0, 1), inventory };
};

beforeEach(() => {
  vi.clearAllMocks();
  command.mockResolvedValue({ type: "command.result", level: "info", data: { deleted: true } });
  vi.stubGlobal("__MINICODE_RUNTIME__", runtime);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({ isConnected: true, draft: "Keep this unsent draft", conversationId: "current-chat" });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(new Headers(init?.headers).get("X-MiniCode-Token")).toBe("storage-fixture-token");
    const path = new URL(String(input)).pathname;
    if (path === "/api/settings/storage") return Response.json(usage);
    if (path === "/api/settings/storage/review") return Response.json(review());
    if (path === "/api/settings/storage/measure") return Response.json({ bytes: 1234, agent_ids: ["run-1"] });
    throw new Error(`Unexpected storage fixture request: ${input}`);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const readyReview = async () => {
  const button = screen.getByRole("button", { name: "查看" });
  await waitFor(() => expect(button).toHaveProperty("disabled", false));
  button.focus(); fireEvent.click(button);
  return screen.findByRole("dialog", { name: "查看旧聊天" });
};

it("keeps visualization bytes separate from chat totals and chat cleanup details", async () => {
  const visualizations = { name: "visualizations", bytes: 5000 };
  vi.mocked(fetch).mockResolvedValue(Response.json({
    ...usage, total_bytes: usage.total_bytes + visualizations.bytes,
    categories: [...usage.categories, visualizations],
  }));
  const { container } = render(<StorageTab />);
  const label = await screen.findByText("可视化内容");
  const legendRow = label.closest("li")!;
  const formatted = (size: number) => new Intl.NumberFormat("zh-CN", {
    style: "unit", unit: "kilobyte", unitDisplay: "short", maximumFractionDigits: 1,
  }).format(size / 1024);
  expect(within(legendRow).getByText(formatted(5000))).toBeTruthy();
  expect(within(screen.getByText("聊天存储空间").closest("li")!).getByText(formatted(8000))).toBeTruthy();
  const legend = container.querySelector(".settings-storage-legend")!;
  expect([...legend.querySelectorAll("[data-category]")].map(node => node.getAttribute("data-category")))
    .toEqual(["chats", "worktrees", "visualizations", "other"]);
  expect(container.querySelector(".settings-storage-segment[data-category=visualizations]")?.getAttribute("style"))
    .toContain("33.33333333333333%");
  const details = container.querySelector(".settings-storage-details")!;
  expect(details.textContent).not.toContain("可视化内容");
  expect(within(details as HTMLElement).getByText("聊天")).toBeTruthy();
});

it("loads a complete inventory before opening, projects real tree bytes, and filters without another request", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  let finishUsage!: (value: Response) => void;
  let finishReview!: (value: Response) => void;
  vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname.endsWith("/review")
    ? new Promise(resolve => { finishReview = resolve; })
    : new Promise(resolve => { finishUsage = resolve; }));
  render(<StorageTab />);
  const open = screen.getByRole("button", { name: "查看" });
  expect(open).toHaveProperty("disabled", true);
  await act(async () => finishUsage(Response.json(usage)));
  open.focus(); fireEvent.click(open);
  expect(open.getAttribute("aria-busy")).toBe("true");
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => finishReview(Response.json(review())));
  const dialog = screen.getByRole("dialog", { name: "查看旧聊天" });
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
  expect(within(dialog).getByRole("checkbox", { name: "Archived parent" })).toHaveProperty("checked", true);
  expect(within(dialog).getByText(/已选聊天：1 · 子智能体：2/)).toBeTruthy();
  const size = new Intl.NumberFormat("zh-CN", { style: "unit", unit: "kilobyte", unitDisplay: "short", maximumFractionDigits: 1 }).format(1234 / 1024);
  expect(within(dialog).getByText(size)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Archived parent" }));
  expect(within(dialog).getByRole("button", { name: "删除所选" })).toHaveProperty("disabled", true);
  fireEvent.click(within(dialog).getByRole("button", { name: /^包含，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "所有聊天" }));
  expect(within(dialog).getAllByRole("checkbox")).toHaveLength(2);
  expect(within(dialog).getAllByRole("checkbox").every(box => (box as HTMLInputElement).checked)).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: /^最后更新，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "超过 30 天" }));
  expect(within(dialog).getAllByRole("checkbox")).toHaveLength(3);
  expect(vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes("/review"))).toHaveLength(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("dialog")).toBeNull(); expect(document.activeElement).toBe(open);
  expect(useAppStore.getState().draft).toBe("Keep this unsent draft");
  vi.mocked(fetch).mockImplementation(fetcher);
});

it("drops an inventory response after leaving the page and opens only the next active read", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  let finish!: (value: Response) => void;
  let signal!: AbortSignal;
  vi.mocked(fetch).mockImplementation((input, init) => new URL(String(input)).pathname.endsWith("/review")
    ? new Promise(resolve => { finish = resolve; signal = init!.signal as AbortSignal; }) : fetcher(input, init));
  const view = render(<StorageTab />);
  await waitFor(() => expect(screen.getByRole("button", { name: "查看" })).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByRole("button", { name: "查看" }));
  view.rerender(<StorageTab active={false} />);
  expect(signal.aborted).toBe(true);
  await act(async () => finish(Response.json(review())));
  expect(screen.queryByRole("dialog")).toBeNull();
  vi.mocked(fetch).mockImplementation(fetcher);
  view.rerender(<StorageTab />);
  expect(await readyReview()).toBeTruthy();
});

it("keeps a failed inventory closed and supports an actual retry and Close focus restoration", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  let failed = false;
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (!failed && new URL(String(input)).pathname.endsWith("/review")) { failed = true; return Promise.resolve(new Response("Original inventory read failure", { status: 409 })); }
    return fetcher(input, init);
  });
  render(<StorageTab />);
  const open = screen.getByRole("button", { name: "查看" });
  await waitFor(() => expect(open).toHaveProperty("disabled", false));
  fireEvent.click(open);
  expect((await screen.findByRole("alert")).textContent).toContain("Original inventory read failure");
  expect(screen.queryByRole("dialog")).toBeNull();
  const dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
  expect(screen.queryByRole("dialog")).toBeNull(); expect(document.activeElement).toBe(open);
});

it("closes on confirmed deletion, keeps the real snapshot contract, and reports changed chats as skipped", async () => {
  let finish!: (value: unknown) => void;
  command.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<StorageTab />);
  const dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  const confirmation = screen.getByRole("dialog", { name: "删除选中的聊天？" });
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(within(confirmation).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("button", { name: "查看" })).toHaveProperty("disabled", true);
  expect(command.mock.calls[0][0]).toMatchObject({ type: "conversation.delete", conversation_id: "Archived parent", storage_review: { revision: 7 }, client_resource_cleanup: false });
  expect(toast.push).toHaveBeenCalledWith("正在删除聊天…", "info", 0, undefined, { loading: true, dismissible: false });
  await act(async () => finish({ type: "command.result", level: "warning", data: { deleted: false, reason: "storage_review_changed" } }));
  await waitFor(() => expect(screen.getByRole("button", { name: "查看" })).toHaveProperty("disabled", false));
  expect(toast.dismiss).not.toHaveBeenCalled();
  expect(toast.push).toHaveBeenCalledWith("已删除：0。已变化并跳过：1。未完成：0。", "success", undefined, undefined, { id: "storage-pending-toast" });
});

it.each(["cancel", "escape", "outside"])("replaces the review with confirmation and restores its exact selection on %s", async dismiss => {
  render(<StorageTab />);
  const reviewDialog = await readyReview();
  fireEvent.click(within(reviewDialog).getByRole("button", { name: /^包含，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "所有聊天" }));
  fireEvent.click(within(reviewDialog).getByRole("button", { name: /^最后更新，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "超过 30 天" }));
  fireEvent.click(within(reviewDialog).getByRole("checkbox", { name: "Archived parent" }));
  const requests = vi.mocked(fetch).mock.calls.length;
  fireEvent.click(within(reviewDialog).getByRole("button", { name: "删除所选" }));
  const confirmation = screen.getByRole("dialog", { name: "删除选中的聊天？" });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.queryByRole("dialog", { name: "查看旧聊天" })).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(within(confirmation).queryByRole("button", { name: "关闭" })).toBeNull();
  expect(within(confirmation).getByText("这将永久删除 2 个聊天及其子智能体，无法撤销。")).toBeTruthy();
  expect(document.activeElement).toBe(within(confirmation).getByRole("button", { name: "取消" }));
  if (dismiss === "cancel") fireEvent.click(within(confirmation).getByRole("button", { name: "取消" }));
  else if (dismiss === "escape") fireEvent.keyDown(confirmation, { key: "Escape" });
  else fireEvent.click(confirmation.parentElement!);
  const restored = screen.getByRole("dialog", { name: "查看旧聊天" });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(within(restored).getByRole("button", { name: /^包含，当前/ }).textContent).toContain("所有聊天");
  expect(within(restored).getByRole("button", { name: /^最后更新，当前/ }).textContent).toContain("超过 30 天");
  expect(within(restored).getByRole("checkbox", { name: "Archived parent" })).toHaveProperty("checked", false);
  expect(within(restored).getByRole("checkbox", { name: "Unarchived parent" })).toHaveProperty("checked", true);
  expect(within(restored).getByRole("checkbox", { name: "Recent archive" })).toHaveProperty("checked", true);
  expect(within(restored).getByText("已选聊天：2 · 子智能体：1")).toBeTruthy();
  expect(document.activeElement).toBe(within(restored).getByRole("button", { name: "取消" }));
  expect(vi.mocked(fetch).mock.calls).toHaveLength(requests);
  expect(command).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Keep this unsent draft");
});

it("retires both review and confirmation when the settings page is hidden", async () => {
  const view = render(<StorageTab />);
  const dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  expect(screen.getByRole("dialog", { name: "删除选中的聊天？" })).toBeTruthy();
  view.rerender(<StorageTab active={false} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  view.rerender(<StorageTab active />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(command).not.toHaveBeenCalled();
  expect(await readyReview()).toBeTruthy();
  expect(screen.queryByRole("dialog", { name: "删除选中的聊天？" })).toBeNull();
});

it("renders workspace_root folder usage when reported, includes light accent blue token, and reports freed bytes", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const cssText = readFileSync(resolve(process.cwd(), "src.v2/overlays/StorageTab.css"), "utf8");
  expect(cssText).toContain(".settings-storage-breakdown");
  expect(cssText).toContain("--storage-chat-color:");
  let afterDelete = false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/settings/storage") {
      return Response.json(afterDelete
        ? { ...usage, root_bytes: 5_000, total_bytes: 7_000, workspace_root: "C:/workspace-external", workspace_bytes: 2_000 }
        : { ...usage, total_bytes: 10_000, workspace_root: "C:/workspace-external", workspace_bytes: 3_000 });
    }
    if (path === "/api/settings/storage/review") return Response.json(review());
    if (path === "/api/settings/storage/measure") {
      return Response.json(afterDelete ? { bytes: 0, agent_ids: ["run-1"] } : { bytes: 1234, agent_ids: ["run-1"] });
    }
    throw new Error(`Unexpected storage fixture request: ${input}`);
  }));
  render(<StorageTab />);
  expect(await screen.findByText("工作空间文件夹")).toBeTruthy();
  expect(screen.getByText("C:/workspace-external")).toBeTruthy();
  const dialog = await readyReview();
  afterDelete = true;
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith(expect.stringContaining("已释放聊天存储空间"), "success", undefined, undefined, { id: "storage-pending-toast" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "查看" })).toHaveProperty("disabled", false));
  expect(vi.mocked(fetch).mock.calls.filter(([input]) => new URL(String(input)).pathname === "/api/settings/storage")).toHaveLength(2);
});

it("measures cleanup freed bytes strictly from selected conversations and agents regardless of unrelated storage changes, falling back to counts on measure error", async () => {
  const formatKb = (size: number) => new Intl.NumberFormat("zh-CN", {
    style: "unit", unit: "kilobyte", unitDisplay: "short", maximumFractionDigits: 1,
  }).format(size / 1024);
  const measureBodies: Array<Record<string, unknown>> = [];
  let deletedPhase = false;
  let totalMode: "unrelated-shrink" | "unrelated-grow" | "measure-fail" = "unrelated-shrink";

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/settings/storage") {
      const nextTotal = totalMode === "unrelated-shrink" ? 2_000 : 50_000;
      return Response.json(deletedPhase ? { ...usage, total_bytes: nextTotal } : usage);
    }
    if (path === "/api/settings/storage/review") return Response.json(review());
    if (path === "/api/settings/storage/measure") {
      const parsed = JSON.parse(String(init?.body || "{}")) as Record<string, unknown>;
      measureBodies.push(parsed);
      if (totalMode === "measure-fail" && deletedPhase) return new Response("Measure unavailable", { status: 500 });
      const beforeBytes = totalMode === "unrelated-grow" ? 2048 : 1234;
      return Response.json({ bytes: deletedPhase ? 0 : beforeBytes, agent_ids: ["run-archived", "sub-archived"] });
    }
    throw new Error(`Unexpected storage fixture request: ${input}`);
  }));

  const view = render(<StorageTab />);
  command.mockImplementation(async () => {
    deletedPhase = true;
    return { type: "command.result", level: "info", data: { deleted: true } };
  });
  let dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith(`已删除：1。已变化并跳过：0。未完成：0。已释放聊天存储空间：${formatKb(1234)}。`, "success", undefined, undefined, { id: "storage-pending-toast" }));
  expect(measureBodies).toHaveLength(2);
  expect(measureBodies[0]).toEqual({ session_id: session.id, conversation_ids: ["Archived parent"] });
  expect(measureBodies[1]).toEqual({ session_id: session.id, conversation_ids: ["Archived parent"], agent_ids: ["run-archived", "sub-archived"] });

  totalMode = "unrelated-grow";
  deletedPhase = false;
  vi.clearAllMocks();
  command.mockImplementation(async () => {
    deletedPhase = true;
    return { type: "command.result", level: "info", data: { deleted: true } };
  });
  dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith(`已删除：1。已变化并跳过：0。未完成：0。已释放聊天存储空间：${formatKb(2048)}。`, "success", undefined, undefined, { id: "storage-pending-toast" }));

  totalMode = "measure-fail";
  deletedPhase = false;
  vi.clearAllMocks();
  command.mockImplementation(async () => {
    deletedPhase = true;
    return { type: "command.result", level: "info", data: { deleted: true } };
  });
  dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith("已删除：1。已变化并跳过：0。未完成：0。", "success", undefined, undefined, { id: "storage-pending-toast" }));
  view.unmount();
});

it("keeps review filter sections non-shrinking above the scrollable results region", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const cssText = readFileSync(resolve(process.cwd(), "src.v2/overlays/StorageTab.css"), "utf8");
  expect(cssText).toMatch(/\.settings-storage-review-section\s*\{[^}]*flex:\s*0\s+0\s+auto;/);
  expect(cssText).toMatch(/\.settings-storage-review-results\s*\{[^}]*flex:\s*1\s+1\s+auto;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto;/);
  render(<StorageTab />);
  const dialog = await readyReview();
  const filtersSection = dialog.querySelector(".settings-storage-review-filters-section");
  expect(filtersSection?.classList.contains("settings-storage-review-section")).toBe(true);
});

it("FE-STORAGE-MEASUREMENT-PENDING-INDICATOR: renders native loading indicator during initial measurement and refresh, preserves old stats on 503 failure, and supports explicit retry", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const componentsCss = readFileSync(resolve(process.cwd(), "src.v2/styles/components.css"), "utf8");
  expect(componentsCss).toContain(".mc-loading-indicator");
  expect(componentsCss).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.mc-loading-indicator\s*\{[^}]*animation:\s*none !important;/);
  expect(componentsCss).toMatch(/html\[data-reduced-motion="true"\] \.mc-loading-indicator\s*\{[^}]*animation:\s*none !important;/);

  let resolveUsage!: (value: Response) => void;
  const usageRequests: number[] = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/settings/storage") {
      usageRequests.push(usageRequests.length + 1);
      return new Promise<Response>((res) => { resolveUsage = res; });
    }
    throw new Error(`Unexpected storage request: ${input}`);
  }));

  render(<StorageTab />);
  const initialBtn = screen.getByRole("button", { name: "正在计算存储空间…" });
  expect(initialBtn).toHaveProperty("disabled", true);
  expect(initialBtn.getAttribute("aria-busy")).toBe("true");
  expect(initialBtn.querySelector("[data-loading-indicator] svg")).toBeTruthy();
  expect(initialBtn.querySelector("[data-loading-indicator]")?.className).toContain("animate-spin");

  await act(async () => resolveUsage(Response.json(usage)));
  const refreshBtn = await screen.findByRole("button", { name: "刷新" });
  expect(refreshBtn).toHaveProperty("disabled", false);
  expect(refreshBtn.querySelector("[data-loading-indicator]")).toBeNull();
  expect(screen.getByText(/MiniCode 占用/)).toBeTruthy();

  fireEvent.click(refreshBtn);
  const refreshingBtn = screen.getByRole("button", { name: "正在计算存储空间…" });
  expect(refreshingBtn).toHaveProperty("disabled", true);
  expect(refreshingBtn.getAttribute("aria-busy")).toBe("true");
  expect(refreshingBtn.querySelector("[data-loading-indicator] svg")).toBeTruthy();
  expect(screen.getByText(/MiniCode 占用/)).toBeTruthy();
  fireEvent.click(refreshingBtn);
  expect(usageRequests).toHaveLength(2);

  await act(async () => resolveUsage(new Response("Storage backend unavailable", { status: 503 })));
  const afterFailureBtn = await screen.findByRole("button", { name: "刷新" });
  expect(afterFailureBtn).toHaveProperty("disabled", false);
  expect(afterFailureBtn.querySelector("[data-loading-indicator]")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("Storage backend unavailable");
  expect(screen.getByText(/MiniCode 占用/)).toBeTruthy();

  fireEvent.click(afterFailureBtn);
  expect(screen.getByRole("button", { name: "正在计算存储空间…" }).querySelector("[data-loading-indicator] svg")).toBeTruthy();
  await act(async () => resolveUsage(Response.json({ ...usage, total_bytes: 12_288 })));
  await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toHaveProperty("disabled", false));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(usageRequests).toHaveLength(3);
});

it("FE-STORAGE-CLEANUP-PENDING-NOTICE: keeps non-dismissible loading toast alive across pre-measure, delete, post-measure, tab switches, and failure settlement while preserving draft", async () => {
  const fetcher = vi.mocked(fetch).getMockImplementation()!;
  let resolveMeasure!: (value: Response) => void;
  let resolveDelete!: (value: unknown) => void;
  let measureCount = 0;

  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/settings/storage/measure") {
      measureCount += 1;
      return new Promise<Response>((res) => { resolveMeasure = res; });
    }
    return fetcher(input, init);
  }));
  command.mockImplementation(() => new Promise((res) => { resolveDelete = res; }));

  const view = render(<StorageTab />);
  const dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));

  await waitFor(() => {
    expect(toast.push).toHaveBeenCalledWith("正在删除聊天…", "info", 0, undefined, { loading: true, dismissible: false });
  });
  expect(screen.getByRole("button", { name: "查看" })).toHaveProperty("disabled", true);
  expect(toast.dismiss).not.toHaveBeenCalled();
  expect(measureCount).toBe(1);

  view.rerender(<StorageTab active={false} />);
  view.rerender(<StorageTab active />);
  expect(screen.getByRole("button", { name: "查看" })).toHaveProperty("disabled", true);

  await act(async () => resolveMeasure(Response.json({ bytes: 2048, agent_ids: ["run-1"] })));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));

  await act(async () => resolveDelete({ type: "command.result", level: "error", message: "disconnected" }));
  await waitFor(() => {
    expect(toast.push).toHaveBeenCalledWith("已删除：0。已变化并跳过：0。未完成：1。", "error", undefined, undefined, { id: "storage-pending-toast" });
  });
  await waitFor(() => expect(screen.getByRole("button", { name: "查看" })).toHaveProperty("disabled", false));
  expect(useAppStore.getState().draft).toBe("Keep this unsent draft");
});

it("FE-STORAGE-CLEANUP-SUCCESS-OMITS-COUNTS: includes real deleted, skipped, and failed counts alongside measured freed space in both locales and falls back when measure fails", async () => {
  const formatKb = (size: number, targetLocale: string) => new Intl.NumberFormat(targetLocale, {
    style: "unit", unit: "kilobyte", unitDisplay: "short", maximumFractionDigits: 1,
  }).format(size / 1024);
  const twoArchivedReview = () => {
    const oldTs = new Date(Date.now() - 200 * 86_400_000).toISOString();
    const chats = [
      { id: "chat-delete", title: "Delete Me", archived: true, bytes: 19882, subagent_count: 1, updated_at: oldTs, snapshot: { revision: 3 } },
      { id: "chat-keep", title: "Keep Me", archived: true, bytes: 4096, subagent_count: 0, updated_at: oldTs, snapshot: { revision: 4 } },
    ];
    return { cutoff: new Date(Date.now() - 90 * 86_400_000).toISOString(), days: 90, archived_only: true, chats, inventory: chats };
  };

  let afterMeasure: Response | null = null;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/settings/storage") return Response.json(usage);
    if (path === "/api/settings/storage/review") return Response.json(twoArchivedReview());
    if (path === "/api/settings/storage/measure") {
      const body = JSON.parse(String(init?.body || "{}")) as { agent_ids?: string[] };
      if (!body.agent_ids) {
        return Response.json({ bytes: 19882, agent_ids: ["sub-delete"] });
      }
      return afterMeasure ?? Response.json({ bytes: 234, agent_ids: ["sub-delete"] });
    }
    throw new Error(`Unexpected storage fixture request: ${input}`);
  }));

  command.mockResolvedValue({ type: "command.result", level: "success", data: { deleted: true } });

  // 1. 中文：2 条中取消勾选保留项，只删 1 条，前后测得 19882 -> 234（释放 19648 -> 19.2 kB）
  const zhView = render(<StorageTab />);
  let dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Keep Me" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith(
    `已删除：1。已变化并跳过：0。未完成：0。已释放聊天存储空间：${formatKb(19648, "zh-CN")}。`,
    "success", undefined, undefined, { id: "storage-pending-toast" },
  ));
  expect(command).toHaveBeenCalledTimes(1);
  expect(command.mock.calls[0][0]).toMatchObject({ type: "conversation.delete", conversation_id: "chat-delete" });
  zhView.unmount();

  // 2. 英文 locale：19882 -> 234（19.2 kB）同时保留 1/0/0 与释放空间
  vi.clearAllMocks();
  const enView = render(<LanguageProvider locale="en-US"><StorageTab /></LanguageProvider>);
  const enViewBtn = screen.getByRole("button", { name: "View" });
  await waitFor(() => expect(enViewBtn).toHaveProperty("disabled", false));
  fireEvent.click(enViewBtn);
  dialog = await screen.findByRole("dialog", { name: "Review old chats" });
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Keep Me" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete selected" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "Delete selected chats?" })).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith(
    `Chats deleted: 1. Changed chats skipped: 0. Incomplete deletions: 0. Chat storage freed: ${formatKb(19648, "en-US")}.`,
    "success", undefined, undefined, { id: "storage-pending-toast" },
  ));
  enView.unmount();

  // 3. 部分跳过（选中 2 条：1 条删除 + 1 条跳过 -> 1/1/0，不把选择数 2 冒充删除数）与部分失败（1/0/1 -> error）
  vi.clearAllMocks();
  command
    .mockResolvedValueOnce({ type: "command.result", level: "success", data: { deleted: true } })
    .mockResolvedValueOnce({ type: "command.result", level: "warning", data: { deleted: false, reason: "storage_review_changed" } });
  const partialView = render(<StorageTab />);
  dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith(
    `已删除：1。已变化并跳过：1。未完成：0。已释放聊天存储空间：${formatKb(19648, "zh-CN")}。`,
    "success", undefined, undefined, { id: "storage-pending-toast" },
  ));

  vi.clearAllMocks();
  command
    .mockResolvedValueOnce({ type: "command.result", level: "success", data: { deleted: true } })
    .mockResolvedValueOnce({ type: "command.result", level: "error", message: "failed" });
  dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith(
    `已删除：1。已变化并跳过：0。未完成：1。已释放聊天存储空间：${formatKb(19648, "zh-CN")}。`,
    "error", undefined, undefined, { id: "storage-pending-toast" },
  ));

  // 4. 测量失败回退仅显示三项真实计数
  vi.clearAllMocks();
  afterMeasure = new Response("Measure unavailable", { status: 500 });
  command.mockResolvedValue({ type: "command.result", level: "success", data: { deleted: true } });
  dialog = await readyReview();
  fireEvent.click(within(dialog).getByRole("checkbox", { name: "Keep Me" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "删除所选" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "删除选中的聊天？" })).getByRole("button", { name: "删除" }));
  await waitFor(() => expect(toast.push).toHaveBeenCalledWith(
    "已删除：1。已变化并跳过：0。未完成：0。",
    "success", undefined, undefined, { id: "storage-pending-toast" },
  ));
  partialView.unmount();
});

it("W10CHK-03 / W10FW12B-01: loads remote host storage via settingsRequest, discards stale host reads, and gates window-local actions", async () => {
  const openConnection = vi.fn(async () => {});
  let resolveSlowLocal!: (val: unknown) => void;
  const slowLocalUsage = new Promise(resolve => { resolveSlowLocal = resolve; });
  const remoteUsage = {
    path: "/remote/minicode-data",
    root_bytes: 51_200,
    total_bytes: 51_200,
    categories: [
      { name: "chats", bytes: 30_000 },
      { name: "worktrees", bytes: 21_200 },
    ],
  };
  const proxyCalls: Array<[string, string]> = [];
  const settingsProxy = vi.fn(async (targetHost: string, action: string) => {
    proxyCalls.push([targetHost, action]);
    if (targetHost === "local") return slowLocalUsage;
    return remoteUsage;
  });

  const prevHosts = useSettingsHostStore.getState();
  const prevDesktop = (runtime as Record<string, unknown>).desktop;
  const localHost = { id: "local", displayName: "Local", kind: "local" as const };
  const remoteHost = { id: "ssh:storage-node", displayName: "Storage Node", kind: "ssh" as const };
  (runtime as Record<string, unknown>).desktop = {
    settings: { listHosts: async () => [localHost, remoteHost], request: settingsProxy },
    connections: { open: openConnection, onChanged: () => () => {} },
  };
  useSettingsHostStore.setState({ hosts: [localHost, remoteHost], selectedHostId: "local", error: "" });
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  try {
    render(<StorageTab />);
    await waitFor(() => expect(proxyCalls).toContainEqual(["local", "read-storage"]));

    // Switch to remote host -> fetches remote usage through settingsRequest and renders breakdown live
    act(() => useSettingsHostStore.getState().selectHost("ssh:storage-node"));
    expect(await screen.findByTestId("storage-remote-host-banner")).toBeTruthy();
    expect(await screen.findByText("/remote/minicode-data")).toBeTruthy();
    expect(proxyCalls).toContainEqual(["ssh:storage-node", "read-storage"]);

    // Late local response must NOT overwrite remote host usage
    await act(async () => { resolveSlowLocal({ ...usage, path: "C:/stale-local-data" }); });
    expect(screen.queryByText("C:/stale-local-data")).toBeNull();
    expect(screen.getByText("/remote/minicode-data")).toBeTruthy();

    // Window-local actions (Browse folder & Cleanup review) are disabled on mismatch; remote window button opens target host
    expect(screen.getByRole("button", { name: "浏览 /remote/minicode-data" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "查看" })).toHaveProperty("disabled", true);
    expect(fetchSpy).not.toHaveBeenCalled();

    const openButtons = screen.getAllByRole("button", { name: "打开 Storage Node 窗口" });
    fireEvent.click(openButtons[0]);
    await waitFor(() => expect(openConnection).toHaveBeenCalledExactlyOnceWith("ssh:storage-node"));
  } finally {
    useSettingsHostStore.setState(prevHosts);
    (runtime as Record<string, unknown>).desktop = prevDesktop;
  }
});

it("W11SET-11: renders Incomplete scan badge and remote cleanup version gate when cleanup is unsupported", async () => {
  const prevHosts = useSettingsHostStore.getState();
  const prevDesktop = (runtime as Record<string, unknown>).desktop;
  const localHost = { id: "local", displayName: "Local", kind: "local" as const };
  const remoteHost = { id: "ssh:old-node", displayName: "Old Node", kind: "ssh" as const };
  try {
    (runtime as Record<string, unknown>).desktop = {
      settings: {
        listHosts: async () => [localHost, remoteHost],
        request: async () => ({
          ...usage,
          incomplete: true,
          cleanup_supported: false,
          categories: usage.categories.map((cat, idx) => (idx === 0 ? { ...cat, incomplete: true } : cat)),
        }),
      },
      connections: {
        open: vi.fn(),
        onChanged: () => () => {},
      },
    };
    useSettingsHostStore.setState({
      hosts: [localHost, remoteHost],
      selectedHostId: "ssh:old-node",
      error: "",
    });
    render(<StorageTab active />);
    expect(await screen.findByTestId("storage-incomplete-badge")).toBeTruthy();
    expect(screen.getByTestId("storage-remote-cleanup-version-gate")).toBeTruthy();
  } finally {
    useSettingsHostStore.setState(prevHosts);
    (runtime as Record<string, unknown>).desktop = prevDesktop;
  }
});
