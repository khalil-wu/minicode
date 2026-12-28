// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ list: vi.fn(), onChanged: vi.fn(), unsubscribe: vi.fn() }));
vi.mock("../protocol/settings-host", () => ({
  currentSettingsHost: () => ({ id: "local", displayName: "Local", kind: "local" }), listSettingsHosts: mocks.list,
}));
vi.mock("../desktop/runtime", () => ({ desktop: () => ({ connections: { onChanged: mocks.onChanged } }) }));
import { useSettingsHost, useSettingsHostStore } from "./useSettingsHost";

const local = { id: "local", displayName: "Local", kind: "local" as const };
const remote = { id: "ssh-lab", displayName: "Lab host", kind: "ssh" as const };
beforeEach(() => {
  mocks.unsubscribe.mockReset();
  mocks.onChanged.mockReset().mockReturnValue(mocks.unsubscribe);
  mocks.list.mockReset().mockResolvedValue([local, remote]);
  useSettingsHostStore.setState({ selectedHostId: "local", hosts: [local], error: "" });
});
afterEach(cleanup);

it("shares the selected settings host across active and hidden settings pages", async () => {
  const personalization = renderHook(() => useSettingsHost(true));
  const config = renderHook(() => useSettingsHost(false));
  await waitFor(() => expect(personalization.result.current.hosts).toEqual([local, remote]));
  act(() => personalization.result.current.selectHost(remote.id));
  expect(config.result.current.hostId).toBe(remote.id);
  expect(config.result.current.selectedHost).toEqual(remote);
  expect(mocks.list).toHaveBeenCalledOnce();
  expect(mocks.onChanged).toHaveBeenCalledOnce();
});

it("resolves an unavailable selection to local without losing the raw selection and restores it on reconnection", async () => {
  const view = renderHook(() => useSettingsHost(true));
  await waitFor(() => expect(view.result.current.hosts).toHaveLength(2));
  act(() => view.result.current.selectHost(remote.id));
  mocks.list.mockResolvedValue([local]);
  await act(async () => { mocks.onChanged.mock.calls[0][0]([]); });
  await waitFor(() => expect(view.result.current.hostId).toBe(local.id));
  expect(useSettingsHostStore.getState().selectedHostId).toBe(remote.id);
  mocks.list.mockResolvedValue([local, remote]);
  await act(async () => { mocks.onChanged.mock.calls[0][0]([remote]); });
  await waitFor(() => expect(view.result.current.hostId).toBe(remote.id));
  expect(useSettingsHostStore.getState().selectedHostId).toBe(remote.id);
});

it("loads and subscribes only while visible and retains the selected owner and actual listing error", async () => {
  const view = renderHook(({ active }) => useSettingsHost(active), { initialProps: { active: false } });
  expect(mocks.list).not.toHaveBeenCalled();
  expect(mocks.onChanged).not.toHaveBeenCalled();
  view.rerender({ active: true });
  await waitFor(() => expect(view.result.current.hosts).toHaveLength(2));
  act(() => view.result.current.selectHost(remote.id));
  view.rerender({ active: false });
  expect(mocks.unsubscribe).toHaveBeenCalledOnce();
  mocks.list.mockRejectedValue(new Error("Connected host listing failed"));
  view.rerender({ active: true });
  await waitFor(() => expect(view.result.current.error).toBe("Connected host listing failed"));
  expect(view.result.current.hostId).toBe(remote.id);
  expect(view.result.current.hosts).toEqual([local, remote]);
  view.unmount();
  expect(mocks.unsubscribe).toHaveBeenCalledTimes(2);
});
