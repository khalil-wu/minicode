/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pushToast } from "./ToastContainer";
import { FeatureFlagsTab } from "./FeatureFlagsTab";

vi.mock("./ToastContainer", () => ({
  pushToast: vi.fn(),
}));

vi.mock("../protocol/api", () => ({
  apiBase: () => "http://test.local",
  authHeaders: (headers?: HeadersInit) => headers ?? {},
  fetchWithTimeout: (url: string, init?: RequestInit) => fetch(url, init),
  errorMessageFromResponseText: (text: string, fallback: string) => text || fallback,
}));

vi.mock("../protocol/ws-outbox", () => ({
  sendClientCommand: vi.fn(),
}));

describe("FeatureFlagsTab loading", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("boom")));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("shows initial load errors inline without noisy startup toasts", async () => {
    render(<FeatureFlagsTab />);

    expect(await screen.findByText("功能开关加载失败。")).toBeTruthy();
    expect(screen.getByText("boom")).toBeTruthy();
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("keeps manual retries visible with a toast", async () => {
    render(<FeatureFlagsTab />);
    await screen.findByText("功能开关加载失败。");
    vi.mocked(pushToast).mockClear();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitFor(() => expect(pushToast).toHaveBeenCalledWith("功能开关加载失败：boom", "error"));
  });

  it("uses one compact state control without duplicate metadata", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        flags: [{ name: "reactive_compact", default: true, enabled: true, source: "default", override: null }],
      }),
      text: async () => "",
    }));

    render(<FeatureFlagsTab />);

    expect(await screen.findByText("响应式上下文压缩")).toBeTruthy();
    expect((screen.getByLabelText("覆盖 响应式上下文压缩") as HTMLSelectElement).value).toBe("default");
    expect(screen.queryByText("default", { selector: "span" })).toBeNull();
    expect(screen.queryByText(/reactive_compact · default on/)).toBeNull();
    expect(screen.queryByText("Local overrides for experimental runtime and UI surfaces. Environment variables still win.")).toBeNull();
  });

  it("shows the authoritative managed value and prevents an ineffective policy write", async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ flags: [{ name: "reactive_compact", default: true, enabled: false, source: "managed", override: true, managed_value: false }] }), text: async () => "" });
    vi.stubGlobal("fetch", fetch);
    render(<FeatureFlagsTab />);
    await screen.findByText("响应式上下文压缩");
    const control = screen.getByLabelText("覆盖 响应式上下文压缩");
    expect(control).toHaveProperty("disabled", true);
    expect(control).toHaveProperty("value", "default");
    expect(screen.getByRole("button", { name: "覆盖 响应式上下文压缩，当前：受管理 · 关闭" })).toHaveProperty("disabled", true);
    fireEvent.change(control, { target: { value: "on" } });
    expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });

  it("aborts a hidden page read and reads afresh without an obsolete load clearing its pending state", async () => {
    let settleOld!: (response: Response) => void;
    let settleNew!: (response: Response) => void;
    const fetchMock = vi.fn().mockImplementationOnce(() => new Promise<Response>(resolve => { settleOld = resolve; }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { settleNew = resolve; }));
    vi.stubGlobal("fetch", fetchMock);
    const view = render(<FeatureFlagsTab />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;
    view.rerender(<FeatureFlagsTab active={false} />);
    expect(signal.aborted).toBe(true);
    view.rerender(<FeatureFlagsTab active />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await act(async () => settleOld(new Response(JSON.stringify({ flags: [{ name: "obsolete_flag", enabled: true, default: true }] }))));
    expect(screen.queryByText("obsolete flag")).toBeNull();
    expect(screen.getByRole("button", { name: "刷新功能开关" })).toHaveProperty("disabled", true);
    await act(async () => settleNew(new Response(JSON.stringify({ flags: [{ name: "reactive_compact", default: true, enabled: false, source: "default", override: false }] }))));
    expect(screen.getByLabelText("覆盖 响应式上下文压缩")).toHaveProperty("value", "off");
    expect(screen.getByRole("button", { name: "刷新功能开关" })).toHaveProperty("disabled", false);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("F-FEATURE-FLAG-SURFACE-ROW-CASCADE: leaves flattened card border, background, radius, and overflow to the settings stylesheet", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        flags: [{ name: "reactive_compact", default: true, enabled: true, source: "default", override: null }],
      }),
      text: async () => "",
    }));

    const { container } = render(<FeatureFlagsTab />);
    await screen.findByText("响应式上下文压缩");

    const card = container.querySelector(".settings-card.feature-flag-list") as HTMLElement | null;
    expect(card).toBeTruthy();
    expect(card!.style.border).toBe("");
    expect(card!.style.borderRadius).toBe("");
    expect(card!.style.background).toBe("");
    expect(card!.style.overflow).toBe("");
  });

});
