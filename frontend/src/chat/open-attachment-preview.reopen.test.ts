/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { handleArtifactEvent } from "./artifact-events";
import { openArtifactPreview, openAttachmentPreview } from "./open-attachment-preview";
import { releasePreviewScope, resetPreviewRequestScopesForTests } from "./preview-request-scope";

// Production splits the media helpers into the socket chunk. Its export can be
// uninitialized while the preview chunk loads, but is ready before user input.
const transport = vi.hoisted(() => ({ ready: false, send: vi.fn(), fetch: vi.fn(), nextId: 0 }));
vi.mock("../lib/media-types", async load => {
  const media = await load<typeof import("../lib/media-types")>();
  return { ...media, get isNativePreviewMediaType() {
    return transport.ready ? media.isNativePreviewMediaType : undefined;
  } };
});
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "preview-session" }) }));
vi.mock("../protocol/ws-outbox", async load => ({
  ...await load<typeof import("../protocol/ws-outbox")>(),
  createClientCommandId: () => `request-${++transport.nextId}`,
  sendClientCommandAwaitResult: transport.send,
  commandResultSucceeded: () => true,
}));
vi.mock("../protocol/api", async load => ({
  ...await load<typeof import("../protocol/api")>(),
  fetchAttachmentPreview: transport.fetch,
  attachmentRawResourceUrlWithToken: () => "blob:preview-image",
}));

const owner = "preview-owner";
const target = { artifactId: "doc", name: "doc.md", conversationId: owner };
beforeEach(() => {
  transport.ready = true;
  transport.send.mockResolvedValue({ level: "info" });
  useAppStore.setState({ conversationId: owner, conversationWorkbenchStates: {}, panelSlots: [],
    previewArtifact: null, rightPanelOpen: false, draft: "unsent" });
});
afterEach(() => {
  resetPreviewRequestScopesForTests();
  vi.clearAllMocks();
});

it("reads the same output again after its first response supplies the Markdown MIME", () => {
  const receive = (id: string, content: string) => handleArtifactEvent({
    type: "artifact_content", conversation_id: owner, artifact_id: target.artifactId,
    request_id: id, media_type: "text/markdown", content,
  });
  expect(openArtifactPreview(target)).toBe(true);
  const first = transport.send.mock.calls[0][0];
  receive(first.request_id, "# First");
  expect(useAppStore.getState().previewArtifact).toMatchObject({ content: "# First", loading: false, mediaType: "text/markdown" });
  releasePreviewScope(owner);
  useAppStore.getState().setRightStackTab("tasks");
  expect(openArtifactPreview({ ...target, mediaType: "text/markdown" })).toBe(true);
  expect(transport.send).toHaveBeenCalledTimes(2);
  const second = transport.send.mock.calls[1][0];
  expect(second).toMatchObject({ type: "read_artifact", conversation_id: owner, artifact_id: "doc", client_command_id: second.request_id });
  expect(second.request_id).not.toBe(first.request_id);
  receive(first.request_id, "stale");
  expect(useAppStore.getState().previewArtifact?.loading).toBe(true);
  receive(second.request_id, "# Again");
  expect(useAppStore.getState()).toMatchObject({ previewOwnerConversationId: owner, draft: "unsent",
    previewArtifact: { source: "artifact", content: "# Again", loading: false } });
});

it.each(["text/markdown", "image/png"])("resolves an uploaded %s with native bytes after startup", async mediaType => {
  transport.fetch.mockResolvedValue({ artifact_id: "upload", content: "uploaded", has_native: true, media_type: mediaType });
  expect(openAttachmentPreview({ artifactId: "upload", conversationId: owner })).toBe(true);
  await vi.waitFor(() => expect(useAppStore.getState().previewArtifact).toMatchObject({
    source: "attachment", content: "uploaded", loading: false, url: mediaType === "image/png" ? "blob:preview-image" : undefined,
  }));
  expect(transport.send).not.toHaveBeenCalled();
});
