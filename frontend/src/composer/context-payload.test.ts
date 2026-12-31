/* @vitest-environment jsdom */

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildContextNativeAttachments, buildContextPayload } from "./context-payload";
import { browserSelections, rememberBrowserScreenshot, restoreBrowserSelections } from "../chat/browser-comment-preview";
import type { BrowserAnnotationContextRef } from "../stores/types";

const mocks = vi.hoisted(() => ({
  uploadAttachment: vi.fn(),
  fsListTree: vi.fn(),
  isDesktop: vi.fn(() => false),
  listWorkspaceTree: vi.fn(),
  readWorkspaceFile: vi.fn(),
}));

vi.mock("../protocol/api", () => ({
  apiBase: () => "http://127.0.0.1:8787",
  authHeaders: () => ({ "X-Test": "1" }),
  fetchWithTimeout: (url: string, init?: RequestInit) => fetch(url, init),
  uploadAttachment: mocks.uploadAttachment,
}));

vi.mock("../desktop/runtime", () => ({
  fsListTree: mocks.fsListTree,
  fsReadFileInfo: vi.fn(),
  isDesktop: mocks.isDesktop,
}));

vi.mock("../protocol/workspace", () => ({
  listWorkspaceTree: mocks.listWorkspaceTree,
  readWorkspaceFile: mocks.readWorkspaceFile,
}));

describe("contextPayload native attachments", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("keeps separate saved comments separate, including repeated notes and numeric IDs", async () => {
    const ref: BrowserAnnotationContextRef = {
      kind: "browser_annotation", name: "Control", note: "Fix this", url: "https://example.test",
      path: "browser-comment:batch:tab:0", targetId: "tab", viewportWidth: 600, viewportHeight: 320,
      browserSelections: browserSelections([{ id: "target", selector: "#first", text: "Primary",
        viewportPoint: { x: 19.6, y: 15.3 } }]),
    };
    const other = { ...ref, path: "browser-comment:batch:tab:1",
      browserSelections: browserSelections([{ id: "second", selector: "#second" }]) };
    const prompt = await buildContextPayload([ref, other]);
    expect(prompt).toContain("Node position: (20, 15) in 600x320 viewport");
    expect(prompt).toContain('Target: "Primary"\nTarget selector: #first');
    expect(prompt).toContain("## User Comment 2\nBrowser");
    expect(prompt).toContain("Target selector: #second");
    expect(prompt.split("Comment:\nFix this")).toHaveLength(3);
  });

  it("keeps legacy browser draft coordinates and ignores invalid or unrelated selection data on restore", async () => {
    const selections = restoreBrowserSelections([
      { kind: "region", rect: { x: 1, y: 2, width: 0, height: 20 }, previewDataUrl: "pixels" },
      { kind: "element", immediateText: "Primary", markerViewportPoint: { x: 0, y: Infinity } },
    ]);
    expect(selections).toEqual([{ kind: "region" }, { kind: "element", immediateText: "Primary" }]);
    const ref: BrowserAnnotationContextRef = {
      kind: "browser_annotation", name: "Old draft", note: "Keep this", url: "https://example.test",
      path: "browser-comment:batch:tab:old", selector: "#first", browserSelections: selections,
      xPercent: .25, yPercent: .4, widthPercent: .4, heightPercent: .4, viewportWidth: 200, viewportHeight: 100,
    };
    expect(await buildContextPayload([ref])).toBe([
      "Browser annotation: https://example.test", "Target: #first",
      "Viewport target: 25.0%, 40.0%; size 40.0% x 40.0% in 200x100", "Comment: Keep this",
    ].join("\n"));
  });

  it("uploads the captured region only on an explicit visual send and keeps the same crop on retry", async () => {
    const primaryAnchor = { id: "anchor", selector: "", rect: { x: 10, y: 20, width: 32, height: 20 } };
    const comment = { id: "note", text: "Fix this", url: "https://example.test", primaryAnchor, additionalAnchors: [],
      anchors: [primaryAnchor], createdAt: 1, updatedAt: 2, previewDataUrl: "data:image/png;base64,cG5n" };
    const ref: BrowserAnnotationContextRef = { kind: "browser_annotation", name: "Area", note: comment.text, url: comment.url,
      path: "browser-comment:note:0", browserSelections: browserSelections(comment.anchors) };
    rememberBrowserScreenshot(ref, comment, () => "owner", false);
    const vision = { browserScreenshotModel: { model: "test", availableModelOptions: [{ model: "test", vision: true }] } };
    expect(JSON.stringify(ref)).not.toContain("cG5n");
    expect(await buildContextPayload([ref])).not.toContain("cG5n");
    await buildContextNativeAttachments([ref], "session", "owner", "/root");
    await buildContextNativeAttachments([ref], "session", "owner", "/root", {
      browserScreenshotModel: { model: "text", availableModelOptions: [{ model: "text", vision: false }] },
    });
    await buildContextNativeAttachments([JSON.parse(JSON.stringify(ref))], "session", "owner", "/root", vision);
    await expect(buildContextNativeAttachments([ref], "session", "other", "/root", vision)).rejects.toThrow("附件所属会话");
    expect(mocks.uploadAttachment).not.toHaveBeenCalled();
    mocks.uploadAttachment.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ conversation_id: "other" })
      .mockResolvedValueOnce({ conversation_id: "owner", artifact_id: "image", file_name: "selected.png",
        attachment: { id: "image", media_type: "image/png", kind: "image", artifact_id: "image" } });
    const send = () => buildContextNativeAttachments([{ ...ref }], "session", "owner", "/root", vision);
    await expect(send()).rejects.toThrow("offline");
    await expect(send()).rejects.toThrow("截图所属对话");
    const result = await send();
    expect(result.attachments).toEqual([expect.objectContaining({ id: ref.browserScreenshotId, artifact_id: "image" })]);
    expect(result.attachmentRefs).toMatchObject([{ id: ref.browserScreenshotId, artifactId: "image", dataUrl: comment.previewDataUrl }]);
    expect(mocks.uploadAttachment).toHaveBeenCalledWith("session", "owner", expect.objectContaining({
      name: ref.browserScreenshotId + ".png", size: 3, type: "image/png",
    }), { workspaceRoot: "/root" });
    expect(mocks.uploadAttachment).toHaveBeenCalledTimes(3);
  });

  it("keeps image file context as a native attachment marker instead of text extraction", async () => {
    const payload = await buildContextPayload([
      { kind: "file", path: "docs/problem.png", name: "problem.png" },
    ]);

    expect(payload).toContain("File reference: docs/problem.png");
    expect(mocks.readWorkspaceFile).not.toHaveBeenCalled();
  });

  it("uploads referenced images as native turn attachments", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["png"], { type: "image/png" }),
    } as Response);
    mocks.uploadAttachment.mockResolvedValue({
      conversation_id: "conv-context",
      artifact_id: "art_img",
      doc_id: "doc_img",
      attachment: {
        id: "att_img",
        kind: "image",
        file_name: "problem.png",
        media_type: "image/png",
        artifact_id: "art_img",
        doc_id: "doc_img",
        size_bytes: 3,
      },
    });

    const native = await buildContextNativeAttachments([
      { kind: "file", path: "docs/problem.png", name: "problem.png" },
    ], "session-1");

    expect(fetchMock).toHaveBeenCalledWith(
      new URL("http://127.0.0.1:8787/api/workspace/raw?path=docs%2Fproblem.png"),
      { headers: { "X-Test": "1" } },
    );
    expect(mocks.uploadAttachment).toHaveBeenCalledOnce();
    expect(native.attachments).toHaveLength(1);
    expect(native.attachmentRefs[0]).toMatchObject({
      name: "problem.png",
      kind: "image",
      mediaType: "image/png",
      artifactId: "art_img",
    });
  });

  it.each(["", "conv-context"])("keeps directory context as a path without enumerating or uploading media (owner %s)", async conversationId => {
    mocks.listWorkspaceTree.mockResolvedValue({
      name: "docs",
      path: "docs",
      is_dir: true,
      children: [
        { name: "paper.pdf", path: "docs/paper.pdf", is_dir: false, size_bytes: 100 },
        { name: "image.png", path: "docs/image.png", is_dir: false, size_bytes: 80 },
      ],
    });
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const refs = [{ kind: "folder" as const, path: "docs", name: "docs" }];
    expect(await buildContextPayload(refs)).toBe("Directory reference: docs");
    expect(await buildContextNativeAttachments(refs, "session-1", conversationId, "/project")).toEqual({
      attachments: [], attachmentRefs: [], notes: "", ...(conversationId ? { conversationId } : {}),
    });
    expect(mocks.listWorkspaceTree).not.toHaveBeenCalled();
    expect(mocks.fsListTree).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.uploadAttachment).not.toHaveBeenCalled();
  });

  it("uploads an explicitly referenced PDF as a native document", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["pdf"], { type: "application/pdf" }),
    } as Response);
    mocks.uploadAttachment.mockResolvedValue({
      conversation_id: "conv-context",
      artifact_id: "art_pdf",
      doc_id: "doc_pdf",
      attachment: {
        id: "att_pdf",
        kind: "document",
        file_name: "paper.pdf",
        media_type: "application/pdf",
        artifact_id: "art_pdf",
        doc_id: "doc_pdf",
        size_bytes: 3,
      },
    });

    const native = await buildContextNativeAttachments([
      { kind: "file", path: "docs/paper.pdf", name: "paper.pdf" },
    ], "session-1");

    expect(mocks.uploadAttachment).toHaveBeenCalledOnce();
    expect(native.attachmentRefs[0]).toMatchObject({
      name: "paper.pdf",
      kind: "document",
      mediaType: "application/pdf",
    });
  });

  it("keeps the native source limits for explicitly referenced images and PDFs", async () => {
    const blob = new Blob([new Uint8Array(21 * 1024 * 1024)]);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({ ok: true, blob: async () => blob } as Response);

    const native = await buildContextNativeAttachments([
      { kind: "file", path: "media/large.png", name: "large.png" },
      { kind: "file", path: "media/large.pdf", name: "large.pdf" },
    ], "session-1");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.uploadAttachment).not.toHaveBeenCalled();
    expect(native.attachments).toEqual([]);
    expect(native.notes).toContain("large.png");
    expect(native.notes).toContain("large.pdf");
  });

  it("caps native workspace media at the provider's 100-item request limit", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["x"], { type: "image/png" }),
    } as Response);
    mocks.uploadAttachment.mockImplementation(async (_sessionId, conversationId, file: File) => ({
      conversation_id: conversationId || "conv-context",
      artifact_id: `artifact-${file.name}`,
      doc_id: `doc-${file.name}`,
      attachment: {
        id: `attachment-${file.name}`,
        kind: "image",
        file_name: file.name,
        media_type: "image/png",
        artifact_id: `artifact-${file.name}`,
        doc_id: `doc-${file.name}`,
        size_bytes: 1,
      },
    }));

    const native = await buildContextNativeAttachments(Array.from({ length: 101 }, (_, index) => ({
      kind: "file", name: `image-${index}.png`, path: `media/image-${index}.png`,
    })), "session-1");

    expect(native.attachments).toHaveLength(100);
    expect(mocks.uploadAttachment).toHaveBeenCalledTimes(100);
    expect(native.notes).toContain("capped at 100");
  });

  it("W5FE1-03: uses explicit workspaceOwner for SideChat reads, propagates returned owner across multi-file new-chat uploads, and preserves per-ref workspaceRoot/environment_id", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      blob: async () => new Blob(["png"], { type: "image/png" }),
    } as Response);
    mocks.uploadAttachment.mockImplementation(async (_sessionId, convId, file: File) => ({
      conversation_id: convId || "conv-new-1",
      artifact_id: `art-${file.name}`,
      doc_id: `doc-${file.name}`,
      attachment: {
        id: `att-${file.name}`,
        kind: "image",
        file_name: file.name,
        media_type: "image/png",
        artifact_id: `art-${file.name}`,
        doc_id: `doc-${file.name}`,
        size_bytes: 3,
      },
    }));

    // 1. SideChat passes explicit workspaceOwner = main active conversation (not sideChatId)
    await buildContextNativeAttachments(
      [{ kind: "file", path: "docs/side.png", name: "side.png" }],
      "session-1",
      "side-chat-99",
      "/workspace/main",
      { workspaceOwner: { session_id: "session-1", conversation_id: "main-conv-1" }, environmentId: "env-remote" },
    );
    const sideFetchUrl = fetchMock.mock.calls[0][0] as URL;
    expect(sideFetchUrl.searchParams.get("conversation_id")).toBe("main-conv-1");
    expect(sideFetchUrl.searchParams.get("environment_id")).toBe("env-remote");
    expect(mocks.uploadAttachment).toHaveBeenLastCalledWith("session-1", "side-chat-99", expect.any(File), { workspaceRoot: "/workspace/main" });

    fetchMock.mockClear();
    mocks.uploadAttachment.mockClear();

    // 2. Multi-file upload in new conversation updates fetch owner after first upload returns ownerConversationId,
    // and preserves per-ref workspaceRoot
    await buildContextNativeAttachments(
      [
        { kind: "file", path: "a.png", name: "a.png" },
        { kind: "file", path: "b.png", name: "b.png" },
        { kind: "file", path: "c.png", name: "c.png", workspaceRoot: "/other/workspace" },
      ],
      "session-1",
      "",
      "/workspace/main",
    );
    const urlA = fetchMock.mock.calls[0][0] as URL;
    const urlB = fetchMock.mock.calls[1][0] as URL;
    const urlC = fetchMock.mock.calls[2][0] as URL;
    expect(urlA.searchParams.get("conversation_id")).toBeNull();
    expect(urlB.searchParams.get("conversation_id")).toBe("conv-new-1");
    expect(urlC.searchParams.get("workspace_root")).toBe("/other/workspace");
    expect(urlC.searchParams.get("conversation_id")).toBeNull();
    // W10FW5-01: cross-workspace ref reads from candidateWorkspaceRoot (/other/workspace),
    // but uploads under the target conversation's owning workspaceRoot (/workspace/main)
    // so POST /api/uploads does not return HTTP 409.
    expect(mocks.uploadAttachment).toHaveBeenNthCalledWith(3, "session-1", "conv-new-1", expect.any(File), { workspaceRoot: "/workspace/main" });
  });
});
