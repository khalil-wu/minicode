// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { ChatContextCard } from "../chat/ChatContextCard";
import { LiveArtifacts } from "../overlays/LiveArtifacts";
import { handleArtifactEvent } from "../chat/artifact-events";
import { resetPreviewRequestScopesForTests } from "../chat/preview-request-scope";

vi.hoisted(() => {
  (globalThis as unknown as { __MINICODE_RUNTIME__: object }).__MINICODE_RUNTIME__ = { runtimeToken: "test-resource-runtime-token" };
  Object.defineProperty(window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) });
});
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "current-session" }) }));

const artifact = { artifactId: "signed-resource", kind: "image" as const, mediaType: "image/png", summary: "Signed image" };
beforeEach(() => {
  resetPreviewRequestScopesForTests();
  useAppStore.setState({
    conversationId: "resource-owner", isConnected: true, workingDirectory: "C:/owner", liveArtifactsOpen: true,
    contextCardCollapsed: false, rightPanelOpen: false, previewArtifact: null, previewOwnerConversationId: null,
    messages: [{ id: "assistant-image", role: "assistant", content: "", timestamp: 1, artifacts: [artifact] }],
    subagents: [], backgroundTasks: [], terminalSessions: [], turnDiffs: {},
    gitChanges: { workingTree: [], staged: [], untracked: [], loading: false },
  });
});
afterEach(() => { cleanup(); resetPreviewRequestScopesForTests(); vi.restoreAllMocks(); });

describe("real artifact image consumers after signed resource expiry", () => {
  it("re-signs gallery resources on retry without resetting the new request", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    render(<LiveArtifacts />);
    const resource = () => new URL(screen.getByRole("img").getAttribute("src")!);
    expect(resource().searchParams.get("asset_token")!.split(".")[0]).toBe("1300");
    clock.mockReturnValue(1_301_000);
    fireEvent.error(screen.getByRole("img"));
    fireEvent.error(screen.getByRole("img"));
    fireEvent.click(screen.getByRole("button", { name: /重试/ }));
    expect(resource().searchParams.get("asset_token")!.split(".")[0]).toBe("1601");
    expect(resource().searchParams.get("conversation_id")).toBe("resource-owner");
    expect(resource().searchParams.get("session_id")).toBe("current-session");
    expect(resource().searchParams.get("preview_retry")).toBe("2");
  });

  it("re-signs the actual context preview after its generated image thumbnail expires", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    useAppStore.setState({ messages: [{ id: "assistant-image", role: "assistant", content: "", timestamp: 1,
      isStreaming: true, artifacts: [] }] });
    expect(handleArtifactEvent({ type: "artifact.preview", conversation_id: "resource-owner", message_id: "assistant-image",
      artifact_id: artifact.artifactId, kind: "image", media_type: artifact.mediaType, summary: artifact.summary,
      source: "image_generation" }, "resource-owner")).toBe(true);
    expect(useAppStore.getState().messages[0].artifacts?.[0]).toMatchObject({
      artifactId: artifact.artifactId, source: "image_generation", mediaType: artifact.mediaType,
    });

    const { rerender } = render(<ChatContextCard />);
    const row = screen.getByRole("button", { name: "查看生成文件：" + artifact.summary });
    const thumbnail = screen.getByRole("img", { name: artifact.summary });
    expect(new URL(thumbnail.getAttribute("src")!).searchParams.get("asset_token")!.split(".")[0]).toBe("1300");
    fireEvent.click(row);
    const initialPreview = useAppStore.getState().previewArtifact!;
    expect(new URL(initialPreview.url!).searchParams.get("asset_token")!.split(".")[0]).toBe("1300");

    clock.mockReturnValue(1_301_000);
    fireEvent.error(thumbnail);
    expect(within(row).queryByRole("img")).toBeNull();
    expect(row.querySelector("svg")).not.toBeNull();
    expect(screen.queryByRole("button", { name: /重试/ })).toBeNull();
    fireEvent.click(row);

    const renewedPreview = useAppStore.getState().previewArtifact!;
    expect(renewedPreview).not.toBe(initialPreview);
    expect(renewedPreview).toMatchObject({ artifactId: artifact.artifactId, source: "artifact", mediaType: artifact.mediaType,
      loading: false, loadedAt: 1_301_000 });
    const resource = new URL(renewedPreview.url!);
    expect(resource.searchParams.get("asset_token")!.split(".")[0]).toBe("1601");
    expect(resource.searchParams.get("conversation_id")).toBe("resource-owner");
    expect(resource.searchParams.get("session_id")).toBe("current-session");
    expect(useAppStore.getState()).toMatchObject({ previewOwnerConversationId: "resource-owner", rightStackTab: "preview" });
    rerender(<ChatContextCard />);
    expect(useAppStore.getState().previewArtifact).toBe(renewedPreview);
  });
});
