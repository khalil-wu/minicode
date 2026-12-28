// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { folderFileCountQuery } from "./folder-file-count";

const mocks = vi.hoisted(() => ({ count: vi.fn<(folderPath: string) => Promise<number | null>>() }));
vi.mock("../desktop/runtime", () => ({ desktop: () => ({ attachments: { countFolderFiles: mocks.count } }) }));

let sequence = 0;
const query = () => folderFileCountQuery("/query-folder/" + ++sequence);
beforeEach(() => { mocks.count.mockReset(); vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] }); vi.setSystemTime(new Date("2026-11-15T00:00:00Z")); });
afterEach(() => { vi.useRealTimers(); });

it("shares one in-flight native request by path and reuses its result for 30 seconds", async () => {
  let resolve!: (count: number | null) => void;
  const nativeRequest = new Promise<number | null>(done => { resolve = done; });
  mocks.count.mockReturnValueOnce(nativeRequest).mockResolvedValue(11);
  const path = "/same-folder/" + ++sequence, firstQuery = folderFileCountQuery(path), secondQuery = folderFileCountQuery(path);
  expect(secondQuery).toBe(firstQuery);
  const changed = vi.fn(); const unsubscribe = firstQuery.subscribe(changed);
  const first = firstQuery.fetch(), second = secondQuery.fetch();
  expect(first).toBe(second); expect(mocks.count).toHaveBeenCalledExactlyOnceWith(path);
  resolve(7); await expect(first).resolves.toBe(7);
  const snapshot = firstQuery.getSnapshot();
  expect(firstQuery.getSnapshot()).toBe(snapshot); expect(snapshot.data).toBe(7); expect(changed).toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(29_999);
  await expect(secondQuery.fetch()).resolves.toBe(7); expect(mocks.count).toHaveBeenCalledOnce();
  unsubscribe(); changed.mockClear();
  await vi.advanceTimersByTimeAsync(1);
  await expect(firstQuery.fetch()).resolves.toBe(11); expect(mocks.count).toHaveBeenCalledTimes(2);
  expect(changed).not.toHaveBeenCalled();
});

it("caches null as a real result and keeps different folder paths independent", async () => {
  const first = query(), second = query();
  mocks.count.mockResolvedValueOnce(null).mockResolvedValueOnce(4);
  await expect(first.fetch()).resolves.toBeNull(); await expect(second.fetch()).resolves.toBe(4);
  expect(first.getSnapshot()).toEqual({ data: null, error: null, failureReason: null, failureCount: 0 });
  await vi.advanceTimersByTimeAsync(29_999);
  await expect(first.fetch()).resolves.toBeNull(); await expect(second.fetch()).resolves.toBe(4);
  expect(mocks.count).toHaveBeenCalledTimes(2);
});

it("retries transient native failures after 1, 2 and 4 seconds and retains the final original error", async () => {
  const error = new Error("EIO: native directory read failed"), folder = query();
  mocks.count.mockRejectedValue(error);
  const request = folder.fetch(), rejection = expect(request).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(999); expect(mocks.count).toHaveBeenCalledOnce();
  expect(folder.getSnapshot()).toMatchObject({ data: undefined, error: null, failureCount: 1, failureReason: error });
  await vi.advanceTimersByTimeAsync(1); expect(mocks.count).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_999); expect(mocks.count).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1); expect(mocks.count).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(3_999); expect(mocks.count).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1); await rejection; expect(mocks.count).toHaveBeenCalledTimes(4);
  expect(folder.getSnapshot()).toEqual({ data: undefined, error, failureReason: error, failureCount: 4 });
});

it.each([408, 425, 429, 500, 599])("retries native status %i and clears the failure state on success", async status => {
  const error = Object.assign(new Error("native transient failure"), { status }), folder = query();
  mocks.count.mockRejectedValueOnce(error).mockResolvedValueOnce(5);
  const request = folder.fetch(); await vi.advanceTimersByTimeAsync(1_000);
  await expect(request).resolves.toBe(5); expect(mocks.count).toHaveBeenCalledTimes(2);
  expect(folder.getSnapshot()).toEqual({ data: 5, error: null, failureReason: null, failureCount: 0 });
});

it.each([400, 401, 403, 404, 422, 600])("rejects native status %i without retrying or replacing the error", async status => {
  const error = Object.assign(new Error("native request refused"), { status }), folder = query();
  mocks.count.mockRejectedValue(error);
  await expect(folder.fetch()).rejects.toBe(error); await vi.advanceTimersByTimeAsync(8_000);
  expect(mocks.count).toHaveBeenCalledOnce(); expect(folder.getSnapshot().failureCount).toBe(1);
  expect(folder.getSnapshot().error).toBe(error); expect(folder.getSnapshot().failureReason).toBe(error);
});

it("starts later requests with fresh failure counters and retains only actual earlier successful data", async () => {
  const error = Object.assign(new Error("native directory refused"), { status: 403 }), folder = query();
  mocks.count.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValueOnce(2);
  await expect(folder.fetch()).rejects.toBe(error);
  const retry = folder.fetch();
  expect(folder.getSnapshot()).toEqual({ data: undefined, error: null, failureReason: null, failureCount: 0 });
  await expect(retry).rejects.toBe(error); expect(folder.getSnapshot().failureCount).toBe(1);
  await expect(folder.fetch()).resolves.toBe(2);
  await vi.advanceTimersByTimeAsync(30_000);
  mocks.count.mockRejectedValueOnce(error).mockResolvedValueOnce(3);
  await expect(folder.fetch()).rejects.toBe(error);
  expect(folder.getSnapshot()).toEqual({ data: 2, error, failureReason: error, failureCount: 1 });
  const next = folder.fetch();
  expect(folder.getSnapshot()).toEqual({ data: 2, error, failureReason: null, failureCount: 0 });
  await expect(next).resolves.toBe(3);
  expect(folder.getSnapshot()).toEqual({ data: 3, error: null, failureReason: null, failureCount: 0 });
});

it("keeps an observed entry and collects it five minutes after the last observer leaves", async () => {
  const path = "/gc-observed/" + ++sequence, folder = folderFileCountQuery(path);
  mocks.count.mockResolvedValue(2);
  const first = folder.subscribe(() => {}), second = folder.subscribe(() => {});
  await folder.fetch(); first();
  await vi.advanceTimersByTimeAsync(300_000); expect(folderFileCountQuery(path)).toBe(folder);
  second(); await vi.advanceTimersByTimeAsync(299_999); expect(folderFileCountQuery(path)).toBe(folder);
  const resubscribe = folder.subscribe(() => {});
  await vi.advanceTimersByTimeAsync(300_000); expect(folderFileCountQuery(path)).toBe(folder);
  resubscribe(); await vi.advanceTimersByTimeAsync(300_000);
  const replacement = folderFileCountQuery(path);
  expect(replacement).not.toBe(folder); expect(replacement.getSnapshot().data).toBeUndefined();
});

it("retains an already started metadata request through unmount and starts GC again after it settles", async () => {
  const path = "/gc-in-flight/" + ++sequence, folder = folderFileCountQuery(path);
  let resolve!: (count: number | null) => void;
  mocks.count.mockReturnValue(new Promise<number | null>(done => { resolve = done; }));
  const unsubscribe = folder.subscribe(() => {}), request = folder.fetch(); unsubscribe();
  await vi.advanceTimersByTimeAsync(300_000);
  expect(folderFileCountQuery(path)).toBe(folder); expect(mocks.count).toHaveBeenCalledOnce();
  resolve(7); await expect(request).resolves.toBe(7);
  await vi.advanceTimersByTimeAsync(299_999); expect(folderFileCountQuery(path)).toBe(folder);
  await vi.advanceTimersByTimeAsync(1); expect(folderFileCountQuery(path)).not.toBe(folder);
});

it("stops subsequent retries on last unsubscribe without hiding the real rejected metadata result", async () => {
  const error = new Error("EIO: original native failure"), folder = query();
  mocks.count.mockRejectedValue(error);
  const unsubscribe = folder.subscribe(() => {}), request = folder.fetch(), rejection = expect(request).rejects.toBe(error);
  await vi.advanceTimersByTimeAsync(999); expect(folder.getSnapshot().failureCount).toBe(1);
  unsubscribe(); await vi.advanceTimersByTimeAsync(1); await rejection;
  expect(mocks.count).toHaveBeenCalledOnce();
  expect(folder.getSnapshot()).toEqual({ data: undefined, error, failureReason: error, failureCount: 2 });
});

it("resumes the existing retry when a new hover fetch observes the same in-flight entry", async () => {
  const error = new Error("EIO: original native failure"), folder = query();
  mocks.count.mockRejectedValueOnce(error).mockResolvedValueOnce(8);
  const unsubscribe = folder.subscribe(() => {}), request = folder.fetch();
  await vi.advanceTimersByTimeAsync(999); unsubscribe();
  const unsubscribeAgain = folder.subscribe(() => {}), resumed = folder.fetch();
  expect(resumed).toBe(request); await vi.advanceTimersByTimeAsync(1);
  await expect(resumed).resolves.toBe(8); expect(mocks.count).toHaveBeenCalledTimes(2);
  expect(folder.getSnapshot()).toEqual({ data: 8, error: null, failureReason: null, failureCount: 0 });
  unsubscribeAgain();
});

it("W10SELF-05: scopes folder file count cache entries by active remote host id", async () => {
  const sharedPath = "/shared/workspace/src";
  try {
    window.__MINICODE_RUNTIME__ = {
      remoteHost: { id: "ssh-host-a", displayName: "Host A", kind: "ssh", platform: "linux", home: "/home/a", generation: "1" },
    };
    const hostAQuery = folderFileCountQuery(sharedPath);
    mocks.count.mockResolvedValueOnce(11);
    await expect(hostAQuery.fetch()).resolves.toBe(11);

    window.__MINICODE_RUNTIME__ = {
      remoteHost: { id: "ssh-host-b", displayName: "Host B", kind: "ssh", platform: "linux", home: "/home/b", generation: "1" },
    };
    const hostBQuery = folderFileCountQuery(sharedPath);
    expect(hostBQuery).not.toBe(hostAQuery);
    mocks.count.mockResolvedValueOnce(22);
    await expect(hostBQuery.fetch()).resolves.toBe(22);
    expect(hostAQuery.getSnapshot().data).toBe(11);
    expect(hostBQuery.getSnapshot().data).toBe(22);
  } finally {
    window.__MINICODE_RUNTIME__ = undefined;
  }
});
