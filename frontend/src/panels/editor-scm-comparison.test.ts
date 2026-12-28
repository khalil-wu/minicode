import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../protocol/api";

const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../protocol/file-workspace", () => ({ readWorkspaceGitEditorText: mocks.read }));
import { readEditorScmComparison } from "./editor-scm-comparison";

const owner = { session_id: "window", conversation_id: "conversation", environment_id: "remote", path_uri: "file:///repo/file.txt" };
beforeEach(() => { mocks.read.mockReset(); });
const missing = () => new ApiError(404, "File is not part of the selected comparison: file.txt");

describe("SCM comparison sides", () => {
  it("reads a staged comparison from HEAD and index even when the disk and buffer changed", async () => {
    mocks.read.mockImplementation(async (_path, _root, source, side) => ({ content: source === "staged" && side === "old" ? "HEAD" : "index" }));
    expect(await readEditorScmComparison("file.txt", "/repo", "staged", owner, "gbk")).toEqual({ original: "HEAD", modified: "index", editable: false });
    expect(mocks.read.mock.calls.map(call => call.slice(2, 6))).toEqual([["staged", "old", owner, "gbk"], ["staged", "new", owner, "gbk"]]);
  });

  it("uses index as the working baseline and keeps the buffer owned by EditorPanel", async () => {
    mocks.read.mockResolvedValue({ content: "index" });
    expect(await readEditorScmComparison("file.txt", "/repo", "working", owner)).toEqual({ original: "index", editable: true });
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.read.mock.calls[0].slice(2, 4)).toEqual(["unstaged", "old"]);
  });

  it("falls back through index then HEAD when no disk comparison exists", async () => {
    mocks.read.mockRejectedValueOnce(missing()).mockResolvedValueOnce({ content: "staged index" });
    expect((await readEditorScmComparison("file.txt", "/repo", "working", owner)).original).toBe("staged index");
    mocks.read.mockReset().mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing()).mockResolvedValueOnce({ content: "HEAD" });
    expect((await readEditorScmComparison("file.txt", "/repo", "working", owner)).original).toBe("HEAD");
    expect(mocks.read.mock.calls.map(call => call.slice(2, 4))).toEqual([["unstaged", "old"], ["staged", "new"], ["head", "old"]]);
  });

  it.each([[403, "Permission denied"], [404, "Selected Git content is unavailable: file.txt"], [409, "Workspace conversation owner is stale."]] as const)(
    "preserves an actual unavailable side or owner failure %s", async (status, message) => {
      const error = new ApiError(status, message);
      mocks.read.mockRejectedValue(error);
      await expect(readEditorScmComparison("file.txt", "/repo", "working", owner)).rejects.toMatchObject({ status, message });
      expect(mocks.read).toHaveBeenCalledTimes(1);
    });

  it("keeps the absent original side of an untracked buffer exactly empty", async () => {
    expect(await readEditorScmComparison("file.txt", "/repo", "untracked", owner)).toEqual({ original: "", editable: true });
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
