/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { EditorActions } from "./EditorActions";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { useAppStore } from "../stores";

const initialShortcutBindings = useAppStore.getState().shortcutBindings;
afterEach(() => {
  cleanup();
  useAppStore.setState({ shortcutBindings: initialShortcutBindings });
  vi.restoreAllMocks();
});
const props = {
  onAction: vi.fn(), supportedActions: [], wordWrap: true, onToggleWordWrap: vi.fn(),
  minimap: false, onToggleMinimap: vi.fn(), showMinimap: false, readOnly: false,
};

describe("FE-EDITOR minimap checkbox contract", () => {
  it.each([
    [false, "click"], [true, "click"],
    [false, "Enter"], [true, "Enter"],
    [false, " "], [true, " "],
  ] as const)("exposes the current checked state and toggles exactly once from %s through %s", (initial, action) => {
    const toggle = vi.fn();
    function Host() {
      const [minimap, setMinimap] = useState(initial);
      return <EditorActions {...props} showMinimap minimap={minimap} onToggleMinimap={() => {
        toggle(); setMinimap(current => !current);
      }} onSaveAll={vi.fn()} dirtyCount={0} />;
    }
    render(<Host />);
    const trigger = screen.getByRole("button", { name: "更多编辑器操作" });
    fireEvent.click(trigger);
    const item = screen.getByRole("menuitemcheckbox", { name: "显示代码缩略图", checked: initial });
    expect(item.getAttribute("aria-checked")).toBe(String(initial));
    expect(item.querySelector(".mc-menu-leading-icon svg")).toBeNull();
    if (action === "click") fireEvent.click(item);
    else {
      item.focus(); fireEvent.keyDown(item, { key: action });
      // JSDOM does not generate the native button click from keyboard input.
      fireEvent.click(item, { detail: 0 });
    }
    expect(toggle).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getByRole("menuitemcheckbox", { name: "显示代码缩略图", checked: !initial })).toBeTruthy();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    expect(toggle).toHaveBeenCalledOnce();
  });

  it("keeps minimap display preferences available for read-only code and omits the item when no minimap surface exists", () => {
    const view = render(<EditorActions {...props} showMinimap readOnly minimap onSaveAll={vi.fn()} dirtyCount={0} />);
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    expect((screen.getByRole("menuitemcheckbox", { name: "显示代码缩略图", checked: true }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    view.rerender(<EditorActions {...props} showMinimap={false} onSaveAll={vi.fn()} dirtyCount={0} />);
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    expect(screen.queryByRole("menuitemcheckbox", { name: "显示代码缩略图" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "显示代码缩略图" })).toBeNull();
  });
});

describe("editor Save All action", () => {
  it("uses compact grouped ghost controls and keeps the live wrap and search actions", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const style = document.createElement("style");
    style.textContent = readFileSync(resolve(process.cwd(), "src/panels/EditorActions.css"), "utf8");
    document.head.appendChild(style);
    try {
      const onAction = vi.fn();
      const toggle = vi.fn();
      const view = render(<EditorActions {...props} onAction={onAction} supportedActions={["find", "gotoLine"]} onToggleWordWrap={toggle} onSaveAll={vi.fn()} dirtyCount={0} />);
      const toolbar = screen.getByRole("toolbar", { name: "编辑器操作" });
      expect(getComputedStyle(toolbar).gap).toBe("6px");
      for (const button of toolbar.querySelectorAll("button")) {
        const computed = getComputedStyle(button);
        expect([computed.width, computed.height]).toEqual(["28px", "28px"]);
        expect(computed.borderRadius).toBe("9999px");
        expect(computed.borderWidth).toBe("0px");
        expect(computed.boxShadow).toBe("none");
      }
      fireEvent.click(screen.getByRole("button", { name: "查找" }));
      expect(onAction).toHaveBeenCalledExactlyOnceWith("find");
      const wrap = screen.getByRole("button", { name: "自动换行" });
      expect(getComputedStyle(wrap).background).toBe("var(--codex-background-secondary-ghost-hover)");
      fireEvent.click(wrap);
      expect(toggle).toHaveBeenCalledOnce();
      view.rerender(<EditorActions {...props} wordWrap={false} onAction={onAction} supportedActions={["find", "gotoLine"]} onToggleWordWrap={toggle} onSaveAll={vi.fn()} dirtyCount={0} />);
      expect(screen.getByRole("button", { name: "自动换行" })).toBe(wrap);
      expect(wrap.getAttribute("aria-pressed")).toBe("false");
      expect(getComputedStyle(wrap).backgroundColor).toBe("rgba(0, 0, 0, 0)");
    } finally { style.remove(); }
  });

  it("shows the actual dirty-file count and invokes one explicit Save All action", () => {
    const onSaveAll = vi.fn();
    render(<EditorActions {...props} onSaveAll={onSaveAll} dirtyCount={3} />);
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    const save = screen.getByRole("menuitem", { name: /保存全部（3）/ });
    expect(save.textContent).toContain("Ctrl+Shift+S");
    fireEvent.click(save);
    expect(onSaveAll).toHaveBeenCalledOnce();
  });

  it("disables Save All when every file is already saved", () => {
    const onSaveAll = vi.fn();
    render(<EditorActions {...props} onSaveAll={onSaveAll} dirtyCount={0} />);
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    const save = screen.getByRole("menuitem", { name: /保存全部（0）/ }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(onSaveAll).not.toHaveBeenCalled();
  });

  it("anchors the overflow menu to its trigger across resizes, toggles/escapes cleanly, and retires on panel hide", () => {
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);
    let triggerRight = 928;
    const view = render(
      <PanelVisibilityContext.Provider value>
        <EditorActions {...props} onSaveAll={vi.fn()} dirtyCount={1} />
      </PanelVisibilityContext.Provider>,
    );
    const trigger = screen.getByRole("button", { name: "更多编辑器操作" });
    vi.spyOn(trigger, "getBoundingClientRect").mockImplementation(() => ({
      x: triggerRight - 28,
      y: 20,
      left: triggerRight - 28,
      right: triggerRight,
      top: 20,
      bottom: 48,
      width: 28,
      height: 28,
      toJSON: () => ({}),
    }));

    trigger.focus();
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu");
    expect(menu.style.left).toBe("728px");
    expect(menu.style.top).toBe("54px");

    triggerRight = 980;
    fireEvent(window, new Event("resize"));
    expect(menu.style.left).toBe("780px");
    triggerRight = 1328;
    fireEvent(window, new Event("resize"));
    expect(menu.style.left).toBe("816px");

    // Second click on trigger toggles closed, and Escape restores focus.
    fireEvent.click(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Hiding the owning panel closes the menu and does not resurrect it on show.
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeTruthy();
    view.rerender(
      <PanelVisibilityContext.Provider value={false}>
        <EditorActions {...props} onSaveAll={vi.fn()} dirtyCount={1} />
      </PanelVisibilityContext.Provider>,
    );
    expect(screen.queryByRole("menu")).toBeNull();
    view.rerender(
      <PanelVisibilityContext.Provider value>
        <EditorActions {...props} onSaveAll={vi.fn()} dirtyCount={1} />
      </PanelVisibilityContext.Provider>,
    );
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("formats platform shortcuts accurately on macOS and Windows/Linux without altering Ctrl+G or inventing unbound defaults", () => {
    const platformSpy = vi.spyOn(window.navigator, "platform", "get");
    platformSpy.mockReturnValue("MacIntel");
    useAppStore.setState({
      shortcutBindings: {
        ...initialShortcutBindings,
        find: ["Mod+F"],
        saveAllFiles: ["Mod+Shift+S"],
      },
    });
    const macView = render(
      <EditorActions
        {...props}
        supportedActions={["find", "replace", "gotoLine", "format", "definition", "references", "rename"]}
        onSaveAll={vi.fn()}
        dirtyCount={2}
      />,
    );
    expect(screen.getByRole("button", { name: "查找" }).getAttribute("title")).toBe("查找 · ⌘F");
    expect(screen.getByRole("button", { name: "跳转到行" }).getAttribute("title")).toBe("跳转到行 · ⌃G");
    expect(screen.getByRole("button", { name: "自动换行" }).getAttribute("title")).toBe("自动换行 · ⌥Z");
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    expect(screen.getByRole("menuitem", { name: /保存全部（2）/ }).textContent).toContain("⇧⌘S");
    const macReplace = screen.getByRole("menuitem", { name: /查找并替换/ });
    expect(macReplace.textContent).toContain("⌥⌘F");
    expect(macReplace.textContent).not.toContain("Ctrl+H");
    macView.unmount();

    platformSpy.mockReturnValue("Win32");
    const winView = render(
      <EditorActions
        {...props}
        supportedActions={["find", "replace", "gotoLine"]}
        onSaveAll={vi.fn()}
        dirtyCount={1}
      />,
    );
    expect(screen.getByRole("button", { name: "查找" }).getAttribute("title")).toBe("查找 · Ctrl+F");
    expect(screen.getByRole("button", { name: "跳转到行" }).getAttribute("title")).toBe("跳转到行 · Ctrl+G");
    expect(screen.getByRole("button", { name: "自动换行" }).getAttribute("title")).toBe("自动换行 · Alt+Z");
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    expect(screen.getByRole("menuitem", { name: /保存全部（1）/ }).textContent).toContain("Ctrl+Shift+S");
    expect(screen.getByRole("menuitem", { name: /查找并替换/ }).textContent).toContain("Ctrl+H");
    winView.unmount();

    platformSpy.mockReturnValue("MacIntel");
    useAppStore.setState({
      shortcutBindings: {
        ...initialShortcutBindings,
        find: ["Mod+Shift+L"],
        saveAllFiles: [],
      },
    });
    const customView = render(
      <EditorActions
        {...props}
        supportedActions={["find", "replace", "gotoLine"]}
        actionShortcuts={{ replace: "⌃⌥R", gotoLine: "" }}
        onSaveAll={vi.fn()}
        dirtyCount={1}
      />,
    );
    expect(screen.getByRole("button", { name: "查找" }).getAttribute("title")).toBe("查找 · ⇧⌘L");
    expect(screen.getByRole("button", { name: "跳转到行" }).getAttribute("title")).toBe("跳转到行");
    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    const customSaveAll = screen.getByRole("menuitem", { name: /保存全部（1）/ });
    expect(customSaveAll.textContent).toBe("保存全部（1）");
    expect(customSaveAll.textContent).not.toContain("Ctrl+Shift+S");
    expect(customSaveAll.textContent).not.toContain("⇧⌘S");
    expect(screen.getByRole("menuitem", { name: /查找并替换/ }).textContent).toContain("⌃⌥R");
    customView.unmount();

    useAppStore.setState({
      shortcutBindings: {
        ...initialShortcutBindings,
        find: [],
      },
    });
    render(
      <EditorActions
        {...props}
        supportedActions={["find"]}
        onSaveAll={vi.fn()}
        dirtyCount={0}
      />,
    );
    expect(screen.getByRole("button", { name: "查找" }).getAttribute("title")).toBe("查找");
  });

  it("folds secondary inline buttons and prepends toolbar overflow items when compact is enabled", () => {
    const onAction = vi.fn();
    const onToggleWordWrap = vi.fn();
    const onSaveAll = vi.fn();
    const onBack = vi.fn();
    const onForward = vi.fn();
    const onOutline = vi.fn();
    render(
      <EditorActions
        {...props}
        compact
        wordWrap
        supportedActions={["find", "gotoLine", "format"]}
        onAction={onAction}
        onToggleWordWrap={onToggleWordWrap}
        onSaveAll={onSaveAll}
        dirtyCount={2}
        overflowItems={[
          { label: "返回上一位置", shortcut: "Alt+←", disabled: true, onClick: onBack },
          { label: "前进到下一位置", shortcut: "Alt+→", disabled: false, onClick: onForward },
          { label: "文件大纲", shortcut: "⇧⌘O", onClick: onOutline },
        ]}
      />,
    );

    const toolbar = screen.getByRole("toolbar", { name: "编辑器操作" });
    expect(toolbar.querySelectorAll("button")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "查找" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "跳转到行" })).toBeNull();
    expect(screen.queryByRole("button", { name: "自动换行" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    const backItem = screen.getByRole("menuitem", { name: /返回上一位置/ }) as HTMLButtonElement;
    expect(backItem.disabled).toBe(true);
    fireEvent.click(screen.getByRole("menuitem", { name: /前进到下一位置/ }));
    expect(onForward).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /文件大纲/ }));
    expect(onOutline).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /跳转到行/ }));
    expect(onAction).toHaveBeenCalledWith("gotoLine");

    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    const wrapItem = screen.getByRole("menuitemcheckbox", { name: /自动换行/ });
    expect(wrapItem.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(wrapItem);
    expect(onToggleWordWrap).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "更多编辑器操作" }));
    expect(screen.getByRole("menuitem", { name: /保存全部（2）/ })).toBeTruthy();
  });
});
