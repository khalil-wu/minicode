/* @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, getByRole } from "@testing-library/dom";
import { Schema } from "prosemirror-model";
import { EditorState, Selection, TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { createVisualizationPromptEditor } from "./VisualizationPromptEditor";
import { createVisualizationPromptCodec, serializeVisualizationPrompt } from "./visualization-prompt-codec";
import { nativeTextLinkPrefix, serializeNativePromptLink } from "./visualization-prompt-references";
import { VisualizationGapCursor, visualizationGapCursor } from "./native/visualization-gapcursor";

// ProseMirror resolves Mod when its keymap module is first imported.
vi.hoisted(() => Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" }));

const cleanup: (() => void)[] = [];
function editor(prompt: string) {
  const host = document.createElement("div"); document.body.append(host);
  const codec = createVisualizationPromptCodec({ locale: "zh-CN", openExternal: vi.fn(async () => true) });
  const onChange = vi.fn(), onSubmit = vi.fn();
  const instance = createVisualizationPromptEditor(host, { prompt, codec, label: "提示词", onChange, onSubmit });
  cleanup.push(instance.destroy);
  instance.view.dispatch(instance.view.state.tr.setSelection(TextSelection.atEnd(instance.view.state.doc)));
  return { ...instance, codec, onChange, onSubmit };
}
function key(view: EditorView, value: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key: value, cancelable: true, ...options });
  return view.someProp("handleKeyDown", handler => handler(view, event)) ?? false;
}
function paste(view: EditorView, text: string, html = "") {
  const event = new Event("paste", { cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { getData: (kind: string) => kind === "text/html" ? html : text } });
  return view.someProp("handlePaste", handler => handler(view, event, view.state.selection.content())) ?? false;
}
beforeEach(() => {
  const rectangle = new DOMRect(0, 0, 500, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rectangle] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rectangle });
  Object.defineProperty(window, "requestAnimationFrame", { configurable: true, value: vi.fn(() => 1) });
  Object.defineProperty(window, "cancelAnimationFrame", { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rectangle);
});
afterEach(() => {
  for (const destroy of cleanup.splice(0).reverse()) destroy();
  document.body.replaceChildren(); vi.restoreAllMocks();
});

describe("ordinary confirmation basic prompt codec", () => {
  it("restores references while preserving literal Markdown and authored blank lines", () => {
    const f = editor("# 标题\n\n**保留字面内容** [notes](/workspace/notes.md)\n");
    expect(f.view.state.schema.nodes.heading).toBeUndefined();
    expect(f.view.state.schema.marks.strong).toBeUndefined();
    expect(f.view.state.doc.childCount).toBe(4);
    expect(f.view.dom.querySelector('[at-mention-path="/workspace/notes.md"]')?.textContent).toBe("notes");
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe("# 标题\n\n**保留字面内容** [notes](/workspace/notes.md)\n");
  });

  it("roundtrips explicit link titles through the native Markdown title serializer", () => {
    const codec = createVisualizationPromptCodec({ locale: "en-US", openExternal: vi.fn(async () => true) });
    const prompt = serializeNativePromptLink("中文 [label]", `${nativeTextLinkPrefix}https://example.com/path`, 'title "quoted"');
    const restored = codec.restorePrompt(prompt), mark = restored.firstChild!.firstChild!.marks[0];
    expect(mark.attrs).toMatchObject({ href: "https://example.com/path", title: 'title "quoted"' });
    expect(codec.restorePrompt(codec.serializeDocument(restored)).toJSON()).toEqual(restored.toJSON());
  });

  it("uses newline Enter, submit Mod-Enter and isolated undo history", () => {
    const f = editor("原始内容");
    expect(key(f.view, "Enter")).toBe(true);
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe("原始内容\n");
    expect(f.onSubmit).not.toHaveBeenCalled();
    expect(key(f.view, "Enter", { metaKey: true })).toBe(true);
    expect(f.onSubmit).toHaveBeenCalledTimes(1);
    expect(key(f.view, "z", { metaKey: true })).toBe(true);
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe("原始内容");
    expect(key(f.view, "z", { metaKey: true })).toBe(false);
  });

  it("keeps composing Enter from submitting or changing the draft", () => {
    const f = editor("中文草稿");
    expect(key(f.view, "Enter", { metaKey: true, isComposing: true })).toBe(false);
    expect(f.onSubmit).not.toHaveBeenCalled();
    expect(f.onChange).not.toHaveBeenCalled();
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe("中文草稿");
  });

  it("pastes Markdown-looking plain text literally and preserves CRLF paragraph breaks", () => {
    const f = editor("");
    expect(paste(f.view, "[literal](/workspace/path)\r\n\r\n尾行")).toBe(true);
    expect(f.view.dom.querySelector("[at-mention-path]")).toBeNull();
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe("[literal](/workspace/path)\n\n尾行");
  });

  it.each([
    {
      label: "uses literal text when a single unformatted list disagrees with the clipboard text",
      text: "first\nsecond",
      html: '<ol start="3"><li>first</li><li>second</li></ol>',
      expected: "first\nsecond",
    },
    {
      label: "retains list markers when the parsed HTML matches the clipboard text",
      text: "3. first\n4. second",
      html: '<ol start="3"><li>first</li><li>second</li></ol>',
      expected: "3. first\n4. second",
    },
    {
      label: "retains list markers from adjacent structural blocks",
      text: "Introduction\nfirst\nsecond",
      html: '<p>Introduction</p><ol start="3"><li>first</li><li>second</li></ol>',
      expected: "Introduction\n3. first\n4. second",
    },
    {
      label: "retains list markers from actual document clipboard metadata",
      text: "first\nsecond",
      html: '<ol id="docs-internal-guid-source" start="3"><li>first</li><li>second</li></ol>',
      expected: "3. first\n4. second",
    },
  ])("$label without enabling rich list nodes", ({ text, html, expected }) => {
    const f = editor("");
    expect(paste(f.view, text, html)).toBe(true);
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe(expected);
    expect(f.view.state.schema.nodes.ordered_list).toBeUndefined();
    expect(f.view.state.schema.nodes.bullet_list).toBeUndefined();
  });

  it("copies explicit link targets as ordinary hyperlinks and labels as clipboard text", () => {
    const f = editor(`[网页](${nativeTextLinkPrefix}https://example.com/path)`);
    const serializer = f.view.someProp("clipboardSerializer")!;
    const content = document.createElement("div"); content.append(serializer.serializeFragment(f.view.state.doc.content));
    expect(content.querySelector("a")?.getAttribute("href")).toBe("https://example.com/path");
    expect(serializeVisualizationPrompt(f.view.state.doc, true)).toBe("[网页](https://example.com/path)");
  });
});

describe("native editable link popup", () => {
  function openLink(view: EditorView) {
    const link = view.dom.querySelector<HTMLElement>("[text-link-href]")!;
    link.focus(); fireEvent.keyDown(link, { key: "Enter" });
    return getByRole(document.body, "dialog", { name: "链接选项" });
  }
  it("opens by keyboard and saves edited link text with the authored apply asset", () => {
    const f = editor(`[网页](${nativeTextLinkPrefix}https://example.com/path)`);
    const popup = openLink(f.view);
    expect(f.onSubmit).not.toHaveBeenCalled();
    fireEvent.click(getByRole(popup, "button", { name: "编辑文本" }));
    const input = getByRole(popup, "textbox", { name: "文本" });
    const submit = getByRole(popup, "button", { name: "保存链接文本" });
    const apply = submit.querySelector("svg")!;
    expect([apply.getAttribute("data-source-icon"), apply.getAttribute("viewBox"), apply.getAttribute("width")])
      .toEqual(["checkmark-lg-light-12", "0 0 12 12", "12"]);
    fireEvent.input(input, { target: { value: "  修改后的网页  " } });
    fireEvent.submit(input.closest("form")!);
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe(`[修改后的网页](${nativeTextLinkPrefix}https://example.com/path)`);
    expect(document.body.contains(popup)).toBe(false);
    expect(f.view.dom.contains(document.activeElement)).toBe(true);
  });
  it("changes the URL action to remove-link and retains its display text", () => {
    const f = editor(`[网页](${nativeTextLinkPrefix}https://example.com/path)`), popup = openLink(f.view);
    fireEvent.click(getByRole(popup, "button", { name: "编辑链接" }));
    const input = getByRole(popup, "textbox", { name: "URL" });
    expect(getByRole(popup, "button", { name: "保存链接 URL" })).toBeTruthy();
    fireEvent.input(input, { target: { value: " " } });
    expect(getByRole(popup, "button", { name: "移除链接" }).hasAttribute("disabled")).toBe(false);
    fireEvent.submit(input.closest("form")!);
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe("网页");
    expect(f.view.dom.querySelector("[text-link-href]")).toBeNull();
  });
  it("keeps an invalid URL in the edit draft and restores actions on Escape", () => {
    const f = editor(`[网页](${nativeTextLinkPrefix}https://example.com/path)`), popup = openLink(f.view);
    fireEvent.click(getByRole(popup, "button", { name: "编辑链接" }));
    const input = getByRole(popup, "textbox", { name: "URL" });
    fireEvent.input(input, { target: { value: "javascript:fixture" } });
    fireEvent.submit(input.closest("form")!);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(f.codec.serializeDocument(f.view.state.doc)).toBe(`[网页](${nativeTextLinkPrefix}https://example.com/path)`);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(popup.dataset.mode).toBe("actions");
    expect(getByRole(popup, "button", { name: "打开链接" })).toBe(document.activeElement);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(document.body.contains(popup)).toBe(false);
    expect(f.view.dom.contains(document.activeElement)).toBe(true);
  });
  it("W6FE1-12: exposes open-link for mailto links, does not spin rAF loop, and avoids NaN on invalid <ol start>", () => {
    const f = editor(`[邮箱](${nativeTextLinkPrefix}mailto:fixture@example.com)`), popup = openLink(f.view);
    expect([...popup.querySelectorAll("button")].map(button => button.textContent)).toEqual(["打开链接", "编辑文本", "编辑链接"]);
    expect(window.requestAnimationFrame).not.toHaveBeenCalled();
    const listEditor = editor("");
    expect(paste(listEditor.view, "1. item", '<ol start="abc"><li>item</li></ol>')).toBe(true);
    expect(listEditor.codec.serializeDocument(listEditor.view.state.doc)).toBe("1. item");
    expect(listEditor.codec.serializeDocument(listEditor.view.state.doc)).not.toContain("NaN");
  });
});

describe("hgm5 gapcursor through the existing ProseMirror modules", () => {
  const schema = new Schema({ nodes: {
    doc: { content: "block+" }, paragraph: { content: "text*", group: "block", toDOM: () => ["p", 0] },
    atom: { atom: true, selectable: false, group: "block", toDOM: () => ["hr"] }, text: {},
  } });
  it("restores JSON selections and maps their actual bookmark positions", () => {
    const doc = schema.node("doc", null, [schema.node("atom"), schema.node("atom")]);
    const selection = new VisualizationGapCursor(doc.resolve(1));
    expect(VisualizationGapCursor.valid(doc.resolve(1))).toBe(true);
    expect(Selection.fromJSON(doc, selection.toJSON()).eq(selection)).toBe(true);
    expect(selection.visible).toBe(false);
    const transaction = EditorState.create({ schema, doc, selection }).tr.insert(0, schema.node("atom"));
    expect(selection.getBookmark().map(transaction.mapping).resolve(transaction.doc).head).toBe(2);
  });
  it("creates a real text paragraph before IME input at a gap", () => {
    const host = document.createElement("div"); document.body.append(host);
    const doc = schema.node("doc", null, [schema.node("atom"), schema.node("atom")]);
    const view = new EditorView(host, { state: EditorState.create({ schema, doc,
      selection: new VisualizationGapCursor(doc.resolve(1)), plugins: [visualizationGapCursor()] }) });
    cleanup.push(() => view.destroy());
    const event = new InputEvent("beforeinput", { inputType: "insertCompositionText", data: "中", isComposing: true });
    expect(view.someProp("handleDOMEvents", events => events.beforeinput?.(view, event))).toBeUndefined();
    expect(view.state.doc.child(1).type.name).toBe("paragraph");
    expect(view.state.selection).toBeInstanceOf(TextSelection);
    expect(view.state.selection.head).toBe(2);
  });
});

describe("FE8-10: OrdinaryVisualizationProvider external link confirmation and fullscreen suspension binding", () => {
  it("gates external links behind confirmation, updates externalLinkDialog snapshot while open, and blocks non-http(s) protocols", async () => {
    const React = await import("react");
    const { render, waitFor } = await import("@testing-library/react");
    const dialogService = await import("../../overlays/DialogService");
    const { OrdinaryVisualizationProvider, OrdinaryVisualizationSurface, useOrdinaryVisualizationSurface } = await import("./OrdinaryVisualizationSurface");
    const openExternal = vi.fn(async () => true);
    let resolveConfirm!: (value: boolean) => void;
    const confirmSpy = vi.spyOn(dialogService, "showConfirm").mockImplementation(() => new Promise<boolean>((resolve) => {
      resolveConfirm = resolve;
    }));
    const prevRuntime = window.__MINICODE_RUNTIME__;
    window.__MINICODE_RUNTIME__ = {
      desktop: {
        platformInfo: { platform: "darwin" },
        openExternal,
        saveFile: vi.fn(async () => {}),
        windowControls: {
          getState: vi.fn(async () => ({ isMaximized: false, isFullScreen: false, zoomFactor: 1 })),
          onStateChanged: vi.fn(() => () => {}),
        },
        visualizationSandbox: {
          registration: vi.fn(async () => ({ messagePorts: true, ordinaryVisualization: true })),
          prepare: vi.fn(() => new Promise(() => {})),
          release: vi.fn(async () => {}),
          consumeUserGesture: vi.fn(async () => false),
        },
      } as never,
    };

    let captured: ReturnType<typeof useOrdinaryVisualizationSurface> = null;
    function Probe() {
      const ctx = useOrdinaryVisualizationSurface();
      captured = ctx;
      React.useEffect(() => {
        ctx?.registry.requestPrefetch();
      }, [ctx]);
      return null;
    }

    const view = render(
      React.createElement(
        OrdinaryVisualizationProvider,
        null,
        React.createElement(
          OrdinaryVisualizationSurface,
          { id: "probe", threadId: "t1", active: true },
          React.createElement(Probe),
        ),
      ),
    );
    try {
      await waitFor(() => expect(captured?.presentation?.externalLinkDialog).toBeTruthy());
      const binding = captured!.presentation!.externalLinkDialog!;
      const states: boolean[] = [];
      const unsub = binding.subscribe(() => states.push(binding.getSnapshot()));
      expect(binding.getSnapshot()).toBe(false);

      // Non-http(s) scheme is rejected without opening confirm or calling desktop openExternal.
      captured!.openExternal("file:///etc/passwd");
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(openExternal).not.toHaveBeenCalled();

      // Valid https URL opens confirmation and flips externalLinkDialog snapshot to true.
      captured!.openExternal("https://example.com/safe");
      await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
      expect(binding.getSnapshot()).toBe(true);
      expect(openExternal).not.toHaveBeenCalled();

      // Declining closes dialog without opening external link.
      resolveConfirm(false);
      await waitFor(() => expect(binding.getSnapshot()).toBe(false));
      expect(openExternal).not.toHaveBeenCalled();

      // Confirming opens external link via openExternal and restores snapshot.
      captured!.openExternal("https://example.com/approved");
      await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(2));
      expect(binding.getSnapshot()).toBe(true);
      resolveConfirm(true);
      await waitFor(() => expect(openExternal).toHaveBeenCalledWith("https://example.com/approved"));
      await waitFor(() => expect(binding.getSnapshot()).toBe(false));
      expect(states).toEqual([true, false, true, false]);
      unsub();
    } finally {
      view.unmount();
      confirmSpy.mockRestore();
      window.__MINICODE_RUNTIME__ = prevRuntime;
    }
  });
});
