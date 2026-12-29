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

export function createStreamBuffer(onFlush: FlushFn): StreamBuffer {
  // Desktop 49173 nN keeps concurrent conversations in separate frame queues.
  // In MiniCode an item/source change within one conversation is an ordered
  // boundary. The first delta of that item still reaches the store immediately.
  const streams = new Map<string | undefined, {
    source?: string;
    messageId?: string;
    metadataKey: string;
    pending?: Parameters<FlushFn>;
  }>();
  let rafId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;

  const drain = (reset: boolean) => {
    generation += 1;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }

    // Detach every batch before a consumer can push into another owner's queue.
    const batches: Parameters<FlushFn>[] = [];
    for (const [owner, stream] of streams) {
      if (stream.pending) batches.push(stream.pending);
      if (reset || !stream.pending) streams.delete(owner);
      else stream.pending = undefined;
    }
    for (const batch of batches) onFlush(...batch);
  };

  const flush = () => drain(true);
  const scheduleFlush = () => {
    if (rafId !== null) return;
    const scheduledGeneration = generation;
    const flushFrame = () => {
      if (scheduledGeneration === generation) drain(false);
    };
    rafId = requestAnimationFrame(flushFrame);
    timeoutId = setTimeout(flushFrame, 50);
  };

  return {
    push(chunk, conversationId, source, metadata, messageId) {
      if (!chunk) return;
      const metadataKey = metadata ? JSON.stringify(metadata) : "";
      const stream = streams.get(conversationId);
      if (!stream || stream.source !== source || stream.messageId !== messageId || stream.metadataKey !== metadataKey) {
        // A legacy unscoped delta may resolve to the foreground conversation.
        if (stream || (conversationId ? streams.has(undefined) : streams.size > 0)) flush();
        streams.set(conversationId, { source, messageId, metadataKey });
        scheduleFlush();
        onFlush(chunk, conversationId, source, metadata, messageId);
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
