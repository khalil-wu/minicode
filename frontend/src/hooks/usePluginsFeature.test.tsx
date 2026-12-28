/* @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setPluginsFeatureEnabled, usePluginsFeature } from "./usePluginsFeature";

const api = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../protocol/api", () => ({ apiBase: () => "http://fixture", authHeaders: (extra = {}) => extra,
  fetchWithTimeout: api.fetch, errorMessageFromResponseText: (text: string, status: string) => text || status }));
const response = (enabled: boolean, source = "settings") => new Response(JSON.stringify({
  flags: [{ name: "plugins", source }], effective: { plugins: { enabled } },
}));

beforeEach(() => api.fetch.mockReset());
afterEach(cleanup);

it("shares a pending read and a persisted mutation across mounted consumers without restoring stale data", async () => {
  let release!: (value: Response) => void;
  api.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; })).mockResolvedValueOnce(response(false));
  const first = renderHook(() => usePluginsFeature());
  const second = renderHook(() => usePluginsFeature());
  expect(api.fetch).toHaveBeenCalledTimes(1);
  const signal = api.fetch.mock.calls[0][1].signal as AbortSignal;
  await act(async () => { await setPluginsFeatureEnabled(false); });
  expect(first.result.current.enabled).toBe(false);
  expect(second.result.current.enabled).toBe(false);
  expect(signal.aborted).toBe(true);
  expect(JSON.parse(api.fetch.mock.calls[1][1].body)).toEqual({ flags: { plugins: false } });
  await act(async () => { release(response(true)); });
  expect(first.result.current.enabled).toBe(false);
  expect(second.result.current.enabled).toBe(false);
});

it("suspends reads when all consumers are hidden and rereads once when they return", async () => {
  let release!: (value: Response) => void;
  api.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { release = resolve; })).mockResolvedValue(response(false));
  const first = renderHook(({active}) => usePluginsFeature(active), {initialProps: {active: false}});
  expect(api.fetch).not.toHaveBeenCalled();
  first.rerender({active: true});
  const second = renderHook(({active}) => usePluginsFeature(active), {initialProps: {active: true}});
  expect(api.fetch).toHaveBeenCalledTimes(1);
  const signal = api.fetch.mock.calls[0][1].signal as AbortSignal;
  first.rerender({active: false});
  expect(signal.aborted).toBe(false);
  second.rerender({active: false});
  expect(signal.aborted).toBe(true);
  act(() => window.dispatchEvent(new Event("focus")));
  expect(api.fetch).toHaveBeenCalledTimes(1);
  await act(async () => release(response(true)));
  first.rerender({active: true});
  second.rerender({active: true});
  await waitFor(() => expect(first.result.current.enabled).toBe(false));
  expect(second.result.current.enabled).toBe(false);
  expect(api.fetch).toHaveBeenCalledTimes(2);
});

it("refreshes multiple consumers with one focus request", async () => {
  api.fetch.mockResolvedValue(response(true));
  const first = renderHook(() => usePluginsFeature());
  const second = renderHook(() => usePluginsFeature());
  await waitFor(() => expect(first.result.current.enabled).toBe(true));
  expect(api.fetch).toHaveBeenCalledTimes(1);
  api.fetch.mockResolvedValue(response(false));
  act(() => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(second.result.current.enabled).toBe(false));
  expect(api.fetch).toHaveBeenCalledTimes(2);
});

it("a real feature read failure remains unknown and visible instead of pretending plugins are disabled", async () => {
  api.fetch.mockResolvedValue(new Response("Actual settings read failed", { status: 500 }));
  const result = renderHook(() => usePluginsFeature());
  await waitFor(() => expect(result.result.current.error).toBe("Actual settings read failed"));
  expect(result.result.current.enabled).toBeUndefined();
});

it("policy-owned enablement is read as locked and native focus refreshes the current value", async () => {
  api.fetch.mockResolvedValueOnce(response(true, "managed")).mockResolvedValueOnce(response(false, "env"));
  const result = renderHook(() => usePluginsFeature());
  await waitFor(() => expect(result.result.current).toMatchObject({ enabled: true, locked: true }));
  act(() => window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(result.result.current).toMatchObject({ enabled: false, locked: true }));
});
