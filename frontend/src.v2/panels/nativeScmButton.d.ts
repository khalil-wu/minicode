declare module "monaco-editor/base/browser/ui/button/button.js" {
  export class Button {
    constructor(container: HTMLElement, options: { buttonBackground?: string; buttonForeground?: string; buttonHoverBackground?: string; buttonBorder?: string });
    element: HTMLElement;
    label: string;
    enabled: boolean;
    onDidClick(listener: () => void): { dispose(): void };
    dispose(): void;
  }
}
