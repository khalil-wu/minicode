/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorView } from "prosemirror-view";
import { RichComposerEditor, type ComposerInputHandle, type RichComposerInputHandle } from "./RichComposerEditor";
import { inlineComposerReferences, richComposerSchema as schema, richDocumentState } from "./rich-composer-document";

vi.hoisted(() => Object.defineProperty(globalThis, "matchMedia", { configurable: true,
  value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));

beforeEach(() => {
  const rect = new DOMRect(0, 0, 600, 80);
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [rect] });
  Object.defineProperty(Range.prototype, "getBoundingClientRect", { configurable: true, value: () => rect });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(rect);
  vi.spyOn(window, "scrollBy").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each(["plain", "rich", "code"])("appends literal text and an inline plugin after a %s draft in one undo step", mode => {
  const ref = createRef<RichComposerInputHandle>();
  const change = vi.fn();
  const code = mode === "code" ? richDocumentState(schema.node("doc", null,
    schema.node("code_block", { params: "ts" }, schema.text("const keep = 1;")))) : undefined;
  const original = code?.markdown ?? "Keep my draft";
  const props = { value: original, document: code, disabled: false, placeholder: "Write", ariaLabel: "Prompt", enterBehavior: "enter",
    plainTextMode: mode === "plain", initialSelection: { start: 1, end: 4 }, initialFocus: true,
    onChange: change, onSelectionChange: vi.fn(), onFocusChange: vi.fn(), onKeyDown: vi.fn(),
    onPaste: vi.fn(), onDrop: vi.fn(), onCompositionChange: vi.fn() };
  const view = render(<RichComposerEditor ref={ref} {...props} />);
  // The editor publishes the restored draft once when it mounts.
  expect(change.mock.calls.map(([value]) => value)).toEqual([original]);
  change.mockClear();
  const plugin = { kind: "plugin" as const, name: "Sites", configName: "sites@local", path: "plugin://sites@local" };
  act(() => ref.current!.appendText(" Create a site: ", plugin));
  expect(change).toHaveBeenCalledTimes(1);
  const [value, selection, document] = change.mock.calls[0];
  if (code) {
    expect(document.document.content[0]).toEqual(code.document.content[0]);
    expect(document.document.content[1].type).toBe("paragraph");
  } else expect(value).toContain("Keep my draft Create a site: ");
  expect(selection).toMatchObject({ start: value.length, end: value.length });
  expect(inlineComposerReferences(document)).toEqual([plugin]);
  const input = screen.getByRole("textbox", { name: "Prompt" });
  expect(input.querySelectorAll("[data-composer-reference]")).toHaveLength(1);
  fireEvent.keyDown(input, { key: "z", ctrlKey: true });
  expect(change.mock.calls.at(-1)![0]).toBe(original);
  expect(input.querySelectorAll("[data-composer-reference]")).toHaveLength(0);
  change.mockClear();
  view.rerender(<RichComposerEditor ref={ref} {...props} disabled />);
  act(() => ref.current!.appendText("No edit", plugin));
  expect(change).not.toHaveBeenCalled();
});

it("mounts once, preserves selection and skips unchanged editor props while rendering real changes", () => {
  const propsUpdate = vi.spyOn(EditorView.prototype, "setProps");
  const stateUpdate = vi.spyOn(EditorView.prototype, "updateState");
  const ref = createRef<ComposerInputHandle>();
  const props = { value: "Retained text", disabled: false, placeholder: "Write", ariaLabel: "Prompt", enterBehavior: "enter",
    plainTextMode: true, initialSelection: { start: 2, end: 5 }, initialFocus: true,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onFocusChange: vi.fn(), onKeyDown: vi.fn(),
    onPaste: vi.fn(), onDrop: vi.fn(), onCompositionChange: vi.fn() };
  const view = render(<RichComposerEditor ref={ref} {...props} />);
  expect(stateUpdate).not.toHaveBeenCalled();
  expect(propsUpdate).not.toHaveBeenCalled();
  expect([ref.current!.selectionStart, ref.current!.selectionEnd]).toEqual([2, 5]);
  view.rerender(<RichComposerEditor ref={ref} {...props} references={[]} />);
  expect(propsUpdate).not.toHaveBeenCalled();
  expect(stateUpdate).not.toHaveBeenCalled();
  view.rerender(<RichComposerEditor ref={ref} {...props} disabled ariaLabel="Paused prompt" />);
  const input = screen.getByRole("textbox", { name: "Paused prompt" });
  expect(input.getAttribute("aria-disabled")).toBe("true");
  expect(input.getAttribute("contenteditable")).toBe("false");
  expect([ref.current!.selectionStart, ref.current!.selectionEnd]).toEqual([2, 5]);
  expect(propsUpdate).toHaveBeenCalledTimes(1);
});

it("updates empty placeholders and applies deferred input changes after IME completion", async () => {
  const props = { value: "", disabled: false, placeholder: "Initial prompt", ariaLabel: "Prompt", enterBehavior: "enter",
    plainTextMode: true, initialSelection: { start: 0, end: 0 }, initialFocus: false,
    onChange: vi.fn(), onSelectionChange: vi.fn(), onFocusChange: vi.fn(), onKeyDown: vi.fn(),
    onPaste: vi.fn(), onDrop: vi.fn(), onCompositionChange: vi.fn() };
  const view = render(<RichComposerEditor {...props} />);
  const input = screen.getByRole("textbox", { name: "Prompt" });
  expect(input.getAttribute("data-placeholder")).toBe("Initial prompt");
  view.rerender(<RichComposerEditor {...props} placeholder="Changed prompt" />);
  expect(input.getAttribute("data-placeholder")).toBe("Changed prompt");
  fireEvent.compositionStart(input);
  view.rerender(<RichComposerEditor {...props} value="恢复输入" placeholder="Final prompt" disabled />);
  expect(input.textContent).toBe("");
  fireEvent.compositionEnd(input);
  await act(() => new Promise(resolve => setTimeout(resolve, 30)));
  expect(input.textContent).toBe("恢复输入");
  expect(input.getAttribute("aria-disabled")).toBe("true");
});

it("provides floating selection formatting, safe link protocol validation, link editing popover, and searchable code block language detection (W11UI-09)", async () => {
  const onChange = vi.fn();
  const ref = createRef<ComposerInputHandle>();
  render(
    <RichComposerEditor
      ref={ref}
      value="Hello rich world"
      disabled={false}
      placeholder="Write"
      ariaLabel="Rich prompt"
      enterBehavior="enter"
      plainTextMode={false}
      initialSelection={{ start: 0, end: 0 }}
      initialFocus={true}
      onChange={onChange}
      onSelectionChange={vi.fn()}
      onFocusChange={vi.fn()}
      onKeyDown={vi.fn()}
      onPaste={vi.fn()}
      onDrop={vi.fn()}
      onCompositionChange={vi.fn()}
    />,
  );

  // Select "rich" and verify floating format toolbar appears
  act(() => ref.current!.setSelectionRange(6, 10));
  const toolbar = await screen.findByRole("toolbar", { name: "文本格式" });
  fireEvent.click(screen.getByRole("button", { name: "加粗" }));
  expect(onChange.mock.calls.at(-1)?.[0]).toContain("**rich**");

  fireEvent.click(screen.getByRole("button", { name: "标题 2" }));
  expect(onChange.mock.calls.at(-1)?.[0]).toContain("## ");

  // Insert link with dangerous protocol -> blocked with alert
  fireEvent.click(screen.getByRole("button", { name: "插入链接" }));
  const urlInput = screen.getByRole("textbox", { name: "链接地址" });
  fireEvent.change(urlInput, { target: { value: "javascript:alert(1)" } });
  fireEvent.click(screen.getByRole("button", { name: "应用" }));
  expect(screen.getByRole("alert").textContent).toContain("http://");
  expect(onChange.mock.calls.at(-1)?.[0]).not.toContain("javascript:");

  // Insert valid https link
  fireEvent.change(urlInput, { target: { value: "https://example.com/docs" } });
  fireEvent.click(screen.getByRole("button", { name: "应用" }));
  expect(onChange.mock.calls.at(-1)?.[0]).toContain("https://example.com/docs");
  expect(toolbar).toBeTruthy();

  // Click the rendered anchor -> open link popover -> edit text & remove link
  const anchor = document.querySelector(".composer-rich-text a[href]") as HTMLAnchorElement;
  expect(anchor).toBeTruthy();
  fireEvent.click(anchor);
  const linkDialog = await screen.findByRole("dialog", { name: "链接选项" });
  expect(linkDialog).toBeTruthy();
  const editHref = screen.getByRole("textbox", { name: "链接 URL" });
  fireEvent.change(editHref, { target: { value: "data:text/html,evil" } });
  fireEvent.click(screen.getByRole("button", { name: "保存链接" }));
  expect(screen.getByRole("alert").textContent).toContain("http://");
  fireEvent.click(screen.getByRole("button", { name: "移除链接" }));
  expect(onChange.mock.calls.at(-1)?.[0]).not.toContain("https://example.com/docs");

  // Render code block -> auto-detects TypeScript and allows searching & switching language
  cleanup();
  const codeChange = vi.fn();
  render(
    <RichComposerEditor
      value={"```\ninterface User { id: string; }\n```"}
      disabled={false}
      placeholder="Write"
      ariaLabel="Code prompt"
      enterBehavior="enter"
      plainTextMode={false}
      initialSelection={{ start: 0, end: 0 }}
      initialFocus={false}
      onChange={codeChange}
      onSelectionChange={vi.fn()}
      onFocusChange={vi.fn()}
      onKeyDown={vi.fn()}
      onPaste={vi.fn()}
      onDrop={vi.fn()}
      onCompositionChange={vi.fn()}
    />,
  );
  const langBtn = await screen.findByRole("button", { name: /代码块语言：自动检测：TypeScript/ });
  fireEvent.click(langBtn);
  const search = screen.getByRole("searchbox", { name: "搜索编程语言" });
  fireEvent.change(search, { target: { value: "rust" } });
  fireEvent.click(screen.getByRole("option", { name: "Rust" }));
  expect(codeChange.mock.calls.at(-1)?.[0]).toContain("```rust");
});

it.each([false, true])("AUDIT261205-FE-026: insertRestoredPastedTextAtSelection inserts in-place preserving ProseMirror undo history and caret (plainTextMode=%s)", (plainTextMode) => {
  const ref = createRef<RichComposerInputHandle>();
  let latestValue = "left right";
  let latestDoc: unknown;
  const onChange = vi.fn((value: string, _selection?: unknown, doc?: unknown) => {
    latestValue = value;
    latestDoc = doc;
  });
  const props = {
    value: latestValue,
    richDocument: undefined as never,
    disabled: false,
    placeholder: "Write",
    ariaLabel: "Restore prompt",
    enterBehavior: "enter",
    plainTextMode,
    initialSelection: { start: 10, end: 10 },
    initialFocus: true,
    onChange,
    onSelectionChange: vi.fn(),
    onFocusChange: vi.fn(),
    onKeyDown: vi.fn(),
    onPaste: vi.fn(),
    onDrop: vi.fn(),
    onCompositionChange: vi.fn(),
  };
  const view = render(<RichComposerEditor ref={ref} {...props} />);
  const input = screen.getByRole("textbox", { name: "Restore prompt" });

  // Create a real edit step first so we have prior undo history before expansion
  act(() => {
    ref.current!.setSelectionRange(5, 5);
    expect(ref.current!.insertTextAtCursor("mid ")).toBe(true);
  });
  expect(latestValue).toBe("left mid right");
  // Simulate controlled parent re-rendering with the updated value/richDocument
  view.rerender(<RichComposerEditor ref={ref} {...props} value={latestValue} richDocument={latestDoc as never} />);

  // Move caret to middle ("left ") and spy on updateState to ensure expansion uses a transaction, not state rebuild
  act(() => ref.current!.setSelectionRange(5, 5));
  const stateUpdateSpy = vi.spyOn(EditorView.prototype, "updateState");

  act(() => {
    expect(ref.current!.insertRestoredPastedTextAtSelection("RESTORED\nLINE2")).toBe(true);
  });
  expect(latestValue).toBe("left RESTORED\nLINE2mid right");
  // Re-render parent with controlled document — must NOT reset EditorState or destroy history
  view.rerender(<RichComposerEditor ref={ref} {...props} value={latestValue} richDocument={latestDoc as never} />);

  // Caret stays right after inserted text (not jumped to document end)
  expect(ref.current!.selectionStart).toBe("left RESTORED\nLINE2".length);
  expect(ref.current!.selectionEnd).toBe("left RESTORED\nLINE2".length);
  expect(ref.current!.selectionStart).toBeLessThan(latestValue.length);
  // EditorState was updated via dispatch transaction (1 call for dispatch), never rebuilt by external sync
  expect(stateUpdateSpy).toHaveBeenCalledTimes(1);

  // 1st Undo reverts ONLY the expanded pasted text back to "left mid right"
  fireEvent.keyDown(input, { key: "z", ctrlKey: true });
  expect(latestValue).toBe("left mid right");

  // 2nd Undo reverts the prior "mid " insertion back to "left right" — proving undo history survived!
  fireEvent.keyDown(input, { key: "z", ctrlKey: true });
  expect(latestValue).toBe("left right");
});

it("AUDIT261205-FE-030: RichComposerEditor.isCursorAtEnd accurately distinguishes collapsed end caret from middle, multiline line-1, and ranges", () => {
  const ref = createRef<RichComposerInputHandle>();
  const baseProps = {
    value: "",
    disabled: false,
    placeholder: "Write",
    ariaLabel: "End gate prompt",
    enterBehavior: "enter",
    plainTextMode: false,
    initialSelection: { start: 0, end: 0 },
    initialFocus: true,
    onChange: vi.fn(),
    onSelectionChange: vi.fn(),
    onFocusChange: vi.fn(),
    onKeyDown: vi.fn(),
    onPaste: vi.fn(),
    onDrop: vi.fn(),
    onCompositionChange: vi.fn(),
  };
  const view = render(<RichComposerEditor ref={ref} {...baseProps} />);
  expect(ref.current!.isCursorAtEnd()).toBe(true);

  view.rerender(<RichComposerEditor ref={ref} {...baseProps} value={"line 1\n\nline 2"} />);
  act(() => ref.current!.setSelectionRange(6, 6));
  expect(ref.current!.isCursorAtEnd()).toBe(false);

  act(() => ref.current!.setSelectionRange(0, 14));
  expect(ref.current!.isCursorAtEnd()).toBe(false);

  act(() => ref.current!.setSelectionRange(14, 14));
  expect(ref.current!.isCursorAtEnd()).toBe(true);
});

it("keeps edits separated across blur/focus boundaries when browser annotations are added or replaced within newGroupDelay", () => {
  const ref = createRef<RichComposerInputHandle>();
  const onContextSuggestionChange = vi.fn();
  let latestValue = "";
  let latestDoc: unknown;
  const onChange = vi.fn((value: string, _selection?: unknown, doc?: unknown) => {
    latestValue = value;
    latestDoc = doc;
  });
  const baseProps = {
    disabled: false,
    placeholder: "Write",
    ariaLabel: "Prompt",
    enterBehavior: "enter",
    plainTextMode: false,
    initialSelection: { start: 0, end: 0 },
    initialFocus: true,
    references: [] as [],
    onChange,
    onSelectionChange: vi.fn(),
    onFocusChange: vi.fn(),
    onKeyDown: vi.fn(),
    onPaste: vi.fn(),
    onDrop: vi.fn(),
    onCompositionChange: vi.fn(),
    onContextSuggestionChange,
  };

  // Mirrors Composer.tsx: browser_annotation mentions are stored outside inlineReferences
  // and do not mutate the ProseMirror document, while interacting with the browser card
  // blurs and refocuses the composer within ProseMirror's default 500ms newGroupDelay.
  const view = render(<RichComposerEditor ref={ref} {...baseProps} value={latestValue} document={latestDoc as never} />);
  const input = screen.getByRole("textbox", { name: "Prompt" });
  const original = "Keep this existing text";

  act(() => {
    expect(ref.current!.insertTextAtCursor(original)).toBe(true);
  });
  expect(latestValue).toBe(original);
  view.rerender(<RichComposerEditor ref={ref} {...baseProps} value={latestValue} document={latestDoc as never} />);

  // User leaves composer to add a browser annotation comment.
  const suggestionsBeforeBlur = onContextSuggestionChange.mock.calls.length;
  fireEvent.blur(input);
  expect(onContextSuggestionChange.mock.calls.length).toBe(suggestionsBeforeBlur);
  view.rerender(<RichComposerEditor ref={ref} {...baseProps} value={latestValue} document={latestDoc as never} references={[]} />);

  // User returns within <500ms, moves to end, and appends "!".
  fireEvent.focus(input);
  act(() => {
    ref.current!.setSelectionRange(original.length, original.length);
    expect(ref.current!.insertTextAtCursor("!")).toBe(true);
  });
  expect(latestValue).toBe(original + "!");
  view.rerender(<RichComposerEditor ref={ref} {...baseProps} value={latestValue} document={latestDoc as never} />);

  // User leaves composer to edit & save the browser annotation comment, then returns.
  fireEvent.blur(input);
  view.rerender(<RichComposerEditor ref={ref} {...baseProps} value={latestValue} document={latestDoc as never} references={[]} />);
  fireEvent.focus(input);

  // First Undo must revert only "!", NOT coalesce back to "".
  fireEvent.keyDown(input, { key: "z", ctrlKey: true });
  expect(latestValue).toBe(original);

  // Redo restores "!".
  fireEvent.keyDown(input, { key: "z", ctrlKey: true, shiftKey: true });
  expect(latestValue).toBe(original + "!");

  // Two Undos revert back to "".
  fireEvent.keyDown(input, { key: "z", ctrlKey: true });
  expect(latestValue).toBe(original);
  fireEvent.keyDown(input, { key: "z", ctrlKey: true });
  expect(latestValue).toBe("");
});
