import type { HTMLAttributeReferrerPolicy } from "react";
import { useSyncExternalStore } from "react";

let globalHostCount = 0;
const hostListeners = new Set<() => void>();

export function registerImagePreviewGlobalHost() {
  globalHostCount += 1;
  for (const listener of hostListeners) listener();
  return () => {
    globalHostCount = Math.max(0, globalHostCount - 1);
    for (const listener of hostListeners) listener();
  };
}

export function hasGlobalImagePreviewHost(): boolean {
  return globalHostCount > 0;
}

export function useHasGlobalImagePreviewHost(): boolean {
  return useSyncExternalStore(
    (listener) => {
      hostListeners.add(listener);
      return () => {
        hostListeners.delete(listener);
      };
    },
    () => globalHostCount > 0,
  );
}

export type ImagePreviewSourceKind =
  | "artifact"
  | "attachment"
  | "workspace"
  | "browser"
  | "local"
  | "skill";

export interface ImageAnimationMetadata {
  gifUrl?: string;
  spritesheetUrl?: string;
  frames?: string[];
  frameCount?: number;
  columns?: number;
  rows?: number;
  fps?: number;
}

export interface ImagePreviewItem {
  id: string;
  src: string;
  alt: string;
  closeLabel?: string;
  title?: string;
  mediaType?: string;
  sourceImage?: { transparentBackground?: boolean };
  animation?: ImageAnimationMetadata;
  filePath?: string;
  workspaceRoot?: string;
  conversationId?: string;
  artifactId?: string;
  attachmentId?: string;
  source?: ImagePreviewSourceKind;
  hasNative?: boolean;
  sizeBytes?: number;
  downloadFilename?: string;
  referrerPolicy?: HTMLAttributeReferrerPolicy;
  editable?: boolean;
  canAnnotateToChat?: boolean;
  canOpenInSidePanel?: boolean;
  keepOpenWhileReconnecting?: boolean;
  onDownload?: () => Promise<void> | void;
  onError?: () => void;
  onRetry?: () => void;
}

export interface ImageEditingCapabilities {
  localMarkup: boolean;
  localComment: boolean;
  localEraseMask: boolean;
  serverRemoveBackground: boolean;
  serverResize: boolean;
  serverEraseInpaint: boolean;
}

export interface ImagePreviewOverlaySnapshot {
  open: boolean;
  generation: number;
  ownerId: string | null;
  items: ImagePreviewItem[];
  activeIndex: number;
  conversationId?: string;
  ariaLabel?: string;
  onActiveIndexChange?: (index: number) => void;
  onCloseFocusReturn?: () => void;
}

const INITIAL_SNAPSHOT: ImagePreviewOverlaySnapshot = {
  open: false,
  generation: 0,
  ownerId: null,
  items: [],
  activeIndex: 0,
};

let overlayGeneration = 0;
let snapshot: ImagePreviewOverlaySnapshot = INITIAL_SNAPSHOT;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function subscribeImagePreviewOverlay(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getImagePreviewOverlaySnapshot(): ImagePreviewOverlaySnapshot {
  return snapshot;
}

export function useImagePreviewOverlaySnapshot(): ImagePreviewOverlaySnapshot {
  return useSyncExternalStore(
    subscribeImagePreviewOverlay,
    getImagePreviewOverlaySnapshot,
    getImagePreviewOverlaySnapshot,
  );
}

export interface OpenImagePreviewOverlayOptions {
  ownerId?: string;
  items: ImagePreviewItem[];
  initialIndex?: number;
  conversationId?: string;
  ariaLabel?: string;
  onActiveIndexChange?: (index: number) => void;
  onCloseFocusReturn?: () => void;
}

export function openImagePreviewOverlay(options: OpenImagePreviewOverlayOptions) {
  const safeIndex = options.items.length
    ? Math.max(0, Math.min(options.initialIndex ?? 0, options.items.length - 1))
    : 0;
  overlayGeneration += 1;
  snapshot = {
    open: options.items.length > 0,
    generation: overlayGeneration,
    ownerId: options.ownerId ?? null,
    items: options.items,
    activeIndex: safeIndex,
    conversationId: options.conversationId,
    ariaLabel: options.ariaLabel,
    onActiveIndexChange: options.onActiveIndexChange,
    onCloseFocusReturn: options.onCloseFocusReturn,
  };
  emit();
}

function itemsEqual(a: ImagePreviewItem[], b: ImagePreviewItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].id !== b[i].id
      || a[i].src !== b[i].src
      || a[i].alt !== b[i].alt
      || a[i].closeLabel !== b[i].closeLabel
      || a[i].title !== b[i].title
      || a[i].filePath !== b[i].filePath
      || a[i].mediaType !== b[i].mediaType
      || a[i].sourceImage?.transparentBackground !== b[i].sourceImage?.transparentBackground
    ) {
      return false;
    }
  }
  return true;
}

export function updateImagePreviewOverlay(
  ownerId: string,
  patch: Partial<Omit<ImagePreviewOverlaySnapshot, "ownerId" | "generation">>,
) {
  if (!snapshot.open || snapshot.ownerId !== ownerId) return;
  const items = patch.items ?? snapshot.items;
  const maxIndex = Math.max(0, items.length - 1);
  const nextIndex = patch.activeIndex !== undefined
    ? Math.max(0, Math.min(patch.activeIndex, maxIndex))
    : Math.max(0, Math.min(snapshot.activeIndex, maxIndex));
  const nextConversationId = patch.conversationId !== undefined ? patch.conversationId : snapshot.conversationId;
  if (
    itemsEqual(snapshot.items, items)
    && nextIndex === snapshot.activeIndex
    && nextConversationId === snapshot.conversationId
    && patch.ariaLabel === undefined
    && patch.open === undefined
  ) {
    return;
  }
  const prevActive = snapshot.items[snapshot.activeIndex];
  const nextActive = items[nextIndex];
  const activeChanged = (
    nextIndex !== snapshot.activeIndex
    || prevActive?.id !== nextActive?.id
    || prevActive?.src !== nextActive?.src
  );
  if (activeChanged) {
    overlayGeneration += 1;
  }
  snapshot = {
    ...snapshot,
    ...patch,
    generation: activeChanged ? overlayGeneration : snapshot.generation,
    items,
    activeIndex: nextIndex,
  };
  emit();
}

export function setImagePreviewActiveIndex(index: number) {
  if (!snapshot.open || snapshot.items.length === 0) return;
  const clamped = Math.max(0, Math.min(index, snapshot.items.length - 1));
  if (clamped === snapshot.activeIndex) return;
  overlayGeneration += 1;
  snapshot = { ...snapshot, generation: overlayGeneration, activeIndex: clamped };
  snapshot.onActiveIndexChange?.(clamped);
  emit();
}

export function closeImagePreviewOverlay(options?: { restoreFocus?: boolean; expectedGeneration?: number }) {
  if (!snapshot.open) return;
  if (options?.expectedGeneration !== undefined && snapshot.generation !== options.expectedGeneration) {
    return;
  }
  const restore = options?.restoreFocus !== false ? snapshot.onCloseFocusReturn : undefined;
  overlayGeneration += 1;
  snapshot = { ...INITIAL_SNAPSHOT, generation: overlayGeneration };
  emit();
  if (restore) {
    // Allow dialog unmount to restore overflow before returning focus synchronously/on frame.
    queueMicrotask(restore);
  }
}
