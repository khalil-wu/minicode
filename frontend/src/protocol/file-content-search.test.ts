/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), directory: vi.fn(), sessionId: "captured-session" as string | null,
  runtime: null as { remoteHost?: { id: string } } | null }));
vi.mock("../desktop/runtime", () => ({ runtime: () => mocks.runtime }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => mocks.sessionId ? { sessionId: mocks.sessionId } : null }));
vi.mock("./api", () => ({ apiBase: () => "http://127.0.0.1:8000", authHeaders: (extra: object = {}) => ({ ...extra, "X-MiniCode-Token": "secret" }),
  fetchWithTimeout: mocks.directory, errorMessageFromResponseText: (body: string) => JSON.parse(body).detail,
  ApiError: class extends Error {} }));
import { fileContentSearchHostId, fileSearchNativePath, readFileSearchDirectory, searchFileContent, validFileContentSearchQuery,
  type FileContentSearchEvent } from "./file-content-search";
import type { WorkspaceFileOwner } from "../stores/types";

const owner: WorkspaceFileOwner = { scopeId: "conversation:captured", conversationId: "captured",
  executionCwd: "file:///tasks/original", browserRoot: "file:///tasks", environmentId: "original-source" };
const request = { hostId: owner.environmentId!, roots: ["file:///another/search%20%23%25"], query: "针😀", fileMask: "*.ts, !*.test.ts" };
const match: FileContentSearchEvent = { type: "match", match: { path: "file:///another/search%20%23%25/a.ts", root: request.roots[0],
  relativePath: "a.ts", line: 4, column: 3, preview: "a 针😀", matchRanges: [{ start: 2, end: 5 }] } };
const done: FileContentSearchEvent = { type: "done", limited: false };

beforeEach(() => {
  mocks.fetch.mockReset(); mocks.directory.mockReset(); mocks.sessionId = "captured-session"; mocks.runtime = null;
  vi.stubGlobal("fetch", mocks.fetch);
});
afterEach(() => vi.unstubAllGlobals());

async function collect(signal = new AbortController().signal) {
  const events: FileContentSearchEvent[] = [];
  for await (const event of searchFileContent(owner, request, signal)) events.push(event);
  return events;
}

describe("native disk search stream and original owner", () => {
  it("decodes split UTF-8 and NDJSON while retaining the captured executor and selected roots", async () => {
    const bytes = new TextEncoder().encode(`${JSON.stringify(match)}\n${JSON.stringify(done)}`);
    const response = new Response(new ReadableStream<Uint8Array>({ start(controller) {
      for (let offset = 0; offset < bytes.length; offset += 3) controller.enqueue(bytes.slice(offset, offset + 3));
      controller.close();
    } }));
    mocks.fetch.mockResolvedValue(response);
    const controller = new AbortController();
    expect(await collect(controller.signal)).toEqual([match, done]);
    const [url, options] = mocks.fetch.mock.calls[0];
    expect(new URL(String(url)).pathname).toBe("/api/workspace/browser-file-content-search");
    expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({ workspace_root: owner.executionCwd,
      session_id: "captured-session", conversation_id: owner.conversationId, environment_id: owner.environmentId });
    expect(options).toMatchObject({ method: "POST", signal: controller.signal, headers: { "content-type": "application/json", "X-MiniCode-Token": "secret" } });
    expect(JSON.parse(options.body)).toEqual(request);
    expect(JSON.parse(options.body)).not.toHaveProperty("buffers");
    expect(response.body!.locked).toBe(false);
  });

  it("closes the same reader when the consumer returns and ignores later queued rows", async () => {
    const cancelled = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify(match)}\n${JSON.stringify(done)}\n`));
    }, cancel: cancelled }));
    mocks.fetch.mockResolvedValue(response);
    const stream = searchFileContent(owner, request, new AbortController().signal);
    expect((await stream.next()).value).toEqual(match);
    await stream.return(undefined);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(response.body!.locked).toBe(false);
  });

  it("aborts the original read before another event and closes its stream", async () => {
    const cancelled = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify(match)}\n`));
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify(done)}\n`));
    }, cancel: cancelled }));
    mocks.fetch.mockResolvedValue(response);
    const controller = new AbortController();
    const stream = searchFileContent(owner, request, controller.signal);
    expect((await stream.next()).value).toEqual(match);
    controller.abort();
    await expect(stream.next()).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toHaveBeenCalledOnce();
    expect(response.body!.locked).toBe(false);
  });

  it("retains native error events and the real transport failure", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(`${JSON.stringify({ type: "error", code: "invalid-file-mask" })}\n`));
    expect(await collect()).toEqual([{ type: "error", code: "invalid-file-mask" }]);
    const failure = new Error("original Source read broke");
    const response = new Response(new ReadableStream({ start(controller) { controller.error(failure); } }));
    mocks.fetch.mockResolvedValueOnce(response);
    await expect(collect()).rejects.toBe(failure);
    expect(response.body!.locked).toBe(false);
  });

  it("rejects an incomplete response and preserves an HTTP permission rejection", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(`${JSON.stringify(match)}\n`));
    await expect(collect()).rejects.toThrow("File content search ended before completion.");
    mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ detail: "Original filesystem read denied" }), { status: 403 }));
    await expect(collect()).rejects.toThrow("Original filesystem read denied");
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it("browses a search directory through the same Source and preserves its native and URI paths", async () => {
    const directory = { directoryPath: "/another/search #%", pathUri: request.roots[0], parentPath: "/another", platform: "macos",
      entries: [{ name: ".hidden", path: "/another/search #%/.hidden", type: "directory" }] };
    mocks.directory.mockResolvedValueOnce(new Response(JSON.stringify(directory)));
    expect(await readFileSearchDirectory(owner, directory.directoryPath)).toEqual(directory);
    const url = new URL(String(mocks.directory.mock.calls[0][0]));
    expect(url.pathname).toBe("/api/workspace/browser-file-search-directory");
    expect(Object.fromEntries(url.searchParams)).toEqual({ workspace_root: owner.executionCwd, session_id: "captured-session",
      conversation_id: owner.conversationId, environment_id: owner.environmentId, path: directory.directoryPath });
  });

  it("searches detached Home without borrowing a conversation or an ambient executor", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response(`${JSON.stringify(done)}\n`));
    const home = { scopeId: "home:/chosen", conversationId: null, executionCwd: "/chosen", browserRoot: "/chosen" };
    for await (const _event of searchFileContent(home, { ...request, hostId: "local" }, new AbortController().signal)) { /* drain */ }
    const url = new URL(String(mocks.fetch.mock.calls[0][0]));
    expect(url.pathname).toBe("/api/workspace/file-content-search");
    expect(Object.fromEntries(url.searchParams)).toEqual({ workspace_root: "/chosen" });
    mocks.runtime = { remoteHost: { id: "desktop-host" } };
    expect(fileContentSearchHostId(owner)).toBe("original-source");
    expect(fileContentSearchHostId(home)).toBe("desktop-host");
  });

  it("keeps a disconnected captured owner from issuing any host request", async () => {
    mocks.sessionId = null;
    await expect(collect()).rejects.toThrow("文件工作区需要已连接的会话。");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

it("validates native UTF-16 query bounds and displays native paths without changing transport URIs", () => {
  expect(validFileContentSearchQuery("😀".repeat(128))).toBe(true);
  expect(validFileContentSearchQuery("😀".repeat(129))).toBe(false);
  for (const value of ["a\nb", "a\rb", "a\0b"]) expect(validFileContentSearchQuery(value)).toBe(false);
  expect(fileSearchNativePath("file:///tmp/a%20%23%25/%E7%94%A8%E6%88%B7")).toBe("/tmp/a #%/用户");
  expect(fileSearchNativePath("file:///C:/Users/a%20b")).toBe("C:/Users/a b");
  expect(fileSearchNativePath("file://server/share/a%23b")).toBe("//server/share/a#b");
  expect(fileSearchNativePath("C:\\Users\\a")).toBe("C:\\Users\\a");
});
