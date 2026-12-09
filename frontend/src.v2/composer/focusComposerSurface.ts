import type { MouseEvent } from "react";

// Original eFJR.Y, called by osar ComposerLayoutRoot.onMouseDown.
// See NOTICE.source-composer-surface. Only names and TypeScript types differ.
export function focusComposerSurface(event: MouseEvent<HTMLDivElement>): void {
  if (event.button !== 0 || event.defaultPrevented || !(event.target instanceof Element)
    || !event.currentTarget.contains(event.target)) return;
  const input = event.currentTarget.querySelector<HTMLElement>(".ProseMirror");
  if (input == null || input.contains(event.target)
    || event.currentTarget.contains(event.target.closest("a[href], button, input, select, textarea, [contenteditable='true'], [draggable='true'], [role='button'], [role='link'], [role='menuitem'], [role='option'], [tabindex]:not([tabindex='-1'])"))) return;
  event.preventDefault();
  input.focus();
}
