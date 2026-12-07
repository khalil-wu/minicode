(() => {
  "use strict";
  for (const name of ["console", "Atomics", "SharedArrayBuffer", "WebAssembly"]) delete globalThis[name];
  const stringify = JSON.stringify, parse = JSON.parse;
  const then = Function.call.bind(Promise.prototype.then);

  // Codex code-mode-protocol/src/host/mod.rs & code-mode-runtime/src/output/output_collection.rs
  const MAX_OUTPUT_BYTES = 1024 * 1024;
  const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
  const MAX_AUDIO_BYTES = 62 * 1024 * 1024;
  const MAX_OUTPUT_ITEMS = 32 * 1024;
  const TEXT_BLOCK_BYTES = 4096;
  const MAX_POSITIONED_NOTICES = 4;
  const MAX_SERVER_DIAGNOSTIC_BYTES = 64 * 1024;
  const GAP_REPACK_THRESHOLD = Math.ceil(MAX_OUTPUT_ITEMS / 8);

  function utf8ByteLength(str) {
    let bytes = 0;
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      if (code < 0x80) {
        bytes += 1;
      } else if (code < 0x800) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i++;
        } else {
          bytes += 3;
        }
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function floorUtf8Boundary(str, maxBytes) {
    if (maxBytes <= 0 || str.length === 0) return { index: 0, bytes: 0 };
    let bytes = 0;
    let i = 0;
    while (i < str.length) {
      const code = str.charCodeAt(i);
      let step = 1;
      let charBytes = 1;
      if (code < 0x80) {
        charBytes = 1;
      } else if (code < 0x800) {
        charBytes = 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          charBytes = 4;
          step = 2;
        } else {
          charBytes = 3;
        }
      } else {
        charBytes = 3;
      }
      if (bytes + charBytes > maxBytes) break;
      bytes += charBytes;
      i += step;
    }
    return { index: i, bytes };
  }

  function ceilUtf8Boundary(str, minBytes) {
    if (minBytes <= 0 || str.length === 0) return { index: 0, bytes: 0 };
    let bytes = 0;
    let i = 0;
    while (i < str.length && bytes < minBytes) {
      const code = str.charCodeAt(i);
      let step = 1;
      let charBytes = 1;
      if (code < 0x80) {
        charBytes = 1;
      } else if (code < 0x800) {
        charBytes = 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
        const next = str.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          charBytes = 4;
          step = 2;
        } else {
          charBytes = 3;
        }
      } else {
        charBytes = 3;
      }
      bytes += charBytes;
      i += step;
    }
    return { index: i, bytes };
  }

  function truncateDiagnostic(text) {
    const total = utf8ByteLength(text);
    if (total <= MAX_SERVER_DIAGNOSTIC_BYTES) return text;
    const marker = "…";
    const markerBytes = utf8ByteLength(marker);
    const budget = Math.max(0, MAX_SERVER_DIAGNOSTIC_BYTES - markerBytes);
    const headBudget = budget >>> 1;
    const tailBudget = budget - headBudget;
    const head = floorUtf8Boundary(text, headBudget);
    const skip = ceilUtf8Boundary(text, Math.max(head.bytes, total - tailBudget));
    return text.slice(0, head.index) + marker + text.slice(skip.index);
  }

  class Deque {
    constructor(capacity = 16) {
      let cap = 16;
      while (cap < capacity) cap <<= 1;
      this._buf = new Array(cap);
      this._mask = cap - 1;
      this._head = 0;
      this.length = 0;
    }
    _grow() {
      const oldCap = this._buf.length;
      const newCap = oldCap << 1;
      const next = new Array(newCap);
      for (let i = 0; i < this.length; i++) {
        next[i] = this._buf[(this._head + i) & this._mask];
      }
      this._buf = next;
      this._mask = newCap - 1;
      this._head = 0;
    }
    pushBack(value) {
      if (this.length === this._buf.length) this._grow();
      this._buf[(this._head + this.length) & this._mask] = value;
      this.length++;
    }
    pushFront(value) {
      if (this.length === this._buf.length) this._grow();
      this._head = (this._head - 1) & this._mask;
      this._buf[this._head] = value;
      this.length++;
    }
    popFront() {
      if (this.length === 0) return undefined;
      const value = this._buf[this._head];
      this._buf[this._head] = undefined;
      this._head = (this._head + 1) & this._mask;
      this.length--;
      return value;
    }
    get(index) {
      if (index < 0 || index >= this.length) return undefined;
      return this._buf[(this._head + index) & this._mask];
    }
    set(index, value) {
      this._buf[(this._head + index) & this._mask] = value;
    }
    front() {
      return this.length > 0 ? this._buf[this._head] : undefined;
    }
    back() {
      return this.length > 0 ? this._buf[(this._head + this.length - 1) & this._mask] : undefined;
    }
    setBack(value) {
      this._buf[(this._head + this.length - 1) & this._mask] = value;
    }
    toArray() {
      const out = new Array(this.length);
      for (let i = 0; i < this.length; i++) {
        out[i] = this._buf[(this._head + i) & this._mask];
      }
      return out;
    }
  }

  function emptyOmission() {
    return { text_bytes: 0, text_items: 0, image_items: 0, audio_items: 0 };
  }

  function cloneOmission(o) {
    return {
      text_bytes: o.text_bytes,
      text_items: o.text_items,
      image_items: o.image_items,
      audio_items: o.audio_items,
    };
  }

  function isEmptyOmission(o) {
    return o.text_bytes === 0 && o.text_items === 0 && o.image_items === 0 && o.audio_items === 0;
  }

  function omissionsEqual(a, b) {
    return (
      a.text_bytes === b.text_bytes &&
      a.text_items === b.text_items &&
      a.image_items === b.image_items &&
      a.audio_items === b.audio_items
    );
  }

  function combineOmission(dst, src) {
    dst.text_bytes += src.text_bytes;
    dst.text_items += src.text_items;
    dst.image_items += src.image_items;
    dst.audio_items += src.audio_items;
  }

  function textMetadata(entry) {
    const meta = {};
    if (entry.tool_call_id !== undefined) meta.tool_call_id = entry.tool_call_id;
    if (entry.tool_call_ids !== undefined) meta.tool_call_ids = entry.tool_call_ids;
    return meta;
  }

  function retainContent(entry, mediaBytes) {
    if (entry.kind === "text") {
      return { tag: "content", entry, bytes: utf8ByteLength(entry.text), mediaBytes: 0 };
    }
    return { tag: "content", entry, bytes: 0, mediaBytes: mediaBytes ?? 0 };
  }

  function makeGap(loss) {
    return { tag: "gap", loss: cloneOmission(loss) };
  }

  function makeTextSuffix(fullText, prefixIndex, bytesToEvict, meta) {
    const tailStr = prefixIndex > 0 ? fullText.slice(prefixIndex) : fullText;
    const cut = ceilUtf8Boundary(tailStr, bytesToEvict);
    let suffix = tailStr.slice(cut.index);
    if (suffix.length === 0) {
      return makeGap({ text_bytes: cut.bytes, text_items: 1, image_items: 0, audio_items: 0 });
    }
    const blocks = new Deque();
    let totalBytes = 0;
    let cursor = 0;
    while (cursor < suffix.length) {
      const slice = suffix.slice(cursor);
      const piece = floorUtf8Boundary(slice, TEXT_BLOCK_BYTES);
      const end = piece.index > 0 ? piece.index : slice.length;
      const chunkStr = slice.slice(0, end);
      const chunkBytes = piece.index > 0 ? piece.bytes : utf8ByteLength(chunkStr);
      blocks.pushBack({ str: chunkStr, bytes: chunkBytes });
      totalBytes += chunkBytes;
      cursor += end;
    }
    return {
      tag: "partial",
      blocks,
      frontOffset: 0,
      frontBytes: blocks.front().bytes,
      bytes: totalBytes,
      omitted: cut.bytes,
      continuesPrefix: prefixIndex > 0,
      meta,
    };
  }

  function contentBytesOf(item) {
    if (item.tag === "content") return item.bytes;
    if (item.tag === "partial") return item.bytes;
    return 0;
  }

  function omissionOf(item) {
    if (item.tag === "gap") return cloneOmission(item.loss);
    if (item.tag === "partial") {
      return { text_bytes: item.omitted + item.bytes, text_items: 1, image_items: 0, audio_items: 0 };
    }
    if (item.entry.kind === "text") {
      return { text_bytes: item.bytes, text_items: 1, image_items: 0, audio_items: 0 };
    }
    if (item.entry.kind === "image") {
      return { text_bytes: 0, text_items: 0, image_items: 1, audio_items: 0 };
    }
    return { text_bytes: 0, text_items: 0, image_items: 0, audio_items: 1 };
  }

  function pushCollectedGap(collected, boundary, omitted) {
    if (isEmptyOmission(omitted)) return;
    const last = collected.gaps.length > 0 ? collected.gaps[collected.gaps.length - 1] : null;
    if (last && last.boundary.itemIndex === boundary.itemIndex && last.boundary.textIndex === boundary.textIndex) {
      combineOmission(last.omitted, omitted);
    } else {
      collected.gaps.push({ boundary, omitted: cloneOmission(omitted) });
    }
  }

  function moveRetainedInto(item, collected) {
    if (item.tag === "content") {
      collected.items.push(item.entry);
      return;
    }
    if (item.tag === "gap") {
      pushCollectedGap(collected, { itemIndex: collected.items.length, textIndex: 0 }, item.loss);
      return;
    }
    // partial
    if (!item.continuesPrefix) {
      collected.items.push({ kind: "text", text: "", ...item.meta });
    }
    const itemIndex = collected.items.length - 1;
    const retained = collected.items[itemIndex];
    const textIndex = retained.text.length;
    const parts = [retained.text];
    for (let i = 0; i < item.blocks.length; i++) {
      const blk = item.blocks.get(i);
      parts.push(i === 0 && item.frontOffset > 0 ? blk.str.slice(item.frontOffset) : blk.str);
    }
    retained.text = parts.join("");
    if (item.omitted > 0) {
      pushCollectedGap(
        collected,
        { itemIndex, textIndex },
        { text_bytes: item.omitted, text_items: 0, image_items: 0, audio_items: 0 },
      );
    }
  }

  function formatOmissionNotice(scope, omission) {
    return `[Code Mode session output limit reached: ${scope}omitted ${omission.text_bytes} text bytes; discarded ${omission.text_items} text segments, ${omission.image_items} images, ${omission.audio_items} audio items]`;
  }

  function renderCollectedOutput(collected) {
    const items = collected.items;
    const gaps = collected.gaps;
    if (gaps.length === 0) return items;

    const notices = [];
    const total = emptyOmission();
    let summaryPosition = { itemIndex: items.length, textIndex: 0 };
    let overflowed = false;

    for (let i = 0; i < gaps.length; i++) {
      const gap = gaps[i];
      combineOmission(total, gap.omitted);
      const { itemIndex, textIndex } = gap.boundary;
      const position =
        textIndex !== 0 && items[itemIndex] && items[itemIndex].kind === "text" && textIndex === items[itemIndex].text.length
          ? { itemIndex: itemIndex + 1, textIndex: 0 }
          : { itemIndex, textIndex };
      if (gap.boundary.textIndex !== 0) {
        summaryPosition = position;
      }
      if (overflowed) continue;
      const last = notices.length > 0 ? notices[notices.length - 1] : null;
      if (last && last.position.itemIndex === position.itemIndex && last.position.textIndex === position.textIndex) {
        combineOmission(last.omission, gap.omitted);
      } else if (notices.length < MAX_POSITIONED_NOTICES) {
        notices.push({ position, omission: cloneOmission(gap.omitted) });
      } else {
        overflowed = true;
      }
    }

    let scope = "";
    let activeNotices = notices;
    if (overflowed) {
      activeNotices = [{ position: summaryPosition, omission: total }];
      scope = "across this observation, ";
    }

    // Drain from the end so earlier positions remain valid while splitting text items.
    const working = items.slice();
    const reversed = [];
    for (let n = activeNotices.length - 1; n >= 0; n--) {
      const { position, omission } = activeNotices[n];
      const after = position.itemIndex + (position.textIndex !== 0 ? 1 : 0);
      while (working.length > after) {
        reversed.push(working.pop());
      }
      if (position.textIndex !== 0) {
        const target = working[position.itemIndex];
        if (target && target.kind === "text" && position.textIndex < target.text.length) {
          const suffixText = target.text.slice(position.textIndex);
          working[position.itemIndex] = { ...target, text: target.text.slice(0, position.textIndex) };
          reversed.push({ ...target, text: suffixText });
        }
      }
      reversed.push({ kind: "text", text: formatOmissionNotice(scope, omission) });
    }
    while (working.length > 0) {
      reversed.push(working.pop());
    }
    reversed.reverse();
    return reversed;
  }

  class MediaBytes {
    constructor() {
      this.images = 0;
      this.audio = 0;
    }
    admit(entry) {
      if (entry.kind === "text") return { ok: true, mediaBytes: 0 };
      if (entry.kind === "image") {
        const len = utf8ByteLength(entry.image_url);
        if (len > MAX_IMAGE_BYTES - this.images) {
          return { ok: false, loss: { text_bytes: 0, text_items: 0, image_items: 1, audio_items: 0 } };
        }
        this.images += len;
        return { ok: true, mediaBytes: len };
      }
      if (entry.kind === "audio") {
        const len = utf8ByteLength(entry.audio_url);
        if (len > MAX_AUDIO_BYTES - this.audio) {
          return { ok: false, loss: { text_bytes: 0, text_items: 0, image_items: 0, audio_items: 1 } };
        }
        this.audio += len;
        return { ok: true, mediaBytes: len };
      }
      return { ok: true, mediaBytes: 0 };
    }
    release(item) {
      if (item.tag !== "content") return;
      if (item.entry.kind === "image") {
        this.images = Math.max(0, this.images - item.mediaBytes);
      } else if (item.entry.kind === "audio") {
        this.audio = Math.max(0, this.audio - item.mediaBytes);
      }
    }
  }

  class HeadTailOutput {
    constructor(openItems, contentBytes) {
      this.head = [];
      this.headBytes = 0;
      this.tail = openItems;
      this.cursor = 0;
      this.adjacentGaps = 0;
      this.contentBytes = contentBytes;
      this.middle = emptyOmission();

      const halfItems = MAX_OUTPUT_ITEMS >>> 1;
      const halfBytes = MAX_OUTPUT_BYTES >>> 1;
      while (this.head.length < halfItems && this.tail.length > 0) {
        const item = this.tail.popFront();
        const bytes = contentBytesOf(item);
        const remaining = halfBytes - this.headBytes;
        if (bytes <= remaining) {
          this.headBytes += bytes;
          this.head.push(item);
        } else if (this.contentBytes <= MAX_OUTPUT_BYTES) {
          // Under item pressure a whole item may borrow unused tail bytes.
          this.headBytes += bytes;
          this.head.push(item);
          break;
        } else {
          this.tail.pushFront(item);
          this.splitFront(remaining);
          break;
        }
      }
    }

    splitFront(remaining) {
      const front = this.tail.front();
      if (!front || front.tag !== "content" || front.entry.kind !== "text") return;
      const text = front.entry.text;
      const split = floorUtf8Boundary(text, remaining);
      if (split.index === 0) return;
      const meta = textMetadata(front.entry);
      const prefixEntry = { kind: "text", text: text.slice(0, split.index), ...meta };
      this.head.push({ tag: "content", entry: prefixEntry, bytes: split.bytes, mediaBytes: 0 });
      this.headBytes += split.bytes;
      const excess = Math.max(0, this.contentBytes - MAX_OUTPUT_BYTES);
      const suffix = makeTextSuffix(text, split.index, excess, meta);
      this.contentBytes -= front.bytes - split.bytes - contentBytesOf(suffix);
      if (suffix.tag === "gap" && this.tail.length > 1 && this.tail.get(1).tag === "gap") {
        this.adjacentGaps += 1;
      }
      this.tail.set(0, suffix);
    }

    advanceFront() {
      if (this.cursor > 0) this.cursor -= 1;
      const item = this.tail.popFront();
      if (item && item.tag === "gap" && this.tail.length > 0 && this.tail.front().tag === "gap") {
        this.adjacentGaps = Math.max(0, this.adjacentGaps - 1);
      }
      return item;
    }

    trim(media) {
      const halfBytes = MAX_OUTPUT_BYTES >>> 1;
      if (this.contentBytes > MAX_OUTPUT_BYTES && this.headBytes > halfBytes) {
        const item = this.head.pop();
        if (item) {
          this.headBytes -= contentBytesOf(item);
          if (!isEmptyOmission(this.middle)) {
            if (this.tail.length > 0 && this.tail.front().tag === "gap") {
              this.adjacentGaps += 1;
            }
            this.tail.pushFront(makeGap(this.middle));
            this.middle = emptyOmission();
          }
          this.tail.pushFront(item);
          this.cursor = 0;
          const remaining = halfBytes - this.headBytes;
          this.splitFront(remaining);
        }
      }

      while (this.contentBytes > MAX_OUTPUT_BYTES && this.cursor < this.tail.length) {
        let slot = this.tail.get(this.cursor);
        const oldBytes = contentBytesOf(slot);
        if (oldBytes > 0) {
          const excess = this.contentBytes - MAX_OUTPUT_BYTES;
          const remaining = Math.max(0, oldBytes - excess);
          if (slot.tag === "content" && slot.entry.kind === "text" && remaining > 0) {
            slot = makeTextSuffix(slot.entry.text, 0, excess, textMetadata(slot.entry));
            this.tail.set(this.cursor, slot);
          } else if (slot.tag === "partial" && remaining > 0) {
            while (slot.bytes > remaining && slot.blocks.length > 0) {
              const blk = slot.blocks.front();
              const frontStr = slot.frontOffset > 0 ? blk.str.slice(slot.frontOffset) : blk.str;
              const need = Math.min(slot.bytes - remaining, slot.frontBytes);
              const cut = ceilUtf8Boundary(frontStr, need);
              slot.bytes -= cut.bytes;
              slot.omitted += cut.bytes;
              if (cut.index >= frontStr.length) {
                slot.blocks.popFront();
                slot.frontOffset = 0;
                slot.frontBytes = slot.blocks.length > 0 ? slot.blocks.front().bytes : 0;
              } else {
                slot.frontOffset += cut.index;
                slot.frontBytes -= cut.bytes;
              }
            }
            if (slot.bytes === 0) {
              slot = makeGap(omissionOf(slot));
              this.tail.set(this.cursor, slot);
            }
          } else {
            slot = makeGap(omissionOf(slot));
            this.tail.set(this.cursor, slot);
          }
          const newBytes = contentBytesOf(slot);
          this.contentBytes -= oldBytes - newBytes;
          if (newBytes > 0) break;
          if (this.cursor > 0 && this.tail.get(this.cursor - 1).tag === "gap") {
            this.adjacentGaps += 1;
          }
          if (this.cursor + 1 < this.tail.length && this.tail.get(this.cursor + 1).tag === "gap") {
            this.adjacentGaps += 1;
          }
        }
        this.cursor += 1;
      }

      if (this.adjacentGaps >= GAP_REPACK_THRESHOLD) {
        const compacted = new Deque(this.tail.length);
        for (let i = 0; i < this.tail.length; i++) {
          const cur = this.tail.get(i);
          if (cur.tag === "gap" && compacted.length > 0 && compacted.back().tag === "gap") {
            combineOmission(compacted.back().loss, cur.loss);
          } else {
            compacted.pushBack(cur);
          }
        }
        this.tail = compacted;
        this.cursor = 0;
        this.adjacentGaps = 0;
      }

      let splitSuffix = null;
      if (this.tail.length > 0 && this.tail.front().tag === "partial" && this.tail.front().continuesPrefix) {
        if (this.head.length + this.tail.length - this.adjacentGaps <= MAX_OUTPUT_ITEMS + 1) {
          return;
        }
        splitSuffix = this.advanceFront();
      }

      while (
        this.tail.length > 0 &&
        this.head.length + this.tail.length - this.adjacentGaps + (isEmptyOmission(this.middle) ? 0 : 1) > MAX_OUTPUT_ITEMS
      ) {
        const evicted = this.advanceFront();
        this.contentBytes -= contentBytesOf(evicted);
        media.release(evicted);
        combineOmission(this.middle, omissionOf(evicted));
      }

      while (this.tail.length > 0 && this.tail.front().tag === "gap") {
        const evictedGap = this.advanceFront();
        combineOmission(this.middle, evictedGap.loss);
      }

      if (splitSuffix !== null) {
        if (!isEmptyOmission(this.middle)) {
          this.tail.pushFront(makeGap(this.middle));
          this.middle = emptyOmission();
        }
        this.tail.pushFront(splitSuffix);
        this.cursor = 0;
      }
    }
  }

  class BoundedOutput {
    constructor() {
      this.mode = "open";
      this.openItems = new Deque();
      this.openBytes = 0;
      this.headTail = null;
      this.media = new MediaBytes();
    }

    isEmpty() {
      if (this.mode === "open") return this.openItems.length === 0;
      return this.headTail.head.length === 0 && this.headTail.tail.length === 0 && isEmptyOmission(this.headTail.middle);
    }

    push(entry) {
      const admission = this.media.admit(entry);
      if (!admission.ok) {
        const loss = admission.loss;
        this._pushRetained(makeGap(loss));
        if (
          this.mode === "headTail" &&
          this.headTail.tail.length > 0 &&
          this.headTail.tail.back().tag === "gap" &&
          omissionsEqual(this.headTail.tail.back().loss, loss)
        ) {
          const retry = this.media.admit(entry);
          if (retry.ok) {
            this.headTail.tail.setBack(retainContent(entry, retry.mediaBytes));
            return true;
          }
        }
        return false;
      }
      this._pushRetained(retainContent(entry, admission.mediaBytes));
      return true;
    }

    _pushRetained(item) {
      const bytes = contentBytesOf(item);
      const tail = this.mode === "open" ? this.openItems : this.headTail.tail;
      if (item.tag === "gap" && tail.length > 0 && tail.back().tag === "gap") {
        combineOmission(tail.back().loss, item.loss);
        return;
      }
      tail.pushBack(item);
      if (this.mode === "open") {
        this.openBytes += bytes;
        if (this.openBytes <= MAX_OUTPUT_BYTES && this.openItems.length <= MAX_OUTPUT_ITEMS) {
          return;
        }
        this.headTail = new HeadTailOutput(this.openItems, this.openBytes);
        this.openItems = null;
        this.openBytes = 0;
        this.mode = "headTail";
      } else {
        this.headTail.contentBytes += bytes;
      }
      this.headTail.trim(this.media);
    }

    render() {
      const collected = { items: [], gaps: [] };
      if (this.mode === "open") {
        for (let i = 0; i < this.openItems.length; i++) {
          moveRetainedInto(this.openItems.get(i), collected);
        }
      } else {
        for (let i = 0; i < this.headTail.head.length; i++) {
          moveRetainedInto(this.headTail.head[i], collected);
        }
        if (!isEmptyOmission(this.headTail.middle)) {
          moveRetainedInto(makeGap(this.headTail.middle), collected);
        }
        for (let i = 0; i < this.headTail.tail.length; i++) {
          moveRetainedInto(this.headTail.tail.get(i), collected);
        }
      }
      return renderCollectedOutput(collected);
    }
  }

  const pending = new Map(), timers = new Map();
  const resultSources = new WeakMap();
  let requests = [], flushedOutput = [], notifications = [], storedWrites = Object.create(null), storage = Object.create(null);
  let collector = new BoundedOutput();
  let sequence = 0, done = false, exited = false, aborted = false, error = "", yielded = false;
  const EXIT = {};

  function emit(entry) {
    if (done || exited) return false;
    return collector.push(entry);
  }

  function flushCollector(appendYield) {
    if (!collector.isEmpty()) {
      const rendered = collector.render();
      for (let i = 0; i < rendered.length; i++) {
        flushedOutput.push(rendered[i]);
      }
    }
    collector = new BoundedOutput();
    if (appendYield) {
      flushedOutput.push({ kind: "yield" });
    }
  }

  function request(name, args, freeform) {
    if (exited) throw EXIT;
    if (done) throw new Error("The script has completed");
    const id = String(++sequence);
    const detached = parse(stringify(typeof args === "string" && freeform ? { [freeform.input_field]: args } : args ?? {}));
    if (detached === null || typeof detached !== "object" || Array.isArray(detached)) throw new TypeError(`tools.${name} expects a JSON argument object`);
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      requests.push({ kind: "tool", id, name, args: detached });
    });
  }
  const imageExpects = "image expects a non-empty image URL string, an object with image_url and optional detail, or a raw MCP image block";
  const audioExpects = "audio expects a non-empty audio URL string, an object with audio_url, or a raw MCP audio block";
  function detailValue(value) {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string") throw new TypeError("image detail must be a string when provided");
    return value;
  }
  function mediaUrl(value, kind, expects) {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError(expects);
    const raw = value[`${kind}_url`];
    if (raw !== undefined) {
      if (typeof raw !== "string") throw new TypeError(expects);
      return raw;
    }
    if (typeof value.type !== "string") throw new TypeError(expects);
    if (value.type !== kind) throw new TypeError(`${kind} only accepts MCP ${kind} blocks, got "${value.type}"`);
    if (typeof value.data !== "string" || !value.data) throw new TypeError(`${kind} expected MCP ${kind} data`);
    if (value.data.toLowerCase().startsWith("data:")) return value.data;
    const mime = value.mimeType ?? value.mime_type;
    return `data:${typeof mime === "string" && mime ? mime : "application/octet-stream"};base64,${value.data}`;
  }
  function emitImage(value, detailOverride, extraProps) {
    const artifact = typeof value?.artifact_id === "string" ? { artifact_id: value.artifact_id } : {};
    const sourceCall = resultSources.has(value) ? { tool_call_id: resultSources.get(value) } : {};
    const override = detailValue(detailOverride);
    const imageUrl = mediaUrl(value, "image", imageExpects);
    if (!imageUrl) throw new TypeError(imageExpects);
    const scheme = imageUrl.split(":", 1)[0].toLowerCase();
    if (scheme === "http" || scheme === "https") throw new TypeError("Tool call failed: remote image URLs are not supported in tool outputs. Pass a base64 data URI instead");
    if (scheme !== "data" || !imageUrl.includes(":")) throw new TypeError("Tool call failed: invalid image output. Pass a base64 data URI instead");
    const validDetails = ["auto", "low", "high", "original"];
    const embedded = typeof value === "object" && value !== null && value.image_url !== undefined
      ? detailValue(value.detail)
      : validDetails.includes(value?._meta?.["codex/imageDetail"]) ? value._meta["codex/imageDetail"] : undefined;
    const detail = (override ?? embedded ?? "high").toLowerCase();
    if (!validDetails.includes(detail)) throw new TypeError("image detail must be one of: auto, low, high, original");
    emit({ kind: "image", image_url: imageUrl, detail, ...artifact, ...sourceCall, ...(extraProps || {}) });
  }
  function image(value, detailOverride) {
    emitImage(value, detailOverride, null);
  }
  function audio(value) {
    const audioUrl = mediaUrl(value, "audio", audioExpects);
    if (!audioUrl) throw new TypeError(audioExpects);
    if (!/^data:/i.test(audioUrl)) throw new TypeError("Tool call failed: invalid audio output. Pass a base64 data URI instead");
    emit({ kind: "audio", audio_url: audioUrl });
  }
  function as_settled(promises) {
    let ready = [];
    let pendingCount = 0;
    let wake;
    let closed = false;

    function settle(result) {
      pendingCount--;
      if (closed) return;
      ready.push(result);
      if (wake) {
        const resolve = wake;
        wake = undefined;
        resolve();
      }
    }

    const keyed = promises instanceof Map;
    let position = 0;
    try {
      for (const entry of promises) {
        const [index, promise] = keyed ? entry : [position++, entry];
        pendingCount++;
        Promise.resolve(promise).then(
          (value) => settle({ index, status: "fulfilled", value }),
          (reason) => settle({ index, status: "rejected", reason }),
        );
      }
    } catch (err) {
      closed = true;
      throw err;
    }

    return (async function* () {
      try {
        while (pendingCount > 0 || ready.length > 0) {
          if (ready.length === 0) {
            await new Promise((resolve) => {
              wake = resolve;
            });
          }
          const batch = ready;
          ready = [];
          yield* batch;
        }
      } finally {
        closed = true;
        ready = [];
      }
    })();
  }
  async function stream_settled(promises, emitResult) {
    if (typeof emitResult !== "function") {
      throw new TypeError("stream_settled requires a callback");
    }
    for await (const result of as_settled(promises)) {
      await emitResult(result);
    }
  }
  const globals = {
    text(value) { emit({ kind: "text", text: value === null || ["undefined", "string", "boolean", "number", "bigint"].includes(typeof value) ? String(value) : stringify(value) ?? String(value),
      ...(resultSources.has(value) ? { tool_call_id: resultSources.get(value) }
        : Array.isArray(value) && value.length && value.every(item => resultSources.has(item))
          ? { tool_call_ids: value.map(item => resultSources.get(item)) } : {}) }); },
    image,
    audio,
    generatedImage(value) {
      if (done || exited) return;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("generatedImage expects an image generation result object");
      if (value.output_hint !== undefined && typeof value.output_hint !== "string") throw new TypeError("generatedImage output_hint must be a string when provided");
      emitImage(value, undefined, { source: "image_generation" });
      if (value.output_hint !== undefined) globals.text(value.output_hint);
    },
    notify(value) {
      if (done || exited) return;
      const textValue = value === null || ["undefined", "string", "boolean", "number", "bigint"].includes(typeof value)
        ? String(value)
        : stringify(value) ?? String(value);
      if (!textValue.trim()) throw new TypeError("notify expects a non-empty text string");
      notifications.push({ text: textValue });
    },
    yield_control() {
      if (done || exited) return Promise.resolve();
      flushCollector(true);
      yielded = true;
      return Promise.resolve();
    },
    exit() { exited = true; done = true; throw EXIT; },
    store(key, value) {
      if (done || exited) return;
      if (typeof key !== "string") throw new TypeError("store key must be a string");
      const detached = parse(stringify(value));
      storage[key] = detached;
      storedWrites[key] = detached;
    },
    load(key) {
      if (done || exited) return undefined;
      return storage[key] === undefined ? undefined : parse(stringify(storage[key]));
    },
    setTimeout(callback, delay = 0, ...args) {
      if (done || exited) return "";
      if (typeof callback !== "function") throw new TypeError("setTimeout requires a function");
      const id = String(++sequence);
      timers.set(id, () => callback(...args));
      requests.push({ kind: "timer", id, delay: Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) {
      if (done || exited) return;
      timers.delete(String(id)); requests.push({ kind: "cancel_timer", id: String(id) });
    },
    as_settled,
    stream_settled,
  };
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, writable: false, configurable: false });
  return (operation, encoded) => {
    const payload = encoded ? parse(encoded) : null;
    if (operation === "start") {
      storage = Object.assign(Object.create(null), payload.storage);
      const tools = Object.create(null);
      const namespaces = Object.create(null);
      for (const entry of payload.tools) {
        const invoker = args => request(entry.name, args, entry.freeform);
        tools[entry.public_name ?? entry.name] = invoker;
        if (!payload.native_source && entry.namespace && entry.namespace_tool_name) {
          if (!namespaces[entry.namespace]) namespaces[entry.namespace] = Object.create(null);
          namespaces[entry.namespace][entry.namespace_tool_name] = invoker;
        }
      }
      for (const [ns, members] of Object.entries(namespaces)) {
        if (!(ns in tools)) tools[ns] = Object.freeze(members);
      }
      Object.defineProperty(globalThis, "tools", { value: Object.freeze(tools) });
      Object.defineProperty(globalThis, "ALL_TOOLS", { value: payload.native_source
        ? payload.tools.map(entry => ({ name: entry.public_name ?? entry.name, description: entry.description }))
        : payload.tools.map(({public_name, namespace, namespace_tool_name, ...entry}) => ({...entry, name: public_name ?? entry.name})) });
      try {
        const promise = (0, eval)(`(async () => { "use strict";\n${payload.code}\n})()`);
        then(promise, () => { done = true; }, value => {
          if (value !== EXIT && !exited) error = truncateDiagnostic(String(value?.stack || value));
          done = true;
        });
      } catch (value) {
        if (value !== EXIT && !exited) error = truncateDiagnostic(String(value?.stack || value));
        done = true;
      }
    } else if (operation === "deliver") {
      for (const reply of payload) {
        if (reply.timer) {
          const callback = timers.get(reply.id); timers.delete(reply.id);
          if (callback && !done && !exited) {
            try { callback(); } catch (value) {
              if (value !== EXIT && !exited) error = truncateDiagnostic(String(value?.stack || value));
              done = true;
            }
          }
        } else {
          const continuation = pending.get(reply.id); pending.delete(reply.id);
          if (continuation && !done && !exited) {
            if (reply.error !== undefined) {
              continuation.reject(new Error(reply.error));
            } else {
              if (reply.value !== null && (typeof reply.value === "object" || typeof reply.value === "function")) resultSources.set(reply.value, reply.tool_call_id);
              continuation.resolve(reply.value);
            }
          }
        }
      }
    } else if (operation === "abort") {
      aborted = true; error = truncateDiagnostic(String(payload ?? "")); done = true;
    }
    if (operation === "drain") {
      const completed = done || exited;
      if (completed) {
        flushCollector(false);
      }
      const updates = completed && !aborted
        ? Object.entries(storedWrites).map(([key, value]) => ({ key, value }))
        : [];
      if (completed) {
        storedWrites = Object.create(null);
      }
      const packet = stringify({ requests, output: flushedOutput, notifications, updates, done, error, yielded, pending_tools: pending.size });
      requests = []; flushedOutput = []; notifications = []; yielded = false;
      return packet;
    }
    return "";
  };
})()
