/* @vitest-environment jsdom */
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStore } from "../stores";
import { PanelVisibilityContext } from "../shell/panel-visibility";
import { ComposerTextarea } from "./ComposerTextarea";
import type { ComposerSelection } from "./input-selection";
import { inlineComposerReferences, richComposerSchema as schema, richDocumentState, type RichComposerDocument } from "./rich-composer-document";
import { appendPromptTextToActiveComposer, getActiveComposerPromptInput } from "./composer-prompt-input";

interface Draft { value: string; document?: RichComposerDocument; selection?: ComposerSelection }
const observed: Record<string, Draft> = {};
const submit = vi.fn();

function InputOwner({ label, root, initial, side = false, visible = true, rich = true }: {
  label: string; root: string; initial: Draft; side?: boolean; visible?: boolean; rich?: boolean;
}) {
  const [draft, setDraft] = useState(initial);
  observed[label] = draft;
  return <PanelVisibilityContext.Provider value={visible}><div hidden={!visible} {...(!visible ? { inert: "" } : {})}>
    <ComposerTextarea rich={rich} documentKey={label} conversationId={side ? label : undefined} ariaLabel={label}
      workspaceRoot={root} value={draft.value} richDocument={draft.document}
      references={draft.document ? inlineComposerReferences(draft.document) : undefined}
      onChange={(value, selection, document) => setDraft({ value, selection, document })}
      onSelectionChange={(_value, selection) => setDraft(current => ({ ...current, selection,
        document: current.document ? { ...current.document, selection } : undefined }))} onSubmit={submit} />
  </div></PanelVisibilityContext.Provider>;
}

const referencedDraft = (): Draft => {
  const reference = { kind: "file" as const, name: "owned.ts", path: "/main/owned.ts", range: { startLineNumber: 2, endLineNumber: 4, endColumn: 8 } };
  const document = { ...richDocumentState(schema.node("doc", null, schema.node("paragraph", null, [schema.text("Keep "),
    schema.nodes.context_mention.create({ reference }), schema.text(" and **literal draft**")]))), selection: { start: 2, end: 5 } };
  return { value: document.markdown, document, selection: document.selection };
};

beforeEach(() => { useAppStore.setState({ composerDraftsReady: true, composerPlainTextMode: false, sendShortcut: "enter" }); submit.mockClear(); });
afterEach(() => { cleanup(); for (const key of Object.keys(observed)) delete observed[key]; });

describe("real composer prompt append owner", () => {
  it("appends through the live rich transaction without replacing the selected draft or reference metadata", () => {
    const initial = referencedDraft();
    render(<InputOwner label="main" root="/main" initial={initial} />);
    const input = screen.getByRole("textbox", { name: "main" });
    act(() => expect(appendPromptTextToActiveComposer("  Create a new document with [@Local Writer](plugin://documents@local). Start by asking me what it should be about.")).toBe(true));
    expect(observed.main.value).toBe(`${initial.value} Create a new document with [@Local Writer](plugin://documents@local). Start by asking me what it should be about.`);
    expect(inlineComposerReferences(observed.main.document!)[0]).toEqual(inlineComposerReferences(initial.document!)[0]);
    expect(inlineComposerReferences(observed.main.document!)[1]).toMatchObject({ kind: "plugin", configName: "documents@local", path: "plugin://documents@local", name: "Local Writer" });
    expect(observed.main.selection).toMatchObject({ start: observed.main.value.length, end: observed.main.value.length });
    expect(document.activeElement).toBe(input);
    expect(submit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: "z", ctrlKey: true });
    expect(observed.main.value).toBe(initial.value);
    expect(inlineComposerReferences(observed.main.document!)).toEqual(inlineComposerReferences(initial.document!));
  });

  it("keeps a final code block intact and inserts the prompt into the following block", () => {
    const document = richDocumentState(schema.node("doc", null, schema.node("code_block", { params: "ts" }, schema.text("const keep = 1;"))));
    render(<InputOwner label="main" root="/main" initial={{ value: document.markdown, document }} />);
    act(() => { appendPromptTextToActiveComposer("Create a new spreadsheet with [@Local Sheets](plugin://spreadsheets@local)."); });
    expect(observed.main.document!.document.content[0]).toEqual(document.document.content[0]);
    expect(observed.main.document!.document.content[1].type).toBe("paragraph");
    expect(observed.main.value).toContain("Create a new spreadsheet with [@Local Sheets](plugin://spreadsheets@local).");
    expect(submit).not.toHaveBeenCalled();
  });

  it("routes to the remembered side input, then to the visible primary owner while retaining the hidden draft and selection", () => {
    const side = referencedDraft();
    const view = render(<><InputOwner label="main" root="/main" initial={{ value: "Main draft" }} />
      <InputOwner label="side" root="/side" side initial={side} /></>);
    fireEvent.focus(screen.getByRole("textbox", { name: "side" }));
    expect(getActiveComposerPromptInput()?.workspaceRoot).toBe("/side");
    act(() => { appendPromptTextToActiveComposer("side continuation"); });
    expect(observed.side.value).toBe(`${side.value} side continuation`);
    expect(observed.main.value).toBe("Main draft");
    const retained = observed.side;
    view.rerender(<><InputOwner label="main" root="/main" initial={{ value: "Main draft" }} />
      <InputOwner label="side" root="/side" side visible={false} initial={side} /></>);
    expect(getActiveComposerPromptInput()?.workspaceRoot).toBe("/main");
    act(() => { appendPromptTextToActiveComposer("main continuation"); });
    expect(observed.main.value).toBe("Main draft main continuation");
    expect(observed.side).toEqual(retained);
    view.unmount();
    expect(appendPromptTextToActiveComposer("unavailable")).toBe(false);
    expect(submit).not.toHaveBeenCalled();
  });

  it("appends literal input after the existing newline, preserves trailing space and moves the caret to the end", () => {
    render(<InputOwner label="main" root="/main" rich={false} initial={{ value: "Keep this\n" }} />);
    const input = screen.getByRole("textbox", { name: "main" }) as HTMLTextAreaElement;
    input.setSelectionRange(1, 5);
    act(() => { appendPromptTextToActiveComposer("   Create a new site with [@Local Site](plugin://sites@local) "); });
    expect(input.value).toBe("Keep this\nCreate a new site with [@Local Site](plugin://sites@local) ");
    expect(input.selectionStart).toBe(input.value.length);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(observed.main.value).toBe(input.value);
    expect(submit).not.toHaveBeenCalled();
  });
});
