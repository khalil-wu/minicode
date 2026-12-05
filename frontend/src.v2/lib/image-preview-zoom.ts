export type ImagePreviewZoomCommand = { type: "step-zoom"; delta: number } | { type: "reset-zoom" };

// hEYZ owns the preview keyboard context and the current zoom command handler stack.
const zoomHandlers: Array<(command: ImagePreviewZoomCommand) => void> = [];
let previewCount = 0;
const listeners = new Set<() => void>();

export function imagePreviewIsOpen() { return previewCount > 0; }

export function subscribeImagePreviewContext(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function retainImagePreviewContext() {
  let retained = true;
  previewCount += 1;
  for (const listener of listeners) listener();
  return () => {
    if (!retained) return;
    retained = false;
    previewCount = Math.max(0, previewCount - 1);
    for (const listener of listeners) listener();
  };
}

export function registerImagePreviewZoomHandler(handler: (command: ImagePreviewZoomCommand) => void) {
  let active = true;
  zoomHandlers.push(handler);
  return () => {
    if (!active) return;
    active = false;
    const index = zoomHandlers.lastIndexOf(handler);
    if (index >= 0) zoomHandlers.splice(index, 1);
  };
}

export function dispatchImagePreviewZoomCommand(command: ImagePreviewZoomCommand) {
  zoomHandlers[zoomHandlers.length - 1]?.(command);
}

export function imagePreviewAllowsKeyboardNavigation(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return true;
  const editable = target.closest("[contenteditable]");
  return !target.isContentEditable && (!editable || editable.getAttribute("contenteditable") === "false")
    && !target.closest('input, textarea, select, [role="slider"], [role="spinbutton"], [role="combobox"], [role="listbox"], [role="grid"], [role="tree"], [role="tablist"], [role="menu"]');
}
