/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

const file = { path: "note.txt", content: "中文", encoding: "gbk", byte_hash: "raw-gbk", content_hash: "unicode-text", size_bytes: 4 };
const response = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
  status, headers: { "content-type": "application/json" },
});

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("DEV", true as never);
  delete window.__MINICODE_RUNTIME__;
  vi.stubGlobal("__MINICODE_RUNTIME__", undefined);
});
afterEach(() => {
  delete window.__MINICODE_RUNTIME__;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function loadRuntime(owner?: { session_id: string; conversation_id: string; workspace_root: string }) {
  const { bindWorkspaceOwnerRuntime } = await import("../protocol/workspace-owner");
  bindWorkspaceOwnerRuntime(() => owner);
  return import("./runtime");
}

describe("desktop encoding read forwarding", () => {
  it("forwards encoding/guess options to desktop fallback and preserves its byte metadata", async () => {
    const result = { ...file, guessed_encoding: "gb18030", read_only: false };
    const readFile = vi.fn().mockResolvedValue(result);
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { readFile } } as never };
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const { fsReadFileInfo } = await loadRuntime();
    const options = { encoding: "gbk", autoGuessEncoding: true };
    expect(await fsReadFileInfo("/repo/note.txt", options)).toBe(result);
    expect(readFile).toHaveBeenCalledWith("/repo/note.txt", options);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps old desktop reads compatible without inventing an encoding option", async () => {
    const readFile = vi.fn().mockResolvedValue(file);
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { readFile } } as never };
    const { fsReadFileInfo } = await loadRuntime();
    expect(await fsReadFileInfo("/repo/note.txt")).toBe(file);
    expect(readFile).toHaveBeenCalledWith("/repo/note.txt");
  });

  it("uses the owning API and forwards only its implemented encoding query", async () => {
    const readFile = vi.fn();
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { readFile } } as never };
    const fetch = vi.fn().mockResolvedValue(response(file));
    vi.stubGlobal("fetch", fetch);
    const { fsReadFileInfo } = await loadRuntime({ session_id: "session-a", conversation_id: "conversation-a", workspace_root: "/repo" });
    expect(await fsReadFileInfo("/repo/note.txt", { encoding: "gbk", autoGuessEncoding: true })).toEqual(file);
    expect(readFile).not.toHaveBeenCalled();
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.pathname).toBe("/api/workspace/file");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      workspace_root: "/repo", path: "note.txt", encoding: "gbk", session_id: "session-a", conversation_id: "conversation-a",
    });
    expect(url.searchParams.has("autoGuessEncoding")).toBe(false);
    expect(url.searchParams.has("auto_guess_encoding")).toBe(false);
    expect(url.searchParams.has("guessed_encoding")).toBe(false);
  });

  it("routes a conversation without a complete session owner through the API", async () => {
    const readFile = vi.fn();
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { readFile } } as never };
    const fetch = vi.fn().mockResolvedValue(response({ ...file, encoding: "utf16le" }));
    vi.stubGlobal("fetch", fetch);
    const { fsReadFileInfo } = await loadRuntime({ session_id: "", conversation_id: "conversation-a", workspace_root: "/repo" });
    expect(await fsReadFileInfo("/repo/note.txt", { encoding: "utf16le" })).toMatchObject({ encoding: "utf16le" });
    expect(readFile).not.toHaveBeenCalled();
    expect(Object.fromEntries(new URL(fetch.mock.calls[0][0]).searchParams)).toEqual({ workspace_root: "/repo", path: "note.txt", encoding: "utf16le" });
  });

  it("allows owner-backed browser reads while reporting no fallback when desktop is absent", async () => {
    const fetch = vi.fn().mockResolvedValue(response(file));
    vi.stubGlobal("fetch", fetch);
    const { fsReadFileInfo } = await loadRuntime({ session_id: "session-a", conversation_id: "conversation-a", workspace_root: "/repo" });
    expect(await fsReadFileInfo("note.txt", { encoding: "gbk" })).toEqual(file);
    const { bindWorkspaceOwnerRuntime } = await import("../protocol/workspace-owner");
    bindWorkspaceOwnerRuntime(() => undefined);
    expect(await fsReadFileInfo("note.txt", { encoding: "gbk" })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("propagates API admission failures without falling back to a different file authority", async () => {
    const readFile = vi.fn().mockResolvedValue(file);
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { readFile } } as never };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ detail: "Original executor sandbox is unavailable." }, 503)));
    const { fsReadFileInfo } = await loadRuntime({ session_id: "session-a", conversation_id: "conversation-a", workspace_root: "/repo" });
    await expect(fsReadFileInfo("note.txt", { encoding: "gbk" })).rejects.toMatchObject({
      name: "ApiError", status: 503, message: "Original executor sandbox is unavailable.",
    });
    expect(readFile).not.toHaveBeenCalled();
  });

  it("propagates desktop decoding failures without reporting a successful encoding change", async () => {
    const failure = new Error("Unsupported text encoding: unknown");
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { readFile: vi.fn().mockRejectedValue(failure) } } as never };
    const { fsReadFileInfo } = await loadRuntime();
    await expect(fsReadFileInfo("note.txt", { encoding: "unknown" })).rejects.toBe(failure);
  });
});
