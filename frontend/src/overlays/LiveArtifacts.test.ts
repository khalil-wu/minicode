/* @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ChatMessage } from "../stores/types";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { collectLiveArtifacts, LiveArtifacts } from "./LiveArtifacts";
import * as conversationResources from "../protocol/conversation-resources";
import * as wsMod from "../hooks/useWebSocket";

afterEach(cleanup);

const message = (overrides: Partial<ChatMessage> = {}): ChatMessage => ({
  id: "assistant-live",
  role: "assistant",
  content: "",
  timestamp: 100,
  artifacts: [],
  blocks: [{
    type: "tool_call",
    record: {
      id: "browser-live",
      name: "browser_control",
      args: { action: "screenshot" },
      status: "success",
      resultKind: "browser",
      artifactId: "shot-live",
      artifactKind: "browser_screenshot",
      artifactMediaType: "IMAGE/PNG; charset=binary",
      artifactBytes: 4096,
      displaySummary: "Browser screenshot",
      startedAt: 100,
      finishedAt: 101,
    },
  }],
  ...overrides,
});

describe("LiveArtifacts projection", () => {
  it("does not collect a closed gallery across 32 frames and reads the current history when opened", () => {
    let reads = 0;
    const messages = Array.from({ length: 256 }, (_, index) => {
      const entry = message({ id: `gallery-perf-${index}`, blocks: [] });
      Object.defineProperty(entry, "artifacts", { get: () => { reads += 1; return []; } });
      return entry;
    });
    useAppStore.setState({ liveArtifactsOpen: false, conversationId: "gallery-perf-owner", messages });
    render(createElement(LiveArtifacts));
    for (let index = 0; index < 32; index++) act(() => {
      useAppStore.setState({ messages: [...messages, message({ id: "gallery-tail", content: `frame-${index}`, blocks: [] })] });
    });
    console.info("PERF", JSON.stringify({ scenario: "closed-artifact-gallery", historyMessages: 256, frames: 32, closedArtifactReads: reads }));
    expect(reads).toBe(0);
    act(() => useAppStore.setState({ liveArtifactsOpen: true }));
    expect(reads).toBeGreaterThanOrEqual(256);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("does not retain an empty execution-output filter in the normal gallery", () => {
    useAppStore.setState({ liveArtifactsOpen: true, conversationId: "owner", messages: [], isConnected: false });
    render(createElement(LiveArtifacts));
    fireEvent.click(screen.getByRole("button", { name: /^实时制品类型，当前：/ }));
    expect(screen.getByRole("listbox", { name: "实时制品类型", exact: true })).toBeTruthy();
    expect(screen.queryByRole("option", { name: "执行结果", exact: true })).toBeNull();
    expect(screen.getByRole("option", { name: "全部类型", exact: true })).toBeTruthy();
  });
  it.each(["Script completed", "Script yielded", "Script running", "Script failed", "Script cancelled"])(
    "keeps the producer status %s in tool evidence instead of the normal gallery",
    (summary) => {
      const messages = [message({
        artifacts: [{ artifactId: "execution-output", kind: "text", summary }],
        blocks: [{ type: "tool_call", record: {
          id: "execution-call", name: "tool_wait", args: {}, status: "success", artifactId: "execution-output",
          artifactKind: "text", displaySummary: summary, startedAt: 100,
        } }],
      })];
      const original = JSON.stringify(messages);
      expect(collectLiveArtifacts(messages, "conversation-execution")).toEqual([]);
      expect(JSON.stringify(messages)).toBe(original);
    },
  );

  it("does not promote orchestration text to a file because its summary resembles a filename", () => {
    expect(collectLiveArtifacts([message({
      artifacts: [{ artifactId: "execution-output", kind: "text", summary: "Script completed.txt" }],
      blocks: [{ type: "tool_call", record: {
        id: "execution-call", name: "tool_exec", args: {}, status: "success", artifactId: "execution-output", displaySummary: "Script completed", startedAt: 100,
      } }],
    })], "conversation-execution")).toEqual([]);
  });

  it("projects browser screenshots as owner-scoped images", () => {
    const [artifact] = collectLiveArtifacts([message()], "conversation-live");
    expect(artifact).toMatchObject({
      artifactId: "shot-live",
      kind: "image",
      mediaType: "image/png",
      summary: "Browser screenshot",
      conversationId: "conversation-live",
      url: undefined,
    });
  });

  it("merges a sparse transcript artifact with its tool record", () => {
    const [artifact] = collectLiveArtifacts([message({
      artifacts: [{
        artifactId: "shot-live",
        kind: "artifact" as never,
        summary: " ",
      }],
    })], "conversation-live");
    expect(artifact.kind).toBe("image");
    expect(artifact.mediaType).toBe("image/png");
    expect(artifact.bytes).toBe(4096);
    expect(artifact.url).toBeUndefined();
  });

  it("projects browser screenshots from legacy toolCalls when blocks are absent", () => {
    const legacyMessage = Object.assign(message({ blocks: undefined }), {
      toolCalls: [{
        id: "browser-legacy-live",
        name: "browser_control",
        args: { action: "screenshot" },
        status: "success",
        artifactId: "legacy-shot-live",
        artifactKind: "browser_screenshot",
        artifactMediaType: "image/png",
        displaySummary: "浏览器截图",
      }],
    }) as ChatMessage;

    const [artifact] = collectLiveArtifacts([legacyMessage], "conversation-live", "session-live");
    expect(artifact).toMatchObject({
      artifactId: "legacy-shot-live",
      kind: "image",
      mediaType: "image/png",
      summary: "浏览器截图",
    });
  });

  it("keeps an existing signed URL when the socket handle is unavailable", () => {
    const [artifact] = collectLiveArtifacts([message({
      artifacts: [{
        artifactId: "shot-live",
        kind: "image",
        summary: "saved",
        mediaType: "image/png",
        url: "https://assets.example/saved.png",
      }],
    })], "conversation-live", "");
    expect(artifact.url).toBe("https://assets.example/saved.png");
  });

  it("keeps the same artifact id isolated by the caller's conversation owner", () => {
    const first = collectLiveArtifacts([message()], "conversation-one")[0];
    const second = collectLiveArtifacts([message()], "conversation-two")[0];

    expect(first).toMatchObject({ artifactId: "shot-live", conversationId: "conversation-one" });
    expect(second).toMatchObject({ artifactId: "shot-live", conversationId: "conversation-two" });
    expect(first.conversationId).not.toBe(second.conversationId);
  });

  it("FE8-11: merges paginated backend resources, resets filters across conversations, and localizes LiveArtifacts in en-US", async () => {
    const wsSpy = vi.spyOn(wsMod, "getWebSocket").mockReturnValue({ sessionId: "sess-live-1" } as never);
    const fetchSpy = vi.spyOn(conversationResources, "fetchConversationResources")
      .mockResolvedValueOnce({
        conversation_id: "conv-a",
        workspace_root: "/proj",
        total: 2,
        has_more: true,
        after: "res-1",
        items: [{
          id: "artifact:hist-1",
          artifact_id: "hist-1",
          source: "artifact",
          kind: "file",
          name: "historical-report.md",
          media_type: "text/markdown",
          size_bytes: 512,
          occurred_at: 1700000000,
          execution_result: false,
          message_id: "msg-old-1",
          conversation_id: "conv-a",
          workspace_root: "/proj",
        }],
      })
      .mockResolvedValueOnce({
        conversation_id: "conv-a",
        workspace_root: "/proj",
        total: 2,
        has_more: false,
        after: "res-2",
        items: [{
          id: "artifact:hist-2",
          artifact_id: "hist-2",
          source: "artifact",
          kind: "code",
          name: "older-script.py",
          media_type: "text/x-python",
          size_bytes: 256,
          occurred_at: 1700000001,
          execution_result: false,
          message_id: "msg-old-2",
          conversation_id: "conv-a",
          workspace_root: "/proj",
        }],
      })
      .mockResolvedValue({
        conversation_id: "conv-b",
        workspace_root: "/proj",
        total: 0,
        has_more: false,
        after: "",
        items: [],
      });

    try {
      useAppStore.setState({
        liveArtifactsOpen: true,
        isConnected: true,
        pendingConversationSwitchId: null,
        conversationId: "conv-a",
        conversations: [
          { id: "conv-a", title: "A", updatedAt: "", executionCwd: "/proj" },
          { id: "conv-b", title: "B", updatedAt: "", executionCwd: "/proj" },
        ],
        messages: [message()],
      });

      const view = render(createElement(LanguageProvider, { locale: "en-US" }, createElement(LiveArtifacts)));
      expect(await screen.findByText("historical-report.md")).toBeTruthy();
      expect(screen.getByText("Browser screenshot")).toBeTruthy();
      expect(screen.getByRole("heading", { name: "Live artifacts" })).toBeTruthy();
      expect(view.container.textContent).not.toMatch(/[\u4e00-\u9fff]/);

      // Pagination loads older backend resources.
      fireEvent.click(screen.getByRole("button", { name: "Load more historical resources" }));
      expect(await screen.findByText("older-script.py")).toBeTruthy();

      // Apply search filter and verify switching conversation resets filter state cleanly.
      const search = screen.getByRole("textbox", { name: "Search live artifacts" }) as HTMLInputElement;
      fireEvent.change(search, { target: { value: "historical" } });
      expect(search.value).toBe("historical");
      act(() => useAppStore.setState({ conversationId: "conv-b", messages: [] }));
      await waitFor(() => expect(search.value).toBe(""));
    } finally {
      wsSpy.mockRestore();
      fetchSpy.mockRestore();
    }
  });
});
