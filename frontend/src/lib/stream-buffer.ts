export type StreamMetadata = {
  visibility?: string;
  role?: string;
  phase?: string;
  source?: string;
  [key: string]: unknown;
} | undefined;

type FlushFn = (
  buffered: string,
  conversationId?: string,
  source?: string,
  metadata?: StreamMetadata,
  messageId?: string,
) => void;

export interface StreamBuffer {
  push: (chunk: string, conversationId?: string, source?: string, metadata?: StreamMetadata, messageId?: string) => void;
  flush: () => void;
  destroy: () => void;
}

// Desktop 49173 webview/assets/async/509236.6d399853fc.js, nN and u2.
// Reasoning summaries arrive as whole display units. Other visible text
// advances by one 60 Hz budget, or more when a frame took longer.
const CHARS_PER_FRAME = 24;
const canAnimate = () => typeof requestAnimationFrame === "function"
  && (typeof document === "undefined" || document.visibilityState === "visible");

export function createStreamBuffer(onFlush: FlushFn): StreamBuffer {
  const streams = new Map<string | undefined, {
    source?: string;
    messageId?: string;
    metadataKey: string;
    firstShown: number;
    pending?: Parameters<FlushFn>;
  }>();
  let rafId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  const onVisibilityChange = () => {
    if (!canAnimate()) drain(false);
  };

  const drain = (reset: boolean, budget = Infinity) => {
    generation += 1;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }

    // Detach every batch before a consumer can push into another owner's queue.
    const batches: Parameters<FlushFn>[] = [];
    let hasTail = false;
    for (const [owner, stream] of streams) {
      const pending = stream.pending;
      if (reset || !pending) streams.delete(owner);
      if (!pending) continue;
      const [text, id, source, metadata, messageId] = pending;
      const count = metadata?.providerReasoningType === "reasoning_summary_text"
        ? text.length : Math.max(0, budget - stream.firstShown);
      stream.firstShown = 0;
      if (count < text.length) {
        if (count > 0) batches.push([text.slice(0, count), id, source, metadata, messageId]);
        pending[0] = text.slice(count);
        hasTail = true;
      } else {
        batches.push(pending);
        stream.pending = undefined;
      }
    }
    if (hasTail) scheduleFlush();
    for (const batch of batches) onFlush(...batch);
  };

  const flush = () => drain(true);
  const scheduleFlush = () => {
    if (timeoutId !== null) return;
    const scheduledGeneration = generation;
    const visible = canAnimate();
    if (visible) {
      const startedAt = performance.now();
      if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
      rafId = requestAnimationFrame(() => {
        if (scheduledGeneration !== generation) return;
        const elapsed = Math.min(performance.now() - startedAt, 500);
        drain(false, Math.round(CHARS_PER_FRAME * Math.max(1, elapsed / (1000 / 60))));
      });
    }
    // Hidden windows have no reliable rAF. Preserve the existing fail-safe
    // when a visible window stops delivering frames without a visibility event.
    timeoutId = setTimeout(() => {
      if (scheduledGeneration === generation) drain(false);
    }, visible ? 50 : 16);
  };

  return {
    push(chunk, conversationId, source, metadata, messageId) {
      if (!chunk) return;
      const metadataKey = metadata ? JSON.stringify(metadata) : "";
      const stream = streams.get(conversationId);
      if (!stream || stream.source !== source || stream.messageId !== messageId || stream.metadataKey !== metadataKey) {
        // A legacy unscoped delta may resolve to the foreground conversation.
        if (stream || (conversationId ? streams.has(undefined) : streams.size > 0)) flush();
        // Keep the first prefix synchronous and count it towards this frame.
        const firstShown = canAnimate() && metadata?.providerReasoningType !== "reasoning_summary_text"
          ? Math.min(chunk.length, CHARS_PER_FRAME) : chunk.length;
        streams.set(conversationId, {
          source, messageId, metadataKey, firstShown,
          pending: firstShown < chunk.length
            ? [chunk.slice(firstShown), conversationId, source, metadata, messageId] : undefined,
        });
        scheduleFlush();
        onFlush(chunk.slice(0, firstShown), conversationId, source, metadata, messageId);
        return;
      }

      if (stream.pending) stream.pending[0] += chunk;
      else stream.pending = [chunk, conversationId, source, metadata, messageId];
      scheduleFlush();
    },
    flush,
    destroy: flush,
  };
}
