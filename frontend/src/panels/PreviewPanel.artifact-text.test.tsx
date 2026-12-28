/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, fetchArtifactOriginal, fetchAttachmentOriginal } from "../protocol/api";
import { saveBlobFile } from "../lib/save-blob";
import { pushToast } from "../overlays/ToastContainer";
import { useAppStore } from "../stores";
import type { ArtifactContentState } from "../stores/types";
import { PreviewPanel } from "./PreviewPanel";

vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "session" }) }));
vi.mock("../protocol/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("../protocol/api")>(),
  fetchArtifactOriginal: vi.fn(),
  fetchAttachmentOriginal: vi.fn(),
}));
vi.mock("../lib/save-blob", () => ({ saveBlobFile: vi.fn() }));
vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const markdown = '  {"proof":"SOURCE-07", "label":"保留🧪", "id":9007199254740993}  \n';
const show = (props: Partial<ArtifactContentState> = {}) => {
  useAppStore.setState({
    conversationId: "owner", previewOwnerConversationId: null, conversationWorkbenchStates: {},
    previewArtifact: {
      artifactId: "doc", name: "doc.md", kind: "file", content: markdown, mediaType: "text/markdown",
      source: "artifact", loadedAt: 1, ...props,
    },
  });
  return render(<PreviewPanel />);
};
const download = () => screen.getByRole("button", { name: "下载原文件" }) as HTMLButtonElement;

describe("PreviewPanel text artifacts", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(saveBlobFile).mockResolvedValue(true);
  });
  afterEach(cleanup);

  it("keeps JSON-shaped Markdown intact across render, source and preview", () => {
    const view = show();
    const rendered = () => view.container.querySelector(".mc-preview-panel-markdown")?.textContent;
    expect(rendered()).toContain("9007199254740993");
    fireEvent.click(screen.getByRole("button", { name: "查看源代码" }));
    expect(view.container.querySelector("pre")?.textContent).toBe(markdown);
    fireEvent.click(screen.getByRole("button", { name: "查看预览" }));
    expect(rendered()).toContain("9007199254740993");
  });

  it("uses a next-action label and keeps the same button and preview identity across both modes", () => {
    show();
    const artifact = useAppStore.getState().previewArtifact;
    const button = screen.getByRole("button", { name: "查看源代码" });
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    button.focus();
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "查看预览" })).toBe(button);
    expect(document.activeElement).toBe(button);
    fireEvent.click(button);
    expect(screen.getByRole("button", { name: "查看源代码" })).toBe(button);
    expect(useAppStore.getState().previewArtifact).toBe(artifact);
    expect(fetchArtifactOriginal).not.toHaveBeenCalled();
  });

  it("does not repeat the first lines of the artifact above the document or source", () => {
    const preview = "# 标题\n\n**要点**\n\n- 第一项\n... (6 lines total)";
    const content = "# 标题\n\n**要点**\n\n- 第一项\n- 第二项";
    const view = show({ preview, content });
    expect(view.container.textContent?.match(/第一项/g)).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "查看源代码" }));
    expect(view.container.querySelector("pre")?.textContent).toBe(content);
    expect(view.container.textContent?.match(/第一项/g)).toHaveLength(1);
  });

  it("keeps a distinct preview and its warning", () => {
    show({ preview: "独立摘要", warning: "转换警告", content: "# 正文" });
    expect(screen.getByText("独立摘要")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("转换警告");
  });

  it.each([
    { content: "中文🧪", label: "10 B" },
    { content: "界".repeat(342), label: "1.0 KB" },
    { content: "中文🧪", sizeBytes: 2048, truncated: true, label: "2.0 KB" },
  ])("shows $label from original metadata or UTF-8 bytes", ({ label, ...props }) => {
    show(props);
    expect(screen.getByText(`Markdown · ${label}`)).toBeTruthy();
  });

  it.each([
    { name: "doc.md", mediaType: "text/markdown", content: markdown },
    { name: "doc.json", mediaType: "application/json", content: '{"key":"字"}\n' },
  ])("saves the complete $name text verbatim if the native endpoint only serves binary files", async (props) => {
    vi.mocked(fetchArtifactOriginal).mockRejectedValue(new ApiError(415, "Unsupported media type"));
    const view = show(props);
    if (props.mediaType === "application/json") {
      expect(view.container.querySelector("pre")?.textContent).toBe('{\n  "key": "字"\n}');
    }
    fireEvent.click(download());
    await waitFor(() => expect(download().disabled).toBe(false));
    expect(fetchArtifactOriginal).toHaveBeenCalledWith("session", "owner", "doc");
    expect(saveBlobFile).toHaveBeenCalledWith(expect.any(Blob), props.name);
    const [blob] = vi.mocked(saveBlobFile).mock.calls[0];
    expect(await blob.text()).toBe(props.content);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("prefers original bytes even for a text MIME type", async () => {
    const original = new Blob(["\uFEFFsource\r\n"]);
    vi.mocked(fetchArtifactOriginal).mockResolvedValue(original);
    show();
    fireEvent.click(download());
    await waitFor(() => expect(saveBlobFile).toHaveBeenCalled());
    expect(vi.mocked(saveBlobFile).mock.calls[0][0]).toBe(original);
  });

  it.each([
    { status: 403 }, { status: 404 }, { status: 500 },
    { status: 415, truncated: true }, { status: 415, sizeBytes: 1000 },
    { status: 415, warning: "parse failed", content: "parse failed" },
    { status: 415, kind: "binary" }, { status: 415, mediaType: "application/octet-stream" },
    { status: 415, source: "attachment" as const, hasNative: true },
  ])("does not substitute preview text for an unavailable original %j", async ({ status, ...props }) => {
    const error = new ApiError(status, "Original unavailable");
    vi.mocked(fetchAttachmentOriginal).mockRejectedValue(error);
    vi.mocked(fetchArtifactOriginal).mockRejectedValue(error);
    show(props);
    fireEvent.click(download());
    await waitFor(() => expect(pushToast).toHaveBeenCalledWith(error.message, "error"));
    expect(saveBlobFile).not.toHaveBeenCalled();
    expect(download().disabled).toBe(false);
  });
});
