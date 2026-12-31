/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodeReviewPreferences } from "./CodeReviewPreferences";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";

const instanceResponse = (instances: { hostname: string; name: string }[]) => ({
  ok: true,
  status: 200,
  statusText: "OK",
  json: async () => ({ instances }),
  text: async () => JSON.stringify({ instances }),
});

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("provider=gitlab")) {
      return instanceResponse([{ hostname: "git.example.com", name: "git-work" }]);
    }
    return instanceResponse([{ hostname: "ghe.example.com", name: "ghe-user" }]);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("lists connected instances from the backend and persists provider, instance, link and instruction choices", async () => {
  render(<CodeReviewPreferences />);
  expect(screen.getByRole("heading", { name: "应用偏好设置" })).toBeTruthy();
  await waitFor(() => expect((screen.getByRole("button", { name: "GitHub 实例，当前：github.com" }) as HTMLButtonElement).disabled).toBe(false));
  expect(String(fetchMock.mock.calls[0][0])).toContain("/api/code-review/instances?provider=github");

  fireEvent.click(screen.getByRole("button", { name: /代码审查服务提供商，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "GitLab" }));
  expect(useAppStore.getState().workbenchPreferences.codeReviewProvider).toBe("gitlab");
  expect(useAppStore.getState().workbenchPreferences.codeReviewInstance).toBe("gitlab.com");

  await waitFor(() => expect((screen.getByRole("button", { name: "GitLab 实例，当前：gitlab.com" }) as HTMLButtonElement).disabled).toBe(false));
  expect(screen.getByText("选择 gitlab.com 或已连接的实例")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "GitLab 实例，当前：gitlab.com" }));
  fireEvent.click(screen.getByRole("option", { name: "git.example.com — git-work" }));
  expect(useAppStore.getState().workbenchPreferences.codeReviewInstance).toBe("git.example.com");

  fireEvent.click(screen.getByRole("button", { name: /审查链接的打开位置，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "服务提供商网站" }));
  expect(useAppStore.getState().workbenchPreferences.codeReviewOpenLinksIn).toBe("provider");

  fireEvent.click(screen.getByRole("button", { name: /将代码审查中的链接复制为，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "托管平台链接" }));
  expect(useAppStore.getState().workbenchPreferences.codeReviewCopyLinksAs).toBe("provider");

  const instructions = screen.getByRole("textbox", { name: "审查说明" });
  fireEvent.change(instructions, { target: { value: "Focus on the data model." } });
  expect(useAppStore.getState().workbenchPreferences.codeReviewLocalInstructions).toBe("Focus on the data model.");

  const collapseTestFiles = screen.getByRole("switch", { name: "默认折叠测试文件" });
  expect(collapseTestFiles.getAttribute("aria-checked")).toBe("true");
  expect(collapseTestFiles.closest("#code-review-collapse-test-files")?.getAttribute("data-settings-search-entry")).toBe("code-review-collapse-test-files");
  fireEvent.click(collapseTestFiles);
  expect(useAppStore.getState().workbenchPreferences.codeReviewCollapseTestFiles).toBe(false);
  expect(screen.getByRole("switch", { name: "默认折叠测试文件" }).getAttribute("aria-checked")).toBe("false");
});

it("shows the load error with retry and marks a disconnected selection as unavailable", async () => {
  useAppStore.setState({
    workbenchPreferences: { ...defaultWorkbenchPreferences, codeReviewInstance: "stale.example.com" },
  });
  fetchMock.mockRejectedValueOnce(new Error("network down"));
  render(<CodeReviewPreferences />);

  await waitFor(() => expect(screen.getByTestId("cr-instance-description").textContent).toBe("无法加载已连接的 GitHub 实例"));
  expect(screen.getByRole("button", { name: "GitHub 实例，当前：所选连接不可用" })).toBeTruthy();
  const retry = screen.getByTestId("cr-instance-retry");
  expect(retry.textContent).toBe("重试");

  fireEvent.click(retry);
  await waitFor(() => expect(screen.getByTestId("cr-instance-description").textContent).toBe("选择 github.com 或已连接的实例"));
  expect(screen.getByRole("button", { name: "GitHub 实例，当前：所选连接不可用" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "GitHub 实例，当前：所选连接不可用" }));
  expect(screen.getByRole("option", { name: "ghe.example.com — ghe-user" })).toBeTruthy();
  fireEvent.click(screen.getByRole("option", { name: "ghe.example.com — ghe-user" }));
  expect(useAppStore.getState().workbenchPreferences.codeReviewInstance).toBe("ghe.example.com");
  expect(screen.getByRole("button", { name: "GitHub 实例，当前：ghe.example.com — ghe-user" })).toBeTruthy();
});
