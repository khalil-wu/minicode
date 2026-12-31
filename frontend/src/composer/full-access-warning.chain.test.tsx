/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { ComposerStatusBanners } from "./ComposerExtendedModals";
import {
  FULL_ACCESS_WARNING_DISMISSED_AT_KEY,
  FULL_ACCESS_WARNING_SESSION_KEY,
  dismissFullAccessWarningForSession,
  dismissFullAccessWarningForThirtyDays,
  isFullAccessWarningSuppressed,
} from "./full-access-warning";

const openExternal = vi.hoisted(() => vi.fn());
vi.mock("../desktop/runtime", async load => ({
  ...await load<typeof import("../desktop/runtime")>(),
  isDesktop: () => true,
  openExternal,
}));

const bannerProps = {
  conversationId: null,
  workingDirectory: "",
  subagents: [],
  subagentsExpanded: false,
  onToggleSubagentsExpanded: vi.fn(),
  showWorktreeSuggestion: false,
  onOpenWorktreeGuide: vi.fn(),
  onDismissWorktreeSuggestion: vi.fn(),
  remoteReconnectNotice: null,
  remoteCountdown: 0,
  onOpenRemoteErrorModal: vi.fn(),
  onReconnectRemote: vi.fn(),
  windowsSandboxNotice: null,
  onRetryWindowsSandbox: vi.fn(),
  onDismissWindowsSandbox: vi.fn(),
  showLegacyWslBanner: false,
  onDismissWslBanner: vi.fn(),
  browserAccessPrompt: null,
  onResolveBrowserAccess: vi.fn(),
  toolSuggestion: null,
  toolSuggestionReady: false,
  onDismissToolSuggestion: vi.fn(),
  audioRecordingState: { active: false, elapsedSec: 0 },
  onStopAudioRecording: vi.fn(),
  slowStartNotice: false,
};

describe("full access warning", () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    openExternal.mockClear();
  });
  afterEach(cleanup);

  it("persists session and thirty-day dismissals like Codex smyq", () => {
    const now = 10_000_000_000;
    expect(isFullAccessWarningSuppressed(now)).toBe(false);
    dismissFullAccessWarningForSession();
    expect(sessionStorage.getItem(FULL_ACCESS_WARNING_SESSION_KEY)).toBe("1");
    expect(isFullAccessWarningSuppressed(now)).toBe(true);

    sessionStorage.clear();
    dismissFullAccessWarningForThirtyDays(now);
    expect(localStorage.getItem(FULL_ACCESS_WARNING_DISMISSED_AT_KEY)).toBe(String(now));
    expect(isFullAccessWarningSuppressed(now + 2_592_000_000)).toBe(true);
    expect(isFullAccessWarningSuppressed(now + 2_592_000_001)).toBe(false);
  });

  it("renders the Codex beacon with title, risks, rich learn-more link, and dismiss actions", () => {
    const onDismissForSession = vi.fn();
    const onDismissForThirtyDays = vi.fn();
    render(<ComposerStatusBanners {...bannerProps} wideMode={false} fullAccessWarning
      onDismissFullAccessForSession={onDismissForSession} onDismissFullAccessForThirtyDays={onDismissForThirtyDays} />);

    const banner = screen.getByTestId("full-access-warning-banner");
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.textContent).toContain("完整访问权限已开启");
    expect(banner.textContent).toContain("ChatGPT 无需你的批准即可编辑任何文件并联网运行命令。这会增加数据丢失、信息泄露和意外更改的风险。");
    fireEvent.click(screen.getByRole("button", { name: "了解更多" }));
    expect(openExternal).toHaveBeenCalledWith("https://learn.chatgpt.com/docs/sandboxing?surface=app");
    fireEvent.click(screen.getByRole("button", { name: "不再显示" }));
    expect(onDismissForThirtyDays).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "在此会话中关闭完整访问权限警告" }));
    expect(onDismissForSession).toHaveBeenCalledTimes(1);
  });

  it("localizes the beacon copy in English", () => {
    render(<LanguageProvider locale="en-US"><ComposerStatusBanners {...bannerProps} wideMode fullAccessWarning
      onDismissFullAccessForSession={vi.fn()} onDismissFullAccessForThirtyDays={vi.fn()} /></LanguageProvider>);
    const banner = screen.getByTestId("full-access-warning-banner");
    expect(banner.textContent).toContain("Full access is on");
    expect(banner.textContent).toContain("ChatGPT can edit any file and run commands with internet access without your approval.");
    expect(screen.getByRole("button", { name: "Learn more" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Don’t show again" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss Full access warning for this session" })).toBeTruthy();
  });

  it("omits the beacon when fullAccessWarning is false", () => {
    render(<ComposerStatusBanners {...bannerProps} wideMode={false} fullAccessWarning={false}
      onDismissFullAccessForSession={vi.fn()} onDismissFullAccessForThirtyDays={vi.fn()} />);
    expect(screen.queryByTestId("full-access-warning-banner")).toBeNull();
  });
});
