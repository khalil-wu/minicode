/* @vitest-environment jsdom */
import { beforeEach, expect, it, vi } from "vitest";

vi.mock("./open-preferred-target", () => ({ openPreferredWebLink: vi.fn(async () => true) }));
const runtime = vi.hoisted(() => ({
  isDesktop: vi.fn(() => true),
  openExternal: vi.fn(async () => undefined),
}));
vi.mock("../desktop/runtime", () => ({
  isDesktop: runtime.isDesktop,
  desktop: () => ({ preferences: {}, openExternal: runtime.openExternal }),
  runtime: () => null,
  openExternal: runtime.openExternal,
}));
const navigation = vi.hoisted(() => ({ openCodeReview: vi.fn() }));
vi.mock("./code-review-navigation", async (load) => ({
  ...await load<typeof import("./code-review-navigation")>(),
  openCodeReview: navigation.openCodeReview,
}));
const clipboard = vi.hoisted(() => ({ copyText: vi.fn(async () => true) }));
vi.mock("./clipboard", () => ({ copyText: clipboard.copyText }));

import { useAppStore } from "../stores";
import { defaultWorkbenchPreferences } from "./workbench-preferences";
import { openPreferredWebLink } from "./open-preferred-target";
import { codeReviewAppLink, copyCodeReviewLink, openCodeReviewLink } from "./code-review-links";

const prUrl = "https://github.com/openai/codex/pull/42";

beforeEach(() => {
  vi.clearAllMocks();
  runtime.isDesktop.mockReturnValue(true);
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences } });
});

it("follows browser settings by default for review links", async () => {
  await openCodeReviewLink(prUrl);
  expect(openPreferredWebLink).toHaveBeenCalledExactlyOnceWith(prUrl);
  expect(navigation.openCodeReview).not.toHaveBeenCalled();
  expect(runtime.openExternal).not.toHaveBeenCalled();
});

it("opens provider website externally when codeReviewOpenLinksIn is provider", async () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, codeReviewOpenLinksIn: "provider" } });
  await openCodeReviewLink(prUrl);
  expect(runtime.openExternal).toHaveBeenCalledExactlyOnceWith(prUrl);
  expect(openPreferredWebLink).not.toHaveBeenCalled();
});

it("opens pr links inside Code Review for the code-review preference and falls back for other urls", async () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, codeReviewOpenLinksIn: "code-review" } });
  await openCodeReviewLink(prUrl);
  expect(navigation.openCodeReview).toHaveBeenCalledExactlyOnceWith({
    prRef: { provider: "github", host: "github.com", owner: "openai", repo: "codex", number: 42, url: prUrl },
    initialNumber: 42,
  });
  expect(openPreferredWebLink).not.toHaveBeenCalled();

  navigation.openCodeReview.mockClear();
  await openCodeReviewLink("https://example.com/docs");
  expect(navigation.openCodeReview).not.toHaveBeenCalled();
  expect(openPreferredWebLink).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
});

it("copies provider links or the app deep link according to codeReviewCopyLinksAs", async () => {
  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, codeReviewCopyLinksAs: "provider" } });
  await copyCodeReviewLink(prUrl);
  expect(clipboard.copyText).toHaveBeenLastCalledWith(prUrl, "Pull Request URL", "已复制原始链接");

  useAppStore.setState({ workbenchPreferences: { ...defaultWorkbenchPreferences, codeReviewCopyLinksAs: "app" } });
  await copyCodeReviewLink(prUrl);
  expect(codeReviewAppLink(prUrl)).toBe(`minicode://review?pr=${encodeURIComponent(prUrl)}`);
  expect(clipboard.copyText).toHaveBeenLastCalledWith(`minicode://review?pr=${encodeURIComponent(prUrl)}`, "MiniCode review link", "已复制 MiniCode 链接");
});
