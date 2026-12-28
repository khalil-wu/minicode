import { useLayoutEffect, useRef } from "react";
import { EditorState, type Plugin } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import type { Node, Schema } from "prosemirror-model";
import "prosemirror-view/style/prosemirror.css";

/**
 * v7ut → eFVb.zI → wON9.w4 uses scv1's basic schema, td7D.lE's
 * initial reference restoration and MnjQ.jw's text serialization. The actual
 * wON9 basic plugin suite includes keyboard/line-boundary handling, history,
 * jy3N URL links, gapcursor, clipboard and placeholder owners. This is the
 * basic schema branch, with rich text, code blocks and plainTextMode disabled.
 */
export interface VisualizationPromptCodec {
  schema: Schema;
  restorePrompt: (prompt: string) => Node;
  serializeDocument: (document: Node) => string;
  createBasicPlugins: (options: {
    defaultTextKind: "prompt";
    enableFileMentions: false;
    enableSkillMentions: false;
    enableSlashCommands: false;
    enableRichText: false;
    enableCodeBlocks: false;
    plainTextMode: false;
    enterBehavior: "newline";
    onSubmit: () => void;
  }) => readonly Plugin[];
  /** bII7 owns real span click/Enter/Space, actions popup and close-focus restoration. */
  attachLinkInteractions: (view: EditorView, options: { openTarget: "external-browser" }) => () => void;
}

export const parseVisualizationPrompt = (prompt: string, codec: VisualizationPromptCodec) => codec.restorePrompt(prompt);

export function createVisualizationPromptEditor(host: HTMLElement, options: {
  prompt: string; codec: VisualizationPromptCodec; label: string;
  onChange: (prompt: string) => void; onSubmit: () => void;
}) {
  const view = new EditorView(host, {
    state: EditorState.create({ schema: options.codec.schema, doc: parseVisualizationPrompt(options.prompt, options.codec),
      plugins: options.codec.createBasicPlugins({ defaultTextKind: "prompt", enableFileMentions: false,
        enableSkillMentions: false, enableSlashCommands: false, enableRichText: false, enableCodeBlocks: false,
        plainTextMode: false, enterBehavior: "newline", onSubmit: options.onSubmit }) }),
    attributes: { role: "textbox", "aria-label": options.label, "aria-multiline": "true", spellcheck: "true",
      "data-enter-behavior": "newline", class: "mc-visualization-prompt-editor ProseMirror" },
    dispatchTransaction(transaction) {
      view.updateState(view.state.apply(transaction));
      if (transaction.docChanged) options.onChange(options.codec.serializeDocument(view.state.doc));
    },
  });
  const detachLinks = options.codec.attachLinkInteractions(view, { openTarget: "external-browser" });
  return { view, destroy: () => { detachLinks(); view.destroy(); } };
}

/** The confirmation owns an independent editor and history, without app drafts. */
export function VisualizationPromptEditor({ prompt, codec, onChange, onSubmit, label, active }: {
  prompt: string; codec: VisualizationPromptCodec;
  onChange: (prompt: string) => void; onSubmit: () => void;
  label: string; active: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<EditorView | null>(null);
  const latest = useRef({ onChange, onSubmit });
  useLayoutEffect(() => { latest.current = { onChange, onSubmit }; }, [onChange, onSubmit]);
  useLayoutEffect(() => {
    const controller = createVisualizationPromptEditor(host.current!, { prompt, codec, label,
      onChange: value => latest.current.onChange(value), onSubmit: () => latest.current.onSubmit() });
    editor.current = controller.view;
    return () => { controller.destroy(); editor.current = null; };
  }, []);
  useLayoutEffect(() => { if (active) editor.current?.focus(); }, [active]);
  return <div ref={host} className="mc-visualization-prompt-host" data-composer-input-layout="multiline" />;
}
