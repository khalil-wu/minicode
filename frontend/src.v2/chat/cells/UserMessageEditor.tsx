import { useRef, useState } from "react";
import { RichComposerEditor, type ComposerContextSuggestion } from "../../composer/RichComposerEditor";
import { MenuOverlay } from "../../composer/MenuOverlay";
import { composerSkillReference, type ComposerReferenceInsertion, type InlineComposerReference } from "../../composer/composer-references";
import { composerTokenAtSelection, type ComposerSelection } from "../../composer/inputSelection";
import type { RichComposerDocument } from "../../composer/rich-composer-document";
import { uploadComposerFiles } from "../../composer/uploads";
import { useI18n } from "../../i18n";
import { workspaceFilePathsEqual } from "../../lib/workspace-path";
import { pushToast } from "../../overlays/ToastContainer";
import { useAppStore } from "../../stores";
import { useUserMessageEditPending } from "../editUserMessage";
import type { LocalUserMessageFormat } from "../localUserMessageFormats";
import "./user-message-editor.css";

export type UserMessageEditDraft = {
  message: string;
  format: LocalUserMessageFormat;
  selection?: ComposerSelection;
  document?: RichComposerDocument;
};

export function UserMessageEditor({ draft, conversationId, messageId, workspaceRoot, allowEmptyMessage, onDraftChange, onCancel, onSubmit }: {
  draft: UserMessageEditDraft;
  conversationId: string;
  messageId: string;
  workspaceRoot?: string;
  allowEmptyMessage: boolean;
  onDraftChange(draft: UserMessageEditDraft): void;
  onCancel(): void;
  onSubmit(draft: UserMessageEditDraft): Promise<void>;
}) {
  const { t } = useI18n();
  const draftsReady = useAppStore(state => state.composerDraftsReady);
  const sendShortcut = useAppStore(state => state.sendShortcut);
  const workingDirectory = useAppStore(state => workspaceRoot ?? state.workingDirectory);
  const [submitting, setSubmitting] = useState(false);
  const [menuKind, setMenuKind] = useState<"mention" | "skill" | null>(null);
  const [menuFilter, setMenuFilter] = useState("");
  const [referenceInsertion, setReferenceInsertion] = useState<ComposerReferenceInsertion | undefined>(undefined);
  const selectionRef = useRef<ComposerSelection>(draft.selection ?? { start: draft.message.length, end: draft.message.length });
  const contextSuggestionRef = useRef<ComposerContextSuggestion | null>(null);
  const pendingRemounted = useUserMessageEditPending(conversationId, messageId);
  const isSubmitting = submitting || pendingRemounted;
  const composing = useRef(false);

  const closeMenu = () => {
    setMenuKind(null);
    setMenuFilter("");
    contextSuggestionRef.current = null;
  };

  const syncCompletionMenu = (message: string, selection: ComposerSelection) => {
    selectionRef.current = selection;
    if (selection.composing || selection.start !== selection.end) {
      closeMenu();
      return;
    }
    const token = composerTokenAtSelection(message, selection);
    if (token?.kind === "skill") {
      setMenuKind("skill");
      setMenuFilter(token.value);
      return;
    }
    if (token?.kind === "mention") {
      setMenuKind("mention");
      setMenuFilter(token.value);
      return;
    }
    closeMenu();
  };

  const handleContextSuggestionChange = (state: ComposerContextSuggestion | null) => {
    contextSuggestionRef.current = state;
    if (state && state.activation !== "synthetic") {
      setMenuKind("mention");
      setMenuFilter(`@${state.query}`);
    } else if (!state) {
      setMenuKind((current) => (current === "mention" ? null : current));
      setMenuFilter((current) => (current.startsWith("@") ? "" : current));
    }
  };

  const handleMenuSelect = (value: string, reference?: InlineComposerReference) => {
    if (!value) {
      closeMenu();
      return;
    }
    const token = composerTokenAtSelection(draft.message, selectionRef.current);
    const suggestion = contextSuggestionRef.current;
    const range = suggestion
      ? { start: suggestion.replacementRange.from, end: suggestion.replacementRange.to }
      : token
        ? { start: token.start, end: token.end }
        : selectionRef.current;

    const insertInlineReference = (inlineRef: InlineComposerReference) => {
      if (draft.format === "plain") {
        const prefix = inlineRef.kind === "skill" ? `$${inlineRef.name}` : `@${inlineRef.path || inlineRef.name}`;
        const nextText = `${draft.message.slice(0, range.start)}${prefix} ${draft.message.slice(range.end)}`;
        const nextCursor = range.start + prefix.length + 1;
        onDraftChange({ ...draft, message: nextText, selection: { start: nextCursor, end: nextCursor } });
      } else {
        setReferenceInsertion({ reference: inlineRef, selection: range });
      }
      closeMenu();
    };

    if (menuKind === "skill") {
      const encodedPath = value.match(/^skill-path:(.+)$/)?.[1];
      const encodedName = value.match(/^skill-name:(.+)$/)?.[1];
      const skillPath = encodedPath ? decodeURIComponent(encodedPath) : "";
      const skillName = encodedName ? decodeURIComponent(encodedName) : value.replace(/^\$/, "");
      const skill = useAppStore.getState().availableSkills.find((item) => (
        skillPath
          ? workspaceFilePathsEqual(item.path, skillPath, workingDirectory)
          : item.name === skillName
      ));
      if (skill) {
        insertInlineReference(composerSkillReference(skill));
        return;
      }
      if (skillName) {
        insertInlineReference({ kind: "skill", name: skillName, path: skillPath || undefined });
        return;
      }
      closeMenu();
      return;
    }

    if (reference) {
      insertInlineReference(reference);
      return;
    }
    const encodedPlugin = value.match(/^plugin:(.+)$/)?.[1];
    if (encodedPlugin) {
      const configName = decodeURIComponent(encodedPlugin);
      insertInlineReference({ kind: "plugin", name: configName, configName, path: `plugin://${configName}` });
      return;
    }
    const fileMatch = value.match(/^(file|folder):(.+)$/);
    if (fileMatch) {
      const [, refKind, targetPath] = fileMatch;
      const name = targetPath.split(/[\\/]/).filter(Boolean).pop() || targetPath;
      insertInlineReference({ kind: refKind === "folder" ? "folder" : "file", name, path: targetPath });
      return;
    }
    const cleaned = value.replace(/^@/, "").trim();
    if (cleaned) {
      const name = cleaned.split(/[\\/]/).filter(Boolean).pop() || cleaned;
      insertInlineReference({ kind: "file", name, path: cleaned });
      return;
    }
    closeMenu();
  };

  const handlePaste = (event: ClipboardEvent) => {
    const files = Array.from(event.clipboardData?.files ?? []);
    if (files.length > 0) {
      event.preventDefault();
      void uploadComposerFiles(files);
    }
  };

  const handleDrop = (event: DragEvent) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (files.length > 0) {
      event.preventDefault();
      void uploadComposerFiles(files);
    }
  };

  const submit = async () => {
    if (isSubmitting || !draftsReady || (!draft.message.trim() && !allowEmptyMessage)) return;
    closeMenu();
    setSubmitting(true);
    try {
      await onSubmit(draft);
    } catch (error) {
      pushToast(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setSubmitting(false);
    }
  };
  const keyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || composing.current || event.keyCode === 229) return;
    if (menuKind !== null) {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === "Tab") {
        return;
      }
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (!event.repeat) onCancel();
      return;
    }
    const modifier = event.metaKey || event.ctrlKey;
    if (event.key === "Enter" && !event.shiftKey && !event.altKey
      && (modifier || sendShortcut === "enter" || (sendShortcut === "cmdIfMultiline" && !draft.message.includes("\n")))) {
      event.preventDefault();
      if (!event.repeat) void submit();
    }
  };
  return <div className="user-cell-editor-shell">
    <form className="user-cell-editor" data-user-message-edit onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="user-cell-editor-input" data-codex-escape-boundary style={{ position: "relative" }}>
        <MenuOverlay
          open={menuKind !== null}
          kind={menuKind ?? "mention"}
          filter={menuFilter}
          workspaceRoot={workingDirectory}
          ownerKey={`inline-edit:${conversationId}:${messageId}`}
          onSelect={handleMenuSelect}
          placement="above"
        />
        <RichComposerEditor value={draft.message} document={draft.document} disabled={!draftsReady}
          conversationId={conversationId} workspaceRoot={workspaceRoot}
          placeholder={t("编辑消息")} ariaLabel={t("编辑消息")}
          enterBehavior={sendShortcut === "mod-enter" ? "cmdAlways" : sendShortcut} plainTextMode={draft.format === "plain"}
          initialSelection={draft.selection ?? { start: draft.message.length, end: draft.message.length }} initialFocus
          referenceInsertion={referenceInsertion}
          onContextSuggestionChange={handleContextSuggestionChange}
          onFocusChange={() => {}}
          onChange={(message, selection, document) => {
            setReferenceInsertion(undefined);
            syncCompletionMenu(message, selection);
            onDraftChange({ ...draft, message, selection, document });
          }}
          onSelectionChange={(message, selection) => {
            syncCompletionMenu(message, selection);
            onDraftChange({ ...draft, message, selection });
          }}
          onKeyDown={keyDown} onPaste={handlePaste} onDrop={handleDrop}
          onCompositionChange={value => { composing.current = value; }} />
      </div>
      <div className="user-cell-editor-actions">
        <button type="button" className="user-cell-editor-button user-cell-editor-cancel" disabled={isSubmitting}
          onClick={() => { if (!isSubmitting) onCancel(); }}>{t("取消")}</button>
        <button type="submit" className="user-cell-editor-button user-cell-editor-send" aria-busy={isSubmitting || undefined}
          disabled={isSubmitting || !draftsReady || (!draft.message.trim() && !allowEmptyMessage)}>
          {isSubmitting ? <EditorSpinner /> : null}{t("发送")}
        </button>
      </div>
    </form>
  </div>;
}

function EditorSpinner() {
  return <svg className="user-cell-editor-spinner" width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path opacity=".3" d="M18 12C18 8.68629 15.3137 6 12 6C8.68629 6 6 8.68629 6 12C6 15.3137 8.68629 18 12 18C15.3137 18 18 15.3137 18 12ZM20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12C4 7.58172 7.58172 4 12 4C16.4183 4 20 7.58172 20 12Z" fill="currentColor" />
    <path d="M12 4C16.4183 4 20 7.58172 20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12H6C6 15.3137 8.68629 18 12 18C15.3137 18 18 15.3137 18 12C18 8.68629 15.3137 6 12 6V4Z" fill="currentColor" />
  </svg>;
}
