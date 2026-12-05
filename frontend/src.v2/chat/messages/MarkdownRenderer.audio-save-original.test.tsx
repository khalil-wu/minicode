/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { useAppStore } from "../../stores";
import { bindWorkspaceOwnerRuntime } from "../../protocol/workspace-owner";
import type { WorkspaceFileOwner } from "../../stores/types";

const { socket, save, toast } = vi.hoisted(() => {
  vi.stubGlobal("__MINICODE_RUNTIME__", { runtimeToken: "audio-save-original-fixture-token" });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}), text: async () => "" })));
  return { socket: { sessionId: "audio-save-original-session" }, save: vi.fn(async () => true), toast: vi.fn() };
});
vi.mock("../../hooks/useWebSocket", () => ({ getWebSocket: () => socket }));
vi.mock("../../lib/save-blob", () => ({ saveBlobFile: save }));
vi.mock("../../overlays/ToastContainer", () => ({ pushToast: toast }));
vi.mock("mermaid", () => ({ default: { initialize: vi.fn(), registerLayoutLoaders: vi.fn(), render: vi.fn() } }));

const startedAt = 1_700_000_000_000;
const bytes = new Blob([new Uint8Array([82, 73, 70, 70, 0, 255, 17])], { type: "audio/wav" });
const browserOwner: WorkspaceFileOwner = { scopeId: "audio-browser-owner", conversationId: "audio-original-owner",
  executionCwd: "/executor", browserRoot: "/workspace", environmentId: "audio-original-host" };

beforeEach(() => {
  vi.stubGlobal("__MINICODE_RUNTIME__", { runtimeToken: "audio-save-original-fixture-token" });
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, json: async () => ({}), text: async () => "", blob: async () => bytes })));
  bindWorkspaceOwnerRuntime(() => ({ session_id: socket.sessionId,
    conversation_id: useAppStore.getState().conversationId ?? "", workspace_root: useAppStore.getState().workingDirectory }));
  useAppStore.setState({ conversationId: "audio-original-owner", workingDirectory: "/workspace", isConnected: true });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  save.mockClear(); toast.mockClear();
  socket.sessionId = "audio-save-original-session";
  bindWorkspaceOwnerRuntime(() => undefined);
  useAppStore.setState({ conversationId: null, activeConversationDraftId: null, workingDirectory: "", isConnected: false });
});

function ready(element: HTMLAudioElement) {
  Object.defineProperty(element, "duration", { configurable: true, value: 12 });
  fireEvent.loadedMetadata(element);
  element.currentTime = 3.5;
  fireEvent.timeUpdate(element);
}

function saveCopy(filename = "sample.wav") {
  fireEvent.click(screen.getByRole("button", { name: `${filename} 的更多选项` }));
  fireEvent.click(screen.getByRole("menuitem", { name: "保存副本…" }));
}

describe("Markdown audio original-byte saving", () => {
  it("refreshes the workspace request before expiry and on repeated saves after expiry without replacing playback", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    const view = render(<MarkdownRenderer content="![音频](/workspace/sample.wav)" workspaceRoot="/workspace"
      conversationId="audio-original-owner" />);
    const audio = view.container.querySelector("audio")!;
    const playbackSrc = audio.src;
    const playbackExpiry = Number(new URL(playbackSrc).searchParams.get("raw_token")!.split(".")[0]);
    ready(audio);
    act(() => useAppStore.setState({ conversationId: "unrelated-active-owner" }));
    const fetch = vi.fn(async (raw: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(raw));
      const expiry = Number(url.searchParams.get("raw_token")?.split(".")[0]);
      const headers = new Headers(init?.headers);
      const fresh = headers.get("X-MiniCode-Token") === "audio-save-original-fixture-token"
        && expiry > Math.floor(Date.now() / 1000);
      return { ok: fresh, status: fresh ? 200 : 401, statusText: "Unauthorized", text: async () => "Unauthorized", blob: async () => bytes };
    });
    vi.stubGlobal("fetch", fetch);
    for (const elapsed of [2_000, 301_000, 302_000]) {
      clock.mockReturnValue(startedAt + elapsed);
      saveCopy();
      await waitFor(() => expect(save).toHaveBeenCalledTimes(fetch.mock.calls.length));
      expect(save).toHaveBeenLastCalledWith(bytes, "sample.wav");
      const request = new URL(String(fetch.mock.calls.at(-1)![0]));
      expect(request.pathname).toBe("/api/workspace/raw");
      expect(Object.fromEntries(request.searchParams)).toMatchObject({ path: "sample.wav", workspace_root: "/workspace",
        session_id: "audio-save-original-session", conversation_id: "audio-original-owner" });
      expect(Number(request.searchParams.get("raw_token")!.split(".")[0])).toBeGreaterThan(playbackExpiry);
      expect(view.container.querySelector("audio")).toBe(audio);
      expect(audio.src).toBe(playbackSrc);
      expect(audio.currentTime).toBe(3.5);
      expect(view.container.querySelector("[data-markdown-audio]")?.getAttribute("data-status")).toBe("ready");
    }
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(toast).not.toHaveBeenCalled();
  });

  it("uses the authenticated conversation original reader with the exact execution owner and decoded path", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    const view = render(<MarkdownRenderer content="![音频](</workspace/声音 %23.wav>)" workspaceRoot="/workspace"
      fileOwner={browserOwner} />);
    const audio = view.container.querySelector("audio")!;
    const playback = new URL(audio.src);
    ready(audio);
    const fetch = vi.fn(async (_raw: string | URL | Request, _init?: RequestInit) => ({ ok: true, blob: async () => bytes }));
    vi.stubGlobal("fetch", fetch);
    clock.mockReturnValue(startedAt + 301_000);
    saveCopy("声音 #.wav");
    await waitFor(() => expect(save).toHaveBeenCalledWith(bytes, "声音 #.wav"));
    const [raw, init] = fetch.mock.calls[0];
    const request = new URL(String(raw));
    expect(request.pathname).toBe("/api/workspace/browser-raw");
    expect(Object.fromEntries(request.searchParams)).toEqual({ session_id: "audio-save-original-session",
      conversation_id: browserOwner.conversationId, execution_cwd: browserOwner.executionCwd,
      environment_id: browserOwner.environmentId, path: playback.searchParams.get("path") });
    expect(new Headers(init?.headers).get("X-MiniCode-Token")).toBe("audio-save-original-fixture-token");
    expect(view.container.querySelector("audio")).toBe(audio);
    expect(audio.src).toBe(playback.href);
    expect(audio.currentTime).toBe(3.5);
  });

  it("keeps a home file unowned while refreshing its authorized original request", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(startedAt);
    const view = render(<MarkdownRenderer content="![音频](/workspace/sample.wav)" workspaceRoot="/workspace"
      fileOwner={{ ...browserOwner, scopeId: "home:/workspace", conversationId: null }} />);
    const audio = view.container.querySelector("audio")!;
    ready(audio);
    const fetch = vi.fn(async (_raw: string | URL | Request, _init?: RequestInit) => ({ ok: true, blob: async () => bytes }));
    vi.stubGlobal("fetch", fetch);
    clock.mockReturnValue(startedAt + 301_000);
    saveCopy();
    await waitFor(() => expect(save).toHaveBeenCalledWith(bytes, "sample.wav"));
    const [raw, init] = fetch.mock.calls[0];
    const request = new URL(String(raw));
    expect(request.pathname).toBe("/api/workspace/raw");
    expect(request.searchParams.get("path")).toBe("sample.wav");
    expect(request.searchParams.has("conversation_id")).toBe(false);
    expect(request.searchParams.has("session_id")).toBe(false);
    expect(new Headers(init?.headers).get("X-MiniCode-Token")).toBe("audio-save-original-fixture-token");
  });

  it("still saves inline audio bytes with their MIME extension", async () => {
    const data = "data:audio/wav;base64,UklGRg==";
    const view = render(<MarkdownRenderer content={`![音频](${data} "tone")`} />);
    const audio = view.container.querySelector("audio")!;
    ready(audio);
    const fetch = vi.fn(async (_raw: string) => ({ ok: true, blob: async () => bytes }));
    vi.stubGlobal("fetch", fetch);
    saveCopy("tone");
    await waitFor(() => expect(save).toHaveBeenCalledWith(bytes, "tone.wav"));
    expect(fetch).toHaveBeenCalledExactlyOnceWith(data);
    expect(audio.src).toBe(data);
    expect(audio.currentTime).toBe(3.5);
  });

  it.each([401, 403])("keeps an authorization rejection (%i) failed on repeat and preserves the player", async status => {
    const view = render(<MarkdownRenderer content="![音频](/workspace/sample.wav)" workspaceRoot="/workspace"
      fileOwner={browserOwner} />);
    const audio = view.container.querySelector("audio")!;
    const src = audio.src;
    ready(audio);
    const fetch = vi.fn(async () => ({ ok: false, status, statusText: "Forbidden", text: async () => "Access revoked" }));
    vi.stubGlobal("fetch", fetch);
    for (let count = 1; count <= 2; count++) {
      saveCopy();
      await waitFor(() => expect(toast).toHaveBeenCalledTimes(count));
      expect(toast).toHaveBeenLastCalledWith(expect.any(String), "error");
    }
    expect(save).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(view.container.querySelector("audio")).toBe(audio);
    expect(audio.src).toBe(src);
    expect(audio.currentTime).toBe(3.5);
    expect(view.container.querySelector("[data-markdown-audio]")?.getAttribute("data-status")).toBe("ready");
  });

  it("discards a pending original from an unmounted owner and saves only the replacement owner's bytes", async () => {
    const view = render(<MarkdownRenderer content="![音频](/workspace/sample.wav)" workspaceRoot="/workspace"
      fileOwner={browserOwner} />);
    const previous = view.container.querySelector("audio")!;
    ready(previous);
    let release!: (blob: Blob) => void;
    const original = new Promise<Blob>(resolve => { release = resolve; });
    const nextBytes = new Blob([new Uint8Array([78, 69, 88, 84])], { type: "audio/wav" });
    const fetch = vi.fn(async (raw: string | URL | Request) => ({ ok: true, blob: () =>
      new URL(String(raw)).searchParams.get("conversation_id") === browserOwner.conversationId ? original : Promise.resolve(nextBytes) }));
    vi.stubGlobal("fetch", fetch);
    saveCopy();
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    view.rerender(<MarkdownRenderer content="![音频](/workspace/sample.wav)" workspaceRoot="/workspace"
      fileOwner={{ ...browserOwner, conversationId: "replacement-audio-owner" }} />);
    const next = view.container.querySelector("audio")!;
    expect(next).not.toBe(previous);
    await act(async () => { release(bytes); await original; });
    expect(save).not.toHaveBeenCalled();
    ready(next);
    saveCopy();
    await waitFor(() => expect(save).toHaveBeenCalledWith(nextBytes, "sample.wav"));
    expect(save).toHaveBeenCalledOnce();
    expect(new URL(String(fetch.mock.calls[1][0])).searchParams.get("conversation_id")).toBe("replacement-audio-owner");
  });
});
