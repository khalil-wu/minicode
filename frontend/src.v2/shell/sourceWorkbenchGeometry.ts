import type { VSCodeWorkbenchBounds } from "../desktop/runtime";

/** ChatHostPart.minimumWidth (VS Code fd90a6de) includes both horizontal
 * margins. Preserve the existing compact fallback when the whole window
 * cannot fit the source's minimum and the chat card together. */
export function constrainCodeChatWidth(width: number, available: number, minimum: number, cardMinimum = 0): number {
  return Math.max(minimum, Math.min(available, Math.max(cardMinimum, width)));
}

/** Keep the existing CSS/Sash layout as the width owner, then share its DIP
 * endpoints between the native source, renderer chat and source Sash.
 * See NOTICE.source-vscode-workbench. This is a cross-surface adapter, not a
 * replacement for the original SplitView's sizing or pointer policies. */
export function layoutNativeSourceSplit(split: HTMLElement, zoomFactor: number, input: {
  chatWidth: number; chatOpen: boolean; integrated: boolean;
  sourceMinimumWidth?: number; cardMinimumWidth?: number; onConstrainChat: (width: number) => void;
}): VSCodeWorkbenchBounds | undefined {
  const source = split.querySelector<HTMLElement>(':scope > [data-source-workbench="vscode"]');
  const chat = split.querySelector<HTMLElement>(":scope > .mc-native-vscode-chat");
  const sash = split.querySelector<HTMLElement>(":scope > .mc-native-vscode-chat-sash");
  if (!source || !chat) return;
  const previousLayout = split.getAttribute("data-native-split-layout");
  let applied = false;
  // Read the unquantized production flex layout in this same synchronous
  // layout. Its padding/gap/minimums and fallback sash retain their consumers.
  split.removeAttribute("data-native-split-layout");
  try {
    const frame = split.getBoundingClientRect();
    if (!(frame.width > 0 && frame.height > 0)) return;
    const zoom = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
    let width = input.chatWidth;
    if (input.chatOpen && input.sourceMinimumWidth !== undefined) {
      // SplitView retains the allocated width on growth and at the next
      // Sash start. Apply it to this measurement before sending native bounds.
      const chatMinimum = parseFloat(getComputedStyle(chat).minWidth) || 0;
      width = constrainCodeChatWidth(width, frame.width - input.sourceMinimumWidth / zoom, chatMinimum, input.cardMinimumWidth);
      if (width !== input.chatWidth) input.onConstrainChat(width);
    }
    const rawWidth = `${width}px`;
    if (chat.style.width !== rawWidth) chat.style.width = rawWidth;
    const sourceRect = source.getBoundingClientRect();
    const chatRect = input.chatOpen ? chat.getBoundingClientRect() : undefined;
    const sashRect = input.chatOpen ? sash?.getBoundingClientRect() : undefined;
    const style = getComputedStyle(split);
    const originX = frame.left + (parseFloat(style.borderLeftWidth) || 0);
    const originY = frame.top + (parseFloat(style.borderTopWidth) || 0);
    const dip = (value: number) => Math.round(value * zoom);
    const left = dip(sourceRect.left), top = dip(sourceRect.top);
    // The integrated panes have one boundary. The fallback retains its actual
    // measured gaps, rather than treating the 4px Sash as an integrated pane.
    const boundary = dip(input.integrated && chatRect ? chatRect.left : sourceRect.right);
    const bottom = dip(sourceRect.bottom);
    const write = (name: string, value: number) => {
      const css = `${value}px`, key = `--source-layout-${name}`;
      if (split.style.getPropertyValue(key) !== css) split.style.setProperty(key, css);
    };
    const region = (name: string, x: number, y: number, right: number, end: number) => {
      write(`${name}-x`, x / zoom - originX);
      write(`${name}-y`, y / zoom - originY);
      write(`${name}-end-x`, right / zoom - originX);
      write(`${name}-end-y`, end / zoom - originY);
    };
    region("source", left, top, boundary, bottom);
    if (chatRect) region("chat", input.integrated ? boundary : dip(chatRect.left), dip(chatRect.top),
      dip(chatRect.right), dip(chatRect.bottom));
    if (sashRect) {
      const center = input.integrated ? boundary : dip((sashRect.left + sashRect.right) / 2);
      write("sash-center", center / zoom - originX);
      write("sash-y", dip(sashRect.top) / zoom - originY);
      write("sash-height", (dip(sashRect.bottom) - dip(sashRect.top)) / zoom);
    }
    split.setAttribute("data-native-split-layout", "true");
    if (input.integrated && chatRect) {
      // CSS layout may quantize DIP/zoom to its own subpixel grid. Read the
      // applied shared source edge once, so chat and Sash use that exact CSS
      // edge instead of independently quantizing an offset plus a width.
      const edge = source.getBoundingClientRect().right - originX;
      write("chat-x", edge);
      write("sash-center", edge);
    }
    const bounds: VSCodeWorkbenchBounds = { x: left, y: top, width: boundary - left, height: bottom - top };
    // The macOS source titlebar replaces HeaderBar and the Sash overlays the
    // shared boundary. Measure that first viewport without moving the current
    // fallback UI or counting its temporary header, padding and gaps.
    if (!input.integrated && split.parentElement?.dataset.nativeTitlebar === "true") {
      const parent = split.parentElement.getBoundingClientRect();
      const x = dip(parent.left), y = dip(parent.top);
      const width = dip(parent.right - (chatRect?.width ?? 0)) - x, height = dip(parent.bottom) - y;
      if (width > 0 && height > 0) bounds.startupBounds = { ...bounds, integrated: { x, y, width, height } };
    }
    applied = true;
    return bounds;
  } finally {
    if (!applied && previousLayout !== null) split.setAttribute("data-native-split-layout", previousLayout);
  }
}
