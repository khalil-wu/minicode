import { useEffect, useRef } from "react";
import { Button } from "monaco-editor/base/browser/ui/button/button.js";
import "../../node_modules/monaco-editor/esm/vs/base/browser/ui/codicons/codicon/codicon.css";

export function NativeScmActionButton({ label, disabled, onClick, onMenu, menuLabel }: {
  label: string; disabled: boolean; onClick: () => void; onMenu: (anchor: HTMLElement) => void; menuLabel: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  const buttons = useRef<{ primary: Button; menu: Button } | null>(null);
  const callbacks = useRef({ onClick, onMenu }); callbacks.current = { onClick, onMenu };
  useEffect(() => {
    const options = { buttonBackground: "var(--accent-primary)", buttonForeground: "#fff", buttonHoverBackground: "var(--accent-hover, var(--accent-primary))", buttonBorder: "var(--mc-code-border, transparent)" };
    const primary = new Button(host.current!, options);
    const menu = new Button(host.current!, options);
    menu.element.classList.add("monaco-dropdown-button");
    const clicked = primary.onDidClick(() => callbacks.current.onClick());
    const menuClicked = menu.onDidClick(() => callbacks.current.onMenu(menu.element));
    buttons.current = { primary, menu };
    return () => { clicked.dispose(); menuClicked.dispose(); primary.dispose(); menu.dispose(); buttons.current = null; };
  }, []);
  useEffect(() => {
    if (!buttons.current) return;
    buttons.current.primary.label = label;
    buttons.current.primary.enabled = !disabled;
    buttons.current.menu.label = "\ueab4";
    buttons.current.menu.element.style.fontFamily = "codicon";
    buttons.current.menu.element.setAttribute("aria-label", menuLabel);
    buttons.current.menu.element.setAttribute("aria-haspopup", "menu");
  }, [label, disabled, menuLabel]);
  return <div className="mc-scm-action-row button-container"><div ref={host} className="monaco-button-dropdown" /></div>;
}
