import { lazy, Suspense, useEffect } from "react";
import {
  registerImagePreviewGlobalHost,
  useImagePreviewOverlaySnapshot,
} from "./image-preview-state";

const LazyImagePreviewOverlay = lazy(() => import("./ImagePreviewOverlay"));

export function ImagePreviewOverlayHost({
  globalHost = true,
  ownerId,
}: {
  globalHost?: boolean;
  ownerId?: string;
}) {
  const snapshot = useImagePreviewOverlaySnapshot();

  useEffect(() => {
    if (!globalHost) return;
    return registerImagePreviewGlobalHost();
  }, [globalHost]);

  if (!snapshot.open) return null;
  if (ownerId !== undefined && snapshot.ownerId !== ownerId) return null;

  return (
    <Suspense fallback={null}>
      <LazyImagePreviewOverlay />
    </Suspense>
  );
}

export default ImagePreviewOverlayHost;
