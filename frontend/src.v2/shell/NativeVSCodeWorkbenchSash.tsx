import { type CSSProperties, useLayoutEffect, useRef, useState } from "react";
import type { VSCodeWorkbenchChrome } from "../desktop/runtime";
import "../../../vendor/vscode/out/vs/workbench/contrib/modernUI/browser/media/sashHandles.css";

type SashEvent = { startX: number; currentX: number };
type Disposable = { dispose(): void };
type SourceSash = Disposable & {
  layout(): void;
  onDidStart(listener: (event: SashEvent) => void): Disposable;
  onDidChange(listener: (event: SashEvent) => void): Disposable;
  onDidEnd(listener: () => void): Disposable;
  onDidReset(listener: () => void): Disposable;
};

/** The original pinned source Sash owns pointer, hover and reset behavior.
 * This adapter only converts its change event to the outer chat pane width.
 * See NOTICE.source-vscode-workbench. */
export function NativeVSCodeWorkbenchSash({ width, onResize, onReset, appearance }: {
  appearance?: VSCodeWorkbenchChrome["sash"];
  width: number; onResize: (width: number) => void; onReset: () => void;
}) {
  const size = appearance?.size ?? 4;
  const hoverDelay = appearance?.hoverDelay ?? 300;
  const applySettings = useRef<((size: number, delay: number) => void) | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const [loadError, setLoadError] = useState<Error | null>(null);
  const current = useRef({ width, onResize, onReset, size, hoverDelay });
  current.current = { width, onResize, onReset, size, hoverDelay };
  useLayoutEffect(() => applySettings.current?.(size, hoverDelay), [size, hoverDelay]);
  useLayoutEffect(() => {
    let disposed = false;
    let sash: SourceSash | undefined;
    const subscriptions: Disposable[] = [];
    const element = container.current!;
    // The source Sash listens on this renderer's window. Native child views
    // are another input surface, so retain the same sash pointer when a drag
    // crosses their boundary instead of losing its mousemove/mouseup events.
    const capturePointer = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.classList.contains("monaco-sash")) target.setPointerCapture?.(event.pointerId);
    };
    element.addEventListener("pointerdown", capturePointer);
    const observer = new ResizeObserver(() => sash?.layout());
    observer.observe(element);
    // The source runtime preparation emits this original module and its CSS.
    // @ts-expect-error The original source build emits JavaScript without declarations.
    void import("../../../vendor/vscode/out/vs/base/browser/ui/sash/sash.js").then(module => {
      if (disposed) return;
      // Use the same live settings as SashSettingsController. Keeping this instance
      // mounted preserves pointer capture when the workbench updates its options.
      applySettings.current = (size, delay) => {
        module.setGlobalSashSize(size);
        module.setGlobalHoverDelay(delay);
      };
      applySettings.current(current.current.size, current.current.hoverDelay);
      const source: SourceSash = new module.Sash(element, {
        // Keep the original hit area centered without changing the split width.
        getVerticalSashLeft: () => element.clientWidth / 2,
        getVerticalSashTop: () => 0,
        getVerticalSashHeight: () => element.clientHeight,
      }, { orientation: 0 });
      sash = source;
      let startWidth = current.current.width;
      subscriptions.push(source.onDidStart(() => { startWidth = current.current.width; }));
      subscriptions.push(source.onDidChange(event => current.current.onResize(startWidth + event.startX - event.currentX)));
      subscriptions.push(source.onDidReset(() => current.current.onReset()));
      source.layout();
    }).catch(error => {
      if (!disposed) setLoadError(error instanceof Error ? error : new Error("The original Code workbench sash could not be loaded.", { cause: error }));
    });
    return () => {
      disposed = true;
      observer.disconnect();
      element.removeEventListener("pointerdown", capturePointer);
      subscriptions.forEach(subscription => subscription.dispose());
      sash?.dispose();
      applySettings.current = null;
    };
  }, []);
  if (loadError) throw loadError;
  const classes = ["mc-native-vscode-chat-sash", appearance?.modern && "modern-ui",
    appearance?.compact && "modern-ui-compact", appearance?.motion && "monaco-enable-motion"];
  return <div ref={container} className={classes.filter(Boolean).join(" ")} aria-hidden="true"
    data-sash-grippers-hidden={appearance?.hidden || undefined}
    style={appearance && { "--vscode-sash-size": `${size}px`, "--vscode-sash-hover-size": `${appearance.hoverSize}px` } as CSSProperties} />;
}
