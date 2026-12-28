import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { UserMessageCellState } from "../cells/cell-types";
import { useI18n } from "../../i18n";
import { UserAttachmentLoading } from "./user-attachment-icons";
import { artifactResourceUrl } from "../../lib/artifact-resource";
import type { ImagePreviewItem } from "../../components/image-preview/image-preview-types";
import "./user-image-attachments.css";

type ImagePreviewStateModule = typeof import("../../components/image-preview/image-preview-state");

const LazyFallbackImagePreviewOverlay = lazy(
  () => import("../../components/image-preview/ImagePreviewOverlay"),
);

const loadImagePreviewState = () => import("../../components/image-preview/image-preview-state");

type ImageAttachment = NonNullable<UserMessageCellState["attachments"]>[number];

// GL6x.BW owns the selected index and skips sources whose real preview failed.
export function UserImageAttachments({ attachments, conversationId, sessionId, isConnected }: {
  attachments: ImageAttachment[];
  conversationId: string;
  sessionId?: string;
  isConnected: boolean;
}) {
  const { t: tr } = useI18n();
  const ownerId = useId();
  const stateModRef = useRef<ImagePreviewStateModule | null>(null);
  const overlayWantedRef = useRef(false);
  const [fallbackOverlayOpen, setFallbackOverlayOpen] = useState(false);

  const [failedSources, setFailedSources] = useState<(string | undefined)[]>([]);
  const thumbnails = useRef(new Map<number, HTMLDivElement>());
  const activeAttachmentIndexRef = useRef<number | null>(null);
  // GL6x.im resolves the primitive image source independently of its label or
  // neighbouring attachments; a transport owner change resolves new bytes.
  const resourceUrls = useMemo(() => new Map<string, string>(), [conversationId, sessionId, isConnected]);
  const sources = useMemo(
    () =>
      attachments.map((attachment) => {
        const resourceKey = JSON.stringify([attachment.artifactId, attachment.dataUrl]);
        if (!resourceUrls.has(resourceKey)) {
          resourceUrls.set(
            resourceKey,
            artifactResourceUrl({
              artifactId: attachment.artifactId,
              originalUrl: attachment.dataUrl,
              conversationId,
              sessionId,
              isConnected,
              source: "attachment",
            }),
          );
        }
        return resourceUrls.get(resourceKey)!;
      }),
    [attachments, conversationId, isConnected, resourceUrls, sessionId],
  );
  const available = useMemo(
    () => sources.flatMap((source, index) => (!source || failedSources[index] === source ? [] : [index])),
    [failedSources, sources],
  );
  const availableRef = useRef(available);
  availableRef.current = available;

  const fail = useCallback((index: number, source: string) => {
    setFailedSources(current => {
      const failed = [...current];
      failed[index] = source;
      return failed;
    });
    const mod = stateModRef.current;
    if (!mod) return;
    const current = mod.getImagePreviewOverlaySnapshot();
    if (current.open && current.ownerId === ownerId) {
      const shownAttachmentIndex = availableRef.current[current.activeIndex];
      if (shownAttachmentIndex === index) {
        overlayWantedRef.current = false;
        setFallbackOverlayOpen(false);
        mod.closeImagePreviewOverlay();
      }
    }
  }, [ownerId]);

  const previewItems = useMemo<ImagePreviewItem[]>(
    () =>
      available.map((attachmentIndex) => {
        const attachment = attachments[attachmentIndex];
        const source = sources[attachmentIndex];
        return {
          id: `${attachmentIndex}:${attachment.artifactId || attachment.name}`,
          src: source,
          alt: attachment.name,
          title: attachment.name,
          attachmentId: attachment.artifactId,
          sourceImage: attachment.sourceImage,
          conversationId,
          source: "attachment",
          referrerPolicy: "no-referrer",
          onError: () => fail(attachmentIndex, source),
        };
      }),
    [attachments, available, conversationId, fail, sources],
  );

  useEffect(() => {
    const mod = stateModRef.current;
    if (!mod || !overlayWantedRef.current) return;
    const snap = mod.getImagePreviewOverlaySnapshot();
    if (!snap.open || snap.ownerId !== ownerId) return;
    if (previewItems.length === 0) {
      overlayWantedRef.current = false;
      setFallbackOverlayOpen(false);
      mod.closeImagePreviewOverlay();
      return;
    }
    const desiredAttachment = activeAttachmentIndexRef.current;
    const mappedPosition = desiredAttachment !== null ? available.indexOf(desiredAttachment) : -1;
    mod.updateImagePreviewOverlay(ownerId, {
      items: previewItems,
      conversationId,
      ...(mappedPosition >= 0 ? { activeIndex: mappedPosition } : {}),
    });
  }, [available, conversationId, ownerId, previewItems]);

  useEffect(() => {
    return () => {
      overlayWantedRef.current = false;
      const mod = stateModRef.current;
      if (!mod) return;
      const current = mod.getImagePreviewOverlaySnapshot();
      if (current.open && current.ownerId === ownerId) {
        mod.closeImagePreviewOverlay({ restoreFocus: false });
      }
    };
  }, [ownerId]);

  const openAttachmentPreviewAt = (attachmentIndex: number) => {
    const position = available.indexOf(attachmentIndex);
    if (position < 0 || previewItems.length === 0) return;
    activeAttachmentIndexRef.current = attachmentIndex;
    overlayWantedRef.current = true;
    const openWithMod = (mod: ImagePreviewStateModule) => {
      stateModRef.current = mod;
      if (!overlayWantedRef.current) return;
      if (!mod.hasGlobalImagePreviewHost()) {
        setFallbackOverlayOpen(true);
      }
      mod.openImagePreviewOverlay({
        ownerId,
        items: previewItems,
        initialIndex: position,
        conversationId,
        onActiveIndexChange: (nextPos) => {
          activeAttachmentIndexRef.current = availableRef.current[nextPos] ?? activeAttachmentIndexRef.current;
        },
        onCloseFocusReturn: () => {
          overlayWantedRef.current = false;
          setFallbackOverlayOpen(false);
          const targetIndex = activeAttachmentIndexRef.current;
          if (targetIndex !== null) {
            thumbnails.current.get(targetIndex)?.focus();
          }
          activeAttachmentIndexRef.current = null;
        },
      });
    };
    if (stateModRef.current) {
      openWithMod(stateModRef.current);
    } else {
      void loadImagePreviewState().then(openWithMod).catch(() => {
        overlayWantedRef.current = false;
        setFallbackOverlayOpen(false);
        activeAttachmentIndexRef.current = null;
      });
    }
  };

  return <>
    {attachments.map((attachment, index) => {
      const source = sources[index];
      if (source && failedSources[index] === source) return (
        <div key={`${index}:${attachment.artifactId || attachment.dataUrl}`} className="user-cell-attachment-image user-cell-attachment-image-failed" role="img" aria-label={tr("图片加载失败")}>{tr("失败")}</div>
      );
      if (!source) return (
        <div key={`${index}:${attachment.artifactId || attachment.dataUrl}`} className="user-cell-attachment-image user-cell-attachment-image-loading" role="img" aria-label={attachment.name}>
          <span className="user-attachment-loading" data-loading-indicator><UserAttachmentLoading size={16} aria-hidden="true" /></span>
        </div>
      );
      return <div key={`${index}:${attachment.artifactId || attachment.dataUrl}`} className="user-cell-attachment-image" role="button" tabIndex={0} aria-label={attachment.name}
        ref={element => { if (element) thumbnails.current.set(index, element); else thumbnails.current.delete(index); }}
        onClick={() => openAttachmentPreviewAt(index)} onKeyDown={event => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openAttachmentPreviewAt(index); }
        }}>
        <img src={source} alt={attachment.name} referrerPolicy="no-referrer" onError={() => fail(index, source)} />
      </div>;
    })}
    {fallbackOverlayOpen && (
      <Suspense fallback={null}>
        <LazyFallbackImagePreviewOverlay />
      </Suspense>
    )}
  </>;
}
