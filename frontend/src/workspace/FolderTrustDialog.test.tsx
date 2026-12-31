/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { FolderTrustDialog } from "./FolderTrustDialog";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("renders the Codex ProjectFolderConsentDialog warning and confirms trust", () => {
  const onDecision = vi.fn();
  render(<LanguageProvider locale="zh-CN"><FolderTrustDialog folderPath="/work/repo" explicitlyUntrusted={false} onDecision={onDecision} /></LanguageProvider>);
  const dialog = screen.getByRole("dialog", { name: "信任此文件夹吗？" });
  expect(dialog.textContent).toContain("ChatGPT 可以读取、编辑和运行这些文件夹中的文件。即使模型未发出请求，文件夹设置也可能触发代码自动运行。请仅在你信任列出的每个文件夹时继续。");
  expect(screen.getByTestId("folder-consent-list").textContent).toContain("/work/repo");
  fireEvent.click(screen.getByTestId("folder-consent-confirm"));
  expect(onDecision).toHaveBeenCalledWith("trust");
  fireEvent.click(screen.getByTestId("folder-consent-cancel"));
  expect(onDecision).toHaveBeenLastCalledWith("cancel");
});

it("uses plural copy and the config.toml untrusted variant with Open restricted", async () => {
  vi.stubGlobal("fetch", vi.fn(async input => Response.json({ path: new URL(input).searchParams.get("path"), trustLevel: "untrusted", trusted: false })));
  const onDecision = vi.fn();
  render(<LanguageProvider locale="zh-CN"><FolderTrustDialog folders={["/work/a", "/work/b"]} onDecision={onDecision} /></LanguageProvider>);
  expect(screen.getByRole("dialog", { name: "信任这些文件夹吗？" })).toBeTruthy();
  expect(await screen.findByRole("dialog", { name: "以下文件夹已标记为不受信任" })).toBeTruthy();
  expect(screen.getByText(/config.toml 中被标记为不受信任/)).toBeTruthy();
  const confirm = screen.getByTestId("folder-consent-confirm");
  expect(confirm.textContent).toContain("以受限模式打开");
  fireEvent.click(confirm);
  expect(onDecision).toHaveBeenCalledWith("restricted");
});

it("waits for every folder to resolve and blocks submission while any check is pending", async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>(done => { resolve = done; });
  vi.stubGlobal("fetch", vi.fn(async input => String(input).includes("untrusted")
    ? pending : Response.json({ path: "/work/a", trustLevel: "trusted", trusted: true })));
  const onDecision = vi.fn();
  render(<LanguageProvider locale="zh-CN"><FolderTrustDialog folders={["/work/a", "/work/untrusted"]} onDecision={onDecision} /></LanguageProvider>);
  expect(screen.getByTestId("folder-consent-confirm")).toHaveProperty("disabled", true);
  fireEvent.submit(screen.getByRole("dialog"));
  expect(onDecision).not.toHaveBeenCalled();
  await act(async () => { resolve(Response.json({ path: "/work/untrusted", trustLevel: "untrusted", trusted: false })); });
  await waitFor(() => expect(screen.getByTestId("folder-consent-confirm").textContent).toContain("以受限模式打开"));
  fireEvent.click(screen.getByTestId("folder-consent-confirm"));
  expect(onDecision).toHaveBeenCalledExactlyOnceWith("restricted");
});

it("places the folder list after the host name and keeps explicitlyUntrusted from fetching", () => {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  render(<LanguageProvider locale="en-US"><FolderTrustDialog
    folders={["/work/a"]} hostName="Build host" explicitlyUntrusted onDecision={vi.fn()} /></LanguageProvider>);
  expect(screen.getByRole("dialog", { name: "This folder is marked untrusted" })).toBeTruthy();
  expect(screen.getByText("Build host")).toBeTruthy();
  expect(screen.getByText(/marked untrusted in config.toml/)).toBeTruthy();
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
  ["server error", () => new Response(null, { status: 503 })],
  ["missing declaration", () => Response.json({ path: "/work/b", trusted: false })],
  ["malformed declaration", () => Response.json({ path: "/work/b", trusted: false, trustLevel: "other" })],
  ["connection error", () => { throw new Error("offline"); }],
] as const)("never grants access after a %s and allows cancelling and reopening", async (_label, fail) => {
  let retry = false;
  vi.stubGlobal("fetch", vi.fn(async input => {
    const path = new URL(input).searchParams.get("path");
    return path === "/work/b" && !retry ? fail() : Response.json({ path, trusted: false, trustLevel: null });
  }));
  const onDecision = vi.fn();
  const form = <LanguageProvider locale="zh-CN"><FolderTrustDialog folders={["/work/a", "/work/b"]} onDecision={onDecision} /></LanguageProvider>;
  const view = render(form);
  expect((await screen.findByRole("alert")).textContent).toContain("无法添加所选文件夹");
  const confirm = screen.getByTestId("folder-consent-confirm");
  expect(confirm).toHaveProperty("disabled", true);
  fireEvent.click(confirm);
  fireEvent.submit(screen.getByRole("dialog"));
  expect(onDecision).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByTestId("folder-consent-cancel"), { key: "Escape" });
  expect(onDecision).toHaveBeenCalledExactlyOnceWith("cancel");
  view.unmount();
  retry = true;
  render(form);
  await waitFor(() => expect(screen.getByTestId("folder-consent-confirm")).toHaveProperty("disabled", false));
  fireEvent.click(screen.getByTestId("folder-consent-confirm"));
  expect(onDecision).toHaveBeenLastCalledWith("trust");
});

it("uses the 49173 locale plural categories even when the Chinese title has an exact =1 branch", () => {
  const view = render(<LanguageProvider locale="zh-CN"><FolderTrustDialog
    folderPath="/work/a" explicitlyUntrusted onDecision={vi.fn()} /></LanguageProvider>);
  expect(screen.getByText("文件夹已在 config.toml 中被标记为不受信任。ChatGPT 会继续对其施加限制，不会自动运行项目代码。")).toBeTruthy();
  expect(screen.queryByTestId("folder-consent-list")).toBeNull();
  view.rerender(<LanguageProvider locale="en-US"><FolderTrustDialog
    folderPath="/work/a" explicitlyUntrusted={false} onDecision={vi.fn()} /></LanguageProvider>);
  expect(screen.getByRole("dialog", { name: "Trust this folder?" })).toBeTruthy();
  expect(screen.getByText(/ChatGPT can read, edit, and execute files here/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Trust folder" })).toBeTruthy();
});
