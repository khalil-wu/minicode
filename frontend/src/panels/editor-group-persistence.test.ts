/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it } from "vitest";
import type { EditorTab } from "../stores/types";
import { loadEditorGroups, persistEditorGroups } from "./editor-group-persistence";
import { createEditorGroups, inputGroupCount, pinGroupInput, resizeEditorGroupLayout, selectGroupInput, splitEditorGroup } from "./editor-group-model";

const originalRuntime = window.__MINICODE_RUNTIME__;
beforeEach(() => { localStorage.clear(); window.__MINICODE_RUNTIME__ = { windowOwnerId: "primary" }; });
afterEach(() => { window.__MINICODE_RUNTIME__ = originalRuntime; });
const file = (id: string, path = `${id}.ts`): EditorTab => ({ id, path, content: "private unsaved buffer", original: "disk", loading: false });

it("restores group input order, MRU, preview, sticky and native sizes against new canonical tab ids", () => {
  const tabs = [file("a"), file("b"), file("c")];
  let groups = createEditorGroups(tabs.slice(0, 1), "a");
  groups = splitEditorGroup(groups, "primary", "group-2");
  groups = selectGroupInput(groups, "group-2", tabs[1], tabs, true);
  groups = pinGroupInput(groups, "group-2", "a", true);
  groups = splitEditorGroup(groups, "group-2", "group-9", "down");
  groups = selectGroupInput(groups, "group-9", tabs[2], tabs);
  groups = resizeEditorGroupLayout(groups, "split-group-2", [600, 300]);
  groups = resizeEditorGroupLayout(groups, "split-group-9", [250, 350]);
  persistEditorGroups("C:/Project", groups, tabs);
  expect(localStorage.getItem(localStorage.key(0)!)).not.toContain("private unsaved buffer");
  const restoredTabs = tabs.map(tab => ({ ...tab, id: `new-${tab.id}`, path: `C:/Project/${tab.path}` }));
  const restored = loadEditorGroups("c:\\project\\", restoredTabs, "new-c");
  expect(restored.activeGroup).toBe("group-9");
  expect(restored.groups.map(group => group.active)).toEqual(["new-a", "new-b", "new-c"]);
  expect(restored.groups[1].inputs).toEqual([{ tabId: "new-a", pinned: true, sticky: true }, { tabId: "new-b", pinned: true, sticky: false }]);
  expect(restored.groups[2].inputs.at(-1)).toEqual({ tabId: "new-c", pinned: false, sticky: false });
  expect(restored.groups[2].mru).toEqual(["new-c", "new-b"]);
  expect(inputGroupCount(restored, "new-b")).toBe(2);
  expect(restored.layout).toMatchObject({ sizes: [600, 300], children: [{ group: "primary" }, { sizes: [250, 350] }] });
});

it("isolates layouts by native window and workspace, then includes newly opened files without stealing selection", () => {
  const tabs = [file("a"), file("b")];
  const primary = splitEditorGroup(createEditorGroups(tabs.slice(0, 1), "a"), "primary", "group-2");
  persistEditorGroups("/project", primary, tabs);
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "secondary-1" };
  expect(loadEditorGroups("/project", tabs, "b").groups).toHaveLength(1);
  persistEditorGroups("/project", createEditorGroups(tabs, "b"), tabs);
  window.__MINICODE_RUNTIME__ = { windowOwnerId: "primary" };
  expect(loadEditorGroups("/other", tabs, "b").groups).toHaveLength(1);
  const restored = loadEditorGroups("/project", tabs, "a");
  expect(restored.groups).toHaveLength(2);
  expect(restored.groups[1].active).toBe("a");
  expect(restored.groups[1].inputs.map(input => input.tabId)).toEqual(["a", "b"]);
});

it("keeps malformed persisted layout data from producing a broken grid", () => {
  const tabs = [file("a")];
  persistEditorGroups("/project", createEditorGroups(tabs, "a"), tabs);
  const key = localStorage.key(0)!;
  const saved = JSON.parse(localStorage.getItem(key)!);
  localStorage.setItem(key, JSON.stringify({ ...saved, layout: { id: "bad", orientation: "horizontal", children: [{ group: "primary" }, { group: "primary" }] } }));
  expect(loadEditorGroups("/project", tabs, "a")).toEqual(createEditorGroups(tabs, "a"));
});
