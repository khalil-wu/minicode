/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssistantMarkdownCell } from "./AssistantMarkdownCell";
import type { AssistantMarkdownCellState } from "./cell-types";
import { useAppStore, waitComposerDraftRecovery } from "../../stores";

const { sendMock, openPathMock, revealPathMock, openArtifactPreviewMock, openWorkspaceFilePreviewMock, transport } = vi.hoisted(() => {
  Object.defineProperty(globalThis, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  return {
    sendMock: vi.fn(),
    openPathMock: vi.fn(),
    revealPathMock: vi.fn(),
    openArtifactPreviewMock: vi.fn(() => true),
    openWorkspaceFilePreviewMock: vi.fn(() => true),
    transport: { sessionId: "session-image-test", nextAwaitData: null as Record<string, unknown> | null },
  };
});

vi.mock("../../hooks/useWebSocket", () => ({
  getWebSocket: () => ({ send: sendMock, sessionId: transport.sessionId }),
}));

vi.mock("../../protocol/ws-outbox", async original => ({
  ...await original<typeof import("../../protocol/ws-outbox")>(),
  sendClientCommand: sendMock,
  sendClientCommandAwaitResult: async (command: { type: string }) => {
    sendMock(command);
    const data = transport.nextAwaitData ?? {};
    transport.nextAwaitData = null;
    return { type: "command.result", command: command.type, level: "success", message: "", data };
  },
  commandResultSucceeded: (result: { level: string }) => result.level === "success",
}));

vi.mock("../../desktop/runtime", () => ({
  openPath: openPathMock,
  revealPath: revealPathMock,
  isDesktop: () => false,
  desktop: () => undefined,
  runtime: () => undefined,
}));

vi.mock("../open-attachment-preview", () => ({
  openArtifactPreview: openArtifactPreviewMock,
  openWorkspaceFilePreview: openWorkspaceFilePreviewMock,
}));

vi.mock("../../overlays/DialogService", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../overlays/DialogService")>(),
  showConfirm: vi.fn(async () => true),
}));

const originalOpenEditorFile = useAppStore.getState().openEditorFile;
const originalSetRightStackTab = useAppStore.getState().setRightStackTab;
beforeEach(async () => {
  await waitComposerDraftRecovery();
  transport.sessionId = "session-image-test";
  useAppStore.setState({ appMode: "chat" });
});

afterEach(() => {
  cleanup();
  sendMock.mockClear();
  openPathMock.mockClear();
  revealPathMock.mockClear();
  openArtifactPreviewMock.mockClear();
  openWorkspaceFilePreviewMock.mockClear();
  useAppStore.setState({
    openEditorFile: originalOpenEditorFile,
    setRightStackTab: originalSetRightStackTab,
    conversationId: null,
    messages: [],
    conversationMessages: {},
    conversationStreaming: {},
    isStreaming: false,
    isConnected: false,
    draft: "",
    quotedMessage: null,
  });
});

const cell = (patch: Partial<AssistantMarkdownCellState>): AssistantMarkdownCellState => ({
  kind: "assistant_markdown",
  id: "assistant-final",
  markdownSource: "",
  phase: "final",
  copyable: false,
  createdAt: 1,
  ...patch,
});

const replyAction = (name: string) => {
  fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
  return screen.getByRole("menuitem", { name });
};

describe("AssistantMarkdownCell sources", () => {
  it("renders streaming markdown immediately from the latest received content", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "北京今天多云。",
          isStreaming: true,
        })}
      />,
    );

    expect(screen.getByText("北京今天多云。")).toBeTruthy();
  });

  it.each([
    { theme: "light" as const, reducedMotion: false },
    { theme: "light" as const, reducedMotion: true },
    { theme: "dark" as const, reducedMotion: false },
    { theme: "dark" as const, reducedMotion: true },
  ])("keeps final text and its after slot free of extra drawing across stream stages, $theme motion=$reducedMotion", async ({ theme, reducedMotion }) => {
    const previous = useAppStore.getState();
    useAppStore.setState({ resolvedTheme: theme, reducedMotion });
    const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      clearRect() {}, beginPath() {}, arc() {}, fill() {}, setTransform() {},
      createLinearGradient: () => ({ addColorStop() {} }),
    } as unknown as CanvasRenderingContext2D);
    const animation = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const after = <span className="sr-only" role="status" aria-live="polite" data-testid="reply-after">Response status</span>;
    const initial = cell({ markdownSource: "First final text", isStreaming: true });
    const { container, rerender } = render(<AssistantMarkdownCell cell={initial} conversationId="owner-a" afterContent={after} />);
    try {
      for (const stage of [
        initial,
        cell({ markdownSource: "More final text", isStreaming: true }),
        cell({ markdownSource: "Finished item text", isStreaming: false }),
        cell({ markdownSource: "Finished turn text", isStreaming: false, terminalStatus: "completed" }),
      ]) {
        rerender(<AssistantMarkdownCell cell={stage} conversationId="owner-a" afterContent={after} />);
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(screen.getByText(stage.markdownSource)).toBeTruthy();
        expect(container.querySelector(".assistant-cell-wrap")?.getAttribute("data-streaming")).toBe(String(Boolean(stage.isStreaming)));
        expect(container.querySelector(".assistant-cell-content")?.nextElementSibling).toBe(screen.getByTestId("reply-after"));
        expect(screen.getByRole("status").getAttribute("aria-live")).toBe("polite");
        expect(container.querySelector("canvas")).toBeNull();
      }
      rerender(<AssistantMarkdownCell cell={cell({ id: "owner-b-final", markdownSource: "Other owner final text", isStreaming: true })}
        conversationId="owner-b" afterContent={after} />);
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(screen.getByText("Other owner final text")).toBeTruthy();
      expect(screen.queryByText("Finished turn text")).toBeNull();
      expect(container.querySelector(".assistant-cell-wrap")?.getAttribute("data-message-id")).toBe("owner-b-final");
      expect(container.querySelector("canvas")).toBeNull();
      expect(context).not.toHaveBeenCalled();
      expect(animation).not.toHaveBeenCalled();
    } finally {
      context.mockRestore();
      animation.mockRestore();
      useAppStore.setState({ resolvedTheme: previous.resolvedTheme, reducedMotion: previous.reducedMotion });
    }
  });

  it("preserves model-authored bare-domain source text without inventing source chips", () => {
    const { container } = render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "北京今天阴。\n\n数据来源：中央气象台 nmc.cn",
          citations: [{
            source: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
            url: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
            label: "中央气象台",
            range: [0, 0],
          }],
        })}
      />,
    );

    expect(screen.getByText("北京今天阴。")).toBeTruthy();
    expect(document.body.textContent).toContain("数据来源：中央气象台 nmc.cn");
    expect(container.querySelector(".assistant-cell-source-chip")).toBeNull();
  });

  it("renders citation sources in the footer strip", () => {
    const { container } = render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "北京天气参考中央气象台 [1]。",
          citations: [{
            source: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
            url: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
            label: "中央气象台",
            range: [0, 0],
          }],
        })}
      />,
    );

    const link = screen.getByRole("link", { name: "中央气象台" });
    expect(link.getAttribute("href")).toBe("https://www.nmc.cn/publish/forecast/ABJ/beijing.html");
    expect(document.body.textContent).not.toContain("[1]");
    expect(document.querySelector(".assistant-inline-source-chip")).toBeNull();
    expect(document.querySelector(".assistant-cell-source-chip")).toBeTruthy();
    expect(container.querySelector('.brand-icon-remote')?.getAttribute('src'))
      .toBe('https://www.google.com/s2/favicons?domain=www.nmc.cn&sz=32');
    expect(container.querySelector('.assistant-cell-source-favicon svg')).toBeTruthy();
  });

  it("renders provider-native sources even when the answer has no numeric markers", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "MiniCode returned a provider-cited answer.",
          citations: [{
            source: "https://provider.example/source",
            url: "https://provider.example/source",
            label: "Provider source",
            range: [0, 0],
            providerNative: true,
          }],
        })}
      />,
    );

    expect(screen.getByRole("link", { name: "Provider source" })).toBeTruthy();
    expect(document.querySelector(".assistant-cell-source-chip")).toBeTruthy();
  });

  it("renders provider-native document locations as informative non-link chips", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "MiniCode returned a document-cited answer.",
          citations: [{
            source: "anthropic:document:abc123",
            title: "Architecture notes",
            label: "Pages 2–3",
            locationType: "page_location",
            range: [2, 3],
            providerNative: true,
          }],
        })}
      />,
    );

    expect(screen.getByRole("note")).toBeTruthy();
    expect(screen.getByText("Pages 2–3")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
    expect(document.body.textContent).not.toContain("anthropic:document:abc123");
  });

  it("keeps a local document icon when a citation title mentions a model publisher", () => {
    const { container } = render(<AssistantMarkdownCell cell={cell({ markdownSource: "Document source.", citations: [{
      source: "anthropic:document:example", title: "OpenAI report.pdf", label: "Pages 2–3", providerNative: true, range: [2, 3],
    }] })} />);
    expect(container.querySelector('.assistant-cell-source-file-icon[data-file-kind="pdf"]')).toBeTruthy();
    expect(container.querySelector('.brand-icon')).toBeNull();
  });

  it("normalizes split host labels in citation source chips", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "北京天气参考中国天气网 [1]。",
          citations: [{
            source: "https://www.weather.com.cn/weather/101010100.shtml",
            url: "https://www.weather.com.cn/weather/101010100.shtml",
            label: "weather.com.c n",
            range: [0, 0],
          }],
        })}
      />,
    );

    expect(screen.getByRole("link", { name: "weather.com.cn" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("weather.com.c n");
  });

  it("opens source chips inside the Browser panel", () => {
    useAppStore.setState({ conversationId: "conv-source-link" });
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "北京天气参考中央气象台 [1]。",
          citations: [{
            source: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
            url: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
            label: "中央气象台",
            range: [0, 0],
          }],
        })}
      />,
    );

    const link = screen.getByRole("link", { name: "中央气象台" });
    expect(link.getAttribute("target")).toBeNull();
    fireEvent.click(link);

    expect(useAppStore.getState().livePreviewUrl).toBeNull();
    expect(useAppStore.getState().rightStackTab).toBe("browser");
    expect(sendMock).not.toHaveBeenCalledWith({
      type: "preview.navigate",
      url: "https://www.nmc.cn/publish/forecast/ABJ/beijing.html",
    });
  });

  it("renders multiple citation sources in the footer strip", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "参考 [1] [2] [3] [4] [5]。",
          citations: [
            { source: "https://a.example/source", url: "https://a.example/source", label: "A", range: [0, 0] },
            { source: "https://b.example/source", url: "https://b.example/source", label: "B", range: [0, 0] },
            { source: "https://c.example/source", url: "https://c.example/source", label: "C", range: [0, 0] },
            { source: "https://d.example/source", url: "https://d.example/source", label: "D", range: [0, 0] },
            { source: "https://e.example/source", url: "https://e.example/source", label: "E", range: [0, 0] },
          ],
        })}
      />,
    );

    expect(screen.getByRole("link", { name: /A/ })).toBeTruthy();
    expect(document.body.textContent).not.toContain("[4]");
    expect(document.querySelector(".assistant-inline-source-chip")).toBeNull();
    expect(document.querySelectorAll(".assistant-cell-source-chip")).toHaveLength(3);
    expect(screen.getByRole("button", { name: "再显示 2 个来源" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "再显示 2 个来源" }));

    expect(screen.getByRole("link", { name: /D/ })).toBeTruthy();
    expect(document.querySelectorAll(".assistant-cell-source-chip")).toHaveLength(5);
  });
});

describe("AssistantMarkdownCell image generation", () => {
  const imageProgress = {
    type: "progress" as const,
    id: "provider:image-generation-1",
    stage: "image_generation" as const,
    phase: "image_generation" as const,
    status: "running" as const,
    message: "正在生成图像",
    detail: "Images API 请求已提交",
    timestamp: 1,
  };

  it("renders a full image mask without a rotating spinner while generation is running", () => {
    const { container } = render(
      <AssistantMarkdownCell
        cell={cell({ imageProgress: [imageProgress] })}
      />,
    );

    const mask = screen.getByRole("status");
    expect(mask.getAttribute("data-running")).toBe("true");
    expect(screen.getByText("正在生成图像")).toBeTruthy();
    expect(container.querySelector(".assistant-cell-image-spinner")).toBeNull();
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
    expect(screen.queryByRole("button", { name: "引用回复" })).toBeNull();
    expect(screen.queryByRole("button", { name: "重新生成" })).toBeNull();
    expect(screen.queryByRole("button", { name: "在新聊天中创建分支" })).toBeNull();
  });

  it("keeps the mask active after provider completion until the image artifact arrives", () => {
    const { container } = render(
      <AssistantMarkdownCell
        cell={cell({
          imageProgress: [{
            ...imageProgress,
            status: "completed",
            message: "图像生成完成",
          }],
        })}
      />,
    );

    expect(screen.getByRole("status").getAttribute("data-running")).toBe("true");
    expect(screen.getByText("正在载入生成结果")).toBeTruthy();
    expect(container.querySelector(".assistant-cell-image-spinner")).toBeNull();
  });

  it("reports a nonrecoverable image API error without requiring provider settings", () => {
    render(<AssistantMarkdownCell cell={cell({ imageProgress: [{ ...imageProgress,
      status: "failed", detail: "The supplied API returned unsupported_model" }], failureRecoverable: false })} />);
    expect(screen.getByRole("alert").textContent).toContain("The supplied API returned unsupported_model");
    expect(document.body.textContent).not.toContain("Provider 配置");
    expect(document.body.textContent).not.toContain("可以重试");
  });

  it("settles only the selected call while another image is running, including late and repeated updates", () => {
    const first = { ...imageProgress, id: "first", toolCallId: "call-first", status: "completed" as const };
    const next = { ...imageProgress, id: "next", toolCallId: "call-next" };
    const artifacts = [{ artifactId: "selected-first", kind: "image" as const, mediaType: "image/png", summary: "First", toolCallId: "call-first" }];
    const view = render(<AssistantMarkdownCell cell={cell({ isStreaming: true, imageProgress: [first, next], artifacts })} />);
    expect(document.querySelectorAll('.assistant-cell-image-placeholder[data-status="running"]')).toHaveLength(1);
    expect(document.querySelectorAll('.assistant-cell-image-placeholder')).toHaveLength(1);
    expect(document.querySelector('[data-artifact-id="selected-first"]')).toBeTruthy();
    expect(document.querySelector('[data-artifact-id="selected-first"]')!.compareDocumentPosition(
      document.querySelector('.assistant-cell-image-placeholder')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    view.rerender(<AssistantMarkdownCell cell={cell({ isStreaming: true,
      imageProgress: [first, { ...next, status: "completed" }], artifacts })} />);
    expect(screen.getByText("正在载入生成结果")).toBeTruthy();
    artifacts.push({ ...artifacts[0], artifactId: "selected-next", toolCallId: "call-next" });
    for (const status of ["completed", "running", "completed"] as const) {
      view.rerender(<AssistantMarkdownCell cell={cell({ imageProgress: [first, { ...next, status }], artifacts: [...artifacts] })} />);
      expect(document.querySelectorAll(".assistant-cell-image-card")).toHaveLength(2);
      expect(document.querySelectorAll(".assistant-cell-image-placeholder")).toHaveLength(0);
    }
  });

  it.each(["failed", "partial"] as const)("does not duplicate a tool-owned %s image call as an answer-position result", status => {
    render(<AssistantMarkdownCell cell={cell({ imageProgress: [
      { ...imageProgress, id: "first", toolCallId: "first" },
      { ...imageProgress, id: "second", toolCallId: "second", status, detail: "actual second call evidence" },
    ], artifacts: [{ artifactId: "first-image", kind: "image", mediaType: "image/png", summary: "First", toolCallId: "first" }] })} />);
    expect(document.querySelectorAll(".assistant-cell-image-card")).toHaveLength(1);
    expect(document.querySelectorAll(".assistant-cell-image-placeholder")).toHaveLength(0);
    expect(screen.queryByText("actual second call evidence")).toBeNull();
    expect(document.querySelector(".assistant-cell-image-error")).toBeNull();
  });

  it("removes unselected completed tool output only after the real turn completes and accepts late output", () => {
    const progress = { ...imageProgress, status: "completed" as const, toolCallId: "inspected-call" };
    const view = render(<AssistantMarkdownCell cell={cell({ isStreaming: false, imageProgress: [progress] })} />);
    expect(screen.getByText("正在载入生成结果")).toBeTruthy();
    view.rerender(<AssistantMarkdownCell cell={cell({ copyable: true, terminalStatus: "completed", imageProgress: [progress] })} />);
    expect(document.querySelector(".assistant-cell-image-placeholder")).toBeNull();
    expect(screen.queryByRole("button", { name: "复制回复" })).toBeNull();
    view.rerender(<AssistantMarkdownCell cell={cell({ terminalStatus: "completed", imageProgress: [progress],
      artifacts: [{ artifactId: "late-image", kind: "image", mediaType: "image/png", summary: "Late", toolCallId: "inspected-call" }] })} />);
    expect(document.querySelectorAll(".assistant-cell-image-card")).toHaveLength(1);
    expect(document.querySelector(".assistant-cell-image-placeholder")).toBeNull();
  });

  it("does not let a tool-selected image settle a provider-native image lifecycle", () => {
    render(<AssistantMarkdownCell cell={cell({ imageProgress: [imageProgress],
      artifacts: [{ artifactId: "tool-image", kind: "image", mediaType: "image/png", summary: "Tool", toolCallId: "tool-call" }] })} />);
    expect(document.querySelectorAll(".assistant-cell-image-placeholder")).toHaveLength(1);
  });

  it.each(["failed", "partial", "interrupted"] as const)("retains inspected image evidence without a loader after a %s turn", terminalStatus => {
    render(<AssistantMarkdownCell cell={cell({ copyable: true, terminalStatus, imageProgress: [{ ...imageProgress,
      status: "completed", toolCallId: "inspected-before-failure", detail: "real completed image call" }] })} />);
    expect(screen.getByText("图像生成完成")).toBeTruthy();
    expect(screen.getByText("real completed image call")).toBeTruthy();
    expect(document.querySelector(".assistant-cell-image-placeholder")?.getAttribute("data-running")).toBe("false");
    expect(screen.queryByText("正在载入生成结果")).toBeNull();
    expect(screen.getByRole("button", { name: "复制回复" })).toBeTruthy();
  });

  it("keeps the retried image URL in the lightbox and renews it after reconnect", async () => {
    useAppStore.setState({ conversationId: "image-retry-owner", isConnected: true });
    render(<AssistantMarkdownCell conversationId="image-retry-owner" cell={cell({ artifacts: [{
      artifactId: "image-retry", kind: "image", mediaType: "image/png", summary: "Image" }], })} />);
    fireEvent.error(screen.getByRole("img", { name: "图片" }));
    fireEvent.click(screen.getByRole("button", { name: /图片载入失败，点击重试/ }));
    const image = screen.getByRole("img", { name: "图片" });
    expect(image.getAttribute("src")).toContain("preview_retry=1");
    fireEvent.load(image); fireEvent.click(screen.getByRole("button", { name: "查看图片大图" }));
    const openedDialog = await screen.findByRole("dialog", { name: "图片预览" });
    expect(within(openedDialog).getByRole("img").getAttribute("src")).toBe(image.getAttribute("src"));
    act(() => useAppStore.setState({ isConnected: false }));
    expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull();
    transport.sessionId = "session-image-restored";
    act(() => useAppStore.setState({ isConnected: true }));
    const restoredDialog = await screen.findByRole("dialog", { name: "图片预览" });
    const restored = within(restoredDialog).getByRole("img").getAttribute("src");
    expect(restored).toContain("preview_retry=1");
    expect(restored).toContain("session_id=session-image-restored");
    expect(restored).not.toContain("session_id=session-image-test");
    fireEvent.click(within(restoredDialog).getByRole("button", { name: "关闭图片预览" }));
  });

  it("renders an embedded artifact once while preserving another unreferenced image", () => {
    useAppStore.setState({ conversationId: "owner", isConnected: true });
    const { container } = render(<AssistantMarkdownCell conversationId="owner" cell={cell({
      markdownSource: "实际截图：\n\n![订单页面](artifact://art_embedded)",
      artifacts: [
        { artifactId: "art_embedded", kind: "image", summary: "浏览器截图", mediaType: "image/png" },
        { artifactId: "art_other", kind: "image", summary: "另一个产物", mediaType: "image/png" },
      ],
    })} />);
    expect(screen.getAllByRole("img")).toHaveLength(2);
    expect(new URL(screen.getByRole("img", { name: "订单页面" }).getAttribute("src")!).searchParams.get("artifact_id")).toBe("art_embedded");
    expect(container.querySelector('[data-artifact-id="art_embedded"]')).toBeNull();
    expect(container.querySelector('[data-artifact-id="art_other"]')).toBeTruthy();
    expect(screen.queryByRole("img", { name: "模型生成的图片" })).toBeNull();
  });

  it("deduplicates reference-style images in the rendered completion without reviving generation progress", () => {
    useAppStore.setState({ conversationId: "owner", isConnected: true });
    const { container } = render(<AssistantMarkdownCell conversationId="owner" cell={cell({
      markdownSource: "intro\n\n![截图][capture]\n\n[capture]: artifact://art_ref",
      markdownBeforeArtifacts: "intro", markdownAfterArtifacts: "![截图][capture]\n\n[capture]: artifact://art_ref",
      imageProgress: [{ ...imageProgress, status: "completed", message: "图像生成完成" }],
      artifacts: [{ artifactId: "art_ref", kind: "image", summary: "浏览器截图", mediaType: "image/png" }],
    })} />);
    expect(screen.getAllByRole("img")).toHaveLength(1);
    expect(screen.getByRole("img", { name: "截图" })).toBeTruthy();
    expect(container.querySelector('.assistant-cell-image-progress')).toBeNull();
    expect(container.querySelector('.assistant-cell-generated')).toBeNull();
  });

  it.each([
    "`![sample](artifact://art_image)`",
    "```md\n![sample](artifact://art_image)\n```",
    "[ordinary link](artifact://art_image)",
    "![incomplete](artifact://art_image",
    "![unresolved][capture]",
    "![invalid](artifact://art_image?owner=other)",
  ])("preserves the automatic artifact when Markdown does not render its image: %s", (markdownSource) => {
    useAppStore.setState({ conversationId: "owner", isConnected: true });
    const { container } = render(<AssistantMarkdownCell conversationId="owner" cell={cell({ markdownSource,
      artifacts: [{ artifactId: "art_image", kind: "image", summary: "浏览器截图", mediaType: "image/png" }],
    })} />);
    expect(container.querySelector('[data-artifact-id="art_image"]')).toBeTruthy();
    expect(screen.getByRole("img", { name: "图片" })).toBeTruthy();
  });

  it("numbers generated images only and keeps ordinary tool previews distinct", async () => {
    const image = { kind: "image" as const, summary: "PNG", mediaType: "image/png",
      url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
    render(<AssistantMarkdownCell cell={cell({ artifacts: [
      { ...image, artifactId: "shot", source: "tool" },
      { ...image, artifactId: "output-one", source: "image_generation" },
      { ...image, artifactId: "output-two", source: "image_generation" },
    ] })} />);
    expect(screen.getByRole("button", { name: "查看图片大图" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "已生成图像 1" })).toBeTruthy();
    fireEvent.load(screen.getByRole("img", { name: "已生成图像 2" }));
    fireEvent.click(screen.getByRole("button", { name: "已生成图像 2" }));
    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭图像预览" }));
    expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull();
  });

  it("replaces the mask with the complete live image artifact", async () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    render(
      <AssistantMarkdownCell
        cell={cell({
          imageProgress: [imageProgress],
          artifacts: [{
            artifactId: "artifact-image-1",
            kind: "image",
            summary: "Generated PNG image",
            mediaType: "image/png",
            bytes: 68,
            url: dataUrl,
          }],
        })}
      />,
    );

    const image = screen.getByRole("img", { name: "图片" });
    expect(image.getAttribute("src")).toBe(dataUrl);
    expect(document.body.textContent).not.toContain("Generated PNG image");
    expect(screen.queryByText("正在生成图像")).toBeNull();
    expect(screen.getByRole("status", { name: "正在载入图片" })).toBeTruthy();
    fireEvent.load(image);
    expect(screen.queryByRole("status", { name: "正在载入图片" })).toBeNull();
    expect(screen.getByRole("button", { name: "查看大图" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "复制图片" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存图片" })).toBeTruthy();
    expect(openArtifactPreviewMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "查看图片大图" }));
    const dialog = await screen.findByRole("dialog", { name: "图片预览" });
    expect(dialog).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭图片预览" }));
    expect(screen.queryByRole("dialog", { name: "图片预览" })).toBeNull();
  });

  it("loads a cold-history generated image inline through the owner-scoped HTTP resource", async () => {
    useAppStore.setState({ conversationId: "conv-history-image", isConnected: true });
    render(
      <AssistantMarkdownCell
        conversationId="conv-history-image"
        cell={cell({
          artifacts: [{
            artifactId: "artifact-history-image",
            kind: "image",
            summary: "历史生成图片",
            mediaType: "image/png",
          }],
        })}
      />,
    );

    const image = screen.getByRole("img", { name: "图片" });
    const src = image.getAttribute("src") || "";
    expect(src).toContain("/api/artifacts/raw");
    expect(src).toContain("artifact_id=artifact-history-image");
    expect(src).toContain("session_id=session-image-test");
    expect(src).toContain("conversation_id=conv-history-image");
    expect(openArtifactPreviewMock).not.toHaveBeenCalled();

    fireEvent.load(image);
    expect(screen.getByRole("button", { name: "查看大图" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "查看图片大图" }));
    expect(await screen.findByRole("dialog", { name: "图片预览" })).toBeTruthy();
  });

  it.each([true, false])("renders text following a zero-offset image once (streaming=%s)", (isStreaming) => {
    const text = "图像已经为你生成好了。";
    const reply = cell({
      isStreaming,
      markdownSource: text,
      markdownBeforeArtifacts: "",
      markdownAfterArtifacts: text,
    });
    const { rerender } = render(<AssistantMarkdownCell cell={reply} />);
    expect(screen.getAllByText(text)).toHaveLength(1);
    rerender(<AssistantMarkdownCell cell={{ ...reply, artifacts: [{
      artifactId: "image-at-zero",
      kind: "image",
      summary: "生成图片",
      mediaType: "image/png",
      url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      textOffset: 0,
    }] }} />);
    const image = screen.getByRole("img", { name: "图片" });
    expect(image.compareDocumentPosition(screen.getByText(text)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("renders the generated image between the provider intro and completion text", () => {
    const dataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const { container } = render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "好的，我来生成这张图片。\n\n图像已经为你生成好了。",
          markdownBeforeArtifacts: "好的，我来生成这张图片。",
          markdownAfterArtifacts: "图像已经为你生成好了。",
          imageProgress: [imageProgress],
          artifacts: [{
            artifactId: "artifact-image-order",
            kind: "image",
            summary: "生成图片",
            mediaType: "image/png",
            url: dataUrl,
          }],
        })}
      />,
    );

    const intro = screen.getByText("好的，我来生成这张图片。");
    const image = screen.getByRole("img", { name: "图片" });
    const completion = screen.getByText("图像已经为你生成好了。");
    expect(intro.compareDocumentPosition(image) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(image.compareDocumentPosition(completion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.querySelector('[data-artifact-id="artifact-image-order"]')).toBeTruthy();
  });
});

describe("AssistantMarkdownCell generated files", () => {
  it("renders a file link per generated output with semantic icons and size", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "See the artifacts.",
          attachments: [
            { path: "/tmp/shot.png", size: 2048, isImage: true },
            { path: "/tmp/build.log", size: 512, isImage: false },
          ],
        })}
      />,
    );

    expect(screen.getByLabelText("生成文件")).toBeTruthy();
    expect(screen.getByRole("button", { name: /shot\.png/ }).querySelector('svg.assistant-cell-output-file-icon-svg[data-file-kind="image"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: /build\.log/ }).querySelector('svg.assistant-cell-output-file-icon-svg[data-file-kind="document"]')).toBeTruthy();
    expect(screen.getByText("shot.png")).toBeTruthy();
    expect(screen.getByText("build.log")).toBeTruthy();
    // Sizes formatted human-readably.
    expect(document.body.textContent).toContain("2.0 KB");
    expect(document.body.textContent).toContain("512 B");
  });

  it("omits the generated-file block when there are none", () => {
    render(<AssistantMarkdownCell cell={cell({ markdownSource: "No files." })} />);

    expect(screen.queryByLabelText("生成文件")).toBeNull();
  });

  it("opens image attachments in the unified Preview panel", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "See the image.",
          attachments: [
            { path: "C:/tmp/shot.png", size: 2048, isImage: true },
          ],
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /shot\.png/ }));

    expect(openWorkspaceFilePreviewMock).toHaveBeenCalledWith(expect.objectContaining({
      path: "C:/tmp/shot.png",
      name: "shot.png",
      mediaType: "image/png",
      kind: "image",
    }));
  });

  it("opens non-image deliverables in the unified Preview panel", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "See the file.",
          attachments: [
            { path: "C:/tmp/build.log", size: 512, isImage: false },
          ],
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /build\.log/ }));

    expect(openWorkspaceFilePreviewMock).toHaveBeenCalledWith(expect.objectContaining({
      path: "C:/tmp/build.log",
      name: "build.log",
      kind: "file",
    }));
    expect(openPathMock).not.toHaveBeenCalled();
  });

  it("opens transcript attachments with the transcript owner instead of the active workspace", () => {
    useAppStore.setState({
      conversationId: "conv-active",
      workingDirectory: "C:/workspace/active",
    });
    render(
      <AssistantMarkdownCell
        conversationId="conv-transcript-owner"
        workspaceRoot="C:/workspace/transcript-owner"
        cell={cell({
          markdownSource: "See the transcript file.",
          attachments: [
            { path: "reports/result.md", size: 512, isImage: false },
          ],
        })}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /result\.md/ }));

    expect(openWorkspaceFilePreviewMock).toHaveBeenCalledWith({
      path: "reports/result.md",
      name: "result.md",
      mediaType: "text/markdown",
      kind: "file",
      workspaceRoot: "C:/workspace/transcript-owner",
      conversationId: "conv-transcript-owner",
    });
  });

  it("does not duplicate an attachment already linked in the model answer", () => {
    render(
      <AssistantMarkdownCell
        cell={cell({
          markdownSource: "文档已创建：[test.docx](C:/Desktop/test.docx)",
          attachments: [
            { path: "C:\\Desktop\\test.docx", size: 1024, isImage: false },
          ],
        })}
      />,
    );

    expect(screen.getByRole("button", { name: "test.docx" })).toBeTruthy();
    expect(screen.queryByLabelText("生成文件")).toBeNull();
  });

  it("groups standalone links to actual deliverables into one resource card block", () => {
    const markdownSource = "三份成稿已完成。\n\n[Milmer](outputs/Milmer.pptx)\n\n[CLMER](outputs/CLMER.pptx)\n\n[FetchEEG](outputs/FetchEEG.pptx)\n\n表格和文字可编辑。";
    const answer = cell({
      markdownSource,
      attachments: ["Milmer", "CLMER", "FetchEEG"].map(name => ({ path: `outputs/${name}.pptx`, size: 2048, isImage: false })),
    });
    const { container } = render(<AssistantMarkdownCell cell={answer} workspaceRoot="/work/decks" conversationId="conv-decks" />);

    expect(container.querySelectorAll(".assistant-cell-output-files")).toHaveLength(1);
    expect(container.querySelectorAll(".assistant-cell-output-file-row")).toHaveLength(3);
    expect(container.querySelectorAll(".md-file-chip")).toHaveLength(0);
    expect(screen.getByText("三份成稿已完成。")).toBeTruthy();
    expect(screen.getByText("表格和文字可编辑。")).toBeTruthy();
    expect(answer.markdownSource).toBe(markdownSource);
    fireEvent.click(screen.getByRole("button", { name: "CLMER.pptx", exact: true }));
    expect(openWorkspaceFilePreviewMock).toHaveBeenCalledWith(expect.objectContaining({
      path: "outputs/CLMER.pptx", workspaceRoot: "/work/decks", conversationId: "conv-decks",
    }));
  });

  it("matches reference links by workspace identity while retaining unrelated prose and code", () => {
    const { container } = render(<AssistantMarkdownCell workspaceRoot="C:/work/decks" cell={cell({
      markdownSource: "[演示稿][deck]\n\n[deck]: outputs/Result.pptx\n\n[说明](outputs/notes.md)\n\n```md\n[示例](outputs/Result.pptx)\n```",
      attachments: [{ path: "C:\\work\\decks\\outputs\\result.pptx", size: 1024, isImage: false }],
    })} />);

    expect(container.querySelectorAll(".assistant-cell-output-file-row")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "result.pptx", exact: true })).toBeTruthy();
    expect(screen.getByRole("button", { name: "说明", exact: true })).toBeTruthy();
    expect(container.querySelector("code")?.textContent).toContain("[示例](outputs/Result.pptx)");
  });

  it("keeps embedded images in the answer and projects file links on both sides of artifacts", () => {
    const { container } = render(<AssistantMarkdownCell workspaceRoot="/work" cell={cell({
      markdownSource: "",
      markdownBeforeArtifacts: "![Chart](outputs/chart.png)\n\n[Deck](outputs/deck.pptx)",
      markdownAfterArtifacts: "[Report](outputs/report.pdf)",
      attachments: [
        { path: "/work/outputs/chart.png", size: 2048, isImage: true },
        { path: "/work/outputs/deck.pptx", size: 1024, isImage: false },
        { path: "/work/outputs/report.pdf", size: 512, isImage: false },
      ],
    })} />);

    expect(screen.getByRole("img", { name: "Chart", exact: true })).toBeTruthy();
    expect(container.querySelectorAll(".assistant-cell-output-file-row")).toHaveLength(2);
    expect(container.querySelectorAll(".md-file-chip")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "chart.png", exact: true })).toBeNull();
  });
});

describe("AssistantMarkdownCell run cancellation", () => {
  it("forks from the stable assistant message id with explicit source ownership", () => {
    useAppStore.setState({
      conversationId: "conv-fork",
      workingDirectory: "",
      messages: [
        { id: "user-1", role: "user", content: "prompt", artifacts: [], timestamp: 1 },
        { id: "assistant-other", role: "assistant", content: "earlier", artifacts: [], timestamp: 2 },
        { id: "assistant-target", role: "assistant", content: "target", artifacts: [], timestamp: 3 },
      ],
      conversationMessages: {
        "conv-fork": [
          { id: "user-1", role: "user", content: "prompt", artifacts: [], timestamp: 1 },
          { id: "assistant-other", role: "assistant", content: "earlier", artifacts: [], timestamp: 2 },
          { id: "assistant-target", role: "assistant", content: "target", artifacts: [], timestamp: 3 },
        ],
      },
    });

    render(
      <AssistantMarkdownCell
        cell={cell({
          id: "assistant-fork-cell",
          messageId: "assistant-target",
          markdownSource: "target",
        })}
        conversationId="conv-fork"
        workspaceRoot=""
      />,
    );

    fireEvent.click(replyAction("在新聊天中创建分支"));

    expect(sendMock).toHaveBeenCalledWith({
      type: "context.fork",
      conversation_id: "conv-fork",
      message_id: "assistant-target",
      create_branch: true,
      activate: true,
    });
  });

  it("stores quoted replies as composer context without inserting text into the draft", () => {
    useAppStore.setState({ conversationId: "conv-quote", workingDirectory: "", draft: "follow-up", quotedMessage: null });

    render(
      <AssistantMarkdownCell
        cell={cell({
          id: "assistant-quote-cell",
          messageId: "assistant-quote",
          markdownSource: "这里是需要引用的回复。",
        })}
        conversationId="conv-quote"
        workspaceRoot=""
      />,
    );

    fireEvent.click(replyAction("引用回复"));

    expect(useAppStore.getState().draft).toBe("follow-up");
    expect(useAppStore.getState().quotedMessage).toMatchObject({
      id: "assistant-quote",
      role: "assistant",
      content: "这里是需要引用的回复。",
    });
  });

  it("does not offer recall on an assistant reply", () => {
    useAppStore.setState({
      conversationId: "conv-assistant-recall",
      messages: [
        { id: "user-1", role: "user", content: "old prompt", artifacts: [], timestamp: 1 },
        { id: "assistant-1", role: "assistant", content: "reply", artifacts: [], timestamp: 2, isStreaming: true },
      ],
      conversationMessages: {
        "conv-assistant-recall": [
          { id: "user-1", role: "user", content: "old prompt", artifacts: [], timestamp: 1 },
          { id: "assistant-1", role: "assistant", content: "reply", artifacts: [], timestamp: 2, isStreaming: true },
        ],
      },
      conversationStreaming: { "conv-assistant-recall": true },
      isStreaming: true,
    });

    render(
      <AssistantMarkdownCell
        cell={cell({
          id: "assistant-cell-1",
          messageId: "assistant-1",
          markdownSource: "reply",
        })}
      />,
    );

    expect(screen.queryByRole("button", { name: "召回到输入框" })).toBeNull();
  });

  it("sends one atomic retry command while the conversation is streaming", async () => {
    sendMock.mockReturnValue(true);
    useAppStore.setState({
      conversationId: "conv-assistant-regenerate",
      workingDirectory: "",
      messages: [
        { id: "user-2", role: "user", content: "prompt", artifacts: [], timestamp: 1 },
        { id: "assistant-2", role: "assistant", content: "reply", artifacts: [], timestamp: 2, isStreaming: true },
      ],
      conversationMessages: {
        "conv-assistant-regenerate": [
          { id: "user-2", role: "user", content: "prompt", artifacts: [], timestamp: 1 },
          { id: "assistant-2", role: "assistant", content: "reply", artifacts: [], timestamp: 2, isStreaming: true },
        ],
      },
      conversationStreaming: { "conv-assistant-regenerate": true },
      isStreaming: true,
    });

    render(
      <AssistantMarkdownCell
        cell={cell({
          id: "assistant-cell-2",
          messageId: "assistant-2",
          markdownSource: "reply",
        })}
        conversationId="conv-assistant-regenerate"
        workspaceRoot=""
      />,
    );

    fireEvent.click(replyAction("重新生成"));

    await waitFor(() => expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "user_message",
      content: "prompt",
      conversation_id: "conv-assistant-regenerate",
      retry_from_message_id: "user-2",
    })));
    expect(sendMock).not.toHaveBeenCalledWith(expect.objectContaining({ type: "interrupt" }));
  });
});

describe("AssistantMarkdownCell fork workspace owner", () => {
  it("sends the conversation's own execution root, not the browsing directory", () => {
    useAppStore.setState({
      conversationId: "conv-fork",
      workingDirectory: "C:/proj",
      conversations: [{ id: "conv-fork", title: "fork", updatedAt: "", workspaceRoot: "C:/proj" }],
      messages: [
        { id: "user-1", role: "user", content: "prompt", artifacts: [], timestamp: 1 },
        { id: "assistant-target", role: "assistant", content: "target", artifacts: [], timestamp: 2 },
      ],
      conversationMessages: {
        "conv-fork": [
          { id: "user-1", role: "user", content: "prompt", artifacts: [], timestamp: 1 },
          { id: "assistant-target", role: "assistant", content: "target", artifacts: [], timestamp: 2 },
        ],
      },
    });
    sendMock.mockClear();

    render(
      <AssistantMarkdownCell
        cell={cell({ id: "assistant-fork-cell", messageId: "assistant-target", markdownSource: "target" })}
        conversationId="conv-fork"
        workspaceRoot="C:/proj"
      />,
    );
    fireEvent.click(replyAction("在新聊天中创建分支"));

    expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({ type: "context.fork", conversation_id: "conv-fork", workspace_root: "C:/proj" }));
  });
});

describe("AssistantMarkdownCell semantic selection copy", () => {
  const selectedPoint = (line: Element, offset: number): [Node, number] => {
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let remaining = offset, last: Node | undefined;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.parentElement?.closest('[aria-hidden="true"], [data-markdown-copy="exclude"]')) continue;
      const length = node.nodeValue?.length ?? 0;
      if (remaining <= length) return [node, remaining];
      remaining -= length; last = node;
    }
    return [last!, last?.nodeValue?.length ?? 0];
  };

  const copySelection = (target: Element, range: Range) => {
    const selected = document.getSelection()!;
    selected.removeAllRanges(); selected.addRange(range);
    const result = new Map<string, string>();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { setData: (type: string, text: string) => result.set(type, text) } });
    fireEvent(target, event);
    expect(event.defaultPrevented).toBe(true);
    selected.removeAllRanges();
    return result;
  };

  it("copies only the selected source across the 64/65 boundary while streaming, completed and restored", () => {
    useAppStore.setState({ appMode: "code" });
    const lines = Array.from({ length: 66 }, (_, index) => '  const 行' + (index + 1) + ' = "中国👩‍💻";');
    const source = lines.join("\n");
    const view = render(<AssistantMarkdownCell cell={cell({ markdownSource: "```typescript\n" + source, isStreaming: true })} />);
    for (const state of ["streaming", "complete", "restored"] as const) {
      if (state !== "streaming") view.rerender(<AssistantMarkdownCell cell={cell({ id: state, markdownSource: "```typescript\n" + source + "\n```", isStreaming: false, terminalStatus: "completed" })} />);
      const code = view.container.querySelector("pre > code")!;
      const renderedLines = code.querySelectorAll(".code-line-group > .block");
      expect(renderedLines.length).toBe(66);
      const range = document.createRange();
      range.setStart(...selectedPoint(renderedLines[62], 2));
      range.setEnd(...selectedPoint(renderedLines[64], lines[64].length - 1));
      const result = copySelection(code, range);
      const expected = lines[62].slice(2) + "\n" + lines[63] + "\n" + lines[64].slice(0, -1);
      expect(result.get("text/plain"), state).toBe(expected);
      const html = document.createElement("div"); html.innerHTML = result.get("text/html")!;
      expect(html.querySelector("pre > code")?.textContent, state).toBe(expected);
      expect(html.querySelector("button, span")).toBeNull();
    }
  });

  it("keeps clipped code at both prose boundaries while streaming, completed and freshly restored", () => {
    useAppStore.setState({ appMode: "code" });
    const lines = ["UNSELECTED_HEAD", "  VALUE中国👩‍💻", "UNSELECTED_TAIL"];
    const source = lines.join("\n");
    const markdownSource = "PROSE_BEFORE extra\n\n```text\n" + source + "\n```\n\nPROSE_AFTER suffix";
    let view = render(<AssistantMarkdownCell cell={cell({ markdownSource, isStreaming: true })} />);
    for (const state of ["streaming", "complete", "restored"] as const) {
      if (state === "complete") view.rerender(<AssistantMarkdownCell cell={cell({ markdownSource, terminalStatus: "completed" })} />);
      if (state === "restored") {
        view.unmount();
        view = render(<AssistantMarkdownCell cell={cell({ id: "restored-cross-block", markdownSource, terminalStatus: "completed" })} />);
      }
      const code = view.container.querySelector("pre > code")!;
      const value = code.querySelectorAll(".code-line")[1];
      const before = screen.getByText("PROSE_BEFORE extra"), after = screen.getByText("PROSE_AFTER suffix");
      const original = view.container.innerHTML;
      for (const direction of ["code to prose", "prose to code"] as const) {
        const range = document.createRange();
        if (direction === "code to prose") {
          range.setStart(...selectedPoint(value, 2));
          range.setEnd(after.firstChild!, 5);
        } else {
          range.setStart(before.firstChild!, 6);
          range.setEnd(...selectedPoint(value, 5));
        }
        const copied = copySelection(direction === "code to prose" ? code : before, range);
        const expectedCode = direction === "code to prose" ? "VALUE中国👩‍💻\nUNSELECTED_TAIL" : "UNSELECTED_HEAD\n  VAL";
        const plain = copied.get("text/plain")!;
        expect(direction === "code to prose" ? plain.startsWith(expectedCode + "\n") : plain.endsWith("\n" + expectedCode), state + ": " + direction).toBe(true);
        expect(plain.replace(expectedCode, "").trim(), state + ": " + direction)
          .toBe(direction === "code to prose" ? "PROSE" : "BEFORE extra");
        const html = document.createElement("div"); html.innerHTML = copied.get("text/html")!;
        expect(html.querySelectorAll("pre")).toHaveLength(1);
        expect(html.querySelector("pre > code")?.textContent, state + ": " + direction).toBe(expectedCode);
        expect(html.querySelector("button, [data-markdown-copy-text]")).toBeNull();
      }
      expect(view.container.innerHTML).toBe(original);
    }
  });

  it("keeps selected bold/italic/deleted text and ordered-list context in the production copy event", () => {
    useAppStore.setState({ appMode: "code" });
    const view = render(<AssistantMarkdownCell cell={cell({ markdownSource: "**粗体 BOLD** / *斜体 EMPH* / ~~删除线 DEL~~\n\n3. THIRD\n4. FOUR" })} />);
    const content = view.container.querySelector(".assistant-cell-content")!;
    for (const tag of ["strong", "em", "del"]) {
      const element = content.querySelector(tag)!;
      const range = document.createRange(); range.selectNodeContents(element.firstChild!);
      const result = copySelection(element, range);
      const html = document.createElement("div"); html.innerHTML = result.get("text/html")!;
      expect(result.get("text/plain")).toBe(element.textContent);
      expect(html.querySelector(tag)?.textContent).toBe(element.textContent);
    }
    const items = content.querySelectorAll("ol > li");
    const range = document.createRange(); range.setStart(items[0].firstChild!, 1); range.setEnd(items[1].firstChild!, 3);
    const result = copySelection(items[0], range);
    expect(result.get("text/plain")).toBe("HIRD\n\nFOU");
    const html = document.createElement("div"); html.innerHTML = result.get("text/html")!;
    expect(html.querySelector("ol")?.getAttribute("start")).toBe("3");
    expect(Array.from(html.querySelectorAll("ol > li")).map(item => item.textContent)).toEqual(["HIRD", "FOU"]);
  });

  it("keeps the native work actions concise and renders clickable annotation badges", async () => {
    const { addSelectionQuote, clearSelectionQuotes, formatSelectionQuotesForBackend, selectionQuoteOwnerKey } = await import("../selection-quote-store");
    for (const mode of ["code", "cowork"] as const) {
      useAppStore.setState({
        appMode: mode,
        conversationId: `conv-${mode}`,
        workingDirectory: "",
        messages: [
          { id: "u1", role: "user", content: "question", artifacts: [], timestamp: 1 },
          { id: "a1", role: "assistant", content: "answer", artifacts: [], timestamp: 2 },
        ],
        conversationMessages: {
          [`conv-${mode}`]: [
            { id: "u1", role: "user", content: "question", artifacts: [], timestamp: 1 },
            { id: "a1", role: "assistant", content: "answer", artifacts: [], timestamp: 2 },
          ],
        },
      });
      const view = render(
        <AssistantMarkdownCell
          cell={cell({
            id: `cell-${mode}`,
            messageId: "a1",
            markdownSource: 'See annotation :codex-annotation{index="1" id="ann-1"} for details.',
          })}
          conversationId={`conv-${mode}`}
          workspaceRoot=""
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
      expect(screen.getByRole("menuitem", { name: "在新聊天中创建分支" }).textContent, mode).toContain("分支到新聊天");
      expect(screen.queryByRole("menuitem", { name: "引用回复" }), mode).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "重新生成" }), mode).toBeNull();
      const badge = view.container.querySelector<HTMLButtonElement>(".mc-codex-annotation-badge");
      expect(badge, mode).toBeTruthy();
      expect(badge?.getAttribute("data-codex-annotation-id")).toBe("ann-1");
      expect(badge?.textContent).toBe("1");
      view.unmount();
    }

    const ownerKey = selectionQuoteOwnerKey("conv-multi-quote", null);
    clearSelectionQuotes(ownerKey);
    addSelectionQuote(ownerKey, { kind: "chat_quote", text: "first excerpt", sourceLabel: "助手回复", messageId: "a1" });
    addSelectionQuote(ownerKey, { kind: "file_comment", text: "const x = 1;", comment: "rename x", sourceLabel: "app.ts:L10", filePath: "app.ts", startLine: 10, endLine: 10 });
    const serialized = formatSelectionQuotesForBackend(useAppStore.getState ? (await import("../selection-quote-store")).useSelectionQuoteStore.getState().byOwner[ownerKey] : []);
    expect(serialized).toContain("responseTextAnnotations");
    expect(serialized).toContain(':codex-annotation{index="N" id="ID"}');
    expect(serialized).toContain("first excerpt");
    expect(serialized).toContain("app.ts:L10");
    expect(serialized).toContain("Comment: rename x");
    clearSelectionQuotes(ownerKey);
  });

  it("W10UX-03: prompts ForkFromTurnDialog on git repo conversation and forks into an isolated worktree", async () => {
    const handoffMod = await import("../../lib/handoff-worktree");
    const handoffSpy = vi.spyOn(handoffMod, "handoffConversationWorktree").mockResolvedValue(true);
    try {
      sendMock.mockClear();
      useAppStore.setState({
        appMode: "code",
        conversationId: "conv-git-fork",
        workingDirectory: "C:/repo",
        workspaceGit: { branch: "main", isWorktree: false, currentPath: "C:/repo" },
        conversations: [{ id: "conv-git-fork", title: "Git Thread", updatedAt: "", workspaceRoot: "C:/repo", gitBranch: "main" }],
        messages: [
          { id: "u1", role: "user", content: "prompt", artifacts: [], timestamp: 1 },
          { id: "a-target", role: "assistant", content: "reply", artifacts: [], timestamp: 2 },
        ],
        conversationMessages: {
          "conv-git-fork": [
            { id: "u1", role: "user", content: "prompt", artifacts: [], timestamp: 1 },
            { id: "a-target", role: "assistant", content: "reply", artifacts: [], timestamp: 2 },
          ],
        },
      });

      render(
        <AssistantMarkdownCell
          cell={cell({ id: "cell-git-fork", messageId: "a-target", markdownSource: "reply" })}
          conversationId="conv-git-fork"
          workspaceRoot="C:/repo"
        />,
      );

      fireEvent.click(replyAction("在新聊天中创建分支"));
      const dialog = await screen.findByRole("dialog", { name: "从此处创建聊天分支" });
      expect(within(dialog).getAllByRole("button")).toHaveLength(2);
      expect(within(dialog).getByRole("button", { name: /使用此工作空间.*两个聊天共用同一组文件/ })).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: /创建新工作树.*新聊天将拥有独立的工作目录/ })).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: /创建新工作树/ }));

      await waitFor(() => expect(sendMock).toHaveBeenCalledWith(expect.objectContaining({
        type: "context.fork",
        conversation_id: "conv-git-fork",
        message_id: "a-target",
        create_branch: true,
        activate: true,
      })));
      // W10FW3-08: When context.fork returns empty data (branch_created !== true), MUST NOT handoff source conversation
      expect(handoffSpy).not.toHaveBeenCalled();

      // W10FW3-08: When context.fork returns branch_created: false OR superseded: true, MUST NOT handoff
      transport.nextAwaitData = { conversation_id: "conv-git-fork", branch_conversation_id: "branch-sup", branch_created: true, superseded: true };
      fireEvent.click(replyAction("在新聊天中创建分支"));
      fireEvent.click(within(await screen.findByRole("dialog", { name: "从此处创建聊天分支" })).getByRole("button", { name: /创建新工作树/ }));
      await waitFor(() => expect(sendMock).toHaveBeenCalledTimes(2));
      expect(handoffSpy).not.toHaveBeenCalled();

      // W10FW3-08: Only when branch_created === true && !superseded && distinct branch_conversation_id -> handoff NEW branch
      transport.nextAwaitData = { conversation_id: "conv-git-fork", branch_conversation_id: "branch-new-1", branch_created: true };
      fireEvent.click(replyAction("在新聊天中创建分支"));
      fireEvent.click(within(await screen.findByRole("dialog", { name: "从此处创建聊天分支" })).getByRole("button", { name: /创建新工作树/ }));
      await waitFor(() => expect(handoffSpy).toHaveBeenCalledWith("branch-new-1", expect.any(String), "worktree"));
    } finally {
      handoffSpy.mockRestore();
    }
  });

  it("W10FW3-05: transfers __draft__ quotes across startConversationDraft, builds visible quote summary, supports file/PDF anchors and caps anchor registry LRU", async () => {
    const quoteStore = await import("../selection-quote-store");
    quoteStore.clearSelectionQuotes("__draft__");
    useAppStore.setState({
      conversationId: null,
      activeConversationDraftId: null,
      workingDirectory: "C:/repo",
      appMode: "code",
    });
    quoteStore.addSelectionQuote("__draft__", {
      kind: "file_comment",
      text: "const answer = 42;",
      comment: "explain",
      sourceLabel: "src/main.ts:L12",
      filePath: "src/main.ts",
      startLine: 12,
      endLine: 14,
    });
    const draftId = useAppStore.getState().startConversationDraft({ appMode: "code", workspaceRoot: "C:/repo", bindWorkspace: true });
    expect(quoteStore.useSelectionQuoteStore.getState().byOwner["__draft__"] ?? []).toHaveLength(0);
    const transferred = quoteStore.useSelectionQuoteStore.getState().byOwner[draftId] ?? [];
    expect(transferred).toHaveLength(1);
    expect(transferred[0].filePath).toBe("src/main.ts");
    expect(quoteStore.summarizeSelectionQuotesForDisplay(transferred).quoteSummary).toContain("src/main.ts:L12");

    // File & PDF source anchor navigation via real addSelectionQuote registration
    const pdfEvents: CustomEvent[] = [];
    const onPdfGoto = (event: Event) => pdfEvents.push(event as CustomEvent);
    window.addEventListener("pdf-viewer:goto-page", onPdfGoto);
    try {
      const fileItem = quoteStore.addSelectionQuote(draftId, {
        id: "ann-file-1",
        kind: "file_quote",
        text: "const answer = 42;",
        sourceLabel: "src/main.ts:L12",
        filePath: "src/main.ts",
        startLine: 12,
        endLine: 14,
      });
      const pdfItem = quoteStore.addSelectionQuote(draftId, {
        id: "ann-pdf-1",
        kind: "pdf_quote",
        text: "PDF excerpt",
        sourceLabel: "paper.pdf · p.7",
        pageNumber: 7,
      });
      expect(quoteStore.focusQuotedSourceAnchor({ id: fileItem.id })).toBe(true);
      await waitFor(() => expect(openWorkspaceFilePreviewMock).toHaveBeenCalledWith(expect.objectContaining({
        path: "src/main.ts",
        line: 12,
        endLine: 14,
      })));
      expect(quoteStore.focusQuotedSourceAnchor({ id: pdfItem.id })).toBe(true);
      expect(pdfEvents.at(-1)?.detail).toEqual({ pageNumber: 7, sourceLabel: "paper.pdf · p.7" });

      // LRU bound <= 500 entries: registering 520 anchors evicts the oldest ones
      for (let i = 0; i < 520; i += 1) {
        quoteStore.addSelectionQuote("lru-owner", {
          id: `lru-${i}`,
          kind: "pdf_quote",
          text: `page ${i + 1}`,
          sourceLabel: `doc.pdf · p.${i + 1}`,
          pageNumber: i + 1,
        });
      }
      expect(quoteStore.focusQuotedSourceAnchor({ id: "lru-0" })).toBe(false);
      expect(quoteStore.focusQuotedSourceAnchor({ id: "lru-519" })).toBe(true);
    } finally {
      window.removeEventListener("pdf-viewer:goto-page", onPdfGoto);
      quoteStore.clearSelectionQuotes(draftId);
      quoteStore.clearSelectionQuotes("lru-owner");
    }
  });

  it("AUDIT261204-W10ICO-11: renders hover-revealed sentAtMs timestamp and unifies all footer action icons to 16px Codex semantics", async () => {
    const fixedNow = Date.UTC(2026, 11, 4, 15, 45, 0);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);
    try {
      useAppStore.setState({
        appMode: "chat",
        conversationId: "conv-ico11",
        workingDirectory: "/work/project",
        isConnected: true,
        messages: [
          { id: "u1", role: "user", content: "hi", timestamp: fixedNow - 10_000 },
          { id: "a1", role: "assistant", content: "hello", timestamp: fixedNow - 5_000, completedAt: fixedNow },
        ],
      });

      const { container, rerender } = render(
        <AssistantMarkdownCell
          conversationId="conv-ico11"
          workspaceRoot="/work/project"
          cell={cell({
            id: "a1-final",
            messageId: "a1",
            markdownSource: "hello",
            copyable: true,
            createdAt: fixedNow - 5_000,
            completedAt: fixedNow,
            turnDiagnostics: {
              autoReviews: [],
              hooks: [{ title: "lint", status: "ok" }],
              memoryCitations: [],
              skills: [],
            },
          })}
        />,
      );

      // All action buttons use uniform 16px icons
      const actionBar = container.querySelector(".assistant-cell-action-buttons")!;
      const svgs = Array.from(actionBar.querySelectorAll("button svg"));
      expect(svgs).toHaveLength(2);
      for (const svg of svgs) {
        expect(svg.getAttribute("width")).toBe("16");
        expect(svg.getAttribute("height")).toBe("16");
      }
      // Regenerate uses Codex native arrows-clockwise-rotate-lg-light-16
      expect(screen.getByRole("button", { name: "更多操作" })).toBeTruthy();
      expect(replyAction("重新生成")).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });

      // sentAtMs renders <time> with full date/time tooltip
      const sentAt = screen.getByTestId("assistant-sent-at");
      expect(sentAt.tagName).toBe("TIME");
      expect(sentAt.getAttribute("dateTime")).toBe(new Date(fixedNow).toISOString());
      expect(sentAt.getAttribute("title")).toBeTruthy();
      expect(sentAt.textContent?.trim().length).toBeGreaterThan(0);

      // Older reply (> 7 days) formats with month/day
      const olderMs = fixedNow - 10 * 86_400_000;
      rerender(
        <AssistantMarkdownCell
          conversationId="conv-ico11"
          workspaceRoot="/work/project"
          cell={cell({
            id: "a1-final",
            messageId: "a1",
            markdownSource: "hello",
            copyable: true,
            createdAt: olderMs,
          })}
        />,
      );
      expect(screen.getByTestId("assistant-sent-at").getAttribute("dateTime")).toBe(new Date(olderMs).toISOString());

     } finally {
      vi.useRealTimers();
    }
  });

  it("renders the inline rejected auto-review indicator and the Codex auto-review stats dialog", () => {
    useAppStore.setState({ appMode: "chat", conversationId: "conv-review", workingDirectory: "" });
    render(
      <AssistantMarkdownCell
        conversationId="conv-review"
        workspaceRoot=""
        cell={cell({
          id: "a-review",
          messageId: "a-review",
          markdownSource: "hello",
          turnDiagnostics: {
            autoReviews: [{ id: "r1", status: "denied", rationale: "too risky" }],
            autoReviewStats: {
              acceptedCount: 1,
              rejectedCount: 2,
              commands: [
                { command: "npm test", decision: "accepted", durationMs: 120 },
                { command: "rm -rf /tmp/x", decision: "rejected", durationMs: 80, rationale: "Blocked destructive command" },
                { command: "echo one" + String.fromCharCode(10) + "echo two", decision: "rejected", durationMs: 40 },
              ],
            },
            hooks: [],
            memoryCitations: [],
            skills: [],
          },
        })}
      />,
    );

    const rejectedButton = screen.getByRole("button", { name: "自动审查统计（2 项被拒绝）" });
    fireEvent.click(rejectedButton);
    const dialog = screen.getByRole("dialog", { name: "自动审查统计" });
    expect(within(dialog).getByTestId("auto-review-accepted-count").textContent).toBe("1");
    expect(within(dialog).getByTestId("auto-review-rejected-count").textContent).toBe("2");
    expect(within(dialog).getByText("命令历史")).toBeTruthy();
    expect(within(dialog).getByText("npm test")).toBeTruthy();
    expect(within(dialog).getAllByText("已接受").length).toBeGreaterThan(0);
    expect(within(dialog).getAllByText("已拒绝").length).toBeGreaterThan(0);

    // Single-line rejected command expands to reveal its rationale.
    expect(within(dialog).queryByText("Blocked destructive command")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /已拒绝.*rm -rf \/tmp\/x/ }));
    expect(within(dialog).getByText("Blocked destructive command")).toBeTruthy();

    // Multiline rejected command without rationale shows the Codex fallback and full command.
    fireEvent.click(within(dialog).getByRole("button", { name: /已拒绝.*echo one/ }));
    expect(within(dialog).getByText("自动审查未提供理由")).toBeTruthy();
    expect(dialog.querySelector(".turn-auto-review-command-full")?.textContent).toBe("echo one" + String.fromCharCode(10) + "echo two");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses Codex menu labels for auto-review stats, hook stats, memory citations and skills dialogs", () => {
    useAppStore.setState({ appMode: "chat", conversationId: "conv-diag", workingDirectory: "" });
    render(
      <AssistantMarkdownCell
        conversationId="conv-diag"
        workspaceRoot=""
        cell={cell({
          id: "a-diag",
          messageId: "a-diag",
          markdownSource: "hello",
          turnDiagnostics: {
            autoReviews: [{ id: "r1", status: "approved" }],
            autoReviewStats: {
              acceptedCount: 2,
              rejectedCount: 0,
              commands: [{ command: "ls -la", decision: "accepted", durationMs: 25 }],
            },
            hooks: [{ title: "lint", status: "ok" }],
            memoryCitations: [{ id: "m1", title: "memory note" }],
            skills: [{ name: "review-skill" }],
          },
        })}
      />,
    );

    expect(screen.queryByRole("button", { name: /项被拒绝/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByRole("menuitem", { name: "自动审查统计" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "钩子统计" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "1 条记忆引用" })).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "技能" })).toBeTruthy();

    fireEvent.click(screen.getByRole("menuitem", { name: "自动审查统计" }));
    const autoDialog = screen.getByRole("dialog", { name: "自动审查统计" });
    expect(within(autoDialog).getByTestId("auto-review-rejected-count").textContent).toBe("0");
    expect(within(autoDialog).getByText("ls -la")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "1 条记忆引用" }));
    const memoryDialog = screen.getByRole("dialog", { name: "引用的记忆" });
    expect(within(memoryDialog).getByText("memory note")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "技能" }));
    const skillsDialog = screen.getByRole("dialog", { name: "技能" });
    expect(within(skillsDialog).getByText("review-skill")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
