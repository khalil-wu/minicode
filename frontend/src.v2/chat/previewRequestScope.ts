const GLOBAL_PREVIEW_SLOT = "__global_preview__";

interface PreviewSlotState {
  generation: number;
  controller?: AbortController;
  requestId?: string;
  objectUrl?: string;
}

export interface PreviewRequestLease {
  slot: string;
  generation: number;
  controller?: AbortController;
}

const previewSlots = new Map<string, PreviewSlotState>();
let nextPreviewGeneration = 0;

const slotFor = (conversationId?: string): string =>
  String(conversationId || "").trim() || GLOBAL_PREVIEW_SLOT;

export const previewRequestGeneration = (conversationId?: string): number | undefined =>
  previewSlots.get(slotFor(conversationId))?.generation;

const revokeObjectUrl = (url?: string): void => {
  if (!url) return;
  URL.revokeObjectURL(url);
};

export const beginPreviewRequest = (
  conversationId?: string,
  options: { abortable?: boolean } = {},
): PreviewRequestLease => {
  const slot = slotFor(conversationId);
  const previous = previewSlots.get(slot);
  previous?.controller?.abort();
  revokeObjectUrl(previous?.objectUrl);
  const controller = options.abortable ? new AbortController() : undefined;
  const generation = ++nextPreviewGeneration;
  previewSlots.set(slot, { generation, controller });
  return { slot, generation, controller };
};

export const isPreviewRequestCurrent = (lease: PreviewRequestLease): boolean => {
  const current = previewSlots.get(lease.slot);
  return Boolean(current && current.generation === lease.generation);
};

export const setPreviewRequestId = (lease: PreviewRequestLease, requestId: string): boolean => {
  const current = previewSlots.get(lease.slot);
  if (!current || current.generation !== lease.generation) return false;
  current.requestId = requestId;
  return true;
};

export const matchesPreviewRequestId = (
  conversationId: string | undefined,
  requestId: string | undefined,
): boolean => {
  const current = previewSlots.get(slotFor(conversationId));
  return Boolean(requestId && current?.requestId === requestId);
};

export const setPreviewObjectUrl = (lease: PreviewRequestLease, url: string): boolean => {
  const current = previewSlots.get(lease.slot);
  if (!current || current.generation !== lease.generation) {
    revokeObjectUrl(url);
    return false;
  }
  revokeObjectUrl(current.objectUrl);
  current.objectUrl = url;
  return true;
};

export const releasePreviewScope = (conversationId?: string): void => {
  const slot = slotFor(conversationId);
  const current = previewSlots.get(slot);
  current?.controller?.abort();
  revokeObjectUrl(current?.objectUrl);
  previewSlots.delete(slot);
};

export const resetPreviewRequestScopesForTests = (): void => {
  for (const slot of previewSlots.values()) {
    slot.controller?.abort();
    revokeObjectUrl(slot.objectUrl);
  }
  previewSlots.clear();
};
