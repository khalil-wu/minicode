/** JNtf's default animateHeight observes the actual body and clears only its own inline styles. */
export function observeDialogHeight(content: HTMLElement, body: HTMLElement) {
  if (typeof ResizeObserver === "undefined") return undefined;
  let measurementFrame: number | null = null;
  let readyFrame: number | null = null;
  let lastHeight = -1;
  let ready = false;
  const request = () => {
    if (measurementFrame !== null) return;
    measurementFrame = requestAnimationFrame(() => {
      measurementFrame = null;
      const { borderTopWidth, borderBottomWidth } = getComputedStyle(content);
      const height = (body.offsetHeight || body.scrollHeight) + parseFloat(borderTopWidth) + parseFloat(borderBottomWidth);
      if (!Number.isFinite(height) || Math.abs(height - lastHeight) < .5) return;
      lastHeight = height;
      content.style.setProperty("--dialog-content-height", `${height}px`);
      content.style.height = "var(--dialog-content-height)";
      if (ready) return;
      if (readyFrame !== null) cancelAnimationFrame(readyFrame);
      readyFrame = requestAnimationFrame(() => { ready = true; content.dataset.dialogHeightReady = "true"; });
    });
  };
  request();
  const observer = new ResizeObserver(request);
  observer.observe(body);
  return () => {
    observer.disconnect();
    if (measurementFrame !== null) cancelAnimationFrame(measurementFrame);
    if (readyFrame !== null) cancelAnimationFrame(readyFrame);
    content.style.removeProperty("--dialog-content-height");
    content.style.height = "";
    delete content.dataset.dialogHeightReady;
  };
}
