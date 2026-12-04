/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorView } from "prosemirror-view";
import { RichComposerEditor, type ComposerInputHandle } from "./RichComposerEditor";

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
  const toolbar = await screen.findByRole("toolbar", { name: "富文本格式工具栏" });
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
  const linkDialog = await screen.findByRole("dialog", { name: "编辑链接" });
  expect(linkDialog).toBeTruthy();
  const editHref = screen.getByRole("textbox", { name: "编辑链接地址" });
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
