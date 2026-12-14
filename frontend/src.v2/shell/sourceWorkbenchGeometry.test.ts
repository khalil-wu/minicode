/* @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { layoutNativeSourceSplit } from "./sourceWorkbenchGeometry";

function fixture() {
  const split = document.createElement("div");
  const source = document.createElement("main"), sash = document.createElement("div"), chat = document.createElement("aside");
  source.dataset.sourceWorkbench = "vscode";
  sash.className = "mc-native-vscode-chat-sash";
  chat.className = "mc-native-vscode-chat";
  chat.style.minWidth = "170px";
  split.append(source, sash, chat);
  const boundary = () => chat.hidden ? 742 : 742 - parseFloat(chat.style.width);
  split.getBoundingClientRect = () => new DOMRect(0, 0, 742, 600);
  source.getBoundingClientRect = () => new DOMRect(0, 0, boundary(), 600);
  chat.getBoundingClientRect = () => new DOMRect(boundary(), 0, 742 - boundary(), 600);
  sash.getBoundingClientRect = () => new DOMRect(boundary() - 2, 35, 4, 565);
  return { split, chat, onConstrainChat: vi.fn() };
}

describe("native Code split width", () => {
  it("uses the independent parent zoom once and shares the DIP edge with chat and Sash", () => {
    const { split, chat, onConstrainChat } = fixture();
    const bounds = layoutNativeSourceSplit(split, 1.25, { chatWidth: 700, chatOpen: true, integrated: true,
      sourceMinimumWidth: 438, onConstrainChat });
    expect(bounds).toEqual({ x: 0, y: 0, width: 438, height: 750 });
    expect(onConstrainChat).toHaveBeenCalledWith(742 - 438 / 1.25);
    expect(parseFloat(chat.style.width)).toBeCloseTo(391.6);
    for (const key of ["source-end-x", "chat-x", "sash-center"]) {
      expect(parseFloat(split.style.getPropertyValue(`--source-layout-${key}`))).toBeCloseTo(438 / 1.25);
    }
  });

  it("preserves the hidden chat width and the pre-chrome measurement", () => {
    const { split, chat, onConstrainChat } = fixture();
    const input = { chatWidth: 700, chatOpen: true, integrated: false, onConstrainChat };
    expect(layoutNativeSourceSplit(split, 1, input)?.width).toBe(42);
    chat.hidden = true;
    const bounds = layoutNativeSourceSplit(split, 1, { ...input, chatOpen: false, integrated: true, sourceMinimumWidth: 438 });
    expect(bounds?.width).toBe(742);
    expect(chat.style.width).toBe("700px");
    expect(onConstrainChat).not.toHaveBeenCalled();
  });
});
