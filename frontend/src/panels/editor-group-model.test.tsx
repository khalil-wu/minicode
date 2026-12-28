/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { EditorTab } from "../stores/types";
import { closeGroupInput, createEditorGroups, inputGroupCount, moveGroupInput, pinGroupInput, reconcileEditorGroups, removeEditorGroup, resizeEditorGroupLayout, selectGroupInput, splitEditorGroup } from "./editor-group-model";
import { NativeEditorGroupGrid } from "./NativeEditorGroupGrid";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const file = (id: string, content = "disk"): EditorTab => ({ id, path: id + ".ts", content, original: "disk", loading: false });
it("splits the current editor repeatedly with independent tab and preview state while sharing one buffer identity", () => {
  const tabs = [file("a"), file("b"), file("dirty", "unsaved")];
  let state = createEditorGroups(tabs.slice(0, 1), "a");
  state = splitEditorGroup(state, "primary", "second");
  state = selectGroupInput(state, "second", tabs[1], tabs);
  state = splitEditorGroup(state, "second", "third", "down");
  expect(state.groups.map(group => group.active)).toEqual(["a", "b", "b"]);
  expect(inputGroupCount(state, "b")).toBe(2);
  expect(state.layout).toMatchObject({ orientation: "horizontal", children: [{ group: "primary" }, { orientation: "vertical", children: [{ group: "second" }, { group: "third" }] }] });
  state = selectGroupInput(state, "third", tabs[2], tabs);
  state = selectGroupInput(state, "third", tabs[0], tabs);
  expect(state.groups[2].inputs.find(input => input.tabId === "dirty")?.pinned).toBe(true);
  state = pinGroupInput(state, "third", "a", true);
  expect(state.groups[2].inputs[0]).toEqual({ tabId: "a", pinned: true, sticky: true });
  state = closeGroupInput(state, "third", "b");
  expect(state.groups[1].active).toBe("b");
  state = removeEditorGroup(state, "second");
  expect(state.groups.map(group => group.id)).toEqual(["primary", "third"]);
  expect(tabs[2].content).toBe("unsaved");
  state = reconcileEditorGroups(state, tabs.filter(tab => tab.id !== "a"));
  expect(state.groups[0].inputs.map(input => input.tabId)).toEqual(["dirty"]);
  expect(state.groups[0].id).toBe("primary");
});

it("keeps editor DOM and state mounted when native sashes add and remove grid groups", () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const disposed: string[] = [];
  function Editor({ id }: { id: string }) { useEffect(() => () => { disposed.push(id); }, [id]); return <textarea aria-label={id} defaultValue={id} />; }
  let state = createEditorGroups([file("a")], "a");
  const view = render(<NativeEditorGroupGrid layout={state.layout} groups={state.groups.map(group => group.id)} renderGroup={id => <Editor id={id} />} />);
  const first = screen.getByRole("textbox", { name: "primary" });
  state = splitEditorGroup(state, "primary", "second");
  view.rerender(<NativeEditorGroupGrid layout={state.layout} groups={state.groups.map(group => group.id)} renderGroup={id => <Editor id={id} />} />);
  expect(screen.getByRole("textbox", { name: "primary" })).toBe(first);
  expect(view.container.querySelectorAll(".monaco-sash").length).toBeGreaterThan(0);
  state = splitEditorGroup(state, "second", "third", "down");
  view.rerender(<NativeEditorGroupGrid layout={state.layout} groups={state.groups.map(group => group.id)} renderGroup={id => <Editor id={id} />} />);
  expect(screen.getByRole("textbox", { name: "primary" })).toBe(first);
  state = removeEditorGroup(state, "second");
  view.rerender(<NativeEditorGroupGrid layout={state.layout} groups={state.groups.map(group => group.id)} renderGroup={id => <Editor id={id} />} />);
  expect(disposed).toEqual(["second"]);
  expect(screen.getByRole("textbox", { name: "primary" })).toBe(first);
});

it("moves tabs across the native sticky boundary while retaining selection and pinning a moved preview", () => {
  const tabs = [file("a"), { ...file("b"), preview: true }, file("c")];
  let state = pinGroupInput(createEditorGroups(tabs, "b"), "primary", "a", true);
  expect(moveGroupInput(state, "primary", "primary", "b", 1)).toBe(state);
  state = moveGroupInput(state, "primary", "primary", "b", 0);
  expect(state.groups[0].inputs).toEqual([
    { tabId: "b", pinned: true, sticky: true }, { tabId: "a", pinned: true, sticky: true }, { tabId: "c", pinned: true, sticky: false },
  ]);
  state = moveGroupInput(state, "primary", "primary", "a", 99);
  expect(state.groups[0].inputs.map(input => [input.tabId, input.sticky])).toEqual([["b", true], ["c", false], ["a", false]]);
  expect(state.groups[0].active).toBe("b");
  expect(tabs[1].preview).toBe(true);
});

it("moves the same dirty input across groups, deduplicates the target, and promotes a surviving group", () => {
  const tabs = [file("a", "dirty source"), file("b")];
  let state = splitEditorGroup(createEditorGroups(tabs, "a"), "primary", "second");
  state = pinGroupInput(state, "primary", "a", true);
  state = moveGroupInput(state, "primary", "second", "a", 0);
  expect(state.groups.map(group => group.inputs.map(input => input.tabId))).toEqual([["b"], ["a"]]);
  expect(state.groups[1].inputs[0]).toEqual({ tabId: "a", pinned: true, sticky: true });
  expect(state.activeGroup).toBe("second");
  state = moveGroupInput(state, "primary", "second", "b", 1);
  expect(state.groups).toHaveLength(1);
  expect(state.groups[0]).toMatchObject({ id: "primary", active: "b", inputs: [{ tabId: "a", sticky: true }, { tabId: "b", sticky: false }] });
  expect(state.layout).toEqual({ group: "primary" });
  expect(state.activeGroup).toBe("primary");
  expect(tabs[0].content).toBe("dirty source");
});

it("restores native proportions and commits Sash reset sizes without replacing the editor DOM", () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  let state = resizeEditorGroupLayout(splitEditorGroup(createEditorGroups([file("a")], "a"), "primary", "second"), "split-second", [600, 300]);
  const changed = vi.fn((branch: string, sizes: number[]) => { state = resizeEditorGroupLayout(state, branch, sizes); });
  const content = () => <NativeEditorGroupGrid layout={state.layout} groups={state.groups.map(group => group.id)} onSizes={changed} renderGroup={id => <textarea aria-label={id} />} />;
  const view = render(content());
  const first = screen.getByRole("textbox", { name: "primary" });
  expect((view.container.querySelector('[data-editor-group="primary"]') as HTMLElement).style.width).toBe("600px");
  const sash = view.container.querySelector(".monaco-sash")!;
  fireEvent.doubleClick(sash);
  expect(changed).toHaveBeenCalledWith("split-second", [450, 450]);
  view.rerender(content());
  expect(view.container.querySelector(".monaco-sash")).toBe(sash);
  expect(screen.getByRole("textbox", { name: "primary" })).toBe(first);
});
