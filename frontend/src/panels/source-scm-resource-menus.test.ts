import { describe, expect, it } from "vitest";
import { resolveSourceScmMenu, sourceScmMenuLabel, sourceScmResourceMenus, type SourceScmContext } from "./source-scm-resource-menus";
const commands = new Set(Object.values(sourceScmResourceMenus).flatMap(entries => entries.map(entry => entry.command)));
const nativeRevealCommand = process.platform === "darwin"
  ? "git.revealFileInOS.mac"
  : process.platform === "win32"
    ? "git.revealFileInOS.windows"
    : "git.revealFileInOS.linux";
const impersonatedOsOverrides: SourceScmContext = process.platform === "darwin"
  ? { isMac: false, isWindows: true, isLinux: false }
  : process.platform === "win32"
    ? { isMac: true, isWindows: false, isLinux: false }
    : { isMac: true, isWindows: false, isLinux: false };
const context = (group: string, overrides: SourceScmContext = {}): SourceScmContext => ({ scmProvider: "git", scmResourceGroup: group,
  remoteName: "", isMac: true, isLinux: false, isWindows: false, operationInProgress: false,
  "config.git.untrackedChanges": "mixed", "config.git.showInlineOpenFileAction": true, "config.git.openDiffOnClick": true, ...overrides });
const ids = (kind: "resource" | "group", group: string, placement: "context" | "inline", overrides: SourceScmContext = {}) =>
  resolveSourceScmMenu(kind, context(group, overrides), placement, commands).map(action => action.command);
describe("original SCM resource/group registrations", () => {
  it("keeps all source entries, including unported consumers", () => {
    expect(sourceScmResourceMenus.resource).toHaveLength(46); expect(sourceScmResourceMenus.group).toHaveLength(19);
    expect(sourceScmResourceMenus.resource.find(entry => entry.command === "git.compareWithWorkspace")).toMatchObject({
      when: "scmProvider == git && scmResourceGroup == index && scmResourceState == worktree", group: "worktree_diff" });
  });
  it("uses native navigation/priority/title order and separates inline from context", () => {
    expect(ids("resource", "index", "context")).toEqual(["git.openChange", "git.openFile", "git.openHEADFile", "git.unstage", nativeRevealCommand, "git.revealInExplorer"]);
    expect(ids("resource", "workingTree", "context")).toEqual(["git.openChange", "git.openFile", "git.openHEADFile", "git.clean", "git.stage", "git.ignore", nativeRevealCommand, "git.revealInExplorer"]);
    expect(ids("resource", "workingTree", "inline")).toEqual(["git.openFile2", "git.clean", "git.stage"]);
    expect(ids("group", "workingTree", "context")).toEqual(["git.cleanAll", "git.stageAll"]);
    expect(ids("group", "workingTree", "inline")).toEqual(["git.viewChanges", "git.cleanAll", "git.stageAll"]);
  });
  it("evaluates unchanged OS, remote, worktree and inline source expressions", () => {
    expect(ids("resource", "index", "context", { remoteName: "ssh" })).not.toContain(nativeRevealCommand);
    // Monaco folds platform keys to native constants; overlays cannot impersonate another OS.
    expect(ids("resource", "index", "context", impersonatedOsOverrides)).toContain(nativeRevealCommand);
    expect(ids("resource", "index", "context", { scmResourceState: "worktree" })).toContain("git.compareWithWorkspace");
    expect(ids("resource", "untracked", "context", { gitFreshRepository: true })).not.toContain("git.clean");
    expect(ids("resource", "workingTree", "inline", { "config.git.openDiffOnClick": false })[0]).toBe("git.openChange");
    expect(ids("resource", "workingTree", "inline", { "config.git.showInlineOpenFileAction": false })).toEqual(["git.clean", "git.stage"]);
  });
  it("selects mixed/separate commands using the original configuration key", () => {
    expect(ids("group", "workingTree", "context", { "config.git.untrackedChanges": "separate" })).toEqual(["git.cleanAllTracked", "git.stageAllTracked"]);
    expect(ids("group", "untracked", "inline")).toEqual(["git.viewUntrackedChanges", "git.cleanAllUntracked", "git.stageAllUntracked"]);
  });
  it("separates command enablement from visibility and requires a real consumer", () => {
    const actions = resolveSourceScmMenu("resource", context("workingTree", { operationInProgress: true }), "context", new Set(["git.openFile", "git.stage"]));
    expect(actions.map(action => [action.command, action.enabled])).toEqual([["git.openFile", true], ["git.stage", false]]);
    expect(sourceScmMenuLabel(sourceScmResourceMenus.resource.find(entry => entry.command === "git.unstage")!, false)).toBe("取消暂存更改");
  });
});
