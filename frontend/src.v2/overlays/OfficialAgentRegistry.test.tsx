/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OfficialAgentRegistry } from "./OfficialAgentRegistry";
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), open: vi.fn() }));
vi.mock("../protocol/api", async original => ({ ...await original<typeof import("../protocol/api")>(),
  apiBase: () => "http://registry.test", fetchWithTimeout: mocks.fetch }));
vi.mock("../lib/open-preferred-target", () => ({ openPreferredWebLink: mocks.open }));
const agent = { id: "acp/fixture", name: "Fixture Agent", description: "Native coding agent", version: "1.2", installation_url: "https://fixture.example/install", available: true };
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
beforeEach(() => { mocks.fetch.mockReset(); mocks.open.mockReset(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("loads the native directory only after opening and exposes unavailable reasons", async () => {
  mocks.fetch.mockImplementation(async () => response({ agents: [agent, { ...agent, id: "unavailable", name: "Unavailable Agent", available: false, unavailable_reason: "No verified build for this platform" }] }));
  const view = render(<OfficialAgentRegistry active={false} onInstalled={vi.fn()} />);
  expect(mocks.fetch).not.toHaveBeenCalled();
  view.rerender(<OfficialAgentRegistry active onInstalled={vi.fn()} />);
  await screen.findByText("No verified build for this platform");
  expect(screen.getAllByRole("button", { name: "安装", exact: true }).map(button => (button as HTMLButtonElement).disabled)).toEqual([false, true]);
  fireEvent.change(screen.getByRole("searchbox", { name: "搜索智能体目录" }), { target: { value: "search query" } });
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  expect(mocks.fetch.mock.calls[1][0].searchParams.get("query")).toBe("search query");
  expect(mocks.fetch.mock.calls.every(([, init]) => !init.method)).toBe(true);
});

it("installs only on click and reports the server connection without authenticating or starting a turn", async () => {
  let finish!: (value: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Promise<Response>(resolve => { finish = resolve; }) : response({ agents: [agent] }));
  const installed = vi.fn(); render(<OfficialAgentRegistry active onInstalled={installed} />);
  fireEvent.click(await screen.findByRole("button", { name: "安装", exact: true }));
  expect(screen.getByRole("button", { name: "正在安装…" })).toHaveProperty("disabled", true);
  const [url, init, options] = mocks.fetch.mock.calls[1];
  expect(url.pathname).toBe("/api/official-agents/registry/acp%2Ffixture/install");
  expect(init.body).toBeUndefined(); expect(options.timeoutMs).toBe(1200000);
  await act(async () => finish(response({ connection: { id: "installed-connection" } })));
  expect(installed).toHaveBeenCalledExactlyOnceWith({ id: "installed-connection" });
  expect(screen.getByRole("status").textContent).toBe("已安装。请验证连接并按智能体要求登录。");
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
});

it("W5FE2-05: keeps in-flight install alive across accordion collapse, preserves search query, and aborts only on unmount", async () => {
  let finish!: (value: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Promise<Response>(resolve => { finish = resolve; }) : response({ agents: [agent] }));
  const installed = vi.fn(), view = render(<OfficialAgentRegistry active onInstalled={installed} />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "authored query" } });
  fireEvent.click(await screen.findByRole("button", { name: "安装", exact: true }));
  const signal = mocks.fetch.mock.calls.find(([, init]) => init?.method === "POST")![1].signal;
  view.rerender(<OfficialAgentRegistry active={false} onInstalled={installed} />);
  expect(signal.aborted).toBe(false);
  await act(async () => finish(response({ connection: { id: "installed-while-collapsed" } })));
  expect(installed).toHaveBeenCalledExactlyOnceWith({ id: "installed-while-collapsed" });
  view.rerender(<OfficialAgentRegistry active onInstalled={installed} />);
  expect(screen.getByRole("searchbox")).toHaveProperty("value", "authored query");

  // Unmounting aborts any newly started in-flight install
  let finishSecond!: (value: Response) => void;
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? new Promise<Response>(resolve => { finishSecond = resolve; }) : response({ agents: [agent] }));
  fireEvent.click(await screen.findByRole("button", { name: "安装", exact: true }));
  const secondSignal = mocks.fetch.mock.calls.filter(([, init]) => init?.method === "POST").at(-1)![1].signal;
  view.unmount();
  expect(secondSignal.aborted).toBe(true);
  await act(async () => finishSecond(response({ connection: { id: "after-unmount" } })));
  expect(installed).toHaveBeenCalledTimes(1);
});

it("keeps installation errors visible and permits an explicit retry", async () => {
  mocks.fetch.mockImplementation(async (_url, init) => init?.method === "POST"
    ? response({ detail: "Package checksum did not match" }, 422) : response({ agents: [agent] }));
  render(<OfficialAgentRegistry active onInstalled={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "安装", exact: true }));
  expect((await screen.findByRole("alert")).textContent).toBe("Package checksum did not match");
  expect(screen.getByRole("button", { name: "安装", exact: true })).toHaveProperty("disabled", false);
});
