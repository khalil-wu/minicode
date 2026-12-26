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
