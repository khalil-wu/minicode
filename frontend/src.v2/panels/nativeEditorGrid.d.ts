declare module "monaco-editor/base/browser/ui/splitview/splitview.js" {
  export const Sizing: { Distribute: unknown };
  interface SplitViewItem { element: HTMLElement; minimumSize: number; maximumSize: number; onDidChange: unknown; layout(size: number): void }
  export class SplitView {
    constructor(container: HTMLElement, options?: { orientation?: 0 | 1; proportionalLayout?: boolean; descriptor?: { size: number; views: Array<{ size: number; view: SplitViewItem }> } });
    addView(view: SplitViewItem, size: number | unknown, index?: number): void;
    layout(size: number): void;
    getViewSize(index: number): number;
    distributeViewSizes(): void;
    onDidSashChange(listener: () => void): { dispose(): void };
    onDidSashReset(listener: () => void): { dispose(): void };
    dispose(): void;
  }
}
declare module "monaco-editor/base/common/event.js" {
  export const Event: { None: (listener: (...args: unknown[]) => void) => { dispose(): void } };
}
