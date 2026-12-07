declare module "monaco-editor/base/browser/ui/button/button.js" {
  export class Button {
    constructor(container: HTMLElement, options: { secondary?: boolean; buttonBackground?: string; buttonForeground?: string; buttonHoverBackground?: string; buttonBorder?: string; [key: string]: unknown });
    element: HTMLElement;
    label: string;
    enabled: boolean;
    icon: { id: string };
    onDidClick(listener: (event?: UIEvent) => void): { dispose(): void };
    dispose(): void;
  }
}
