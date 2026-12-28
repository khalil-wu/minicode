/** An atomic move keeps a lightweight wrapper aligned with its target slot. */
export function moveAppContainer(host: HTMLElement, destination: HTMLElement) {
  if (host.parentElement === destination) return;
  (destination as HTMLElement & { moveBefore(node: Node, child: Node | null): void }).moveBefore(host, null);
}

export interface McpAppOverlayOptions {
  fullscreen: boolean;
  visible?: boolean;
  onGeometryChange?: (size: { width: number; height: number }) => void;
}

/** Single persistent overlay root on document.body so <webview> guests never reparent across layout transitions. */
export function ensureMcpAppGlobalHost(doc: Document = document): HTMLDivElement {
  const body = doc.body;
  for (const child of Array.from(body.children)) {
    if (child instanceof HTMLDivElement && child.dataset.mcpAppGlobalHost === "true") {
      return child;
    }
  }
  const host = doc.createElement("div");
  host.className = "mc-mcp-app-global-host";
  host.dataset.mcpAppGlobalHost = "true";
  body.appendChild(host);
  return host;
}

export function hideOverlayHost(host: HTMLElement) {
  host.style.visibility = "hidden";
  host.style.pointerEvents = "none";
  host.style.clipPath = "inset(100%)";
  host.inert = true;
  host.setAttribute("aria-hidden", "true");
}

function isAnchorHiddenByAncestors(anchor: HTMLElement, doc: Document): boolean {
  let node: HTMLElement | null = anchor;
  while (node && node !== doc.documentElement) {
    if (
      node.hidden
      || node.getAttribute("aria-hidden") === "true"
      || node.dataset.open === "false"
      || node.dataset.mcpAppParked === "true"
    ) {
      return true;
    }
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity || "1") === 0) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

/** Align a persistent global overlay container with its active inline or panel anchor without reparenting the guest. */
export function attachMcpAppOverlayAnchor(
  host: HTMLElement,
  anchor: HTMLElement | null,
  options: McpAppOverlayOptions,
): () => void {
  const doc = host.ownerDocument ?? document;
  const win = doc.defaultView ?? window;
  let lastSize: { width: number; height: number } | null = null;
  let rafId = 0;

  const sync = () => {
    if (options.visible === false || anchor === null || !anchor.isConnected || isAnchorHiddenByAncestors(anchor, doc)) {
      hideOverlayHost(host);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      hideOverlayHost(host);
      return;
    }

    const winW = win.innerWidth;
    const winH = win.innerHeight;
    let clipLeft = winW > 0 ? 0 : rect.left;
    let clipTop = winH > 0 ? 0 : rect.top;
    let clipRight = winW > 0 ? winW : rect.right;
    let clipBottom = winH > 0 ? winH : rect.bottom;

    for (let parent = anchor.parentElement; parent && parent !== doc.documentElement; parent = parent.parentElement) {
      if (parent === doc.body) continue;
      const cs = getComputedStyle(parent);
      const clipsX = cs.overflowX === "auto" || cs.overflowX === "scroll" || cs.overflowX === "hidden" || cs.overflowX === "clip";
      const clipsY = cs.overflowY === "auto" || cs.overflowY === "scroll" || cs.overflowY === "hidden" || cs.overflowY === "clip";
      if (!clipsX && !clipsY) continue;
      const pr = parent.getBoundingClientRect();
      // Skip unmeasured jsdom boxes that collapse to 0x0 unless explicitly styled collapsed.
      const hasBox = pr.width > 0 || pr.height > 0 || parent.style.width === "0px" || parent.style.height === "0px";
      if (!hasBox) continue;
      if (clipsX) {
        clipLeft = Math.max(clipLeft, pr.left);
        clipRight = Math.min(clipRight, pr.right);
      }
      if (clipsY) {
        clipTop = Math.max(clipTop, pr.top);
        clipBottom = Math.min(clipBottom, pr.bottom);
      }
    }

    const visibleLeft = Math.max(rect.left, clipLeft);
    const visibleTop = Math.max(rect.top, clipTop);
    const visibleRight = Math.min(rect.right, clipRight);
    const visibleBottom = Math.min(rect.bottom, clipBottom);
    if (visibleRight <= visibleLeft || visibleBottom <= visibleTop) {
      hideOverlayHost(host);
      return;
    }

    const zoom = (host as HTMLElement & { currentCSSZoom?: number }).currentCSSZoom || 1;
    host.style.position = "fixed";
    host.style.top = `${rect.top / zoom}px`;
    host.style.left = `${rect.left / zoom}px`;
    host.style.width = `${rect.width / zoom}px`;
    host.style.height = `${rect.height / zoom}px`;

    const topInset = Math.max(0, clipTop - rect.top);
    const rightInset = Math.max(0, rect.right - clipRight);
    const bottomInset = Math.max(0, rect.bottom - clipBottom);
    const leftInset = Math.max(0, clipLeft - rect.left);
    host.style.clipPath = topInset > 0 || rightInset > 0 || bottomInset > 0 || leftInset > 0
      ? `inset(${topInset / zoom}px ${rightInset / zoom}px ${bottomInset / zoom}px ${leftInset / zoom}px)`
      : "";
    host.style.visibility = "visible";
    host.style.opacity = "1";
    host.style.pointerEvents = "auto";
    host.inert = false;
    host.removeAttribute("aria-hidden");

    const rounded = { width: Math.round(rect.width), height: Math.round(rect.height) };
    if (lastSize === null || lastSize.width !== rounded.width || lastSize.height !== rounded.height) {
      lastSize = rounded;
      options.onGeometryChange?.(rounded);
    }
  };

  sync();

  if (options.visible === false || anchor === null || !anchor.isConnected) {
    return () => {};
  }

  const resizeObserver = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(sync);
  resizeObserver?.observe(anchor);
  resizeObserver?.observe(doc.documentElement);

  const mutationObserver = typeof MutationObserver === "undefined" ? null : new MutationObserver(sync);
  for (let node: HTMLElement | null = anchor; node && node !== doc.documentElement; node = node.parentElement) {
    resizeObserver?.observe(node);
    mutationObserver?.observe(node, {
      attributes: true,
      attributeFilter: ["style", "class", "hidden", "aria-hidden", "data-open", "data-expanded", "data-collapsed", "data-mcp-app-parked"],
    });
  }

  let transitioning = 0;
  const stopTransitionLoop = () => {
    if (rafId !== 0) {
      win.cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };
  const stepTransition = () => {
    sync();
    if (transitioning > 0) rafId = win.requestAnimationFrame(stepTransition);
    else rafId = 0;
  };
  const onTransitionRun = () => {
    transitioning += 1;
    if (rafId === 0) rafId = win.requestAnimationFrame(stepTransition);
  };
  const onTransitionDone = () => {
    transitioning = Math.max(0, transitioning - 1);
    if (transitioning === 0) {
      stopTransitionLoop();
      sync();
    }
  };

  const sidebar = anchor.closest("#workbench-right-sidebar");
  sidebar?.addEventListener("transitionrun", onTransitionRun);
  sidebar?.addEventListener("transitionend", onTransitionDone);
  sidebar?.addEventListener("transitioncancel", onTransitionDone);
  win.addEventListener("resize", sync);
  win.addEventListener("scroll", sync, true);

  return () => {
    stopTransitionLoop();
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    sidebar?.removeEventListener("transitionrun", onTransitionRun);
    sidebar?.removeEventListener("transitionend", onTransitionDone);
    sidebar?.removeEventListener("transitioncancel", onTransitionDone);
    win.removeEventListener("resize", sync);
    win.removeEventListener("scroll", sync, true);
    hideOverlayHost(host);
  };
}
