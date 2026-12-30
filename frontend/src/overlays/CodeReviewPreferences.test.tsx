/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodeReviewPreferences } from "./CodeReviewPreferences";
import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "../lib/workbench-preferences";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("renders the Codex app preferences and persists provider, instance, link and instruction choices", () => {
  render(<CodeReviewPreferences />);
  expect(screen.getByRole("heading", { name: "应用偏好设置" })).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /代码审查服务提供商，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "GitLab" }));
  expect(useAppStore.getState().workbenchPreferences.codeReviewProvider).toBe("gitlab");

  const instance = screen.getByRole("textbox", { name: "GitLab 实例" });
  fireEvent.change(instance, { target: { value: "git.example.com" } });
  expect(useAppStore.getState().workbenchPreferences.codeReviewInstance).toBe("git.example.com");
  expect(screen.getByText("选择 gitlab.com 或已连接的实例")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /审查链接的打开位置，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "服务提供商网站" }));
  expect(useAppStore.getState().workbenchPreferences.codeReviewOpenLinksIn).toBe("provider");

  fireEvent.click(screen.getByRole("button", { name: /将代码审查中的链接复制为，当前/ }));
  fireEvent.click(screen.getByRole("option", { name: "托管平台链接" }));
  expect(useAppStore.getState().workbenchPreferences.codeReviewCopyLinksAs).toBe("provider");

  const instructions = screen.getByRole("textbox", { name: "审查说明" });
  fireEvent.change(instructions, { target: { value: "Focus on the data model." } });
  expect(useAppStore.getState().workbenchPreferences.codeReviewLocalInstructions).toBe("Focus on the data model.");
});
