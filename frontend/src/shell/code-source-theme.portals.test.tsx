/* @vitest-environment jsdom */
import { createRef, useLayoutEffect, useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VSCodeWorkbenchChrome } from "../desktop/runtime";
import { ContextMenu } from "../components/ContextMenu";
import { Tip } from "../components/Tooltip";
import { ChatSearch } from "../chat/ChatSearch";
import { SelectedTextOverlay } from "../chat/SelectedTextOverlay";
import { ModelPickerMenu, type ModelPickerMenuProps } from "../composer/ModelPickerMenu";
import { useAppStore } from "../stores";
import { CodeSourceThemeContext, codeSourceThemeStyle } from "./code-source-theme";

const initial = useAppStore.getState();
type Theme = NonNullable<VSCodeWorkbenchChrome["theme"]>;
const dark: Theme = { type: "dark", colors: { "--vscode-foreground": "#dddddd", "--vscode-editor-background": "#181818",
  "--vscode-input-border": "#123456", "--vscode-menu-background": "#252526" } };
const light: Theme = { type: "light", colors: { "--vscode-foreground": "#222222", "--vscode-editor-background": "#ffffff",
  "--vscode-menu-background": "#f3f3f3" } };
const scoped = (theme: Theme | undefined, children: React.ReactNode) =>
  <CodeSourceThemeContext.Provider value={codeSourceThemeStyle(theme)}>{children}</CodeSourceThemeContext.Provider>;

beforeEach(() => {
  useAppStore.setState({ ...initial, conversationId: null, activeConversationDraftId: "source-theme-draft",
    workingDirectory: "", messages: [], conversationHistoryPages: {}, rightPanelOpen: false, reducedMotion: true }, true);
});
afterEach(() => { cleanup(); window.getSelection()?.removeAllRanges(); vi.restoreAllMocks(); });

describe("Code source theme across production body portals", () => {
  it("updates both menu and existing submenu without resetting focus, selection or a sibling global portal", () => {
    const action = vi.fn();
    const close = vi.fn();
    const items = [{ label: "Open submenu", submenu: [{ label: "Select file", onClick: action }] }];
    // The global sibling deliberately sits outside the Code provider.
    const tree = (theme: Theme | undefined) => <>{scoped(theme,
      <ContextMenu position={{ x: 20, y: 20 }} ariaLabel="Source menu" onClose={close} items={items} />)}
      <Tip open content="Sibling global hint"><button>Global trigger</button></Tip></>;
    const view = render(tree(dark));
    const root = screen.getByRole("menu", { name: "Source menu" });
    const parent = screen.getByRole("menuitem", { name: "Open submenu" });
    act(() => parent.focus());
    fireEvent.keyDown(parent, { key: "ArrowRight" });
    const child = screen.getByRole("menuitem", { name: "Select file" });
    const submenu = child.closest<HTMLElement>('[role="menu"]')!;
    expect(document.activeElement).toBe(child);
    expect(root.parentElement).toBe(document.body);
    expect(submenu.parentElement).toBe(document.body);
    view.rerender(tree(light));
    for (const surface of [root, submenu]) {
      expect(surface.style.colorScheme).toBe("light");
      expect(surface.style.getPropertyValue("--vscode-foreground")).toBe("#222222");
      expect(surface.style.getPropertyValue("--vscode-input-border")).toBe("");
    }
    expect(screen.getByRole("menuitem", { name: "Select file" })).toBe(child);
    expect(document.activeElement).toBe(child);
    expect(screen.getByRole("tooltip").style.colorScheme).toBe("");
    expect(screen.getByRole("tooltip").hasAttribute("data-source-code-theme")).toBe(false);
    view.rerender(tree(undefined));
    expect(root.style.colorScheme).toBe("");
    expect(submenu.style.getPropertyValue("--text-primary")).toBe("");
    fireEvent.keyDown(child, { key: "Enter" });
    fireEvent.click(child);
    expect(action).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("retains an interactive tooltip, its focus and typed content while applying a fresh source snapshot", () => {
    const change = vi.fn();
    const content = <input aria-label="Tooltip draft" defaultValue="retained hint" />;
    const children = <Tip open interactive onOpenChange={change} content={content}><button>Source hint</button></Tip>;
    const view = render(scoped(dark, children));
    const bubble = screen.getByRole("tooltip");
    const trigger = screen.getByRole("button", { name: "Source hint" });
    fireEvent.keyDown(trigger, { key: "Tab" });
    const input = screen.getByRole("textbox", { name: "Tooltip draft" }) as HTMLInputElement;
    act(() => input.focus());
    fireEvent.change(input, { target: { value: "typed hint survives" } });
    view.rerender(scoped(light, children));
    expect(screen.getByRole("tooltip")).toBe(bubble);
    expect(bubble.parentElement).toBe(document.body);
    expect(bubble.style.colorScheme).toBe("light");
    expect(bubble.style.getPropertyValue("--vscode-input-border")).toBe("");
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("typed hint survives");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(change).toHaveBeenLastCalledWith(false);
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps the same search input, query and match navigation as its body root changes theme", async () => {
    const containerRef = createRef<HTMLDivElement>();
    const close = vi.fn();
    const children = <><ChatSearch containerRef={containerRef} onClose={close} enableTargetScopes={false} />
      <main ref={containerRef}><p>needle first</p><p>needle second</p></main></>;
    const view = render(scoped(dark, children));
    const input = screen.getByLabelText("搜索对话内容") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "needle" } });
    act(() => input.focus());
    await waitFor(() => expect(containerRef.current!.querySelectorAll("mark[data-search-match]")).toHaveLength(2));
    const surface = screen.getByRole("search").parentElement!;
    view.rerender(scoped(light, children));
    expect(surface.parentElement).toBe(document.body);
    expect(surface.style.colorScheme).toBe("light");
    expect(surface.style.getPropertyValue("--vscode-input-border")).toBe("");
    expect(screen.getByLabelText("搜索对话内容")).toBe(input);
    expect(input.value).toBe("needle");
    expect(document.activeElement).toBe(input);
    fireEvent(window, new Event("chat:find-next"));
    expect(screen.getByText("2 个结果，共 2 个结果")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("preserves the selection toolbar and an unfinished comment through a theme update and Escape", async () => {
    const containerRef = createRef<HTMLDivElement>();
    const nativeRect = Range.prototype.getBoundingClientRect;
    Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () =>
      ({ top: 120, bottom: 138, left: 160, width: 100, height: 18, right: 260 }) });
    const children = <><main ref={containerRef}><p data-message-id="source-message">selected original text</p></main>
      <SelectedTextOverlay containerRef={containerRef} mode="chat" /></>;
    const view = render(scoped(dark, children));
    const range = document.createRange();
    range.selectNodeContents(containerRef.current!.querySelector("p")!);
    window.getSelection()!.addRange(range);
    fireEvent.mouseUp(containerRef.current!);
    const toolbar = await screen.findByRole("toolbar", { name: "选区操作" });
    fireEvent.click(screen.getByRole("button", { name: "批注", exact: true }));
    const input = screen.getByRole("textbox", { name: "添加批注说明" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "unsent selection comment" } });
    view.rerender(scoped(light, children));
    expect(screen.getByRole("toolbar", { name: "选区操作" })).toBe(toolbar);
    expect(toolbar.parentElement).toBe(document.body);
    expect(toolbar.style.colorScheme).toBe("light");
    expect(toolbar.style.getPropertyValue("--vscode-input-border")).toBe("");
    expect(input.value).toBe("unsent selection comment");
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("toolbar", { name: "选区操作" })).toBeNull();
    if (nativeRect) Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: nativeRect });
    else delete (Range.prototype as Partial<Range>).getBoundingClientRect;
  });

  it("updates the Code model portal while retaining advanced view, focused model and selection", async () => {
    const select = vi.fn();
    const close = vi.fn();
    function Picker() {
      const trigger = useRef<HTMLButtonElement>(null);
      const [ready, setReady] = useState(false);
      useLayoutEffect(() => setReady(true), []);
      const effort: ModelPickerMenuProps["selectedEffort"] = { id: "off", label: "关闭", description: "关闭" };
      return <div data-source-code-chat="true"><button ref={trigger}>Model trigger</button>{ready && <ModelPickerMenu triggerRef={trigger}
        view="advanced" onViewChange={vi.fn()} modelLabel="Source model" currentModel="source-model" selectionMode="model"
        defaultAvailable={false} models={["source-model"]} labels={{ "source-model": "Source model" }}
        effortOptions={[effort]} selectedEffort={effort} canSlide={false} effortOwner="source-theme-owner"
        onModelSelect={select} onEffortSelect={vi.fn()} onClose={close} onConfigure={vi.fn()} />}</div>;
    }
    const view = render(scoped(dark, <Picker />));
    const item = await screen.findByRole("menuitemradio", { name: /Source model/ });
    await waitFor(() => expect(document.activeElement).toBe(item));
    const wrapper = item.closest<HTMLElement>(".composer-model-picker")!;
    expect(wrapper.parentElement).toBe(document.body);
    view.rerender(scoped(light, <Picker />));
    expect(item.closest(".composer-model-picker")).toBe(wrapper);
    expect(wrapper.style.colorScheme).toBe("light");
    expect(wrapper.style.getPropertyValue("--vscode-input-border")).toBe("");
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    fireEvent.click(item);
    expect(select).toHaveBeenCalledWith({ mode: "model", model: "source-model" });
  });

  it.each([['hcDark', 'dark'], ['hcLight', 'light']] as const)("replaces an open tooltip's prior snapshot with %s without keeping missing colors", (type, scheme) => {
    const children = <Tip open content="High contrast source hint"><button>Existing trigger</button></Tip>;
    const view = render(scoped(dark, children));
    const bubble = screen.getByRole("tooltip");
    view.rerender(scoped({ type, colors: { "--vscode-foreground": "#123456" } }, children));
    expect(screen.getByRole("tooltip")).toBe(bubble);
    expect(bubble.style.colorScheme).toBe(scheme);
    expect(bubble.style.getPropertyValue("--vscode-editor-background")).toBe("");
    expect(bubble.style.getPropertyValue("--vscode-input-border")).toBe("");
    expect(bubble.style.getPropertyValue("--surface-base")).toBe("initial");
    view.rerender(scoped(undefined, children));
    expect(bubble.style.colorScheme).toBe("");
    expect(bubble.style.getPropertyValue("--text-primary")).toBe("");
    expect(screen.getByRole("button", { name: "Existing trigger" })).toBeTruthy();
  });
});
