import { useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { SplitView } from "monaco-editor/base/browser/ui/splitview/splitview.js";
import { Event } from "monaco-editor/base/common/event.js";
import type { GroupLayout } from "./editorGroupModel";

/** Native SplitView/Sash instances render the official Grid's recursive branches.
 * Stable leaf hosts keep React editors and canonical models alive on re-layout. */
export function NativeEditorGroupGrid({ layout, groups, renderGroup, onSizes }: {
  layout: GroupLayout; groups: readonly string[]; renderGroup: (id: string) => ReactNode;
  onSizes?: (branch: string, sizes: number[]) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const leaves = useRef(new Map<string, HTMLDivElement>());
  const sizes = useRef(new Map<string, number[]>());
  const callback = useRef(onSizes); callback.current = onSizes;
  const groupKey = groups.join("\0");
  const layoutKey = JSON.stringify(layout);
  const nodes = useMemo(() => groups.map(id => {
    let node = leaves.current.get(id);
    if (!node) { node = document.createElement("div"); node.className = "mc-native-editor-group"; node.dataset.editorGroup = id; node.style.cssText = "display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden"; leaves.current.set(id, node); }
    return { id, node };
  }), [groupKey]);
  useLayoutEffect(() => {
    if (!host.current) return;
    const disposables: Array<{ dispose(): void }> = [];
    const make = (node: GroupLayout): { element: HTMLElement; layout(width: number, height: number): void } => {
      if ("group" in node) return { element: leaves.current.get(node.group)!, layout(width, height) {
        const element = leaves.current.get(node.group)!; element.style.width = `${width}px`; element.style.height = `${height}px`;
      } };
      const element = document.createElement("div"); element.style.cssText = "width:100%;height:100%;position:relative;overflow:hidden";
      const horizontal = node.orientation === "horizontal";
      const children = node.children.map(make);
      const split = new SplitView(element, { orientation: horizontal ? 1 : 0, proportionalLayout: true });
      disposables.push(split);
      let width = 0, height = 0;
      const saved = sizes.current.get(node.id) ?? node.sizes;
      children.forEach((child, index) => split.addView({ element: child.element, minimumSize: 120, maximumSize: Infinity, onDidChange: Event.None,
        layout(size: number) { child.layout(horizontal ? size : width, horizontal ? height : size); } }, saved?.[index] ?? 240));
      disposables.push(split.onDidSashChange(() => { const next = children.map((_, index) => split.getViewSize(index)); sizes.current.set(node.id, next); callback.current?.(node.id, next); }));
      disposables.push(split.onDidSashReset(() => split.distributeViewSizes()));
      return { element, layout(nextWidth, nextHeight) { width = nextWidth; height = nextHeight; split.layout(horizontal ? width : height); } };
    };
    const root = make(layout); host.current.replaceChildren(root.element);
    const measure = () => root.layout(host.current?.clientWidth ?? 0, host.current?.clientHeight ?? 0);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(host.current); measure();
    return () => { observer?.disconnect(); for (const item of disposables.reverse()) item.dispose(); };
  }, [layoutKey, groupKey]);
  return <><div ref={host} className="mc-native-editor-grid" style={{ flex: 1, minWidth: 0, minHeight: 0, position: "relative", overflow: "hidden" }} />
    {nodes.map(({ id, node }) => createPortal(renderGroup(id), node, id))}</>;
}
