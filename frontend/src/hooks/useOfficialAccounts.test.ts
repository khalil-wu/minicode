/* @vitest-environment jsdom */
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notifyOfficialAccountsChanged, useOfficialAccounts } from "./useOfficialAccounts";

const api = vi.hoisted(() => ({ fetch: vi.fn(), owner: 0 }));
vi.mock("../protocol/api", async original => ({
  ...await original<typeof import("../protocol/api")>(),
  apiBase: () => "http://accounts.test", runtimeToken: () => String(api.owner),
  authHeaders: () => ({}), fetchWithTimeout: api.fetch,
}));

const account = {
  id: "agy", name: "Google", provider: "antigravity", enabled: true, can_run: true, state: "ready",
  auth: { status: "signed_in" }, runtime: { available: true },
  models: [{ id: "neon-high", name: "Gemini Neon (High)" }, { id: "neon-xhigh", name: "Gemini Neon (XHigh)" }],
};
const pending = () => {
  let finish!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { finish = resolve; });
  api.fetch.mockReturnValueOnce(response);
  return (result: unknown) => finish(Response.json(result));
};
const notifyTwice = () => { notifyOfficialAccountsChanged(); notifyOfficialAccountsChanged(); };

beforeEach(() => { api.fetch.mockReset(); api.owner += 1; });
afterEach(cleanup);

it("replaces an in-flight startup read after a connection change without duplicating reads for subscribers", async () => {
  const stale = pending();
  const latest = pending();
  const picker = renderHook(() => useOfficialAccounts(true));
  const settings = renderHook(() => useOfficialAccounts(false));
  const sibling = renderHook(() => useOfficialAccounts(true));
  expect(picker.result.current.refresh()).toBe(sibling.result.current.refresh());
  expect(api.fetch).toHaveBeenCalledTimes(1);
  await act(async () => notifyTwice());
  expect(api.fetch).toHaveBeenCalledTimes(2);
  expect(api.fetch.mock.calls[0][1].signal.aborted).toBe(true);
  expect(api.fetch.mock.calls[1][0].pathname).toBe("/api/official-agents");
  await act(async () => latest({ connections: [account], providers: [] }));
  await act(async () => stale({ connections: [], providers: [] }));
  expect(picker.result.current.modelsByConnection.agy).toEqual(account.models);
  expect(settings.result.current.connections).toEqual([account]);
  expect(sibling.result.current).toMatchObject({ loading: false, error: "" });
  expect(api.fetch).toHaveBeenCalledTimes(2);
});

it("does not let a late single-account read restore a removed connection", async () => {
  const initial = pending(), single = pending(), refreshed = pending();
  const { result } = renderHook(() => useOfficialAccounts(true));
  await act(async () => initial({ connections: [account] }));
  act(() => { void result.current.refresh(account.id); });
  expect(api.fetch.mock.calls[1][0].pathname).toBe("/api/official-agents/agy");
  await act(async () => notifyOfficialAccountsChanged());
  await act(async () => refreshed({ connections: [] }));
  await act(async () => single({ connection: account }));
  expect(result.current.connections).toEqual([]);
  expect(result.current.modelsByConnection).toEqual({});
  expect(api.fetch).toHaveBeenCalledTimes(3);
});

it("keeps a pending account write and performs one full refresh after acknowledgement", async () => {
  const initial = pending(), saved = pending(), resultAfterWrite = pending();
  const { result } = renderHook(() => useOfficialAccounts(true));
  await act(async () => initial({ connections: [account] }));
  act(() => { void result.current.verify(account.id); });
  await act(async () => notifyTwice());
  expect(api.fetch).toHaveBeenCalledTimes(2);
  expect(api.fetch.mock.calls[1][1]).toMatchObject({ method: "POST", signal: { aborted: false } });
  await act(async () => saved({ connection: account }));
  await act(async () => resultAfterWrite({ connections: [] }));
  expect(result.current.connections).toEqual([]);
  expect(api.fetch).toHaveBeenCalledTimes(3);
});

it.each(["unmounted", "different runtime"])("drops a queued refresh when its owner changes (%s)", async mode => {
  const initial = pending();
  const picker = renderHook(() => useOfficialAccounts(true));
  const settings = renderHook(() => useOfficialAccounts(false));
  await act(async () => {
    notifyTwice();
    if (mode === "unmounted") picker.unmount();
    else api.owner += 1;
  });
  await act(async () => initial({ connections: [account] }));
  expect(settings.result.current.connections).toEqual([]);
  expect(api.fetch).toHaveBeenCalledTimes(1);
});
