/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { PluginEditorPage } from "./PluginEditorPage";

vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", { configurable: true,
    value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
});
vi.mock("./ToastContainer", () => ({ pushToast: vi.fn() }));

const target = { pluginId: "demo", pluginPath: "/workspace/demo", mode: "edit" as const };
const initial = useAppStore.getState();
afterEach(() => {
  cleanup();
  useAppStore.setState(initial, true);
  vi.unstubAllGlobals();
});

async function edit() {
  const close = vi.fn();
  const manifest = JSON.stringify({ name: "demo", version: "1.0.0" });
  useAppStore.setState({ draft: "Existing prompt", workingDirectory: "/workspace", settingsOpen: false, skillsMarketplaceOpen: false });
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/plugins") return Response.json({ plugins: [] });
    if (url.pathname.endsWith("/tree")) return Response.json({
      editable: true, files: ["plugin.json", "notes.md"].map(path => ({ path, name: path, size_bytes: 40, is_dir: false })),
    });
    if (init?.method === "PUT") return Response.json({ etag: "saved" });
    if (url.searchParams.get("path") === ".minicode-plugin/plugin.json") return new Response(null, { status: 404 });
    return Response.json({ editable: true, content: url.searchParams.get("path") === "notes.md" ? "Notes" : manifest, etag: "start" });
  }));
  const view = render(<LanguageProvider locale="zh-CN"><PluginEditorPage target={target} onClose={close} /></LanguageProvider>);
  fireEvent.change(await screen.findByDisplayValue("1.0.0"), { target: { value: "2.0.0" } });
  expect(screen.getByText("1 处未保存")).toBeTruthy();
  return { close, view };
}

it.each(["返回", "关闭", "用智能体编辑"])("protects unsaved edits before %s and defers side effects until confirmation", async label => {
  const { close } = await edit();
  fireEvent.click(screen.getByText("notes.md"));
  await screen.findByDisplayValue("Notes");
  const trigger = screen.getByRole("button", { name: label });
  fireEvent.click(trigger);
  expect(close).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Existing prompt");
  const modal = await screen.findByRole("dialog", { name: "放弃更改？" });
  fireEvent.keyDown(modal, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.getByText("1 处未保存")).toBeTruthy();
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  const confirm = await screen.findByRole("dialog");
  fireEvent.click(within(confirm).getByRole("button", { name: "放弃更改" }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  const draft = useAppStore.getState().draft;
  expect(draft.startsWith("Existing prompt")).toBe(true);
  expect(draft.includes("notes.md")).toBe(label === "用智能体编辑");
});

it("closes cleanly after saving", async () => {
  const { close } = await edit();
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(screen.queryByText("1 处未保存")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "返回" }));
  expect(close).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("withdraws a pending handoff when the editor unmounts", async () => {
  const { close, view } = await edit();
  fireEvent.click(screen.getByRole("button", { name: "用智能体编辑" }));
  await screen.findByRole("dialog");
  view.unmount();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(close).not.toHaveBeenCalled();
  expect(useAppStore.getState().draft).toBe("Existing prompt");
});

it("shows binaryFile and fileTooLarge safe guards using plugins.editor.* messages", async () => {
  const fetchMock = vi.fn(async (input: URL | string) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/plugins") return Response.json({ plugins: [] });
    if (url.pathname.endsWith("/tree")) return Response.json({
      editable: true,
      files: [
        { path: "plugin.json", name: "plugin.json", size_bytes: 40, is_dir: false },
        { path: "icon.png", name: "icon.png", size_bytes: 120, is_dir: false },
        { path: "huge.txt", name: "huge.txt", size_bytes: 2 * 1024 * 1024, is_dir: false },
      ],
    });
    if (url.searchParams.get("path") === "icon.png") {
      return Response.json({ detail: "Binary file" }, { status: 415 });
    }
    if (url.searchParams.get("path") === "plugin.json") {
      return Response.json({ editable: true, content: JSON.stringify({ name: "demo", version: "1.0.0" }), etag: "v1" });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  render(<LanguageProvider locale="zh-CN"><PluginEditorPage target={target} onClose={vi.fn()} /></LanguageProvider>);
  await screen.findByDisplayValue("1.0.0");
  fireEvent.click(screen.getByText("icon.png"));
  const binaryGuard = await screen.findByTestId("plugin-binary-file-state");
  expect(within(binaryGuard).getByText("此文件无法预览")).toBeTruthy();
  expect(screen.queryByTestId("plugin-download-file-btn")).toBeNull();
  const callsBeforeHuge = fetchMock.mock.calls.length;
  fireEvent.click(screen.getByText("huge.txt"));
  const sizeGuard = await screen.findByTestId("plugin-file-too-large-state");
  expect(within(sizeGuard).getByText("请选择不超过 1.00 MiB 的文件。")).toBeTruthy();
  expect(fetchMock.mock.calls.length).toBe(callsBeforeHuge);
});

it("supports createFolder via /mkdir and single-file Blob downloadFile", async () => {
  const mkdirPayloads: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/plugins") return Response.json({ plugins: [] });
    if (url.pathname.endsWith("/tree")) return Response.json({
      editable: true, files: [{ path: "notes.md", name: "notes.md", size_bytes: 12, is_dir: false }],
    });
    if (url.pathname.endsWith("/mkdir")) {
      mkdirPayloads.push(JSON.parse(String(init?.body)));
      return Response.json({ created: true });
    }
    if (url.searchParams.get("path") === "notes.md") {
      return Response.json({ editable: true, content: "# Hello", etag: "e1" });
    }
    return new Response(null, { status: 404 });
  }));
  const createObjectURL = vi.fn(() => "blob:plugin-file");
  const revokeObjectURL = vi.fn();
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
  const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    render(<LanguageProvider locale="en-US"><PluginEditorPage target={target} onClose={vi.fn()} /></LanguageProvider>);
    await screen.findByDisplayValue("# Hello");
    fireEvent.click(screen.getByRole("button", { name: "New folder" }));
    fireEvent.change(screen.getByLabelText("Folder path"), { target: { value: "scripts" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(mkdirPayloads).toEqual([{ path: "scripts" }]));
    fireEvent.click(screen.getByTestId("plugin-download-file-btn"));
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(clickSpy).toHaveBeenCalledOnce();
  } finally {
    clickSpy.mockRestore();
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});
