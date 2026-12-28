declare module "monaco-editor/base/browser/ui/splitview/splitview.js" {
  export const Sizing: { Distribute: unknown; Invisible(cachedVisibleSize: number): unknown };
  interface SplitViewItem { element: HTMLElement; minimumSize: number; maximumSize: number; onDidChange: unknown; priority?: number; layout(size: number, offset?: number, context?: number): void }
  export class SplitView {
    constructor(container: HTMLElement, options?: { orientation?: 0 | 1; proportionalLayout?: boolean; descriptor?: { size: number; views: Array<{ size: number; view: SplitViewItem }> } });
    addView(view: SplitViewItem, size: number | unknown, index?: number, skipLayout?: boolean): void;
    layout(size: number, context?: number): void;
    getViewSize(index: number): number;
    distributeViewSizes(): void;
    resizeView(index: number, size: number): void;
    style(styles: { separatorBorder: { isTransparent(): boolean; toString(): string } }): void;
    onDidSashChange(listener: () => void): { dispose(): void };
    onDidSashReset(listener: () => void): { dispose(): void };
    dispose(): void;
  }
}
declare module "monaco-editor/base/common/event.js" {
  export const Event: { None: (listener: (...args: unknown[]) => void) => { dispose(): void } };
}
