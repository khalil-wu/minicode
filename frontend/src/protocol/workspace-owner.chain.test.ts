// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const scope = vi.hoisted(() => ({ sessionId: "session-a", conversationId: "conversation-a", root: "C:/view", remotePicker: vi.fn() }));
vi.mock("../stores", () => ({ useAppStore: { getState: () => ({ conversationId: scope.conversationId, workingDirectory: scope.root }) } }));
vi.mock("../hooks/useWebSocket", () => ({ getWebSocket: () => ({ sessionId: scope.sessionId }) }));
vi.mock("../overlays/RemoteDirectoryPicker", () => ({ showRemoteDirectoryPicker: scope.remotePicker }));
import { readWorkspaceFile, compareWriteWorkspaceFile, renameWorkspacePath } from "./workspace";
import { bindWorkspaceOwnerRuntime, renameWorkspaceOwner, workspaceFileOwner } from "./workspace-owner";
import { fsListTree, pickDirectory, pickWorkspaceDirectory } from "../desktop/runtime";
import { artifactResourceUrl } from "../lib/artifact-resource";

beforeEach(() => { scope.sessionId = "session-a"; scope.conversationId = "conversation-a"; scope.remotePicker.mockReset(); vi.unstubAllGlobals();
  bindWorkspaceOwnerRuntime(() => ({ session_id: scope.sessionId, conversation_id: scope.conversationId, workspace_root: scope.root })); });
afterEach(() => { delete window.__MINICODE_RUNTIME__; });

describe("actual workspace request ownership", () => {
  it("captures the read target for a later save while another conversation is active", async () => {
    const file = { content: "source bytes", content_hash: "hash", path_uri: "file:///remote/project/same.txt", environment_id: "target",
      session_id: "session-a", conversation_id: "conversation-a" };
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(file)))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: "Workspace conversation owner is stale." }), { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    const read = await readWorkspaceFile("C:/view/same.txt", scope.root);
    expect(Object.fromEntries(new URL(fetch.mock.calls[0][0]).searchParams)).toMatchObject({ path: "same.txt", session_id: "session-a", conversation_id: "conversation-a" });
    scope.conversationId = "conversation-b";
    scope.sessionId = "reconnected-session";
    const result = await compareWriteWorkspaceFile("same.txt", "hash", "unsaved draft", scope.root, workspaceFileOwner(read));
    expect(result).toMatchObject({ ok: false, conflict: false, message: "Workspace conversation owner is stale." });
    const url = new URL(fetch.mock.calls[1][0]);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ session_id: "reconnected-session", conversation_id: "conversation-a", environment_id: "target" });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({ path: file.path_uri, content: "unsaved draft" });
  });

  it("routes a connected desktop tree through HTTP without falling back to native FS", async () => {
    const native = vi.fn();
    window.__MINICODE_RUNTIME__ = { desktop: { fs: { listTree: native } } as never };
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ workspace_root: "file:///remote/project", requested_path: ".",
      entries: [{ name: "source.py", path: "source.py", is_dir: false }] })));
    vi.stubGlobal("fetch", fetch);
    expect(await fsListTree("C:/view")).toMatchObject([{ path: "C:/view/source.py", name: "source.py" }]);
    expect(native).not.toHaveBeenCalled();
    expect(new URL(fetch.mock.calls[0][0]).searchParams.get("conversation_id")).toBe("conversation-a");
    fetch.mockRejectedValueOnce(new Error("actual executor disconnected"));
    await expect(fsListTree("C:/view")).rejects.toThrow("actual executor disconnected");
    expect(native).not.toHaveBeenCalled();
  });

  it("refreshes a preview token without adopting the newly selected conversation", () => {
    scope.conversationId = "conversation-b";
    const url = new URL(artifactResourceUrl({ source: "workspace", isConnected: true, sessionId: "session-new",
      originalUrl: "http://old/api/workspace/raw?path=file%3A%2F%2F%2Fremote%2Fa.png&workspace_root=C%3A%2Fview&session_id=session-a&conversation_id=conversation-a&environment_id=target" }));
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ session_id: "session-new", conversation_id: "conversation-a", environment_id: "target" });
  });

  it("uses the selected remote host browser and trusts only the confirmed workspace", async () => {
    const nativePicker = vi.fn(), trust = vi.fn(async path => path);
    const list = vi.fn().mockResolvedValue({ directoryPath: "/home/owned", parentPath: "/home", entries: [
      { name: "project", path: "/home/owned/project", type: "directory" },
    ] });
    window.__MINICODE_RUNTIME__ = { remoteHost: { id: "remote", displayName: "Remote", kind: "ssh", platform: "linux", home: "/home/owned", generation: "generation" },
      desktop: { pickDirectory: nativePicker, pickWorkspaceDirectory: nativePicker, workspaceDirectoryEntries: list, trustWorkspace: trust } as never };
    scope.remotePicker.mockResolvedValueOnce("/home/owned/selected").mockResolvedValueOnce("/home/owned/project");
    expect(await pickDirectory()).toBe("/home/owned/selected");
    expect(trust).not.toHaveBeenCalled();
    const options = scope.remotePicker.mock.calls[0][0];
    expect(options).toMatchObject({ initialDirectoryPath: "/home/owned", platform: "linux" });
    await expect(options.listDirectory("/home/owned")).resolves.toMatchObject({ directoryPath: "/home/owned" });
    expect(list).toHaveBeenCalledExactlyOnceWith("/home/owned", true);
    expect(await pickWorkspaceDirectory()).toBe("/home/owned/project");
    expect(scope.remotePicker).toHaveBeenCalledTimes(2);
    expect(trust).toHaveBeenCalledExactlyOnceWith("/home/owned/project");
    expect(nativePicker).not.toHaveBeenCalled();
  });

  it("rebases file path_uri across POSIX, Windows, remote, unicode, directory rename, and malformed fallback", async () => {
    const posixOwner = { session_id: "s1", conversation_id: "c1", environment_id: "local", path_uri: "file:///Users/demo/repo/created.ts" };
    expect(renameWorkspaceOwner(posixOwner, "created.ts", "second-renamed.ts")?.path_uri).toBe("file:///Users/demo/repo/second-renamed.ts");

    const winOwner = { session_id: "s1", conversation_id: "c1", path_uri: "file:///C:/Projects/Demo/Src/App.ts" };
    expect(renameWorkspaceOwner(winOwner, "src/app.ts", "renamed/App.ts")?.path_uri).toBe("file:///C:/Projects/Demo/renamed/App.ts");

    const remoteOwner = { session_id: "s1", conversation_id: "c1", environment_id: "remote", path_uri: "file:///remote/project/dir%20one/%E4%B8%AD%E6%96%87.ts" };
    expect(renameWorkspaceOwner(remoteOwner, "dir one/中文.ts", "dir two/新 file.ts")?.path_uri)
      .toBe("file:///remote/project/dir%20two/%E6%96%B0%20file.ts");

    // Authoritative rename response updates directory descendant URIs without dropping owner identity.
    const renamedDirOwner = { session_id: "s2", conversation_id: "c1", environment_id: "remote", path_uri: "file:///remote/project/renamed" };
    expect(renameWorkspaceOwner(remoteOwner, "dir one/中文.ts", "renamed/nested/中文.ts", "/nested/中文.ts", renamedDirOwner)).toEqual({
      session_id: "s1",
      conversation_id: "c1",
      environment_id: "remote",
      path_uri: "file:///remote/project/renamed/nested/%E4%B8%AD%E6%96%87.ts",
    });

    // When path_uri cannot be matched cleanly, strip stale path_uri instead of retaining the old file target.
    expect(renameWorkspaceOwner({ ...posixOwner, path_uri: "custom://unmatched/other.ts" }, "created.ts", "renamed.ts")).toEqual({
      session_id: "s1",
      conversation_id: "c1",
      environment_id: "local",
    });

    // End-to-end wire check: renameWorkspacePath parses path_uri and compareWriteWorkspaceFile targets the renamed path_uri.
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        path: "second-renamed.ts",
        path_uri: "file:///Users/demo/repo/second-renamed.ts",
        session_id: "s1",
        conversation_id: "c1",
        environment_id: "local",
      })))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        path: "second-renamed.ts",
        path_uri: "file:///Users/demo/repo/second-renamed.ts",
        content: "dirty edit",
        content_hash: "next-hash",
      })));
    vi.stubGlobal("fetch", fetch);
    const renameResponse = await renameWorkspacePath("created.ts", "second-renamed.ts", "/Users/demo/repo");
    const updatedOwner = renameWorkspaceOwner(posixOwner, "created.ts", "second-renamed.ts", "", renameResponse ? workspaceFileOwner(renameResponse) : undefined);
    expect(updatedOwner?.path_uri).toBe("file:///Users/demo/repo/second-renamed.ts");
    scope.conversationId = "c1";
    await compareWriteWorkspaceFile("second-renamed.ts", "base-hash", "dirty edit", "/Users/demo/repo", updatedOwner);
    expect(JSON.parse(fetch.mock.calls[1][1].body).path).toBe("file:///Users/demo/repo/second-renamed.ts");

    // Non-JSON / non-hash-conflict 409 responses must never be misclassified as disk conflicts.
    fetch.mockResolvedValueOnce(new Response("Workspace conversation owner is stale.", { status: 409 }));
    const nonJson409 = await compareWriteWorkspaceFile("second-renamed.ts", "next-hash", "more edits", "/Users/demo/repo", updatedOwner);
    expect(nonJson409).toEqual({
      ok: false,
      conflict: false,
      message: "Workspace request failed.",
    });
  });
});
