// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MigrationSettings } from "./MigrationSettings";
const mocks = vi.hoisted(() => ({
  fetch: vi.fn(),
  send: vi.fn(),
  setWorkbenchPreferences: vi.fn(() => true),
  saveDictationPreferences: vi.fn(async () => {}),
  desktopDictation: false,
}));
vi.mock("../stores", () => ({
  useAppStore: Object.assign(
    (selector: (state: { workingDirectory: string }) => unknown) => selector({ workingDirectory: "/audit" }),
    { getState: () => ({ setWorkbenchPreferences: mocks.setWorkbenchPreferences }) },
  ),
}));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: "owned-session" }) }));
vi.mock("../protocol/ws-outbox", () => ({ sendClientCommand: mocks.send }));
vi.mock("../protocol/api", () => ({ apiBase: () => "http://audit.test", authHeaders: () => ({}), fetchWithTimeout: mocks.fetch, errorMessageFromResponseText: (text: string) => text }));
vi.mock("../lib/dictation-preferences", () => ({ saveDictationPreferences: mocks.saveDictationPreferences }));
vi.mock("../desktop/runtime", () => ({ desktop: () => (mocks.desktopDictation ? { dictation: {} } : undefined) }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.desktopDictation = false;
  mocks.setWorkbenchPreferences.mockReturnValue(true);
});
it("reports missing original files while retaining the imported conversations", async () => {
  mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ count: 1, unavailable_artifacts: [{ conversation_id: "new", artifact_id: "missing", reason: "missing_bytes" }] })));
  const { container } = render(<MigrationSettings />);
  const file = new File(["fixture"], "conversation.json", { type: "application/json" });
  Object.defineProperty(file, "text", { value: async () => JSON.stringify({ schema: "minicode.conversation.export", version: 1, conversations: [{ title: "保留历史" }] }) });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
  fireEvent.click(await screen.findByRole("button", { name: "确认导入" }));
  const result = await screen.findByRole("status");
  expect(result.textContent).toContain("已导入 1 个新会话");
  expect(result.textContent).toContain("1 个附件或文件引用无法读取原文件，请重新上传");
  expect(mocks.send).toHaveBeenCalledWith({ type: "conversation.list" }, { silent: true });
});

it("W7FE3-03: rejects malformed rulers/dictationDictionary/enums/ranges, persists dictation via desktop host, and surfaces setWorkbenchPreferences failure", async () => {
  const { container } = render(<MigrationSettings />);
  const input = container.querySelector('input[type="file"]')!;
  const uploadJson = (preferences: Record<string, unknown>) => {
    const file = new File(["x"], "prefs.json", { type: "application/json" });
    Object.defineProperty(file, "text", { value: async () => JSON.stringify({ schema: "minicode.preferences", version: 1, preferences }) });
    fireEvent.change(input, { target: { files: [file] } });
  };

  for (const invalid of [
    { rulers: [null, 80] },
    { rulers: [600] },
    { dictationDictionary: [123] },
    { autoSave: "invalidMode" },
    { renderWhitespace: "bogus" },
    { lineHeightRatio: 5 },
    { autoSaveDelay: 10 },
  ]) {
    uploadJson(invalid);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "确认导入" })).toBeNull();
  }

  // Desktop mode persists dictation fields through saveDictationPreferences and editor fields through store.
  mocks.desktopDictation = true;
  uploadJson({ tabSize: 2, rulers: [80, 120], speechEnabled: true, dictationDictionary: ["MiniCode"] });
  fireEvent.click(await screen.findByRole("button", { name: "确认导入" }));
  expect((await screen.findByRole("status")).textContent).toContain("偏好配置已导入");
  expect(mocks.setWorkbenchPreferences).toHaveBeenCalledWith({ tabSize: 2, rulers: [80, 120] });
  expect(mocks.saveDictationPreferences).toHaveBeenCalledWith({ speechEnabled: true, dictationDictionary: ["MiniCode"] });

  // Storage failure from setWorkbenchPreferences must report an error instead of success.
  mocks.setWorkbenchPreferences.mockReturnValueOnce(false);
  uploadJson({ tabSize: 4 });
  fireEvent.click(await screen.findByRole("button", { name: "确认导入" }));
  expect((await screen.findByRole("alert")).textContent).toContain("无法保存编辑器设置");
});
