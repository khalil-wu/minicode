/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { useAppStore } from "../../stores";
import { LanguageProvider } from "../../i18n";
import { bindWorkspaceOwnerRuntime } from "../../protocol/workspace-owner";
import type { WorkspaceFileOwner } from "../../stores/types";

const { socket, copy, save } = vi.hoisted(() => {
  vi.stubGlobal("__MINICODE_RUNTIME__", { runtimeToken: "markdown-media-fixture-token" });
  return { socket: { sessionId: "markdown-media-session" }, copy: vi.fn(async () => true), save: vi.fn(async () => true) };
});
vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => socket }));
vi.mock("../../lib/clipboard", async original => ({ ...(await original<object>()), copyText: copy }));
vi.mock("../../lib/save-blob", () => ({ saveBlobFile: save }));
vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn() } }));

beforeEach(() => {
  vi.stubGlobal("__MINICODE_RUNTIME__", { runtimeToken: "markdown-media-fixture-token" });
  bindWorkspaceOwnerRuntime(() => ({ session_id: socket.sessionId,
    conversation_id: useAppStore.getState().conversationId ?? "", workspace_root: useAppStore.getState().workingDirectory }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  copy.mockClear(); save.mockClear();
  socket.sessionId = "markdown-media-session";
  bindWorkspaceOwnerRuntime(() => undefined);
  useAppStore.setState({ conversationId: null, activeConversationDraftId: null, workingDirectory: "", remoteImagePolicy: "ask", allowedRemoteImageDomains: [], isConnected: false });
});

function localAudio(content = "![音频](/workspace/sample.wav)\n\n![PNG](/workspace/pixel.png)") {
  useAppStore.setState({ conversationId: "media-owner", workingDirectory: "/workspace", isConnected: true });
  return render(<MarkdownRenderer content={content} workspaceRoot="/workspace" conversationId="media-owner" />);
}

function loaded(element: HTMLAudioElement, duration = 61.2) {
  Object.defineProperty(element, "duration", { configurable: true, value: duration });
  fireEvent.loadedMetadata(element);
}

describe("native Markdown audio", () => {
  it("routes absolute WAV through the same signed workspace owner while PNG remains an image", () => {
    const view = localAudio();
    const audio = view.container.querySelector("audio")!;
    const src = new URL(audio.src);
    expect(src.pathname).toBe("/api/workspace/raw");
    expect(src.searchParams.get("path")).toBe("sample.wav");
    expect(src.searchParams.get("workspace_root")).toBe("/workspace");
    expect(audio.preload).toBe("metadata");
    expect(view.container.querySelector("img[alt='音频']")).toBeNull();
    expect(view.container.querySelector("img[alt='PNG']")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "在预览中打开 音频" })).toBeNull();
    expect(view.container.querySelector("[data-markdown-audio]")?.getAttribute("data-status")).toBe("loading");
    loaded(audio);
    expect(screen.getByText("1:01", { exact: false }).textContent).toBe("0:00 / 1:01");
    expect(screen.getByRole("slider").getAttribute("max")).toBe("61.2");
  });

  it("uses the audio element for play, pause, time updates and seek", async () => {
    const view = localAudio("![音频](/workspace/sample.wav)");
    const audio = view.container.querySelector("audio")!;
    loaded(audio, 10);
    let paused = true;
    Object.defineProperty(audio, "paused", { configurable: true, get: () => paused });
    const play = vi.spyOn(audio, "play").mockImplementation(async () => { paused = false; fireEvent.play(audio); });
    const pause = vi.spyOn(audio, "pause").mockImplementation(() => { paused = true; fireEvent.pause(audio); });
    fireEvent.click(screen.getByRole("button", { name: "播放 sample.wav" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "暂停 sample.wav" })).toBeTruthy());
    expect(play).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "暂停 sample.wav" }));
    expect(pause).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole("slider"), { target: { value: "3.5" } });
    expect(audio.currentTime).toBe(3.5);
    audio.currentTime = 6;
    fireEvent.timeUpdate(audio);
    expect(screen.getByText("0:06 / 0:10")).toBeTruthy();
    fireEvent.ended(audio);
    expect(screen.getByRole("button", { name: "播放 sample.wav" })).toBeTruthy();
  });

  it("offers only the native copy-path and save-copy actions, and preserves exact bytes", async () => {
    const view = localAudio("![音频](/workspace/sample.wav)");
    loaded(view.container.querySelector("audio")!, 1);
    const bytes = new Blob([new Uint8Array([82, 73, 70, 70])], { type: "audio/wav" });
    const fetch = vi.fn(async (_url: string) => ({ ok: true, blob: async () => bytes }));
    vi.stubGlobal("fetch", fetch);
    fireEvent.click(screen.getByRole("button", { name: "sample.wav 的更多选项" }));
    const menu = screen.getByRole("menu");
    expect(within(menu).getAllByRole("menuitem").map(item => item.textContent)).toEqual(["复制路径", "保存副本…"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "复制路径" }));
    expect(copy).toHaveBeenCalledWith("/workspace/sample.wav", "路径");
    fireEvent.click(screen.getByRole("button", { name: "sample.wav 的更多选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "保存副本…" }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(bytes, "sample.wav"));
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("path")).toBe("sample.wav");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "sample.wav 的更多选项" }));
  });

  it.each(["outside", "disabled"])("does not request audio for an %s local resource", scenario => {
    useAppStore.setState({ conversationId: "media-owner", workingDirectory: "/workspace", isConnected: true });
    const src = scenario === "outside" ? "/other/secret.wav" : "/workspace/sample.wav";
    const view = render(<MarkdownRenderer content={`![音频](${src})`} workspaceRoot="/workspace"
      conversationId="media-owner" allowPlayableMedia={scenario !== "disabled"} />);
    expect(view.container.querySelector("audio, img")).toBeNull();
    expect(screen.getByText("音频不可用")).toBeTruthy();
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("keeps ordinary HTTPS audio extensions within remote image consent", () => {
    useAppStore.setState({ remoteImagePolicy: "ask" });
    const view = render(<MarkdownRenderer content="![remote](https://assets.example/sample.mp3)" />);
    expect(view.container.querySelector("audio, img")).toBeNull();
    expect(screen.getByRole("button", { name: "加载图片" })).toBeTruthy();
    act(() => useAppStore.setState({ remoteImagePolicy: "allow" }));
    expect(view.container.querySelector("audio")).toBeNull();
    expect(view.container.querySelector("img")?.getAttribute("src")).toBe("https://assets.example/sample.mp3");
  });

  it("renders safe audio data with the native localized label and excludes copy-path", () => {
    const source = "data:audio/wav;base64,UklGRg==";
    const view = localAudio(`![](${source})`);
    const audio = view.container.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe(source);
    loaded(audio, 1);
    expect(screen.getByRole("button", { name: "播放 音频" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "音频 的更多选项" }));
    expect(screen.queryByRole("menuitem", { name: "复制路径" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "保存副本…" })).toBeTruthy();
    view.rerender(<MarkdownRenderer content={`![](${source})`} allowPlayableMedia={false} />);
    expect(view.container.querySelector("audio, img")).toBeNull();
    expect(screen.getByText("音频不可用")).toBeTruthy();
  });

  it("has an unavailable state on decode error and resets media state for a new owner/source", () => {
    const view = localAudio("![音频](/workspace/sample.wav)");
    const previous = view.container.querySelector("audio")!;
    loaded(previous, 1);
    fireEvent.error(previous);
    expect(view.container.querySelector("audio, img")).toBeNull();
    expect(screen.getByText("音频不可用")).toBeTruthy();
    view.rerender(<MarkdownRenderer content="![音频](/workspace/next.wav)" workspaceRoot="/workspace" conversationId="next-owner" />);
    const next = view.container.querySelector("audio")!;
    expect(next).not.toBe(previous);
    expect(next.getAttribute("src")).toContain("next.wav");
    expect(view.container.querySelector("[data-markdown-audio]")?.getAttribute("data-status")).toBe("loading");
    loaded(next, Number.POSITIVE_INFINITY);
    expect(screen.getByRole("slider").hasAttribute("disabled")).toBe(true);
  });

  it("preserves the audio element, signed source and progress through a locale change after the signing second", () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    useAppStore.setState({ conversationId: "media-owner", workingDirectory: "/workspace", isConnected: true });
    const fileOwner: WorkspaceFileOwner = { scopeId: "conversation:media-owner", conversationId: "media-owner",
      executionCwd: "/workspace", browserRoot: "/workspace", environmentId: "audio-host" };
    const content = "![音频](/workspace/sample.wav)";
    const view = render(<LanguageProvider locale="zh-CN"><MarkdownRenderer content={content} workspaceRoot="/workspace"
      conversationId="media-owner" fileOwner={fileOwner} /></LanguageProvider>);
    const audio = view.container.querySelector("audio")!;
    const src = audio.src;
    expect(new URL(src).searchParams.get("raw_token")).toMatch(/^1700000300\./);
    loaded(audio, 10);
    audio.currentTime = 3.5;
    fireEvent.timeUpdate(audio);
    fireEvent.play(audio);
    clock.mockReturnValue(1_700_000_002_000);
    view.rerender(<LanguageProvider locale="en-US"><MarkdownRenderer content={content} workspaceRoot="/workspace"
      conversationId="media-owner" fileOwner={{ ...fileOwner }} /></LanguageProvider>);
    expect(view.container.querySelector("audio")).toBe(audio);
    expect(audio.src).toBe(src);
    expect(audio.currentTime).toBe(3.5);
    expect(screen.getByRole("button", { name: "Pause sample.wav" })).toBeTruthy();
    expect(screen.getByText("0:03 / 0:10")).toBeTruthy();
    view.rerender(<LanguageProvider locale="zh-CN"><MarkdownRenderer content={content} workspaceRoot="/workspace"
      conversationId="media-owner" fileOwner={{ ...fileOwner }} /></LanguageProvider>);
    expect(view.container.querySelector("audio")).toBe(audio);
    expect(audio.src).toBe(src);
    expect(screen.getByRole("button", { name: "暂停 sample.wav" })).toBeTruthy();
  });

  it("renews scoped authorization on session and connection updates while retaining the explicit message owner", () => {
    const view = localAudio("![音频](/workspace/sample.wav)");
    const previous = view.container.querySelector("audio")!;
    loaded(previous, 10);
    previous.currentTime = 4;
    act(() => useAppStore.setState({ conversationId: "unrelated-active-owner" }));
    expect(view.container.querySelector("audio")).toBe(previous);
    act(() => { socket.sessionId = "next-media-session"; useAppStore.setState({ isConnected: true }); });
    const renewed = view.container.querySelector("audio")!;
    expect(renewed).not.toBe(previous);
    expect(Object.fromEntries(new URL(renewed.src).searchParams)).toMatchObject({
      session_id: "next-media-session", conversation_id: "media-owner", path: "sample.wav", workspace_root: "/workspace",
    });
    expect(renewed.currentTime).toBe(0);
    loaded(renewed, 10);
    renewed.currentTime = 5;
    act(() => useAppStore.setState({ isConnected: false }));
    const disconnected = view.container.querySelector("audio")!;
    expect(disconnected).not.toBe(renewed);
    expect(disconnected.currentTime).toBe(0);
    act(() => useAppStore.setState({ isConnected: true }));
    const reconnected = view.container.querySelector("audio")!;
    expect(reconnected).not.toBe(disconnected);
    expect(new URL(reconnected.src).searchParams.get("session_id")).toBe("next-media-session");
    expect(new URL(reconnected.src).searchParams.get("conversation_id")).toBe("media-owner");
  });

  it.each([
    { change: "conversation", patch: { conversationId: "next-file-owner" }, parameter: "conversation_id", expected: "next-file-owner" },
    { change: "execution directory", patch: { executionCwd: "/next-executor" }, parameter: "execution_cwd", expected: "/next-executor" },
    { change: "environment", patch: { environmentId: "next-host" }, parameter: "environment_id", expected: "next-host" },
  ])("renews file-owned audio when its $change changes", ({ patch, parameter, expected }) => {
    useAppStore.setState({ conversationId: "unrelated-active-owner", workingDirectory: "/workspace", isConnected: true });
    const fileOwner: WorkspaceFileOwner = { scopeId: "audio-browser", conversationId: "file-owner", executionCwd: "/executor",
      browserRoot: "/workspace", environmentId: "audio-host" };
    const content = "![音频](/workspace/sample.wav)";
    const view = render(<MarkdownRenderer content={content} workspaceRoot="/workspace" fileOwner={fileOwner} />);
    const previous = view.container.querySelector("audio")!;
    loaded(previous, 10);
    previous.currentTime = 4;
    view.rerender(<MarkdownRenderer content={content} workspaceRoot="/workspace" fileOwner={{ ...fileOwner, ...patch }} />);
    const next = view.container.querySelector("audio")!;
    expect(next).not.toBe(previous);
    expect(next.currentTime).toBe(0);
    const src = new URL(next.src);
    expect(src.pathname).toBe("/api/workspace/browser-raw");
    expect(src.searchParams.get(parameter)).toBe(expected);
    expect(src.searchParams.get("conversation_id")).not.toBe("unrelated-active-owner");
  });

  it("updates implicit workspace and conversation ownership without keeping an old resource", () => {
    useAppStore.setState({ conversationId: "media-owner", workingDirectory: "/workspace", isConnected: true });
    const view = render(<MarkdownRenderer content="![音频](/workspace/sample.wav)" />);
    const previous = view.container.querySelector("audio")!;
    loaded(previous, 10);
    previous.currentTime = 4;
    act(() => useAppStore.setState({ conversationId: "next-owner" }));
    const next = view.container.querySelector("audio")!;
    expect(next).not.toBe(previous);
    expect(new URL(next.src).searchParams.get("conversation_id")).toBe("next-owner");
    act(() => useAppStore.setState({ workingDirectory: "/other-workspace" }));
    expect(view.container.querySelector("audio")).toBeNull();
    expect(screen.getByText("音频不可用")).toBeTruthy();
    view.rerender(<MarkdownRenderer content="![音频](/other-workspace/next.wav)" />);
    expect(Object.fromEntries(new URL(view.container.querySelector("audio")!.src).searchParams)).toMatchObject({
      conversation_id: "next-owner", workspace_root: "/other-workspace", path: "next.wav",
    });
  });

  it("keeps hook order through PNG to WAV to PNG and playable policy changes", () => {
    const view = localAudio("![resource](/workspace/pixel.png)");
    expect(view.container.querySelector("audio")).toBeNull();
    expect(view.container.querySelector("img[alt='resource']")).toBeTruthy();
    view.rerender(<MarkdownRenderer content="![resource](/workspace/sample.wav)" workspaceRoot="/workspace" conversationId="media-owner" />);
    const audio = view.container.querySelector("audio")!;
    loaded(audio, 10);
    audio.currentTime = 4;
    view.rerender(<MarkdownRenderer content="![resource](/workspace/sample.wav)" workspaceRoot="/workspace" conversationId="media-owner" allowPlayableMedia={false} />);
    expect(view.container.querySelector("audio, img")).toBeNull();
    expect(screen.getByText("音频不可用")).toBeTruthy();
    view.rerender(<MarkdownRenderer content="![resource](/workspace/sample.wav)" workspaceRoot="/workspace" conversationId="media-owner" />);
    expect(view.container.querySelector("audio")).not.toBe(audio);
    expect(view.container.querySelector("audio")!.currentTime).toBe(0);
    view.rerender(<MarkdownRenderer content="![resource](/workspace/pixel.png)" workspaceRoot="/workspace" conversationId="media-owner" />);
    expect(view.container.querySelector("audio")).toBeNull();
    expect(view.container.querySelector("img[alt='resource']")).toBeTruthy();
  });
});
