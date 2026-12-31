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
  expect(dialog.textContent).toContain("MiniCode 可以读取、编辑和运行此处的文件。即使模型未发出请求，文件夹设置也可能触发代码自动运行。请仅在你信任这些文件时继续。");
  expect(screen.getByTestId("folder-consent-list").textContent).toContain("/work/repo");
  fireEvent.click(screen.getByTestId("folder-consent-confirm"));
  expect(onDecision).toHaveBeenCalledWith("trust");
  fireEvent.click(screen.getByTestId("folder-consent-cancel"));
  expect(onDecision).toHaveBeenLastCalledWith("cancel");
});

it("uses plural copy and the config.toml untrusted variant with Open restricted", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ trustLevel: "untrusted", trusted: false })));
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
    ? pending : Response.json({ trustLevel: "trusted" })));
  const onDecision = vi.fn();
  render(<LanguageProvider locale="zh-CN"><FolderTrustDialog folders={["/work/a", "/work/untrusted"]} onDecision={onDecision} /></LanguageProvider>);
  expect(screen.getByTestId("folder-consent-confirm")).toHaveProperty("disabled", true);
  fireEvent.submit(screen.getByRole("dialog"));
  expect(onDecision).not.toHaveBeenCalled();
  await act(async () => { resolve(Response.json({ trustLevel: "untrusted" })); });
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
