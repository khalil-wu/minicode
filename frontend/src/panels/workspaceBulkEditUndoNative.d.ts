declare module "monaco-editor/editor/browser/services/bulkEditService.js" {
  import type * as Monaco from "monaco-editor/editor/editor.api.js";
  export const IBulkEditService: unknown;
  export class ResourceEdit {}
  export type SnippetTextEdit = Monaco.languages.TextEdit & { insertAsSnippet?: boolean };
  export class ResourceTextEdit extends ResourceEdit {
    constructor(resource: Monaco.Uri, textEdit: SnippetTextEdit, versionId?: number, metadata?: unknown);
    readonly resource: Monaco.Uri;
    readonly textEdit: SnippetTextEdit;
    readonly versionId?: number;
    static is(edit: unknown): edit is ResourceTextEdit | (Monaco.languages.IWorkspaceTextEdit & { textEdit: SnippetTextEdit });
  }
  export class ResourceFileEdit extends ResourceEdit {
    constructor(oldResource?: Monaco.Uri, newResource?: Monaco.Uri, options?: unknown, metadata?: unknown);
  }
  export interface BulkEditService {
    apply(edits: ResourceEdit[] | Monaco.languages.WorkspaceEdit, options?: unknown): Promise<{ ariaSummary: string; isApplied: boolean }>;
  }
}

declare module "monaco-editor/editor/contrib/snippet/browser/snippetParser.js" {
  export class SnippetParser {
    static escape(value: string): string;
    parse(value: string, insertFinalTabstop?: boolean): {
      toString(): string;
      placeholders: Array<{ index: number }>;
      offset(marker: unknown): number;
    };
  }
}

declare module "monaco-editor/editor/contrib/dropOrPasteInto/browser/edit.js" {
  import type * as Monaco from "monaco-editor/editor/editor.api.js";
  import type { ResourceTextEdit } from "monaco-editor/editor/browser/services/bulkEditService.js";
  export function createCombinedWorkspaceEdit(
    uri: Monaco.Uri,
    ranges: Monaco.IRange[],
    edit: { insertText: string | { snippet: string }; additionalEdit?: { edits?: unknown[] } },
  ): { edits: Array<ResourceTextEdit | unknown> };
}

declare module "monaco-editor/editor/standalone/browser/standaloneServices.js" {
  export namespace StandaloneServices {
    function get<T>(serviceId: unknown): T;
  }
}

declare module "monaco-editor/platform/undoRedo/common/undoRedo.js" {
  import type * as Monaco from "monaco-editor/editor/editor.api.js";
  export const IUndoRedoService: unknown;
  export class UndoRedoGroup {
    readonly id: number;
    nextOrder(): number;
  }
  export interface IWorkspaceUndoRedoElement {
    readonly type: 1;
    readonly resources: readonly Monaco.Uri[];
    readonly label: string;
    readonly code: string;
    readonly confirmBeforeUndo?: boolean;
    undo(): Promise<void> | void;
    redo(): Promise<void> | void;
  }
  export interface UndoRedoService {
    pushElement(element: IWorkspaceUndoRedoElement): void;
  }
}

declare module "monaco-editor/platform/commands/common/commands.js" {
  export const ICommandService: unknown;
  export interface CommandService {
    executeCommand<T = unknown>(commandId: string, ...args: unknown[]): Promise<T>;
  }
}
