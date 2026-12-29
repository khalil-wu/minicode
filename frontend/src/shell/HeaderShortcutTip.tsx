import type { ReactElement } from "react";
import { Tip } from "../components/Tooltip";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";

// RSO8.lv, Noao.V and uU9h.T show the primary shortcut below the button.
export function HeaderShortcutTip({ title, bindings, children, delayDuration }: { title?: string; bindings: string[]; children: ReactElement; delayDuration?: number }) {
  const shortcut = formatShortcutForDisplay(bindings[0] ?? "");
  return <Tip delayDuration={delayDuration} lazyTrigger keepOpenOnPointerDown side="bottom" content={shortcut ? (
    <span className="mc-header-shortcut-tip">
      <span>{title}</span>
      <kbd>{shortcut.endsWith("[") || shortcut.endsWith("]")
        ? <span>{shortcut.slice(0, -1)}<span className="mc-header-shortcut-bracket">{shortcut.slice(-1)}</span></span>
        : shortcut}</kbd>
    </span>
  ) : title}>{children}</Tip>;
}
