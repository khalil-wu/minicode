import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const file = {
  path: "报告[1].txt", content: "A", encoding: "utf8bom", content_hash: "semantic-a",
  byte_hash: "raw-bom-a", size_bytes: 4, read_only: false,
  session_id: "session-a", conversation_id: "conversation-a", environment_id: "environment-a",
  path_uri: "file:///remote/project/%E6%8A%A5%E5%91%8A%5B1%5D.txt",
};
const response = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
  status, headers: { "content-type": "application/json" },
});

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("DEV", true as never);
  vi.stubGlobal("__MINICODE_RUNTIME__", undefined);
  vi.stubGlobal("location", { protocol: "http:", host: "127.0.0.1:5173" });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("workspace encoding wire contract", () => {
  it("passes selected encoding with the original owner/path and preserves raw byte metadata", async () => {
    const fetch = vi.fn().mockResolvedValue(response(file));
    vi.stubGlobal("fetch", fetch);
    const { bindWorkspaceOwnerRuntime } = await import("./workspace-owner");
    bindWorkspaceOwnerRuntime(() => ({ session_id: "session-a", conversation_id: "conversation-a", workspace_root: "/repo" }));
    const { readWorkspaceFile } = await import("./workspace");
    const signal = new AbortController().signal;
    const result = await readWorkspaceFile("报告[1].txt", "/repo", signal, {
      session_id: "session-a", conversation_id: "conversation-a", environment_id: "environment-a", path_uri: file.path_uri,
    }, "utf8");
    expect(result).toEqual(file);
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.pathname).toBe("/api/workspace/file");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      workspace_root: "/repo", path: file.path_uri, encoding: "utf8",
      session_id: "session-a", conversation_id: "conversation-a", environment_id: "environment-a",
    });
    expect(fetch.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps old read callers compatible without an encoding query or fabricated metadata", async () => {
    const legacy = { path: "src/note.txt", content: "text", content_hash: "legacy-text" };
    const fetch = vi.fn().mockResolvedValue(response(legacy));
    vi.stubGlobal("fetch", fetch);
    const { readWorkspaceFile } = await import("./workspace");
    expect(await readWorkspaceFile("/repo/src/note.txt", "/repo")).toEqual(legacy);
    const url = new URL(fetch.mock.calls[0][0]);
    expect(Object.fromEntries(url.searchParams)).toEqual({ workspace_root: "/repo", path: "src/note.txt" });
  });

  it("writes target/source/raw CAS using snake_case and returns the actual decode-back baseline", async () => {
    const saved = { ...file, content: "?A", content_hash: "actual-semantic", byte_hash: "actual-bytes", encoding: "iso88591", size_bytes: 2 };
    const fetch = vi.fn().mockResolvedValue(response(saved));
    vi.stubGlobal("fetch", fetch);
    const { compareWriteWorkspaceFile } = await import("./workspace");
    const result = await compareWriteWorkspaceFile("报告[1].txt", "expected-semantic", "中A", "/repo", {
      session_id: "session-a", conversation_id: "conversation-a", environment_id: "environment-a", path_uri: file.path_uri,
    }, { encoding: "iso88591", sourceEncoding: "utf8bom", expectedByteHash: "expected-bytes" });
    expect(result).toEqual({ ok: true, file: saved });
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.pathname).toBe("/api/workspace/file/compare-write");
    expect(url.searchParams.get("environment_id")).toBe("environment-a");
    const request = fetch.mock.calls[0][1];
    expect(request.method).toBe("PUT");
    expect(JSON.parse(request.body)).toEqual({
      path: file.path_uri, expected_hash: "expected-semantic", content: "中A",
      encoding: "iso88591", source_encoding: "utf8bom", expected_byte_hash: "expected-bytes",
    });
  });

  it("keeps old compare-write payloads unchanged when encoding options are omitted", async () => {
    const fetch = vi.fn().mockResolvedValue(response({ path: "src/note.txt", content: "next", content_hash: "next-hash" }));
    vi.stubGlobal("fetch", fetch);
    const { compareWriteWorkspaceFile } = await import("./workspace");
    expect(await compareWriteWorkspaceFile("/repo/src/note.txt", "old", "next", "/repo")).toMatchObject({ ok: true });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ path: "src/note.txt", expected_hash: "old", content: "next" });
  });

  it.each(["actual-bytes", ""])("preserves byte-only 409 before source decoding, including missing files (%s)", async (actualBytes) => {
    // The real backend checks bytes first and cannot yet supply actual_hash here.
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ detail: {
      message: "File has changed on disk.", path: "note.txt",
      expected_byte_hash: "expected-bytes", actual_byte_hash: actualBytes,
    } }, 409)));
    const { compareWriteWorkspaceFile } = await import("./workspace");
    expect(await compareWriteWorkspaceFile("note.txt", "expected-text", "next", "/repo", undefined,
      { encoding: "utf8", sourceEncoding: "utf8", expectedByteHash: "expected-bytes" })).toEqual({
      ok: false, conflict: true, actualHash: undefined,
      expectedByteHash: "expected-bytes", actualByteHash: actualBytes, message: "File has changed on disk.",
    });
  });

  it("preserves existing semantic conflicts and does not classify unrelated 409s as file conflicts", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(response({ detail: { actual_hash: "disk-text", expected_hash: "old-text", message: "Changed text." } }, 409))
      .mockResolvedValueOnce(response({ detail: { code: "owner_conflict", message: "Original file owner is unavailable." } }, 409));
    vi.stubGlobal("fetch", fetch);
    const { compareWriteWorkspaceFile } = await import("./workspace");
    expect(await compareWriteWorkspaceFile("note.txt", "old-text", "next", "/repo")).toMatchObject({
      ok: false, conflict: true, actualHash: "disk-text", message: "Changed text.",
    });
    expect(await compareWriteWorkspaceFile("note.txt", "old-text", "next", "/repo")).toEqual({
      ok: false, conflict: false, message: "Original file owner is unavailable.",
    });
  });
});
