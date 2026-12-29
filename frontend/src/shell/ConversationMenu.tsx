import { useEffect, useRef, useState, type ComponentType } from "react";
import type { ConversationMeta } from "../stores/types";
import type { MiniCodeDesktop } from "../desktop/runtime";
import { pushToast } from "../overlays/ToastContainer";
import { isImeComposingEvent } from "../hooks/useFocusTrap";

export interface SelectedChatMenu {
  ids: string[];
  isCurrent: () => boolean;
  pinned: boolean;
  hasUnreadTurn: boolean;
  onPin?: () => void;
  onReadState?: () => void;
  projectOptions?: ConversationMenuProps["projectOptions"];
  canRemoveProject?: boolean;
  onProjectChange?: ConversationMenuProps["onProjectChange"];
  sectionOptions?: ConversationMenuProps["sectionOptions"];
  currentSection?: string;
  canRemoveFromSection?: boolean;
  onSectionChange?: ConversationMenuProps["onSectionChange"];
  onNewSection?: ConversationMenuProps["onNewSection"];
  onArchive: () => void;
  onDelete?: () => void;
}

export interface ConversationMenuProps {
  anchor: HTMLElement | null;
  position?: { x: number; y: number };
  nativeMenu?: MiniCodeDesktop["menu"]["showContextMenu"];
  onNativeMenuFallback?: () => void;
  selected?: SelectedChatMenu;
  focusFirst?: boolean;
  menuId: string;
  conversationId: string;
  workspaceRoot?: string;
  conversationType?: ConversationMeta["conversationType"];
  environment?: ConversationMeta["environment"];
  archived: boolean;
  isIsolated: boolean;
  canCopy: boolean;
  canHandoff: boolean;
  pinned?: boolean;
  hasUnreadTurn?: boolean;
  currentProject?: string;
  projectOptions?: { id: string; name: string }[];
  sectionOptions?: { id: string; name: string }[];
  currentSection?: string;
  onSectionChange?: (sectionId: string | null) => void;
  onNewSection?: () => void;
  onPin?: () => void;
  onReadState?: () => void;
  onProjectChange: (projectId: string) => void;
  onRename: () => void;
  onCopy: () => void;
  onCopyLink: () => void;
  onCopyMarkdown: () => void;
  onFork?: (target?: "worktree") => void;
  onDelete?: () => void;
  onHandoff: () => void;
  onArchive: () => void;
  onClose: () => void;
}

type MenuSurface = ComponentType<ConversationMenuProps>;
let surface: MenuSurface | undefined;
let loading: Promise<MenuSurface> | undefined;

export function loadConversationMenu(): Promise<MenuSurface> {
  return loading ??= import("./ConversationMenuSurface").then(module => {
    surface = module.ConversationMenuSurface;
    return surface;
  }, error => { loading = undefined; throw error; });
}

/** The same gesture owns dismissal while loading code and rendering native icons. */
export function watchMenuPreparation(signal: AbortSignal, close: (restoreFocus?: boolean) => void,
  native: boolean, trigger?: HTMLElement | null) {
  const outside = (event: Event) => {
    if (!trigger || !event.composedPath().includes(trigger)) close();
  };
  if (native) {
    window.addEventListener("blur", outside, { signal });
    document.addEventListener("pointerdown", outside, { capture: true, signal });
    document.addEventListener("contextmenu", outside, { capture: true, signal });
  }
  window.addEventListener("mousedown", outside, { signal });
  window.addEventListener("focusin", outside, { signal });
  document.addEventListener("keydown", event => {
    if (isImeComposingEvent(event)) {
      if (event.key === "Escape") event.stopPropagation();
      return;
    }
    if (event.defaultPrevented) return;
    if (event.key === "Tab") { close(); return; }
    const typeahead = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
    if (!typeahead && !["Escape", "Enter", " ", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault(); event.stopPropagation();
    if (event.key === "Escape") close(true);
  }, { capture: true, signal });
}

export const ConversationMenu = (props: ConversationMenuProps) => {
  const [Surface, setSurface] = useState<MenuSurface | undefined>(() => surface);
  const owner = useRef(props);
  owner.current = props;
  useEffect(() => {
    if (Surface) return;
    const pending = new AbortController();
    const close = (restoreFocus = false) => {
      if (pending.signal.aborted) return;
      pending.abort();
      owner.current.onClose();
      if (restoreFocus) owner.current.anchor?.focus({ preventScroll: true });
    };
    watchMenuPreparation(pending.signal, close, !!props.nativeMenu, props.position ? null : props.anchor);
    void loadConversationMenu().then(component => {
      if (pending.signal.aborted) return;
      setSurface(() => component);
    }, error => {
      if (pending.signal.aborted) return;
      close();
      pushToast(error instanceof Error ? error.message : String(error), "error");
    });
    return () => pending.abort();
  }, [Surface, props.conversationId, props.menuId, props.nativeMenu, props.position, props.anchor]);
  return Surface ? <Surface {...props} /> : null;
};
