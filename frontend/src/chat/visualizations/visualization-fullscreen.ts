type FullscreenContainer = HTMLElement & { currentCSSZoom?: number };

/** tD fixes the same guest wrapper to JwGC's live preview placeholder. */
export function placeVisualizationFullscreen(container: FullscreenContainer, placeholder: HTMLElement) {
  const popover = typeof container.showPopover === "function" && typeof container.hidePopover === "function";
  const position = () => {
    const bounds = placeholder.getBoundingClientRect();
    const zoom = container.currentCSSZoom || 1;
    container.style.position = "fixed";
    container.style.inset = "auto";
    const parent = container.offsetParent?.getBoundingClientRect();
    container.style.top = `${(bounds.top - (parent?.top ?? 0)) / zoom}px`;
    container.style.left = `${(bounds.left - (parent?.left ?? 0)) / zoom}px`;
    container.style.width = `${bounds.width / zoom}px`;
    container.style.height = `${bounds.height / zoom}px`;
  };
  position();
  if (popover) {
    container.setAttribute("popover", "manual");
    container.showPopover();
    position();
  }
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
  observer?.observe(placeholder);
  window.addEventListener("resize", position);
  window.addEventListener("scroll", position, true);
  const focusInside = (event: FocusEvent) => {
    const target = event.target;
    const dialog = placeholder.closest('[role="dialog"]');
    if (!(target instanceof Node) || dialog === null || dialog.contains(target) || container.contains(target)) return;
    dialog.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
  };
  const tabToGuest = (event: KeyboardEvent) => {
    if (event.key !== "Tab") return;
    const buttons = placeholder.closest('[role="dialog"]')?.querySelectorAll<HTMLButtonElement>("button:not([disabled])");
    const boundary = event.shiftKey ? buttons?.item(0) : buttons?.item((buttons?.length ?? 0) - 1);
    if (event.target !== boundary) return;
    event.preventDefault();
    container.querySelector<HTMLElement>("webview, iframe")?.focus();
  };
  document.addEventListener("focusin", focusInside, true);
  document.addEventListener("keydown", tabToGuest, true);
  return () => {
    observer?.disconnect();
    window.removeEventListener("resize", position);
    window.removeEventListener("scroll", position, true);
    document.removeEventListener("focusin", focusInside, true);
    document.removeEventListener("keydown", tabToGuest, true);
    if (popover && container.matches(":popover-open")) container.hidePopover();
    if (popover) container.removeAttribute("popover");
    for (const property of ["position", "inset", "top", "left", "width", "height"]) container.style.removeProperty(property);
  };
}
