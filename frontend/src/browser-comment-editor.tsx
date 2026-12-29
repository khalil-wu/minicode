import { useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { BrowserCommentEditor } from "./panels/BrowserCommentEditor";
import { BrowserCommentAdjustments } from "./panels/BrowserCommentAdjustments";
import type { BrowserCommentControl, BrowserCommentView, CommentMessage } from "./panels/browser-comment-view";

interface LocalCommentView {
  isMac: boolean;
  listen: (apply: (model: BrowserCommentView & { insets: number[] }) => void) => void;
  notify: (control: BrowserCommentControl) => void;
}

const bridge = (window as Window & { browserCommentView?: LocalCommentView }).browserCommentView;
const root = document.getElementById("root")!;

function Editor({ model, controls }: { model: BrowserCommentView; controls: LocalCommentView }) {
  const stage = useRef(root);
  const [text, setText] = useState(model.body);
  const [values, setValues] = useState(model.values);
  const revision = useRef(0);
  const send = controls.notify;
  useLayoutEffect(() => { send({ action: "mounted" }); }, [send]);
  const formatMessage: CommentMessage = ({ id }, args) =>
    (model.labels[id] ?? id).replace(/\{(\w+)\}/g, (_, key) => String(args?.[key] ?? ""));
  const blocked = model.blocked || revision.current > model.acknowledged;
  return <>
    {model.error && <div role="alert">{model.error}</div>}
    <BrowserCommentEditor
      inline
      clippedViewport
      formatMessage={formatMessage}
      mac={controls.isMac}
      session={{
        sessionId: "active", editCommentId: model.editing ? "saved" : undefined,
        url: "", text: model.body, primaryAnchor: { id: "target", selector: "", ...model.anchor },
        additionalAnchors: [], createdAt: 0, updatedAt: 0,
      }}
      stage={stage}
      value={text}
      busy={model.busy}
      canSend={model.canSend}
      saved={model.saved}
      edits={model.adjusting.edits}
      changed={!!(model.adjusting.edits?.text || model.adjusting.edits?.declarations.length)}
      blocked={blocked}
      initialOffset={model.offset}
      onMove={offset => send({ action: "move", offset })}
      onChange={value => { setText(value); send({ action: "update-text", text: value }); }}
      onSubmit={action => send({ action, text, revision: model.adjusting.revision })}
      onCancel={() => send({ action: "cancel" })}
      onDelete={() => send({ action: "delete-comment" })}
      onHover={() => {}}
      onRemove={() => {}}
      onAdjust={() => send({ action: "toggle" })}
      adjustments={<BrowserCommentAdjustments
        formatMessage={formatMessage}
        state={model.adjusting}
        values={values}
        onChange={next => {
          setValues(next);
          send({ action: "preview-comment", values: next, revision: ++revision.current });
        }}
        disabled={model.busy}
      />}
    />
  </>;
}

// Only the isolated annotation host provides this bridge. Opening this entry
// in a regular browser or in the main application gives it no desktop access.
if (bridge) {
  const application = createRoot(root);
  bridge.listen(model => {
    root.style.inset = model.insets.map(value => -value + "px").join(" ");
    document.documentElement.lang = model.language;
    document.documentElement.dataset.theme = model.dark ? "dark" : "light";
    document.documentElement.style.colorScheme = model.dark ? "dark" : "light";
    document.documentElement.toggleAttribute("data-font-smoothing", model.antialias);
    for (const [name, value] of Object.entries(model.variables)) {
      if (name.startsWith("--")) document.documentElement.style.setProperty(name, value);
    }
    application.render(<Editor model={model} controls={bridge} />);
  });
}
