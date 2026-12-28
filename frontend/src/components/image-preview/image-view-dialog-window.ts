import { useEffect, useState } from "react";
import { desktop } from "../../desktop/runtime";

type WindowControlsOverlay = EventTarget & {
  visible: boolean;
  getTitlebarAreaRect(): DOMRect;
};

const windowControlsOverlay = () =>
  (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay;

function hasRightWindowControls() {
  const overlay = windowControlsOverlay();
  if (!overlay?.visible) return false;
  const area = overlay.getTitlebarAreaRect();
  return Math.max(0, Math.round(window.innerWidth - (area.x + area.width))) > 0;
}

/** JwGC.k reads ZZ6D's real overlay geometry and the host window zoom. */
export function useImageViewWindowLayout() {
  const host = desktop();
  const [rightWindowControls, setRightWindowControls] = useState(hasRightWindowControls);
  const [windowState, setWindowState] = useState(() => ({
    isFullScreen: window.matchMedia("(display-mode: fullscreen)").matches,
    zoomFactor: 1,
  }));

  useEffect(() => {
    const overlay = windowControlsOverlay();
    if (!overlay) return;
    const update = () => setRightWindowControls(hasRightWindowControls());
    update();
    overlay.addEventListener("geometrychange", update);
    window.addEventListener("resize", update);
    return () => {
      overlay.removeEventListener("geometrychange", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  useEffect(() => {
    if (!host) return;
    const unsubscribe = host.windowControls.onStateChanged(setWindowState);
    void host.windowControls.getState().then(setWindowState);
    return unsubscribe;
  }, [host]);

  return {
    windowZoom: windowState.zoomFactor,
    rightWindowControls: !windowState.isFullScreen && rightWindowControls,
    windowsElectron: host?.platformInfo.platform === "win32",
  };
}
