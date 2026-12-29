/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../overlays/ToastContainer", () => ({ pushToast: vi.fn() }));

import { onEmbeddedBrowserSettingsChanged, pickWorkspaceDirectory, trustWorkspace, fsListTreeResult, fsSearchFiles, openPath, ptyClear, ptyList, ptyRestart, ptySnapshot, ptySpawn, revealPath } from "./runtime";
import { pushToast } from "../overlays/ToastContainer";

const spawn = vi.fn();
const list = vi.fn();
const snapshot = vi.fn();
const restart = vi.fn();
const clear = vi.fn();

describe("desktop browser settings events", () => {
  afterEach(() => { delete window.__MINICODE_RUNTIME__; });

  it("uses an optional settings subscription without hiding older preload reads", () => {
    const emit = vi.fn();
    window.__MINICODE_RUNTIME__ = { desktop: {} as never };
    expect(onEmbeddedBrowserSettingsChanged(emit)).toBeUndefined();
    window.__MINICODE_RUNTIME__ = { desktop: { embeddedBrowser: { getSettings: vi.fn() } } as never };
    expect(onEmbeddedBrowserSettingsChanged(emit)).toBeUndefined();
    const unsubscribe = vi.fn();
    const subscribe = vi.fn(() => unsubscribe);
    window.__MINICODE_RUNTIME__ = { desktop: { embeddedBrowser: { onSettingsChanged: subscribe } } as never };
    expect(onEmbeddedBrowserSettingsChanged(emit)).toBe(unsubscribe);
    expect(subscribe).toHaveBeenCalledExactlyOnceWith(emit);
  });
});

describe("desktop filesystem error projection", () => {
  afterEach(() => { delete window.__MINICODE_RUNTIME__; });

  it("propagates a workspace trust persistence failure to the requesting UI boundary", async () => {
    const failure = new Error("EPERM: rename trusted_workspaces.json");
    window.__MINICODE_RUNTIME__ = { desktop: { trustWorkspace: vi.fn().mockRejectedValue(failure) } as never };
    await expect(trustWorkspace("C:/workspace")).rejects.toBe(failure);
  });

  it("propagates a tree read failure instead of returning an empty workspace", async () => {
    const failure = new Error("Directory is outside the trusted workspace.");
    window.__MINICODE_RUNTIME__ = {
      desktop: { fs: { listTree: vi.fn().mockRejectedValue(failure) } } as never,
    };
    await expect(fsListTreeResult("C:/private")).rejects.toBe(failure);
  });

  it("propagates a search failure to every caller", async () => {
    const failure = new Error("Search service unavailable");
    window.__MINICODE_RUNTIME__ = {
      desktop: { fs: { searchFiles: vi.fn().mockRejectedValue(failure) } } as never,
    };
    await expect(fsSearchFiles("C:/repo", "file")).rejects.toBe(failure);
  });
});

describe("desktop file search before a conversation starts", () => {
  afterEach(() => { delete window.__MINICODE_RUNTIME__; });

  it("requests both files and folders for composer mentions", async () => {
    const results = [
      { path: "src/demo", name: "demo", kind: "folder", score: 1000 },
      { path: "src/demo.ts", name: "demo.ts", kind: "file", score: 797 },
    ];
    const searchFiles = vi.fn().mockResolvedValue({ results: results.slice(1) });
    const searchFilesByKind = vi.fn().mockResolvedValue({ results });
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { searchFiles, searchFilesByKind } } as never };

    await expect(fsSearchFiles("C:/repo", "demo", 10, "all")).resolves.toEqual(results);
    expect(searchFilesByKind).toHaveBeenCalledExactlyOnceWith("C:/repo", "demo", 10, "all");
    expect(searchFiles).not.toHaveBeenCalled();
  });

  it("retains the original file search for preloads without kind support", async () => {
    const searchFiles = vi.fn().mockResolvedValue([{ path: "src/demo.ts" }]);
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { searchFiles } } as never };

    await expect(fsSearchFiles("C:/repo", "demo", 10, "all")).resolves.toEqual([
      { path: "src/demo.ts", name: "demo.ts", kind: "file" },
    ]);
    expect(searchFiles).toHaveBeenCalledExactlyOnceWith("C:/repo", "demo", 10);
  });
});

describe("desktop PTY owner normalization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true },
        pty: {
          spawn,
          list,
          snapshot,
          restart,
          clear,
        },
      } as never,
    };
  });

  afterEach(() => {
    delete window.__MINICODE_RUNTIME__;
  });

  it("filters list results to the requested conversation owner", async () => {
    list.mockResolvedValue([
      { session_id: "term_owned", conversation_id: "conv_owned", shell: "pwsh", cwd: "C:/owned" },
      { session_id: "term_other", conversation_id: "conv_other", shell: "pwsh", cwd: "C:/other" },
      { session_id: "term_missing", shell: "pwsh", cwd: "C:/missing" },
    ]);

    await expect(ptyList("conv_owned")).resolves.toMatchObject([
      { sessionId: "term_owned", conversationId: "conv_owned" },
    ]);
    expect(list).toHaveBeenCalledWith("conv_owned");
    await expect(ptyList("   ")).resolves.toEqual([]);
  });

  it("preserves signal termination without inventing a zero exit code", async () => {
    snapshot.mockResolvedValue({ session_id: "term_owned", conversation_id: "conv_owned", shell: "pwsh", cwd: "C:/owned",
      is_alive: false, exit_code: null, exit_signal: "SIGTERM", exited_at: 2500 });
    expect(await ptySnapshot("term_owned", "conv_owned")).toMatchObject({ isAlive: false, exitCode: null, exitSignal: "SIGTERM", exitedAt: 2500 });
  });

  it("rejects spawn and snapshot payloads whose owner does not match", async () => {
    spawn.mockResolvedValue({
      session_id: "term_other",
      conversation_id: "conv_other",
      shell: "pwsh",
      cwd: "C:/other",
    });
    snapshot.mockResolvedValue({
      session_id: "term_other",
      conversation_id: "conv_other",
      shell: "pwsh",
      cwd: "C:/other",
      output: "secret",
    });

    await expect(ptySpawn("C:/owned", "conv_owned")).resolves.toBeNull();
    await expect(ptySnapshot("term_other", "conv_owned")).resolves.toBeNull();
    expect(spawn).toHaveBeenCalledWith("C:/owned", "conv_owned");
    expect(snapshot).toHaveBeenCalledWith("term_other", 80_000, "conv_owned");
  });

  it("propagates PTY service failures instead of reporting missing sessions or success", async () => {
    const failure = new Error("PTY service unavailable");
    for (const operation of [list, spawn, snapshot, restart, clear]) operation.mockRejectedValue(failure);

    await expect(ptyList("conv_owned")).rejects.toBe(failure);
    await expect(ptySpawn("C:/owned", "conv_owned")).rejects.toBe(failure);
    await expect(ptySnapshot("term_owned", "conv_owned")).rejects.toBe(failure);
    await expect(ptyRestart("term_owned", "conv_owned")).rejects.toBe(failure);
    await expect(ptyClear("term_owned", "conv_owned")).rejects.toBe(failure);
  });
});

// Browser mode is a supported deployment. `openPath`/`revealPath` used to return
// undefined without throwing, so every "open with the default app" / "reveal in
// the file manager" action was a dead click that said nothing.
describe("desktop shell actions in browser mode", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    delete window.__MINICODE_RUNTIME__;
  });

  it("explains why a path cannot be opened when no desktop runtime is present", () => {
    expect(openPath("C:/repo/report.pdf")).toBeUndefined();
    expect(pushToast).toHaveBeenCalledWith(
      "使用默认应用打开文件需要桌面版 MiniCode，浏览器预览模式下不可用。",
      "warning",
      4000,
    );

    vi.mocked(pushToast).mockClear();
    expect(revealPath("C:/repo/report.pdf")).toBeUndefined();
    expect(pushToast).toHaveBeenCalledWith(
      "在文件管理器中显示需要桌面版 MiniCode，浏览器预览模式下不可用。",
      "warning",
      4000,
    );
  });

  it("forwards to the desktop bridge without a toast when the runtime is present", () => {
    const openPathBridge = vi.fn();
    const revealPathBridge = vi.fn();
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true },
        openPath: openPathBridge,
        revealPath: revealPathBridge,
      } as never,
    };

    openPath("C:/repo/report.pdf");
    revealPath("C:/repo/report.pdf");

    expect(openPathBridge).toHaveBeenCalledWith("C:/repo/report.pdf");
    expect(revealPathBridge).toHaveBeenCalledWith("C:/repo/report.pdf");
    expect(pushToast).not.toHaveBeenCalled();
  });
});


describe("workspace picker failure semantics", () => {
  afterEach(() => { delete window.__MINICODE_RUNTIME__; });
  it("distinguishes picker failure from user cancellation", async () => {
    const failure = new Error("Picker failed");
    const pick = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(null);
    window.__MINICODE_RUNTIME__ = { desktop: { pickWorkspaceDirectory: pick } as never };
    await expect(pickWorkspaceDirectory()).rejects.toBe(failure);
    await expect(pickWorkspaceDirectory()).resolves.toBeNull();
  });
});

describe("registered settings target cold-tab reopen routing", () => {
  afterEach(() => {
    delete window.__MINICODE_RUNTIME__;
    vi.restoreAllMocks();
  });

  it("queues a retryOnError editor open request with registered session owner", async () => {
    const { openManagedSettingsTarget, registeredSettingsEditorOwner } = await import("./runtime");
    const { useAppStore } = await import("../stores");
    const ws = await import("../hooks/useWebSocket");
    vi.spyOn(ws, "getWebSocket").mockReturnValue({ sessionId: "sess-reauth" } as never);
    const openTarget = vi.fn().mockResolvedValue({
      openInEditor: true,
      path: "C:/home/.minicode/hooks.json",
      workspaceRoot: "C:/workspace",
    });
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { isDesktop: true },
        settings: { openTarget },
      } as never,
    };
    useAppStore.setState({ workingDirectory: "C:/workspace", conversationId: "conv-1", settingsOpen: true, editorOpenRequests: [] });

    await expect(openManagedSettingsTarget({ kind: "hook", hookKey: "user:0" })).resolves.toBe(true);
    expect(registeredSettingsEditorOwner("C:/home/.minicode/hooks.json", "C:/workspace")).toEqual({
      session_id: "sess-reauth",
      conversation_id: "",
    });
    expect(useAppStore.getState().settingsOpen).toBe(false);
    expect(useAppStore.getState().editorOpenRequests.at(-1)).toMatchObject({
      path: "C:/home/.minicode/hooks.json",
      exact: true,
      retryOnError: true,
      workspaceOwner: { session_id: "sess-reauth", conversation_id: "" },
    });
  });
});
