declare module "monaco-editor/editor/contrib/zoneWidget/browser/zoneWidget.js" {
  import type { editor, IPosition, IRange } from "monaco-editor";
  export class ZoneWidget {
    domNode: HTMLElement;
    constructor(editor: editor.IStandaloneCodeEditor, options: { showFrame?: boolean; frameWidth?: number; isResizeable?: boolean; showArrow?: boolean; isAccessible?: boolean; className?: string; keepEditorSelection?: boolean; showInHiddenAreas?: boolean; ordinal?: number });
    create(): void;
    show(range: IPosition | IRange, heightInLines: number): void;
    dispose(): void;
    protected _fillContainer(container: HTMLElement): void;
    protected _relayout(heightInLines: number, useMax?: boolean): void;
  }
}
