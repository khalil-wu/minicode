import { describe, expect, it, vi } from "vitest";
import { createStreamBuffer } from "./stream-buffer";

describe("createStreamBuffer", () => {
  it("flushes pending text once before destroy", () => {
    const frame: { callback: FrameRequestCallback | null } = { callback: null };
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frame.callback = cb;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const onFlush = vi.fn();

    const buffer = createStreamBuffer(onFlush);
    buffer.push("h", "c1");
    buffer.push("ello", "c1");
    buffer.destroy();
    frame.callback?.(performance.now());

    expect(onFlush).toHaveBeenCalledTimes(2);
    expect(onFlush).toHaveBeenNthCalledWith(1, "h", "c1", undefined, undefined, undefined);
    expect(onFlush).toHaveBeenNthCalledWith(2, "ello", "c1", undefined, undefined, undefined);
    vi.unstubAllGlobals();
  });

  it("projects the first chunk synchronously and flushes the buffered continuation once", () => {
    const frame: { callback: FrameRequestCallback | null } = { callback: null };
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frame.callback = cb;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const onFlush = vi.fn();

    const buffer = createStreamBuffer(onFlush);
    buffer.push("h", "c1");
    expect(onFlush).toHaveBeenCalledWith("h", "c1", undefined, undefined, undefined);
    buffer.push("ello", "c1");
    buffer.flush();
    frame.callback?.(performance.now());

    expect(onFlush).toHaveBeenCalledTimes(2);
    expect(onFlush).toHaveBeenNthCalledWith(2, "ello", "c1", undefined, undefined, undefined);
    vi.unstubAllGlobals();
  });

  it("carries the source through to the flush callback", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const onFlush = vi.fn();
    const buffer = createStreamBuffer(onFlush);
    buffer.push("hi", "c1", "reply");
    buffer.flush();

    expect(onFlush).toHaveBeenCalledWith("hi", "c1", "reply", undefined, undefined);
    vi.unstubAllGlobals();
  });

  it("flushes pending text before a source change to preserve attribution", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const onFlush = vi.fn();
    const buffer = createStreamBuffer(onFlush);
    buffer.push("a", "c1", "stream");
    buffer.push("b", "c1", "reply");
    buffer.flush();

    // First flush keeps the original source; the second opens a new block.
    expect(onFlush).toHaveBeenNthCalledWith(1, "a", "c1", "stream", undefined, undefined);
    expect(onFlush).toHaveBeenNthCalledWith(2, "b", "c1", "reply", undefined, undefined);
    vi.unstubAllGlobals();
  });

  it("flushes pending text before a conversation change to avoid cross-conversation leaks", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const onFlush = vi.fn();
    const buffer = createStreamBuffer(onFlush);
    // Conversation A streams a chunk; before it flushes, conversation B's
    // chunk arrives with the same default source/metadata. The buffered A text
    // must flush to A, not be swept into B.
    buffer.push("a-text", "conv-a", "stream");
    buffer.push("b-text", "conv-b", "stream");
    buffer.flush();

    expect(onFlush).toHaveBeenNthCalledWith(1, "a-text", "conv-a", "stream", undefined, undefined);
    expect(onFlush).toHaveBeenNthCalledWith(2, "b-text", "conv-b", "stream", undefined, undefined);
    vi.unstubAllGlobals();
  });

  it("flushes pending text before a message id change to avoid cross-turn leaks", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const onFlush = vi.fn();
    const buffer = createStreamBuffer(onFlush);

    buffer.push("old", "conv-a", "stream", undefined, "assistant-old");
    buffer.push("new", "conv-a", "stream", undefined, "assistant-new");
    buffer.flush();

    expect(onFlush).toHaveBeenNthCalledWith(1, "old", "conv-a", "stream", undefined, "assistant-old");
    expect(onFlush).toHaveBeenNthCalledWith(2, "new", "conv-a", "stream", undefined, "assistant-new");
    vi.unstubAllGlobals();
  });

  it("falls back to a short timeout when animation frames do not fire", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const onFlush = vi.fn();
    const buffer = createStreamBuffer(onFlush);

    buffer.push("s", "conv-a", "stream");
    buffer.push("treamed", "conv-a", "stream");
    vi.advanceTimersByTime(49);
    expect(onFlush).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);

    expect(onFlush).toHaveBeenNthCalledWith(2, "treamed", "conv-a", "stream", undefined, undefined);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("projects both first deltas immediately and coalesces alternating replies by owner", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const writes: string[] = [];
    const buffer = createStreamBuffer((text, owner, item, _metadata, message) => {
      writes.push([owner, message, item, text].join("/"));
    });
    try {
      for (const i of [1, 2, 3, 4]) {
        buffer.push("a" + i, "A", "reply", { source: "model_final" }, "same-id");
        buffer.push("b" + i, "B", "reply", { source: "model_final" }, "same-id");
      }
      expect(writes).toEqual(["A/same-id/reply/a1", "B/same-id/reply/b1"]);
      buffer.flush();
      expect(writes.slice(2)).toEqual(["A/same-id/reply/a2a3a4", "B/same-id/reply/b2b3b4"]);
      buffer.destroy();
      expect(writes).toHaveLength(4);
    } finally {
      buffer.destroy();
      vi.unstubAllGlobals();
    }
  });

  it("drains pending reasoning at content, item and turn boundaries", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const writes: string[] = [];
    const buffer = createStreamBuffer((text, owner, item, metadata, message) => {
      writes.push([owner, message, item, metadata?.content_index, text].join("/"));
    });
    try {
      buffer.push("1", "A", "r", { content_index: 0 }, "m");
      buffer.push("2", "A", "r", { content_index: 0 }, "m");
      buffer.push("3", "A", "r", { content_index: 1 }, "m");
      buffer.push("4", "A", "r", { content_index: 1 }, "m");
      buffer.push("5", "A", "s", { content_index: 1 }, "m");
      buffer.push("6", "A", "s", { content_index: 1 }, "m");
      buffer.push("7", "A", "s", { content_index: 1 }, "retry");
      expect(writes).toEqual([
        "A/m/r/0/1", "A/m/r/0/2", "A/m/r/1/3", "A/m/r/1/4",
        "A/m/s/1/5", "A/m/s/1/6", "A/retry/s/1/7",
      ]);
    } finally {
      buffer.destroy();
      vi.unstubAllGlobals();
    }
  });

  it("detaches both queues before a re-entrant push and ignores stale frames after reconnect", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const writes: string[] = [];
    const buffer = createStreamBuffer((text) => {
      writes.push(text);
      if (text === "a2") buffer.push("b3", "B");
    });
    try {
      buffer.push("a1", "A");
      buffer.push("b1", "B");
      buffer.push("a2", "A");
      buffer.push("b2", "B");
      vi.advanceTimersByTime(50);
      expect(writes).toEqual(["a1", "b1", "a2", "b2"]);
      buffer.destroy();
      buffer.push("fresh", "B");
      buffer.push("tail", "B");
      for (const frame of frames.slice(0, -1)) frame(85);
      expect(writes.slice(4)).toEqual(["b3", "fresh"]);
      frames.at(-1)!(100);
      vi.advanceTimersByTime(50);
      expect(writes.slice(4)).toEqual(["b3", "fresh", "tail"]);
    } finally {
      buffer.destroy();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("shares the visible first frame budget with the synchronous prefix, then catches up after a slow frame", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const writes: string[] = [];
    const buffer = createStreamBuffer((text) => { writes.push(text); });
    try {
      const body = "x".repeat(155);
      buffer.push("h", "A", "reply");
      expect(writes).toEqual(["h"]);
      buffer.push(body, "A", "reply");
      const nextFrame = (elapsed: number) => {
        vi.advanceTimersByTime(elapsed);
        frames.shift()!(performance.now());
      };
      nextFrame(10);
      expect(writes.join("")).toHaveLength(24);
      nextFrame(10);
      expect(writes.join("")).toHaveLength(48);
      nextFrame(40);
      expect(writes.join("")).toHaveLength(106);
      buffer.flush();
      for (const frame of frames) frame(performance.now());
      expect(writes.join("")).toBe("h" + body);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      buffer.destroy();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("paces a large initial delta but leaves reasoning summaries intact", () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const written: Record<string, string> = { A: "", B: "" };
    const buffer = createStreamBuffer((text, id) => { written[id!] += text; });
    try {
      buffer.push("a".repeat(110), "A", "answer");
      buffer.push("b", "B", undefined, { providerReasoningType: "reasoning_summary_text" });
      buffer.push("b".repeat(109), "B", undefined, { providerReasoningType: "reasoning_summary_text" });
      expect(written.A).toHaveLength(24);
      frames.shift()!(performance.now());
      expect(written).toEqual({ A: "a".repeat(24), B: "b".repeat(110) });
      frames.shift()!(performance.now());
      expect(written.A).toHaveLength(48);
      vi.advanceTimersByTime(50);
      expect(written.A).toHaveLength(110);
      buffer.destroy();
      for (const frame of frames) frame(performance.now());
      expect(written.A).toHaveLength(110);
    } finally {
      buffer.destroy();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("drains on hide, uses the 16 ms hidden timer and removes stale visibility callbacks", () => {
    vi.useFakeTimers();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("document", doc);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const attached = vi.spyOn(doc, "addEventListener");
    const detached = vi.spyOn(doc, "removeEventListener");
    const writes: string[] = [];
    const buffer = createStreamBuffer((text) => { writes.push(text); });
    try {
      buffer.push("a", "A");
      buffer.push("x".repeat(88), "A");
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
      expect(writes.join("")).toHaveLength(89);
      buffer.push("y".repeat(80), "A");
      vi.advanceTimersByTime(15);
      expect(writes.join("")).toHaveLength(89);
      vi.advanceTimersByTime(1);
      expect(writes.join("")).toHaveLength(169);
      expect(frames).toHaveLength(1);
      doc.visibilityState = "visible";
      buffer.push("z".repeat(40), "A");
      frames[0](performance.now());
      expect(writes.join("")).toHaveLength(169);
      buffer.destroy();
      expect(writes.join("")).toHaveLength(209);
      expect(attached).toHaveBeenCalledTimes(2);
      expect(detached).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      buffer.destroy();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
