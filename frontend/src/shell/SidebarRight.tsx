import { archiveScope } from "../lib/archive-confirmation";
import { ThreadSummarySourceIcon } from "../lib/thread-summary-source-icons";
import { useI18n } from "../i18n";
import {
  FileDiff,
  FileSearch,
  FileText,
  Globe2,
  HeartPulse,
  Layers,
  MonitorPlay,
  Pin,
  PanelRightOpen,
  PanelRightClose,
  X,
  TerminalSquare,
  MessageCircle,
  ChevronDown,
  Target,
} from "../lib/icons";
import { createSourceIconFactory } from "../lib/source-icon";
import { BrowserLinkIcon } from "../lib/destination-icons";
import { lazy, memo, Suspense, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from "react";
import { createPortal, flushSync } from "react-dom";
import { useAppStore } from "../stores";
import { hasFocusedInspectorRecord } from "../stores/inspector-slice";
import { openLocalFileInBrowser, openNewBrowserTab, openWebInBrowser, reopenBrowserTab, type ClosedBrowserTab } from "../chat/open-web-in-browser";
import { getWebSocket } from "../hooks/useWebSocket";
import { artifactResourceUrl } from "../lib/artifact-resource";
import { parseLocalFileUrl } from "../lib/network-target";
import { browserOwnerId } from "../stores/browser-workbench";
import { draftWindowOwnerId } from "../stores/draft-window-owner";
import { RIGHT_SIDEBAR_DEFAULT_WIDTH } from "../stores/shared-helpers";
import { codeRightPanelDefaultWidth, rightPanelDefaultWidth, rightPanelMaximumWidth, rightPanelMinimumWidth, rightPanelWidthFromRatio, usesUnifiedTabSplit } from "./right-panel-width";
import type { RightStackTab } from "../stores/types";
import { currentFileWorkspaceOwner, fileWorkspaceScope } from "../protocol/file-workspace";
import { chatFileIcon } from "../lib/chat-file-icons";
import { workspaceFileTabMenuItems } from "./WorkspaceFileTabs";
import {
  nativeIdForTabKey,
  panelForTabKey,
  pinnedTabKind,
  readLegacyPinnedTabKeys,
  readRightPanelScopeState,
  readRightPanelTabsStore,
  writeLegacyPinnedTabKeys,
  writeRightPanelScopeState,
  type RightPanelPinnedTabRecord,
  type RightPanelScopeState,
} from "./right-panel-tab-persistence";
import {
  notifyPinnedContentTabsChanged,
  PINNED_CONTENT_TAB_UNPINNED_EVENT,
  registerPinnedContentTabRevealHandler,
  type PinnedContentTabRecord,
  type PinnedTabRevealHandler,
} from "./pinned-content-tabs";
import { ContextMenu } from "../components/ContextMenu";
import { DesktopContextMenu } from "./SidebarNativeMenu";
import { MoveToWindowIcon } from "./DetachedWindowIcons";
import { CopyUrlIcon, DuplicateTabIcon, MuteTabIcon, NewTabRightIcon, OpenExternalTabIcon, PinTabIcon, RenameTabIcon, UnpinTabIcon } from "./PanelTabMenuIcons";
import { RefreshCw, SpeakerSoundWaveIcon, X as CloseTabIcon } from "../lib/codex-source-icons";
import { PanelTabStrip } from "./PanelTabStrip";
import { PanelTabCloseButton, PanelTabContent, PanelTabRename, type PanelTabRenameState } from "./PanelTabContent";
import { setCodeMainChatVisible } from "./code-main-chat";
import { pickFilesBrowserDirectory, reuseCodeExplorerForFiles, shouldReuseCodeExplorerForFiles } from "./code-files-navigation";
import { getActiveComposerPromptInput } from "../composer/composer-prompt-input";
import { pushToast } from "../overlays/ToastContainer";
import type { NewTabAction, NewTabArtifact } from "./NewTabPage";
import { openArtifactPreview } from "../chat/open-attachment-preview";
import { previewRequestGeneration, releasePreviewScope } from "../chat/preview-request-scope";
import { BrowserTab } from "../panels/BrowserTab";
import type { BrowserTabDrag, TabDropTarget } from "../panels/BrowserTabDragPreview";
import { newSectionPath } from "./SessionRowActionIcons";
import { HeaderShortcutTip } from "./HeaderShortcutTip";
import { TerminalTab } from "../panels/TerminalTab";
import type { BrowserPanelHandle, BrowserTabSummary } from "../panels/BrowserPanel";
import type { TerminalPanelHandle, TerminalTabSummary } from "../panels/TerminalPanel";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { isMacShortcutPlatform } from "../lib/shortcut-context";
import { allowDebugMenu } from "../lib/desktop-debug";
import { capabilityFeatureEnabled } from "../protocol/capabilities";
import { closeThreadAutomationEditor, getAutomationsPageState, useThreadAutomationEditors } from "../lib/automations-navigation";
import { getCodeReviewRoute } from "../lib/code-review-navigation";
import { markPlanSidePanelClosed, registerPlanSidePanelCloseHandler, usePlanSidePanels } from "../lib/plan-side-panel";
import {
  clearSideChatComposerFocus,
  discardSideChatThread,
  findOwnedSideChatId,
  isSideChatUnsentDraftOnly,
  listOpenSideChatThreads,
  requestSideChatComposerFocus,
  setSkipSideChatCloseConfirm,
  shouldConfirmSideChatClose,
  SIDE_CHAT_TAB_PREFIX,
  sideChatHasActiveTurn,
  sideChatHasRetainableState,
  sideChatIsEphemeral,
  sideChatNeedsCloseConfirmation,
  sideChatTabKey,
} from "../chat/open-side-chat";
import { showConfirm } from "../overlays/DialogService";
import { showTabCloseConfirmation } from "./TabCloseConfirmationDialog";
import { openExternal, type DesktopCloseTabDetail } from "../desktop/runtime";
import { copyText } from "../lib/clipboard";
import type { SideChatThread } from "../stores/types";
import { projectAgentViews } from "../lib/agent-view-model";
import { mcpServerNeedsAttention } from "../lib/mcp-status";
import { PanelSkeleton } from "./PanelSkeleton";
import { ChunkErrorBoundary, SafeBoundary } from "./ChunkErrorBoundary";
import { PanelErrorFallback } from "../components/PanelErrorFallback";
import { ScrollablePanel } from "./SidebarShared";
import { PanelVisibilityContext, usePanelVisible } from "./panel-visibility";
import { closeMcpAppPanel, McpAppPanelSlot, mcpAppTabId, useMcpAppPanels } from "../chat/mcp-apps/app-surfaces";
import {
  selectActiveConversationPreview,
  selectPreviewSurface,
} from "../lib/preview-projection";

type StackTab = RightStackTab;

// KxXL.Y tracks display changes even when a window moves without a resize.
const displayScale = () => window.devicePixelRatio || 1;
function subscribeToDisplayScale(onChange: () => void) {
  if (typeof window.matchMedia !== "function") return () => {};
  let query: MediaQueryList;
  const watch = () => {
    query = window.matchMedia(`(resolution: ${displayScale()}dppx)`);
    query.addEventListener("change", changed, { once: true });
  };
  const changed = () => { watch(); onChange(); };
  watch();
  return () => query.removeEventListener("change", changed);
}

function tabStillOwnsFocus(button: HTMLButtonElement) {
  const doc = button.ownerDocument;
  return doc.activeElement === button || doc.activeElement === doc.body;
}

function focusableTabs(strip: HTMLElement) {
  return Array.from(strip.querySelectorAll<HTMLButtonElement>('[data-panel-tab-present="true"] button[role="tab"]:not(:disabled):not([hidden])'))
    .filter(button => !button.closest("[inert]"));
}

interface SidebarRightProps {
  embedded?: boolean;
  visible?: boolean;
  initialTab?: StackTab | "details" | "context";
  closeInTitlebar?: boolean;
  titlebar?: HTMLElement | null;
  retainedTabRef?: Ref<StackTab | null>;
}

// Codex 448563.WwnD.Sb indexes from the leading edge. Slot nine is
// always the trailing tab, even if fewer or more than nine are open.
function tabAtShortcut<T>(tabs: readonly T[], index: number, strip?: HTMLElement | null): T | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 8) return;
  const position = index === 8 ? tabs.length - 1 : index;
  const rtl = getComputedStyle(strip ?? document.documentElement).direction === "rtl";
  return tabs[rtl ? tabs.length - 1 - position : position];
}

// Codex 40556 ZU27 / fOao: dispose the closed tab's content, including pending reads.
const disposePreviewTab = () => {
  const state = useAppStore.getState();
  const { conversationId } = selectPreviewSurface(state);
  releasePreviewScope(conversationId);
  if (conversationId) state.setConversationPreviewArtifact(conversationId, null);
  else state.setPreviewArtifact(null);
};

const normalizeInitialTab = (tab: SidebarRightProps["initialTab"]): StackTab => {
  if (tab === "details") return "inspector";
  if (tab === "context") return "tasks";
  if (tab === "plan") return "tasks";
  return tab ?? "tasks";
};

const sidebarIconProps = { size: 16, strokeWidth: 1.5 } as const;

// Codex desktop right-panel artwork (dF4T wbR / aqqU / cciB).
const rightPanelSourceIcon = createSourceIconFactory({
  // Codex 49173, ckxx.r → zeOu.wQ / mx / Hh → 953835.37b8cf3858.js (edsq, xNYb, H0Dg).
  "folder-on-folder-light-16": {
    viewBox: "0 0 16 16",
    body: "<path d=\"M7.6125 1.475c0.45 0 0.8875 0.1375 1.2625 0.4l0.6625 0.475c0.1875 0.1375 0.425 0.2125 0.6625 0.2125h2.8c1.2125 0 2.1875 0.975 2.1875 2.1875v4.25c0 1.2125-0.975 2.1875-2.1875 2.1875h-1.1375v0.475c0 1.2125-0.9875 2.2-2.2 2.2h-6.6625c-1.2125 0-2.1875-0.9875-2.1875-2.2v-5.325c0-1.2125 0.975-2.2 2.1875-2.2h1.1375v-0.475c0-1.2 0.9875-2.1875 2.2-2.1875h1.275zM3 5.1875c-0.625 0-1.1375 0.5125-1.1375 1.15v5.325c0 0.6375 0.5125 1.15 1.1375 1.15h6.6625c0.6375 0 1.15-0.5125 1.15-1.15v-4.25c0-0.625-0.5125-1.1375-1.15-1.1375h-2.8c-0.45 0-0.9-0.1375-1.2625-0.4l-0.6625-0.475c-0.2-0.1375-0.425-0.2125-0.6625-0.2125h-1.275zM6.3375 2.525c-0.6375 0-1.15 0.5125-1.15 1.1375v0.6875c0.125 0.05 0.25 0.1125 0.35 0.2l0.6625 0.4625c0.2 0.1375 0.425 0.2125 0.6625 0.2125h2.8c1.2125 0 2.2 0.9875 2.2 2.1875v2.725h1.1375c0.625 0 1.1375-0.5125 1.1375-1.1375v-4.25c0-0.625-0.5125-1.1375-1.1375-1.1375h-2.8c-0.4625 0-0.9-0.15-1.275-0.4125l-0.6625-0.4625c-0.1875-0.1375-0.4125-0.2125-0.65-0.2125h-1.275z\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" fill=\"currentColor\"/>",
  },
  "plus-minus-square-light-16": {
    viewBox: "0 0 16 16",
    body: "<path d=\"M9.6625 10.1375c0.3 0 0.525 0.2375 0.525 0.525 0 0.3-0.2375 0.525-0.525 0.525h-3.325c-0.3 0-0.525-0.225-0.525-0.525 0-0.2875 0.225-0.525 0.525-0.525h3.325z\" fill=\"currentColor\"/> <path d=\"M8 4.475c0.2875 0 0.525 0.2375 0.525 0.525v1.1375h1.1375c0.3 0 0.525 0.2375 0.525 0.525 0 0.3-0.2375 0.525-0.525 0.525h-1.1375v1.15c0 0.2875-0.2375 0.525-0.525 0.525-0.2875 0-0.525-0.2375-0.525-0.525v-1.15h-1.1375c-0.3 0-0.525-0.225-0.525-0.525 0-0.2875 0.225-0.525 0.525-0.525h1.1375v-1.1375c0-0.2875 0.2375-0.525 0.525-0.525z\" fill=\"currentColor\"/> <path fill-rule=\"evenodd\" clip-rule=\"evenodd\" d=\"M11.4625 2.1375c1.325 0 2.4 1.075 2.4 2.4v6.925c0 1.325-1.075 2.4-2.4 2.4h-6.925c-1.325 0-2.4-1.075-2.4-2.4v-6.925c0-1.325 1.075-2.4 2.4-2.4h6.925zM4.5375 3.1875c-0.75 0-1.35 0.6-1.35 1.35v6.925c0 0.75 0.6 1.35 1.35 1.35h6.925c0.75 0 1.35-0.6 1.35-1.35v-6.925c0-0.75-0.6-1.35-1.35-1.35h-6.925z\" fill=\"currentColor\"/>",
  },
  "terminal-light-16": {
    viewBox: "0 0 16 16",
    body: "<path d=\"M11 8.975c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-2.3375c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h2.3375z\" fill=\"currentColor\"/> <path d=\"M4.8 6.125c0.2-0.2 0.5375-0.2 0.7375 0l1.3875 1.3875c0.2625 0.2625 0.2625 0.7125 0 0.975l-1.3875 1.3875c-0.2 0.2-0.5375 0.2-0.7375 0-0.2125-0.2125-0.2125-0.5375 0-0.75l1.125-1.125-1.125-1.125c-0.2125-0.2125-0.2125-0.5375 0-0.75z\" fill=\"currentColor\"/> <path d=\"M11.1125 1.8125c0.375 0 0.625 0 0.8375 0.025 1.1375 0.1875 2.025 1.075 2.2125 2.2125 0.025 0.2125 0.025 0.4625 0.025 0.8375v6.225c0 0.375 0 0.625-0.025 0.8375-0.1875 1.1375-1.075 2.025-2.2125 2.2125-0.2125 0.025-0.4625 0.025-0.8375 0.025h-6.225c-0.375 0-0.625 0-0.8375-0.025-1.1375-0.1875-2.025-1.075-2.2125-2.2125-0.025-0.2125-0.025-0.4625-0.025-0.8375v-6.225c0-0.375 0-0.625 0.025-0.8375 0.1875-1.1375 1.075-2.025 2.2125-2.2125 0.2125-0.025 0.4625-0.025 0.8375-0.025h6.225zM4.8875 2.8625c-0.4125 0-0.5625 0-0.675 0.0125-0.6875 0.1125-1.225 0.65-1.3375 1.3375-0.0125 0.1125-0.0125 0.2625-0.0125 0.675v6.225c0 0.4125 0 0.5625 0.0125 0.675 0.1125 0.6875 0.65 1.225 1.3375 1.3375 0.1125 0.0125 0.2625 0.0125 0.675 0.0125h6.225c0.4125 0 0.5625 0 0.675-0.0125 0.6875-0.1125 1.225-0.65 1.3375-1.3375 0.0125-0.1125 0.0125-0.2625 0.0125-0.675v-6.225c0-0.4125 0-0.5625-0.0125-0.675-0.1125-0.6875-0.65-1.225-1.3375-1.3375-0.1125-0.0125-0.2625-0.0125-0.675-0.0125h-6.225z\" fill-rule=\"evenodd\" clip-rule=\"evenodd\" fill=\"currentColor\"/>",
  },
  // Desktop 26.1218.51550: 284889.cd70911e82.js side-chat → zeOu.mY → 953835.37b8cf3858.js ImhZ.m.
  "plus-chat-bubble-right-light-16": {
    viewBox: "0 0 16 16",
    body: "<path d=\"M8 5.3c0.2875 0 0.525 0.2375 0.525 0.525v1.65h1.65c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-1.65v1.65c0 0.2875-0.2375 0.525-0.525 0.525-0.2875 0-0.525-0.2375-0.525-0.525v-1.65h-1.65c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h1.65v-1.65c0-0.2875 0.2375-0.525 0.525-0.525z\" fill=\"currentColor\"/> <path fill-rule=\"evenodd\" clip-rule=\"evenodd\" d=\"M8 1.8125c3.575 0 6.525 2.7375 6.525 6.1875 0 1.3875-0.5625 2.3625-1.075 3.3625l0.375 1.675c0.1 0.475-0.3375 0.9-0.8125 0.775l-1.7625-0.45c-1.0125 0.4625-2.0375 0.825-3.25 0.825-3.575 0-6.525-2.7375-6.525-6.1875 0-3.45 2.95-6.1875 6.525-6.1875zM8 2.8625c-3.05 0-5.475 2.325-5.475 5.1375 0 2.8125 2.425 5.1375 5.475 5.1375 0.9125 0 1.7125-0.2375 2.5625-0.6125l0.3625-0.175 0.1125-0.0375c0.075-0.025 0.15-0.025 0.225-0.025l0.1125 0.025 1.2875 0.325-0.275-1.1875c-0.025-0.15-0.0125-0.3 0.0625-0.4375 0.575-1.125 1.025-1.875 1.025-3.0125 0-2.8125-2.425-5.1375-5.475-5.1375z\" fill=\"currentColor\"/>",
  },
  "robot-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M7.99881 10.4473C10.4481 10.4473 12.534 11.9991 13.3299 14.1709C13.3516 14.2303 13.3619 14.2912 13.3619 14.351C13.3619 14.6419 13.126 14.8767 12.8373 14.8767C12.6231 14.8767 12.4216 14.7447 12.3435 14.5322C11.6944 12.7608 9.99349 11.4981 7.99881 11.498C6.00411 11.4981 4.30324 12.7608 3.65408 14.5322C3.57601 14.7447 3.37446 14.8767 3.16026 14.8767C2.87159 14.8767 2.63574 14.6419 2.63574 14.3511C2.63574 14.2912 2.64604 14.2303 2.66775 14.1709C3.46362 11.9991 5.54951 10.4473 7.99881 10.4473Z" fill="currentColor"/> <path d="M6.33279 4.14258C6.88496 4.14258 7.33261 4.59045 7.33279 5.14258C7.33279 5.69486 6.88508 6.14258 6.33279 6.14258C5.78051 6.14258 5.33279 5.69486 5.33279 5.14258C5.33297 4.59045 5.78062 4.14258 6.33279 4.14258Z" fill="currentColor"/> <path d="M9.66677 4.14258C10.2189 4.14258 10.6666 4.59045 10.6668 5.14258C10.6668 5.69486 10.2191 6.14258 9.66677 6.14258C9.11449 6.14258 8.66677 5.69486 8.66677 5.14258C8.66696 4.59045 9.1146 4.14258 9.66677 4.14258Z" fill="currentColor"/> <path fill-rule="evenodd" clip-rule="evenodd" d="M7.99978 1.12402C8.28973 1.12402 8.52517 1.35946 8.52517 1.64941V2.1416L11.6415 2.1416C11.8037 2.1416 11.954 2.142 12.0808 2.15234C12.513 2.18766 12.8619 2.39962 13.0623 2.79297C13.1425 2.95047 13.1697 3.10943 13.1814 3.25293C13.1918 3.37948 13.1922 3.52955 13.1922 3.69142L13.1922 4.44305C13.1922 5.16088 13.1918 5.73251 13.1541 6.19434C13.1151 6.67136 13.0337 7.07773 12.8445 7.44922C12.5385 8.04974 12.0495 8.53777 11.449 8.84375C11.0776 9.03294 10.672 9.11531 10.1951 9.1543C9.73359 9.192 9.16184 9.19238 8.44468 9.19238H7.55794C6.83997 9.19238 6.26831 9.19202 5.80642 9.1543C5.3293 9.11531 4.92309 9.03306 4.55154 8.84375C3.95107 8.53778 3.463 8.04968 3.15701 7.44922C2.9677 7.07768 2.88545 6.67143 2.84646 6.19434C2.80868 5.73174 2.80838 5.15896 2.80838 4.43945C2.80838 4.42762 2.80838 4.41575 2.80838 4.40384L2.80837 3.69147C2.80837 3.52958 2.80878 3.37949 2.81912 3.25293C2.85434 2.82197 3.06763 2.47129 3.45974 2.27148C3.61723 2.19133 3.77622 2.16407 3.9197 2.15234C4.04613 2.14201 4.19598 2.1416 4.35768 2.1416L7.47439 2.1416V1.64941C7.47439 1.35946 7.70983 1.12402 7.99978 1.12402ZM3.92972 3.20995C3.92972 3.20994 3.93226 3.20909 3.93631 3.20703C3.90967 3.22062 3.88738 3.24289 3.87381 3.26953C3.87588 3.26546 3.87673 3.26291 3.87674 3.26291C3.87674 3.26291 3.87674 3.26291 3.87674 3.26291C3.87674 3.26299 3.87067 3.28158 3.86599 3.33887C3.85919 3.42251 3.85916 3.53554 3.85916 3.72581C3.85916 3.72756 3.85916 3.72931 3.85916 3.73107C3.85916 3.73159 3.85916 3.7321 3.85916 3.73262C3.85916 3.73288 3.85916 3.73314 3.85916 3.7334V4.40039C3.85916 5.15571 3.85916 5.69107 3.89334 6.10938C3.92703 6.52133 3.99126 6.77385 4.09256 6.97266C4.29786 7.37547 4.62528 7.70291 5.0281 7.9082C5.22691 8.00949 5.4794 8.07374 5.89138 8.10742C6.3097 8.1416 6.84501 8.1416 7.60037 8.1416H8.40017C9.15557 8.1416 9.69082 8.1416 10.1092 8.10742C10.5213 8.07375 10.7736 8.0095 10.9724 7.9082C11.3754 7.70289 11.7036 7.3756 11.909 6.97266C12.0102 6.77387 12.0735 6.52125 12.1072 6.10938C12.1414 5.69107 12.1424 5.15571 12.1424 4.40039V3.7334C12.1424 3.53851 12.1414 3.42362 12.1345 3.33887C12.1299 3.28158 12.1238 3.26299 12.1238 3.26291V3.26291C12.1238 3.26291 12.1247 3.26546 12.1267 3.26953C12.1132 3.24295 12.0918 3.22062 12.0652 3.20703C12.0691 3.20901 12.0716 3.20984 12.0716 3.20986C12.0716 3.20986 12.0716 3.20986 12.0716 3.20986C12.0714 3.20986 12.0528 3.20389 11.9959 3.19922C11.9133 3.19247 11.8018 3.19238 11.6158 3.19238H4.40017C4.39996 3.19238 4.39975 3.19238 4.39953 3.19238C4.3991 3.19238 4.39868 3.19238 4.39825 3.19238C4.39583 3.19238 4.39343 3.19238 4.39104 3.19238C4.20164 3.19238 4.08907 3.19243 4.00564 3.19922C3.94839 3.2039 3.9298 3.20995 3.92972 3.20995C3.92972 3.20995 3.92972 3.20995 3.92972 3.20995Z" fill="currentColor"/>',
  },
  "chevron-up-right-chevron-down-left-sm-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M4.6625 7.8375c0.2875 0 0.525 0.2375 0.525 0.525v2.4375h2.4875c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-2.7625c-0.4375 0-0.775-0.35-0.775-0.775v-2.7125c0-0.2875 0.225-0.525 0.525-0.525z" fill="currentColor"/> <path d="M11.0875 4.15c0.4375 0 0.775 0.35 0.775 0.775v2.7125c0 0.2875-0.225 0.525-0.525 0.525-0.2875 0-0.525-0.2375-0.525-0.525v-2.4375h-2.4875c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h2.7625z" fill="currentColor"/>',
  },
  "chevron-down-left-chevron-up-right-sm-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M6.75 8.4875c0.4375 0 0.775 0.35 0.775 0.775v2.7125c0 0.2875-0.225 0.525-0.525 0.525-0.2875 0-0.525-0.2375-0.525-0.525v-2.4375h-2.4875c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h2.7625z" fill="currentColor"/> <path d="M9 3.5c0.2875 0 0.525 0.2375 0.525 0.525v2.4375h2.4875c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-2.7625c-0.4375 0-0.775-0.35-0.775-0.775v-2.7125c0-0.2875 0.225-0.525 0.525-0.525z" fill="currentColor"/>',
  },
});

// Codex 49173 new-tab launcher, ckxx.r in 284889.cd70911e82.js.
const NewTabFilesIcon = rightPanelSourceIcon(["folder-on-folder-light-16"]);
const NewTabSideChatIcon = rightPanelSourceIcon(["plus-chat-bubble-right-light-16"]);
const NewTabChangesIcon = rightPanelSourceIcon(["plus-minus-square-light-16"]);
const NewTabTerminalIcon = rightPanelSourceIcon(["terminal-light-16"]);
const SubagentRobot = rightPanelSourceIcon(["robot-light-16"]);
// Codex 49173 HYDi.J, dglp.E and OJJM.K. The new section icon uses the
// same 16px plus as the workspace tab and its launcher.
const NewTabIcon = () => <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">{newSectionPath}</svg>;
const ExpandPanelCorners = rightPanelSourceIcon(["chevron-up-right-chevron-down-left-sm-light-16"]);
const RestorePanelCorners = rightPanelSourceIcon(["chevron-down-left-chevron-up-right-sm-light-16"]);

const LazyPreviewPanel = lazy(() =>
  import("../panels/PreviewPanel").then((module) => ({ default: memo(module.PreviewPanel) })),
);
const LazyBrowserPanel = lazy(() =>
  import("../panels/BrowserPanel").then((module) => ({ default: module.BrowserPanel })),
);
const LazyTerminalPanel = lazy(() => import("../panels/TerminalPanel").then(module => ({ default: module.TerminalPanel })));
const LazyFilesPanel = lazy(() => import("../panels/FilesPanel").then(module => ({ default: memo(module.FilesPanel) })));
const LazyFileViewerPanel = lazy(() => import("../panels/file-viewer/FileViewerPanel").then(module => ({ default: memo(module.FileViewerPanel) })));
const LazyGoalPanel = lazy(() => import("../panels/GoalPanel").then(module => ({ default: memo(module.GoalPanel) })));
const LazyDiffPanel = lazy(() =>
  import("../panels/DiffPanel").then((module) => ({ default: memo(module.DiffPanel) })),
);
const LazySubagentsTab = lazy(() =>
  import("./tabs/SubagentsTab").then((module) => ({ default: memo(module.SubagentsTab) })),
);
const LazySourcesTab = lazy(() => import("./tabs/SourcesTab").then(module => ({ default: memo(module.SourcesTab) })));
const LazyActivityTab = lazy(() => import("./tabs/ActivityTab").then(module => ({ default: module.ActivityTab })));
const LazyArtifactsTab = lazy(() =>
  import("./tabs/ArtifactsTab").then((module) => ({ default: memo(module.ArtifactsTab) })),
);
const LazyInspectorTab = lazy(() =>
  import("./tabs/InspectorTab").then((module) => ({ default: memo(module.InspectorTab) })),
);
const LazyDiagnosticsTab = lazy(() =>
  import("./tabs/DiagnosticsTab").then((module) => ({ default: memo(module.DiagnosticsTab) })),
);
const LazySchedulerTab = lazy(() => import("../overlays/SchedulerTab").then(module => ({ default: module.SchedulerTab })));
const LazySideChatPanel = lazy(() => import("../panels/SideChatPanel").then(module => ({ default: module.SideChatPanel })));
const LazyNewTabPage = lazy(() => import("./NewTabPage").then(module => ({ default: module.NewTabPage })));
const LazyLauncherPreview = lazy(() => import("./NewTabPage").then(module => ({ default: module.NewTabArtifactPreview })));
const LazyProposedPlanSidePanel = lazy(() => import("../panels/ProposedPlanSidePanel").then(module => ({ default: module.ProposedPlanSidePanel })));

const MAX_SCOPED_TAB_ORDERS = 64;

// Codex 49173 lVuL.eS/eO/tg. A tab can leave the window or land in
// unoccupied space. Nearby rows and sidebar destinations own their drops.
function panelTabDropTarget(x: number, y: number): TabDropTarget {
  if (x < 0 || x >= window.innerWidth || y < 0 || y >= window.innerHeight) return "window";
  for (const row of document.querySelectorAll<HTMLElement>("[data-app-shell-tab-row]")) {
    const rect = row.getBoundingClientRect();
    if (rect.width && rect.height && x >= rect.left - 6 && x <= rect.right + 6
      && y >= rect.top - 6 && y <= rect.bottom + 6) return "strip";
  }
  const selector = "[data-session-thread-id],[data-pinned-sortable-id],[data-pinned-content-tab-drop-target],[data-codex-tab-conversation-drop-target]";
  return document.elementsFromPoint?.(x, y).some(node => node.closest(selector)) ? "sidebar" : "window";
}

function setScopedTabOrder(
  previous: Record<string, string[]>,
  scope: string,
  next: string[],
): Record<string, string[]> {
  const current = previous[scope];
  if (next.length === 0) {
    if (current === undefined) return previous;
    const updated = { ...previous };
    delete updated[scope];
    return updated;
  }
  if (current && next.length === current.length && next.every((key, index) => key === current[index])) {
    return previous;
  }
  const updated: Record<string, string[]> = { ...previous };
  delete updated[scope];
  updated[scope] = next;
  const scopes = Object.keys(updated);
  if (scopes.length > MAX_SCOPED_TAB_ORDERS) {
    for (const oldest of scopes.slice(0, scopes.length - MAX_SCOPED_TAB_ORDERS)) {
      delete updated[oldest];
    }
  }
  return updated;
}

function replaceScopedTabOrderKey(
  previous: Record<string, string[]>,
  scope: string,
  fromKey: string,
  toKey: string,
): Record<string, string[]> {
  const current = previous[scope];
  if (!current?.includes(fromKey)) return previous;
  const next = current.includes(toKey)
    ? current.filter((key) => key !== fromKey)
    : current.map((key) => (key === fromKey ? toKey : key));
  return setScopedTabOrder(previous, scope, next);
}

function removeScopedTabOrderKeys(
  previous: Record<string, string[]>,
  scope: string,
  removedKeys: Iterable<string>,
): Record<string, string[]> {
  const current = previous[scope];
  if (!current?.length) return previous;
  const removed = new Set(removedKeys);
  if (removed.size === 0 || !current.some((key) => removed.has(key))) return previous;
  return setScopedTabOrder(previous, scope, current.filter((key) => !removed.has(key)));
}

// Give lazy panels/native tabs a short window to report restored tabs before
// telling the user a pinned content tab is unavailable.
const PINNED_TAB_UNAVAILABLE_TOAST_DELAY_MS = 1500;
const PINNED_TAB_REVEAL_TIMEOUT_MS = 1500;

function persistedPinnedTabRecords(
  keys: string[],
  orderedTabs: ReadonlyArray<{ key: string; label: string; nativeId?: string }>,
  fileTabs: ReadonlyArray<{ id: string; path: string; title: string; line?: number; column?: number }>,
  previousPins?: RightPanelPinnedTabRecord[],
  context?: {
    scope?: string;
    conversationId?: string | null;
    customTitles?: Record<string, string>;
    browserUrls?: Record<string, string>;
    nextOrder?: number;
  },
): RightPanelPinnedTabRecord[] {
  let nextOrder = context?.nextOrder ?? 1;
  return keys.flatMap(key => {
    const previous = previousPins?.find(pin => pin.key === key);
    const panel = panelForTabKey(key) ?? previous?.panel;
    if (!panel) return [];
    const frame = orderedTabs.find(tab => tab.key === key);
    const customTitle = context?.customTitles?.[key];
    const record: RightPanelPinnedTabRecord = { key, panel };
    const nativeId = frame?.nativeId ?? nativeIdForTabKey(key) ?? previous?.nativeId;
    if (nativeId) record.nativeId = nativeId;
    const title = customTitle || frame?.label || previous?.title;
    if (title) record.title = title;
    const scope = context?.scope ?? previous?.scope;
    if (scope) record.scope = scope;
    record.tabKind = pinnedTabKind(panel, key);
    const conversationId = context?.conversationId !== undefined ? context.conversationId : previous?.conversationId;
    if (conversationId !== undefined) record.conversationId = conversationId;
    if (key.startsWith("file:")) {
      const fileId = key.slice(5);
      record.panel = key as StackTab;
      record.fileTabId = fileId;
      const fileTab = fileTabs.find(tab => tab.id === fileId);
      const path = fileTab?.path ?? previous?.path;
      if (path) { record.path = path; record.routePath = path; }
      if (fileTab?.title) record.title = customTitle || fileTab.title;
      const line = fileTab?.line ?? previous?.line;
      const column = fileTab?.column ?? previous?.column;
      if (line !== undefined) record.line = line;
      if (column !== undefined) record.column = column;
      if (line !== undefined || column !== undefined) {
        const params = new URLSearchParams();
        if (line !== undefined) params.set("line", String(line));
        if (column !== undefined) params.set("column", String(column));
        record.routeSearch = `?${params.toString()}`;
      } else if (previous?.routeSearch) {
        record.routeSearch = previous.routeSearch;
      }
    } else if (key.startsWith("browser:")) {
      const url = context?.browserUrls?.[key] ?? previous?.routePath;
      if (url) record.routePath = url;
    } else {
      record.routePath = previous?.routePath ?? key;
    }
    record.order = previous?.order ?? nextOrder++;
    return [record];
  });
}

function completedSideChatAssistantCount(thread: SideChatThread): number {
  let count = 0;
  for (const message of thread.messages) {
    if (message.role !== "assistant" || message.isStreaming) continue;
    if (message.content.trim().length > 0 || (message.blocks?.length ?? 0) > 0) {
      count += 1;
    }
  }
  return count;
}

export const SidebarRight = memo(function SidebarRight({ embedded = false, visible = true, initialTab, closeInTitlebar = false, titlebar, retainedTabRef }: SidebarRightProps) {
  const { t: tr, locale, formatMessage } = useI18n();
  const isEn = locale === "en-US";
  const mainConversationTitle = useAppStore((s) => s.conversations.find((item) => item.id === s.conversationId)?.title || tr("主聊天"));
  const rightStackTab = useAppStore((s) => s.rightStackTab);
  const appMode = useAppStore((s) => s.appMode);
  const reuseCodeExplorer = useAppStore(shouldReuseCodeExplorerForFiles);
  const conversationId = useAppStore((s) => s.conversationId);
  const workingDirectory = useAppStore((s) => s.workingDirectory);
  const sideChats = useAppStore((s) => s.sideChats);
  const activeSideChatId = useAppStore((s) => s.activeSideChatId);
  const runtimeCapabilities = useAppStore((s) => s.runtimeCapabilities);
  const inspectorFocus = useAppStore((s) => s.inspectorFocus);
  const goalsEnabled = capabilityFeatureEnabled(runtimeCapabilities, "goals");
  const debugAllowed = allowDebugMenu();
  const focusedRecordAvailable = useAppStore((s) => (
    s.inspectorFocus
      ? hasFocusedInspectorRecord(s.inspectorFocus, s.inspectorEntries, s.messages, s.conversationId)
      : false
  ));
  const workspaceFileTabs = useAppStore(s => s.workspaceFileTabs);
  const fileScope = useAppStore(s => fileWorkspaceScope(s));
  const pendingFileTabId = useAppStore(s => s.pendingWorkspaceFileTabId);
  const mcpAppPanels = useMcpAppPanels();
  const automationEditors = useThreadAutomationEditors();
  const planSidePanels = usePlanSidePanels();
  const mountedAutomationEditors = useRef(new Set<string>());
  for (const editor of automationEditors) if (editor.open && editor.owner.id === conversationId) mountedAutomationEditors.current.add(editor.id);
  const rightPanelOpen = useAppStore((s) => s.rightPanelOpen);
  const pendingConversationSwitchId = useAppStore((s) => s.pendingConversationSwitchId);
  const rightPanelExpanded = useAppStore((s) => s.rightPanelExpanded);
  const setRightPanelExpanded = useAppStore((s) => s.setRightPanelExpanded);
  const rightSidebarWidth = useAppStore((s) => s.rightSidebarWidth);
  const rightSidebarWidthRatio = useAppStore((s) => s.rightSidebarWidthRatio);
  const codeChatSplitShare = useAppStore((s) => {
    if (s.appMode !== "code") return null;
    const chat = s.panelSlots.find((slot) => slot.kind === "chat");
    const auxiliary = s.panelSlots.find((slot) => slot.kind === "editor") ?? s.panelSlots.find((slot) => slot.kind === "file");
    const chatWeight = Math.max(chat?.size ?? 1, 0.45);
    const auxiliaryWeight = Math.max(auxiliary?.size ?? 1.4, 0.45);
    return chatWeight / (chatWeight + auxiliaryWeight);
  });
  const setRightSidebarWidth = useAppStore((s) => s.setRightSidebarWidth);
  const setRightStackTab = useAppStore((s) => s.setRightStackTab);
  const toggleRightPanel = useAppStore((s) => s.toggleRightPanel);
  const sideChatOpen = useAppStore((s) => s.sideChatOpen);
  const closeSideChat = useAppStore((s) => s.closeSideChat);
  const toggleQuickOpen = useAppStore((s) => s.toggleQuickOpen);
  const shortcutBindings = useAppStore((s) => s.shortcutBindings);
  const [localTab, setLocalTab] = useState<StackTab>(normalizeInitialTab(initialTab));
  const tabScopeKey = initialTab !== undefined ? `embedded:${initialTab}` : conversationId || fileScope || "__home__";
  const tabScopeKeyRef = useRef(tabScopeKey);
  tabScopeKeyRef.current = tabScopeKey;
  const defaultScopedTabsRef = useRef<() => StackTab[]>(() => []);
  defaultScopedTabsRef.current = () => (
    initialTab !== undefined
      ? [normalizeInitialTab(initialTab)]
      : rightPanelOpen ? [normalizeInitialTab(rightStackTab)] : []
  );
  const isPersistedTabAvailable = (tab: StackTab): boolean => {
    if (tab === "sidechat") return sideChatOpen;
    if (tab === "inspector") return debugAllowed || focusedRecordAvailable;
    if (tab === "diagnostics") return debugAllowed;
    if (tab === "goal") return goalsEnabled;
    if (tab.startsWith("file:")) {
      const id = tab.slice(5);
      return workspaceFileTabs.some(value => value.id === id && value.pane === "right" && value.owner.scopeId === fileScope && (value.open || rightStackTab === tab));
    }
    if (tab.startsWith("automation:")) {
      const id = tab.slice(11);
      return automationEditors.some(editor => editor.open && editor.owner.id === conversationId && editor.id === id);
    }
    if (tab.startsWith("plan:")) {
      return planSidePanels.some(entry => entry.open && entry.tabId === tab && (entry.conversationId ? entry.conversationId === conversationId : !conversationId));
    }
    if (tab.startsWith("mcp-app:")) return mcpAppPanels.some(panel => mcpAppTabId(panel.id) === tab);
    return true;
  };
  const initialScopeSnapshotRef = useRef<RightPanelScopeState | undefined>(
    initialTab === undefined ? readRightPanelScopeState(tabScopeKey) : undefined,
  );
  const [tabsByScope, setTabsByScope] = useState<Record<string, StackTab[]>>(() => {
    if (initialTab !== undefined) return { [tabScopeKey]: [normalizeInitialTab(initialTab)] };
    const saved = initialScopeSnapshotRef.current;
    if (!saved) return { [tabScopeKey]: defaultScopedTabsRef.current() };
    const restored = saved.tabs.filter(tab => isPersistedTabAvailable(tab));
    const active = saved.active === "plan" ? "tasks" : saved.active;
    if (active && rightPanelOpen && isPersistedTabAvailable(active) && !restored.includes(active)) restored.push(active);
    return { [tabScopeKey]: restored };
  });
  const openTabIds = tabsByScope[tabScopeKey] ?? defaultScopedTabsRef.current();
  const setOpenTabIds = useCallback((nextOrUpdater: React.SetStateAction<StackTab[]>) => {
    const scope = tabScopeKeyRef.current;
    setTabsByScope((previous) => {
      const current = previous[scope] ?? defaultScopedTabsRef.current();
      const next = typeof nextOrUpdater === "function" ? nextOrUpdater(current) : nextOrUpdater;
      if (
        previous[scope] !== undefined
        && next.length === current.length
        && next.every((id, index) => id === current[index])
      ) {
        return previous;
      }
      return { ...previous, [scope]: next };
    });
  }, []);
  const [openedPanelAnchor, setOpenedPanelAnchor] = useState<HTMLButtonElement | null>(null);
  const [launcherAnchor, setLauncherAnchor] = useState<HTMLButtonElement | null>(null);
  const [renamingTab, setRenamingTab] = useState<{ scope: string; key: string; value: string } | null>(null);
  const [tabActionWidths, setTabActionWidths] = useState<Record<string, number>>({});
  const [tabMenu, setTabMenu] = useState<{ key: string; x: number; y: number; anchor: HTMLElement } | null>(null);
  const [pinnedTabKeysByScope, setPinnedTabKeysByScope] = useState<Record<string, string[]>>(() => {
    const stored = readLegacyPinnedTabKeys();
    if (initialTab === undefined) {
      const persistedKeys = initialScopeSnapshotRef.current?.pins.map(pin => pin.key) ?? [];
      if (persistedKeys.length) {
        stored[tabScopeKey] = [...new Set([...(stored[tabScopeKey] ?? []), ...persistedKeys])];
      }
    }
    return stored;
  });
  const [customTabTitlesByScope, setCustomTabTitlesByScope] = useState<Record<string, Record<string, string>>>(() => {
    try {
      const raw = localStorage.getItem("minicode:right-tab-titles:v1");
      const parsed = raw ? JSON.parse(raw) : null;
      return parsed && typeof parsed === "object" ? parsed as Record<string, Record<string, string>> : {};
    } catch {
      return {};
    }
  });
  const togglePinTabKey = useCallback((scope: string, key: string, pinned?: boolean) => {
    setPinnedTabKeysByScope((current) => {
      const existing = current[scope] ?? [];
      const shouldPin = pinned ?? !existing.includes(key);
      const nextList = shouldPin
        ? (existing.includes(key) ? existing : [...existing, key])
        : existing.filter((item) => item !== key);
      const next = { ...current, [scope]: nextList };
      writeLegacyPinnedTabKeys(next);
      return next;
    });
  }, []);
  const setCustomTabTitle = useCallback((scope: string, key: string, title: string) => {
    setCustomTabTitlesByScope((current) => {
      const scopeMap = { ...(current[scope] ?? {}) };
      const trimmed = title.trim();
      if (trimmed) scopeMap[key] = trimmed;
      else delete scopeMap[key];
      const next = { ...current, [scope]: scopeMap };
      try { localStorage.setItem("minicode:right-tab-titles:v1", JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, []);
  const [draggingTab, setDraggingTab] = useState(false);
  const [browserDrag, setBrowserDrag] = useState<BrowserTabDrag | null>(null);
  const reducedMotion = useAppStore(s => s.reducedMotion);
  const [viewport, setViewport] = useState({ width: window.innerWidth, height: window.innerHeight });
  const [measuredMainContentWidth, setMeasuredMainContentWidth] = useState<number | null>(null);
  const leftSidebarWidth = useAppStore(s => measuredMainContentWidth === null ? s.leftSidebarWidth : 0);
  const ownerVisible = usePanelVisible() && visible && (embedded || rightPanelOpen);
  const unified = usesUnifiedTabSplit(appMode);
  useEffect(() => {
    const resized = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener("resize", resized);
    return () => window.removeEventListener("resize", resized);
  }, []);
  const sidebarRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    // A retained, closed panel has no layout to update. Measure the current
    // stage before its first visible paint, then follow only that boundary.
    if (!ownerVisible) return;
    const stage = sidebarRef.current!.closest<HTMLElement>(".workbench-stage");
    if (!stage) return;
    // WindowShell subtracts the navigation width once. The stage's hairline
    // sits inside that workspace and must not reduce its width a second time.
    let observedWidth = (unified && stage.getBoundingClientRect().width) || stage.clientWidth;
    if (observedWidth > 0) setMeasuredMainContentWidth(observedWidth);
    const observer = new ResizeObserver(([entry]) => {
      const width = (unified && entry.borderBoxSize?.[0]?.inlineSize) || entry.contentRect.width;
      if (width <= 0 || width === observedWidth) return;
      observedWidth = width;
      // ResizeObserver runs after layout. Deferring this split to the next
      // paint makes it follow the previous frame of the navigation spring.
      if (unified) flushSync(() => setMeasuredMainContentWidth(width));
      else setMeasuredMainContentWidth(width);
    });
    observer.observe(stage, { box: unified ? "border-box" : "content-box" });
    return () => observer.disconnect();
  }, [ownerVisible, unified]);
  const rawResizeId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const resizeAnchorName = `--sidebar-right-resizer-${rawResizeId || "default"}`;
  const [isResizing, setIsResizing] = useState(false);
  const [resizeFocusVisible, setResizeFocusVisible] = useState(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => () => resizeCleanupRef.current?.(), []);
  const tabListRef = useRef<HTMLDivElement | null>(null);
  const tabFocusFrame = useRef<number | null>(null);
  const pendingTabDeletes = useRef(new Map<string, HTMLButtonElement>());
  const tabFocusOwnerVisibleRef = useRef(false);
  const cancelTabFocus = () => { if (tabFocusFrame.current !== null) window.cancelAnimationFrame(tabFocusFrame.current); tabFocusFrame.current = null; };
  useEffect(() => () => cancelTabFocus(), []);
  const requestedActiveTab = initialTab === undefined ? rightStackTab : localTab;
  const normalizedRequestedTab = requestedActiveTab === "plan" ? "tasks" : requestedActiveTab;
  const activeTab = normalizedRequestedTab;
  tabFocusOwnerVisibleRef.current = ownerVisible;
  const expanded = initialTab === undefined && rightPanelExpanded;
  const canExpand = initialTab === undefined && (activeTab !== "goal" || goalsEnabled) && (["newtab", "browser", "preview", "diff", "artifacts", "terminal", "sidechat", "files", "subagents", "goal"].includes(activeTab) || activeTab.startsWith("sources:") || activeTab.startsWith("mcp-app:") || activeTab.startsWith("automation:") || activeTab.startsWith("file:") || activeTab.startsWith("plan:"));
  const setActiveTab = initialTab === undefined ? setRightStackTab : setLocalTab;
  useEffect(() => {
    setOpenedPanelAnchor(null);
    setLauncherAnchor(null);
    setTabMenu(null);
    setRenamingTab(null);
    cancelTabFocus();
  }, [ownerVisible, conversationId, tabScopeKey, appMode]);
  useEffect(() => {
    setLauncherAnchor(null);
  }, [activeTab, pendingConversationSwitchId, workingDirectory]);

  const subagents = useAppStore((s) => s.subagents);
  const activePreviewArtifact = useAppStore((s) => selectActiveConversationPreview(s).previewArtifact);
  const previewSurfaceArtifact = useAppStore((s) => selectPreviewSurface(s).previewArtifact);
  const diffReview = useAppStore((s) => s.diffReview);
  const gitChanges = useAppStore((s) => s.gitChanges);
  const gitWorkspace = useAppStore((s) => Boolean(s.workingDirectory
    && (s.workspaceGit?.isGitRepo ?? s.gitChanges.isGitRepo ?? s.workspaceGit?.branch)));
  const mcpServers = useAppStore((s) => s.mcpServers);
  const runningSubagents = useMemo(() => projectAgentViews(subagents).filter((agent) => agent.status === "running").length, [subagents]);
  const mcpErrors = mcpServers.filter(mcpServerNeedsAttention).length;
  const gitChangeCount = gitChanges.comparison?.files.length
    ?? new Set([...gitChanges.workingTree.map(file => file.path), ...gitChanges.staged.map(file => file.path), ...gitChanges.untracked]).size;

  const tabs: { id: StackTab; label: string; badge?: string; icon: React.ReactNode }[] = [
    ...[...new Set([...openTabIds, activeTab])].filter((id): id is `sources:${string}` => id.startsWith("sources:"))
      .map(id => ({ id, label: tr("来源"), icon: <ThreadSummarySourceIcon icon="viewAll" size={16} /> })),
    ...workspaceFileTabs.filter(tab => tab.open && tab.pane === "right" && (tab.owner.scopeId === fileScope || rightStackTab === `file:${tab.id}`))
      .map(tab => ({ id: `file:${tab.id}` as const, label: tab.title, icon: chatFileIcon(tab.path, { size: 16 }) })),
    ...automationEditors.filter(editor => editor.open && editor.owner.id === conversationId).map(editor => ({
      id: `automation:${editor.id}` as const, label: editor.title ?? editor.task?.name ?? editor.owner.title,
      icon: <span aria-hidden="true" style={{ display: "inline-block", width: 16, height: 16, background: "currentColor",
        mask: `url(${import.meta.env.BASE_URL}apps/thread-scheduled-task.svg) center / contain no-repeat` }} />,
    })),
    ...mcpAppPanels.map(panel => ({
      id: mcpAppTabId(panel.id), label: panel.title, icon: <Layers {...sidebarIconProps} />,
    })),
    ...planSidePanels.filter(entry => entry.open && (
      entry.conversationId
        ? Boolean(conversationId) && entry.conversationId === conversationId
        : !conversationId
    )).map(entry => ({
      id: entry.tabId, label: entry.title || tr("方案"), icon: <FileText {...sidebarIconProps} />,
    })),
    { id: "tasks", label: tr("上下文"), icon: <PanelRightOpen {...sidebarIconProps} /> },
    { id: "diff", label: tr("变更"), badge: diffReview ? "1" : gitChangeCount ? String(gitChangeCount) : undefined, icon: <FileDiff {...sidebarIconProps} /> },
    { id: "preview", label: tr("预览"), badge: previewSurfaceArtifact ? tr("开") : undefined, icon: <MonitorPlay {...sidebarIconProps} /> },
    { id: "browser", label: tr("浏览器"), icon: <Globe2 {...sidebarIconProps} /> },
    { id: "terminal", label: tr("终端"), icon: <TerminalSquare {...sidebarIconProps} /> },
    { id: "files", label: formatMessage({ id: "thread.sidePanel.openFile", defaultMessage: "Files" }), icon: <NewTabFilesIcon {...sidebarIconProps} /> },
    ...(goalsEnabled ? [{ id: "goal" as const, label: tr("编辑目标"), icon: <Target {...sidebarIconProps} /> }] : []),
    { id: "sidechat", label: tr("侧边聊天"), icon: <NewTabSideChatIcon {...sidebarIconProps} /> },
    { id: "artifacts", label: tr("产物"), badge: activePreviewArtifact ? "1" : undefined, icon: <Layers {...sidebarIconProps} /> },
    { id: "subagents", label: tr("子智能体"), badge: runningSubagents ? String(runningSubagents) : undefined, icon: <SubagentRobot size={16} aria-hidden="true" /> },
    { id: "newtab", label: tr("新标签页"), icon: <NewTabIcon /> },
    ...(debugAllowed || focusedRecordAvailable ? [{ id: "inspector" as const, label: tr(debugAllowed ? "运行详情" : "详情"), icon: <FileSearch {...sidebarIconProps} /> }] : []),
    ...(debugAllowed ? [{ id: "diagnostics" as const, label: tr("运行状态"), badge: mcpErrors ? String(mcpErrors) : undefined, icon: <HeartPulse {...sidebarIconProps} /> }] : []),
  ];
  const ownedSideChats = useMemo(
    () => listOpenSideChatThreads({ sideChats }, workingDirectory, conversationId ?? undefined),
    [sideChats, workingDirectory, conversationId],
  );
  const resolvedActiveSideChatId = useMemo(() => {
    if (activeSideChatId && ownedSideChats.some((thread) => thread.id === activeSideChatId)) {
      return activeSideChatId;
    }
    return ownedSideChats[0]?.id ?? null;
  }, [activeSideChatId, ownedSideChats]);
  const seenSideChatAssistantCountsRef = useRef<Record<string, number>>({});
  const sideChatUnreadCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    const seen = seenSideChatAssistantCountsRef.current;
    for (const thread of ownedSideChats) {
      const assistantCount = completedSideChatAssistantCount(thread);
      const isViewingThread = ownerVisible && activeTab === "sidechat" && resolvedActiveSideChatId === thread.id;
      if (isViewingThread || seen[thread.id] === undefined) {
        seen[thread.id] = assistantCount;
      } else if (assistantCount > seen[thread.id]) {
        counts[thread.id] = assistantCount - seen[thread.id];
      }
    }
    return counts;
  }, [ownedSideChats, ownerVisible, activeTab, resolvedActiveSideChatId]);
  useEffect(() => {
    const liveIds = new Set(Object.keys(sideChats));
    for (const id of Object.keys(seenSideChatAssistantCountsRef.current)) {
      if (!liveIds.has(id)) {
        delete seenSideChatAssistantCountsRef.current[id];
      }
    }
  }, [sideChats]);
  const [browserTabs, setBrowserTabs] = useState<BrowserTabSummary[]>([]);
  const [terminalTabs, setTerminalTabs] = useState<TerminalTabSummary[]>([]);
  const terminalPanelRef = useRef<TerminalPanelHandle>(null);
  const browserPanelRef = useRef<BrowserPanelHandle>(null);
  const [tabOrderByScope, setTabOrderByScope] = useState<Record<string, string[]>>(() => {
    if (initialTab !== undefined) return {};
    const order = initialScopeSnapshotRef.current?.order;
    return order?.length ? { [tabScopeKey]: order } : {};
  });
  const tabOrder = tabOrderByScope[tabScopeKey] ?? [];
  const suppressSideChatOpenFocusRef = useRef(false);
  const tabPointerDrag = useRef<{
    key: string; pointerId: number; x: number; y: number; active: boolean;
    element: HTMLDivElement; scope: string; previousOrder: string[];
    browserTabId?: string; controller: AbortController; preview?: BrowserTabDrag;
  } | null>(null);
  const suppressTabClick = useRef(false);
  const tabById = useMemo(() => new Map(tabs.map((tab) => [tab.id, tab])), [tabs]);
  const openedTabs = openTabIds
    .map((id) => tabById.get(id))
    .filter((tab): tab is { id: StackTab; label: string; badge?: string; icon: React.ReactNode } => Boolean(tab));
  useEffect(() => {
    if (activeTab.startsWith("plan:") && !tabById.has(activeTab)) {
      const fallback = openedTabs[0]?.id ?? "tasks";
      if (fallback !== activeTab) {
        setActiveTab(fallback);
      }
    }
  }, [activeTab, tabById, openedTabs, setActiveTab]);
  type SharedTab = { key: string; label: string; panel: typeof openedTabs[number]; nativeId?: string };
  const sharedTabs = openedTabs.flatMap<SharedTab>(panel => panel.id === "browser"
    ? browserTabs.map(tab => ({ key: `browser:${tab.id}`, label: tab.title, panel, nativeId: tab.id }))
    : panel.id === "terminal" && terminalTabs.length
      ? terminalTabs.map(tab => ({ key: `terminal:${tab.id}`, label: tab.title, panel, nativeId: tab.id }))
    : panel.id === "sidechat" && ownedSideChats.length
      ? ownedSideChats.map((thread, index) => ({
          key: sideChatTabKey(thread.id),
          label: index === 0 ? tr("侧边聊天") : `${tr("侧边聊天")} ${index + 1}`,
          panel,
          nativeId: thread.id,
        }))
    : [{ key: panel.id, label: panel.label, panel }]);
  const nativeTabActive = (tab: SharedTab) => tab.panel.id === "browser"
    ? browserTabs.find(value => value.id === tab.nativeId)?.active
    : tab.panel.id === "terminal"
      ? terminalTabs.find(value => value.id === tab.nativeId)?.active
      : tab.panel.id === "sidechat"
        ? tab.nativeId === resolvedActiveSideChatId
        : undefined;
  const orderedTabs = [...sharedTabs].sort((left, right) => {
    const position = (tab: SharedTab) => tabOrder.includes(tab.key) ? tabOrder.indexOf(tab.key) : tabOrder.length + sharedTabs.indexOf(tab);
    return position(left) - position(right);
  });
  const retainedTab = orderedTabs.find(tab => tab.panel.id === activeTab)?.panel.id ?? orderedTabs[0]?.panel.id ?? null;
  useImperativeHandle(retainedTabRef, () => retainedTab, [retainedTab]);
  const sharedTabKeys = sharedTabs.map(tab => tab.key).join("\n");
  const tabMenuFrame = tabMenu ? orderedTabs.find(tab => tab.key === tabMenu.key) : undefined;
  // A batch can receive several native close callbacks before onTabsChanged
  // publishes the surviving tabs. Exclude confirmed closes during that gap.
  const closedNativeKeys = useRef(new Set<string>());
  useLayoutEffect(() => { closedNativeKeys.current.clear(); }, [tabScopeKey]);
  useEffect(() => {
    const live = new Set(sharedTabKeys ? sharedTabKeys.split("\n") : []);
    for (const key of closedNativeKeys.current) if (!live.has(key)) closedNativeKeys.current.delete(key);
    const hasBrowserPanel = openTabIds.includes("browser");
    const hasTerminalPanel = openTabIds.includes("terminal");
    const hasSideChatPanel = openTabIds.includes("sidechat");
    setTabOrderByScope((previous) => {
      const current = previous[tabScopeKey] ?? [];
      const next = current.filter((key) =>
        live.has(key)
        || (hasBrowserPanel && key.startsWith("browser:"))
        || (hasTerminalPanel && key.startsWith("terminal:"))
        || (hasSideChatPanel && key.startsWith(SIDE_CHAT_TAB_PREFIX)),
      );
      return setScopedTabOrder(previous, tabScopeKey, next);
    });
  }, [tabScopeKey, sharedTabKeys, openTabIds]);
  const activateSharedTab = (key: string) => {
    if (closedNativeKeys.current.has(key)) return;
    const state = useAppStore.getState();
    if (!tabFocusOwnerVisibleRef.current || state.pendingConversationSwitchId
      || state.settingsOpen || state.skillsMarketplaceOpen || state.projectsOpen
      || (!embedded && !state.rightPanelOpen)) return;
    const frame = Array.from(tabListRef.current?.querySelectorAll<HTMLElement>('[data-panel-tab-present="true"] [data-workspace-tab-key]') ?? [])
      .find(node => node.dataset.workspaceTabKey === key);
    const button = frame?.querySelector<HTMLButtonElement>('button[role="tab"]');
    if (!button?.isConnected || button.disabled) return;
    clearSideChatComposerFocus();
    if (key === "sidechat" || key.startsWith(SIDE_CHAT_TAB_PREFIX)) suppressSideChatOpenFocusRef.current = true;
    button.click(); button.focus();
  };
  const scheduleTabActivation = (key: string, closedKey?: string) => {
    cancelTabFocus();
    const scope = tabScopeKeyRef.current;
    const source = closedKey ? pendingTabDeletes.current.get(closedKey) : undefined;
    tabFocusFrame.current = window.requestAnimationFrame(() => {
      tabFocusFrame.current = null;
      if (source && !tabStillOwnsFocus(source)) return;
      if (tabScopeKeyRef.current === scope) activateSharedTab(key);
    });
  };
  const finishTabDrag = useCallback((cancel = false) => {
    const drag = tabPointerDrag.current;
    if (!drag) return;
    tabPointerDrag.current = null;
    drag.controller.abort();
    if (drag.preview) setBrowserDrag(null);
    setDraggingTab(false);
    if (cancel && drag.active) {
      setTabOrderByScope(previous => setScopedTabOrder(previous, drag.scope, drag.previousOrder));
    }
    suppressTabClick.current ||= drag.active;
    if (drag.element.hasPointerCapture(drag.pointerId)) drag.element.releasePointerCapture(drag.pointerId);
  }, []);
  useLayoutEffect(() => () => finishTabDrag(true), [ownerVisible, tabScopeKey, pendingConversationSwitchId, finishTabDrag]);
  useLayoutEffect(() => {
    if (!draggingTab) return;
    const cancel = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      finishTabDrag(true);
    };
    document.addEventListener("keydown", cancel, true);
    return () => document.removeEventListener("keydown", cancel, true);
  }, [draggingTab, finishTabDrag]);
  const trackTabDrag = (controller: AbortController, element: HTMLDivElement) => {
    // A fast vertical gesture can leave the 28px row before activation.
    // Keep listeners only for the duration of the original pointer press.
    const options = { capture: true, signal: controller.signal };
    document.addEventListener("pointermove", event => {
      const drag = tabPointerDrag.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (!drag.active) {
        if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 10) return;
        drag.active = true;
        setDraggingTab(true);
        // Capturing on a tab loses the pointer when React moves its DOM node
        // past the first neighbour. The enclosing strip never moves with it.
        try { drag.element.setPointerCapture(drag.pointerId); }
        catch { finishTabDrag(true); return; }
      }
      event.preventDefault(); event.stopPropagation();
      const frames = Array.from(drag.element.querySelectorAll<HTMLElement>('[data-panel-tab-present="true"] [data-workspace-tab-key]'));
      const source = frames.find(frame => frame.dataset.workspaceTabKey === drag.key);
      if (!source) { finishTabDrag(); return; }
      if (drag.browserTabId) {
        const target = panelTabDropTarget(event.clientX, event.clientY);
        if (!drag.preview) {
          const tab = browserPanelRef.current?.getTab?.(drag.browserTabId);
          if (tab?.canDetach) {
            const bounds = (source.closest("[data-panel-tab-present]") ?? source).getBoundingClientRect();
            drag.preview = {
              id: tab.id, title: source.querySelector('[role="tab"]')?.getAttribute("aria-label") || tab.title,
              url: tab.url, source, width: bounds.width, height: bounds.height,
              grabX: drag.x - bounds.left, grabY: drag.y - bounds.top,
              pointer: { x: event.clientX, y: event.clientY, target },
            };
            setBrowserDrag(drag.preview);
          }
        } else {
          Object.assign(drag.preview.pointer, { x: event.clientX, y: event.clientY, target });
          drag.preview.move?.();
        }
        if (target !== "strip") return;
      }
      const others = frames.filter(frame => frame.dataset.workspaceTabKey !== drag.key);
      const rtl = getComputedStyle(drag.element).direction === "rtl";
      const position = others.findIndex(frame => {
        const bounds = frame.getBoundingClientRect();
        const center = bounds.left + bounds.width / 2;
        return rtl ? event.clientX >= center : event.clientX <= center;
      });
      const keys = others.map(frame => frame.dataset.workspaceTabKey!);
      keys.splice(position < 0 ? keys.length : position, 0, drag.key);
      setTabOrderByScope(previous => setScopedTabOrder(previous, drag.scope, keys));
    }, options);
    document.addEventListener("pointerup", event => {
      const drag = tabPointerDrag.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (drag.active) { event.preventDefault(); event.stopPropagation(); }
      const id = drag.active && drag.browserTabId;
      const target = id ? panelTabDropTarget(event.clientX, event.clientY) : "strip";
      finishTabDrag(target !== "strip");
      if (id && target === "window" && drag.scope === tabScopeKeyRef.current && tabFocusOwnerVisibleRef.current) {
        const tab = browserPanelRef.current?.getTab?.(id);
        if (tab?.canDetach && tab.url === drag.preview?.url) void browserPanelRef.current?.detach?.(id);
      }
    }, options);
    const cancel = (event: PointerEvent) => {
      if (event.pointerId === tabPointerDrag.current?.pointerId) finishTabDrag(true);
    };
    document.addEventListener("pointercancel", cancel, options);
    element.addEventListener("lostpointercapture", event => { if (event.target === element) cancel(event); }, options);
    window.addEventListener("blur", () => finishTabDrag(true), { signal: controller.signal });
  };
  const beginTabRename = (key: string) => {
    const frame = orderedTabs.find(tab => tab.key === key);
    if (!frame) return;
    cancelTabFocus();
    setRenamingTab({ scope: tabScopeKey, key, value: customTabTitlesByScope[tabScopeKey]?.[key] || frame.label });
  };
  // Codex 49173 (509236.6d399853fc.js FGgR tab double click):
  // `E.x(en, Z, 'full' === ed ? 'split' : 'full')` toggles the workspace tab
  // layout between full and split view. Rename stays on the context menu and F2.
  const toggleTabFullSplitLayout = () => {
    const state = useAppStore.getState();
    if (state.rightPanelExpanded) {
      state.setRightPanelExpanded(false);
      return;
    }
    useAppStore.setState(state.rightPanelOpen ? { rightPanelExpanded: true } : { rightPanelOpen: true, rightPanelExpanded: true });
  };
  const renameFor = (key: string): PanelTabRenameState | undefined => {
    if (renamingTab?.scope !== tabScopeKey || renamingTab.key !== key) return undefined;
    const scope = renamingTab.scope;
    return { value: renamingTab.value, onFinish: () => setRenamingTab(null), onRename: value => {
      if (tabScopeKeyRef.current !== scope || !tabFocusOwnerVisibleRef.current) return;
      setCustomTabTitle(scope, key, value ?? "");
      const frame = orderedTabs.find(tab => tab.key === key);
      if (frame?.panel.id === "browser" && frame.nativeId && value) browserPanelRef.current?.rename?.(frame.nativeId, value);
    } };
  };
  const tabInteractions = (key: string, onActivate: () => void): React.HTMLAttributes<HTMLDivElement> & { "data-workspace-tab-key": string } => ({
    "data-workspace-tab-key": key,
    style: { touchAction: "none" },
    onDoubleClick: () => toggleTabFullSplitLayout(),
    onMouseDown: event => {
      cancelTabFocus();
      if (event.button !== 0 || (event.ctrlKey && isMacShortcutPlatform())
        || (suppressTabClick.current && document.activeElement !== (event.target as Element).closest('[role="tab"]'))) event.preventDefault();
    },
    onAuxClick: event => { if (event.button === 1) { event.preventDefault(); event.stopPropagation(); void closeSharedTabs([key]); } },
    onContextMenu: event => {
      event.preventDefault();
      event.stopPropagation();
      const anchor = event.currentTarget.querySelector<HTMLElement>('button[role="tab"]') ?? event.currentTarget;
      setTabMenu({ key, x: event.clientX, y: event.clientY, anchor });
    },
    onPointerDown: event => {
      suppressTabClick.current = false;
      if (event.button !== 0 || (event.ctrlKey && isMacShortcutPlatform()) || !tabListRef.current) return;
      const button = (event.target as HTMLElement).closest("button");
      if (button && (button.getAttribute("role") !== "tab" || button.disabled)) return;
      if (tabPointerDrag.current) finishTabDrag(true);
      const controller = new AbortController();
      const frame = orderedTabs.find(tab => tab.key === key);
      const browserTabId = frame?.panel.id === "browser" && event.pointerType === "mouse" && browserPanelRef.current?.detach
        ? frame.nativeId : undefined;
      tabPointerDrag.current = {
        key, pointerId: event.pointerId, x: event.clientX, y: event.clientY, active: false,
        element: tabListRef.current, scope: tabScopeKey, previousOrder: tabOrder, controller, browserTabId,
      };
      trackTabDrag(controller, tabListRef.current);
      // Codex 49173 MJmV.$: regular mouse tabs activate on press, including
      // drags. Touch, stylus, and keyboard activations stay on click.
      if (button && event.pointerType === "mouse") {
        suppressTabClick.current = true;
        button.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
        onActivate();
      }
    },
    onClickCapture: event => {
      if (event.detail > 0 && (suppressTabClick.current || (event.ctrlKey && isMacShortcutPlatform()))) {
        event.preventDefault();
        event.stopPropagation();
      }
      suppressTabClick.current = false;
    },
    onKeyDown: event => {
      if (event.key === "F2" && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        beginTabRename(key);
        return;
      }
      cancelTabFocus();
      if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey) return;
      const button = event.target;
      if (!(button instanceof HTMLButtonElement) || button.getAttribute("role") !== "tab"
        || button.disabled || button.hidden || button.closest("[inert]")) return;
      // Codex 509236 _q / 182679 zuK9.y routes keyboard menus through the same
      // contextmenu handler as a right click, anchored to the main button.
      if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
        event.preventDefault();
        const { left, bottom } = button.getBoundingClientRect();
        button.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true, cancelable: true, clientX: left, clientY: bottom,
        }));
        return;
      }
      // Codex XHx2.G filters modified keys before dispatching a tab close.
      if (event.shiftKey || !["ArrowLeft", "ArrowRight", "Home", "End", "Delete"].includes(event.key)) return;
      if (event.key === "Delete") {
        if (!event.currentTarget.querySelector("[data-panel-tab-close]:enabled")) return;
        event.preventDefault(); event.stopPropagation();
        void closeTabFromKeyboard(key, button);
        return;
      }
      event.preventDefault(); event.stopPropagation();
      const buttons = focusableTabs(tabListRef.current!);
      const current = buttons.indexOf(button);
      const rtl = getComputedStyle(tabListRef.current!).direction === "rtl";
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
        : (current + ((event.key === "ArrowRight") !== rtl ? 1 : -1) + buttons.length) % buttons.length;
      const nextButton = buttons[next];
      if (!nextButton || nextButton === button) return;
      clearSideChatComposerFocus();
      if (nextButton.dataset.sidebarTab === "sidechat") suppressSideChatOpenFocusRef.current = true;
      nextButton.click(); nextButton.focus();
    },
  });
  const addOpenTab = useCallback((tab: StackTab) => {
    setOpenTabIds((current) => current.includes(tab) ? current : [...current, tab]);
  }, [setOpenTabIds]);
  const confirmCloseSideChat = useCallback(async (targetId: string, options?: { unsentDraft?: boolean }): Promise<boolean> => {
    const state = useAppStore.getState();
    const unsentDraft = Boolean(options?.unsentDraft);
    if (!unsentDraft && !sideChatNeedsCloseConfirmation(targetId, state)) return true;
    const hasActiveTurn = !unsentDraft && sideChatHasActiveTurn(targetId, state);
    if (!hasActiveTurn && !unsentDraft && !shouldConfirmSideChatClose()) return true;
    const skipNext = { current: false };
    const confirmed = await showConfirm({
      title: unsentDraft
        ? tr("关闭并丢弃侧边聊天草稿？")
        : hasActiveTurn
          ? tr("停止并关闭侧边聊天？")
          : formatMessage({ id: "localConversation.sideChat.closeConfirmation.title", defaultMessage: "Close side chat?" }),
      message: (
        <div>
          <p style={{ margin: 0 }}>
            {unsentDraft
              ? tr("关闭此侧边聊天标签页将永久丢弃未发送的草稿。如需暂时隐藏并保留，可收起右侧栏。")
              : hasActiveTurn
                ? tr("此侧边聊天仍有正在进行的回复或待处理确认。关闭标签页会立即中断并永久删除聊天记录；如需保留，可收起右侧栏。")
                : formatMessage({ id: "localConversation.sideChat.closeConfirmation.description", defaultMessage: "This side chat will be gone and can’t be recovered. Are you sure?" })}
          </p>
          {!hasActiveTurn && !unsentDraft && (
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, marginTop: 10, cursor: "pointer", fontSize: "var(--text-xs)" }}>
              <input
                type="checkbox"
                onChange={(event) => { skipNext.current = event.target.checked; }}
              />
              <span>{formatMessage({ id: "localConversation.sideChat.closeConfirmation.dontAskAgain", defaultMessage: "Don’t ask again" })}</span>
            </label>
          )}
        </div>
      ),
      confirmLabel: formatMessage({ id: "localConversation.sideChat.closeConfirmation.confirm", defaultMessage: "Close side chat" }),
      cancelLabel: formatMessage({ id: "localConversation.sideChat.closeConfirmation.cancel", defaultMessage: "Cancel" }),
      danger: true,
      initialFocus: "cancel",
    });
    if (confirmed && skipNext.current && !hasActiveTurn && !unsentDraft) {
      setSkipSideChatCloseConfirm(true);
    }
    return confirmed;
  }, [formatMessage, tr]);
  const closeOpenTabRef = useRef<(tab: StackTab, dispose?: boolean) => void>(() => {});
  const closeSideChatTab = useCallback(async (targetId?: string, options?: { fromBatch?: boolean }): Promise<boolean> => {
    setTabMenu(null);
    const state = useAppStore.getState();
    const id = targetId ?? findOwnedSideChatId(state, state.workingDirectory, state.conversationId ?? undefined);
    if (!id) {
      if (!options?.fromBatch) closeOpenTabRef.current("sidechat", false);
      return true;
    }
    const scope = tabScopeKeyRef.current;
    const hostScope = archiveScope();
    const owner = state.conversationId;
    const workspace = state.workingDirectory;
    const owned = listOpenSideChatThreads(state, workspace, owner);
    if (!owned.some(thread => thread.id === id)) return false;
    const stillCurrent = () => tabScopeKeyRef.current === scope && archiveScope() === hostScope
      && useAppStore.getState().conversationId === owner && useAppStore.getState().workingDirectory === workspace;
    const temporary = sideChatIsEphemeral(id, state);
    if (temporary && isSideChatUnsentDraftOnly(id, state)) {
      if (owned.length <= 1) {
        if (!options?.fromBatch) closeOpenTabRef.current("sidechat", false);
        return true;
      }
      const confirmed = await confirmCloseSideChat(id, { unsentDraft: true });
      if (!confirmed || !stillCurrent()) return false;
    } else if (temporary) {
      const confirmed = await confirmCloseSideChat(id);
      if (!confirmed || !stillCurrent()) return false;
    }
    const key = sideChatTabKey(id);
    const siblingIdsBefore = new Set(
      listOpenSideChatThreads(useAppStore.getState(), workspace, owner)
        .filter((thread) => thread.id !== id)
        .map((thread) => thread.id),
    );
    const closed = await discardSideChatThread(id, { keepDraft: !temporary, closingTab: true });
    if (!closed) return false;
    setTabOrderByScope((previous) => removeScopedTabOrderKeys(previous, scope, [key]));
    const latest = useAppStore.getState();
    const remainingOwned = listOpenSideChatThreads(latest, workspace, owner)
      .filter((thread) => siblingIdsBefore.has(thread.id) || sideChatHasRetainableState(thread));
    if (!stillCurrent()) {
      if (remainingOwned.length === 0) {
        setTabsByScope((previous) => {
          const current = previous[scope];
          return current?.includes("sidechat")
            ? { ...previous, [scope]: current.filter((tabId) => tabId !== "sidechat") }
            : previous;
        });
        setTabOrderByScope((previous) => removeScopedTabOrderKeys(previous, scope, ["sidechat", key]));
      }
      return true;
    }
    if (remainingOwned.length > 0) {
      const nextId = latest.activeSideChatId && remainingOwned.some((thread) => thread.id === latest.activeSideChatId)
        ? latest.activeSideChatId
        : remainingOwned[0].id;
      if (latest.activeSideChatId !== nextId) {
        useAppStore.setState({ activeSideChatId: nextId });
      }
      if (!options?.fromBatch && (initialTab === undefined ? latest.rightStackTab : activeTab) === "sidechat") {
        scheduleTabActivation(sideChatTabKey(nextId));
      }
      return true;
    }
    if (!options?.fromBatch) {
      closeOpenTabRef.current("sidechat", false);
    }
    return true;
  }, [activeTab, confirmCloseSideChat, initialTab]);
  const closeOpenTab = useCallback((tab: StackTab, dispose = true) => {
    setTabMenu(null);
    const tabIndex = openTabIds.indexOf(tab);
    if (tabIndex < 0) return;
    if (tab === "sidechat" && dispose) {
      void closeSideChatTab();
      return;
    }
    if (tab.startsWith("mcp-app:")) closeMcpAppPanel(tab.slice("mcp-app:".length));
    if (tab.startsWith("automation:")) closeThreadAutomationEditor(tab.slice("automation:".length));
    if (tab.startsWith("plan:")) markPlanSidePanelClosed(tab.slice("plan:".length));
    const requested = initialTab === undefined ? useAppStore.getState().rightStackTab : activeTab;
    const liveTabs = requested !== tab && !openTabIds.includes(requested) && useAppStore.getState().rightPanelOpen
      ? [...openTabIds, requested] : openTabIds;
    const nextTabs = liveTabs.filter(id => id !== tab && (!id.startsWith("automation:") || tabById.has(id)));
    const scope = tabScopeKeyRef.current;
    setOpenTabIds(nextTabs);
    setTabOrderByScope(previous => removeScopedTabOrderKeys(previous, scope, [tab]));
    if (dispose && tab === "preview") disposePreviewTab();
    if (dispose && tab.startsWith("file:")) useAppStore.getState().closeWorkspaceFileTab(tab.slice(5));
    if (tab === "browser") setBrowserTabs([]);
    if (tab === "terminal") setTerminalTabs([]);
    if (tab === "sidechat") closeSideChat();
    if (nextTabs.length === 0) {
      setActiveTab("tasks");
      if (useAppStore.getState().rightPanelOpen) toggleRightPanel();
      return;
    }
    if (requested !== tab) return;
    const frameIndex = orderedTabs.findIndex(frame => frame.panel.id === tab);
    const remainingFrames = orderedTabs.filter(frame => frame.panel.id !== tab);
    const adjacent = remainingFrames[Math.min(frameIndex, remainingFrames.length - 1)];
    const fallbackTab = adjacent?.panel.id ?? nextTabs[Math.min(tabIndex, nextTabs.length - 1)];
    const panelWasOpen = useAppStore.getState().rightPanelOpen;
    setActiveTab(fallbackTab);
    if (initialTab === undefined && !panelWasOpen && useAppStore.getState().rightPanelOpen) toggleRightPanel();
    if (adjacent) scheduleTabActivation(adjacent.key, orderedTabs[frameIndex]?.key);
  }, [activeTab, closeSideChatTab, setActiveTab, setOpenTabIds, openTabIds, orderedTabs, tabById, closeSideChat, rightPanelOpen, toggleRightPanel, initialTab]);
  closeOpenTabRef.current = closeOpenTab;
  const pinnedKeys = pinnedTabKeysByScope[tabScopeKey] ?? [];
  const pinnedKeysRef = useRef(pinnedKeys);
  pinnedKeysRef.current = pinnedKeys;
  const orderedTabsRef = useRef(orderedTabs);
  orderedTabsRef.current = orderedTabs;
  // Codex 49173 yA04.U/eN: store descriptors only after a confirmed close.
  const closedBrowserTabs = useRef(new Map<string, ClosedBrowserTab[]>());
  // Codex 40556 zwGh.C → ZU27.L / ex: bulk actions walk backwards, skipping pins.
  const closeSharedTabs = async (keys: string[], batch?: { kind: "others" | "right" | "all"; anchor: string }) => {
    setTabMenu(null);
    const scope = tabScopeKey;
    const closing = orderedTabs.filter(tab => keys.includes(tab.key) && !(batch && pinnedKeys.includes(tab.key)));
    if (!closing.length) return;
    if (batch) closing.reverse();
    // A pinned confirmation or native close can outlive the file it targeted.
    // Completing that same read is fine, opening another file starts a new generation.
    const preview = closing.some(tab => tab.key === "preview") ? selectPreviewSurface(useAppStore.getState()) : null;
    const generation = preview && previewRequestGeneration(preview.conversationId);
    const previewWasReplaced = () => {
      if (!preview) return false;
      const current = selectPreviewSurface(useAppStore.getState());
      return current.conversationId !== preview.conversationId
        || current.previewArtifact?.artifactId !== preview.previewArtifact?.artifactId
        || previewRequestGeneration(current.conversationId) !== generation;
    };
    const pinned = !batch && pinnedKeys.includes(closing[0].key) ? closing[0] : null;
    if (pinned || batch?.kind === "all") {
      const title = pinned ? customTabTitlesByScope[scope]?.[pinned.key] || pinned.label : undefined;
      const confirmed = await showTabCloseConfirmation(title);
      const anchor = batch?.anchor ?? pinned?.key;
      if (!confirmed || tabScopeKeyRef.current !== scope || !tabFocusOwnerVisibleRef.current
        || !orderedTabsRef.current.some(tab => tab.key === anchor) || previewWasReplaced()) return;
    }
    const closedKeys = new Set<string>();
    let closedAllSideChats = false;
    for (const tab of closing) {
      // A pending native close can yield to a pin or to a conversation switch.
      if (batch && pinnedKeysRef.current.includes(tab.key)) continue;
      if (tab.nativeId && tab.panel.id === "sidechat") {
        const closed = await closeSideChatTab(tab.nativeId, { fromBatch: true });
        if (tabScopeKeyRef.current !== scope) return;
        if (!closed) continue;
        const latest = useAppStore.getState();
        const remainingOwned = listOpenSideChatThreads(latest, latest.workingDirectory, latest.conversationId ?? undefined);
        if (remainingOwned.length === 0 || (remainingOwned.length === 1 && isSideChatUnsentDraftOnly(remainingOwned[0].id, latest) && closing.some((item) => item.nativeId === remainingOwned[0].id))) {
          closedAllSideChats = true;
        }
      } else if (tab.nativeId) {
        const panel = tab.panel.id === "terminal" ? terminalPanelRef : browserPanelRef;
        const page = initialTab === undefined && tab.panel.id === "browser"
          ? browserPanelRef.current?.getTab?.(tab.nativeId) : null;
        const route = page && {
          conversationId: browserOwnerId(useAppStore.getState()),
          targetId: page.id, url: page.url, index: orderedTabs.indexOf(tab),
          viewport: browserPanelRef.current?.getViewport?.(page.id) ?? null,
        };
        const closed = await panel.current!.close(tab.nativeId);
        if (tabScopeKeyRef.current !== scope) return;
        if (!closed) continue;
        if (route && route.conversationId === browserOwnerId(useAppStore.getState())) {
          const stack = closedBrowserTabs.current.get(route.conversationId) ?? [];
          closedBrowserTabs.current.set(route.conversationId, [...stack, route].slice(-25));
        }
      } else {
        if (tab.panel.id.startsWith("file:")) useAppStore.getState().closeWorkspaceFileTab(tab.panel.id.slice(5));
        if (tab.panel.id.startsWith("mcp-app:")) closeMcpAppPanel(tab.panel.id.slice(8));
        if (tab.panel.id.startsWith("automation:")) closeThreadAutomationEditor(tab.panel.id.slice(11));
        if (tab.panel.id.startsWith("plan:")) markPlanSidePanelClosed(tab.panel.id.slice(5));
        if (tab.panel.id === "sidechat") {
          const closed = await closeSideChatTab(undefined, { fromBatch: true });
          if (tabScopeKeyRef.current !== scope) return;
          if (!closed) continue;
          closedAllSideChats = true;
        }
      }
      closedKeys.add(tab.key);
    }
    if (previewWasReplaced()) closedKeys.delete("preview");
    if (pinned && closedKeys.has(pinned.key)) {
      setPinnedTabKeysByScope((current) => {
        const nextList = (current[scope] ?? []).filter(item => item !== pinned.key);
        const next = { ...current, [scope]: nextList };
        writeLegacyPinnedTabKeys(next);
        return next;
      });
      if (pinned.panel.id.startsWith("file:")) {
        useAppStore.getState().pinWorkspaceFileTab(pinned.panel.id.slice(5), false);
      }
    }
    const confirmed = closing.filter(tab => closedKeys.has(tab.key));
    const closedPanels = new Set(confirmed.filter(tab => !tab.nativeId).map(tab => tab.panel.id));
    if (closedPanels.has("preview")) disposePreviewTab();
    if (closedAllSideChats) {
      closedPanels.add("sidechat");
      closeSideChat();
    }
    setOpenTabIds(current => current.filter(id => !closedPanels.has(id)));
    setTabOrderByScope(previous => removeScopedTabOrderKeys(previous, scope, closedKeys));
    const remaining = orderedTabs.filter(tab => !closedKeys.has(tab.key));
    const selectedPanel = initialTab === undefined ? useAppStore.getState().rightStackTab : activeTab;
    if (batch?.kind === "others" && orderedTabsRef.current.some(tab => tab.key === batch.anchor)) {
      scheduleTabActivation(batch.anchor);
    } else if (closedPanels.has(selectedPanel)) {
      const selectedIndex = orderedTabs.findIndex(tab => tab.panel.id === selectedPanel);
      const adjacent = orderedTabs.slice(selectedIndex + 1).find(tab => !closedKeys.has(tab.key)) ?? remaining.at(-1);
      if (adjacent) { setActiveTab(adjacent.panel.id); scheduleTabActivation(adjacent.key, orderedTabs[selectedIndex]?.key); }
      else { setActiveTab("tasks"); if (useAppStore.getState().rightPanelOpen) toggleRightPanel(); }
    }
    return closedKeys.size > 0;
  };
  // XHx2.G restores focus after the tab leaves the strip. Native owners and
  // confirmations can defer that transition, so wait for their close result.
  const closeTabFromKeyboard = async (key: string, button: HTMLButtonElement) => {
    const strip = tabListRef.current;
    const pending = pendingTabDeletes.current;
    if (!strip || pending.get(key) === button) return;
    pending.set(key, button);
    try {
      if (!await closeSharedTabs([key])) return;
      await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve()));
      const state = useAppStore.getState();
      if (strip !== tabListRef.current || !strip.isConnected || tabScopeKeyRef.current !== tabScopeKey
        || !tabStillOwnsFocus(button) || state.pendingConversationSwitchId || state.settingsOpen
        || state.skillsMarketplaceOpen || state.projectsOpen) return;
      if (tabFocusOwnerVisibleRef.current) {
        const tabs = focusableTabs(strip);
        const next = tabs.find(tab => tab.getAttribute("aria-selected") === "true") ?? tabs[0];
        const target = next ?? sidebarRef.current?.querySelector<HTMLElement>('.mc-sidebar-panel-view[role="tabpanel"]:not([hidden])');
        if (target && !target.closest("[inert]")) {
          target.focus({ preventScroll: true });
          return;
        }
      } else if (state.rightPanelOpen || embedded || initialTab !== undefined) return;
      getActiveComposerPromptInput()?.input.focus({ preventScroll: true });
    } finally {
      if (pending.get(key) === button) pending.delete(key);
    }
  };
  const closeSharedTabsRef = useRef(closeSharedTabs);
  closeSharedTabsRef.current = closeSharedTabs;
  useEffect(() => {
    const onCloseOtherTabs = () => {
      if (!ownerVisible) return;
      const currentTabs = orderedTabsRef.current;
      if (currentTabs.length <= 1) return;
      const activeEntry = currentTabs.find(tab => tab.panel.id === activeTab && (!tab.nativeId || nativeTabActive(tab))) ?? currentTabs[0];
      if (!activeEntry) return;
      void closeSharedTabsRef.current(currentTabs.filter(tab => tab.key !== activeEntry.key).map(tab => tab.key), { kind: "others", anchor: activeEntry.key });
    };
    window.addEventListener("workspace:close-other-tabs", onCloseOtherTabs);
    return () => window.removeEventListener("workspace:close-other-tabs", onCloseOtherTabs);
  }, [ownerVisible, activeTab, browserTabs, terminalTabs, resolvedActiveSideChatId]);
  const unavailablePinnedKeys = useMemo(() => {
    const pinnedKeys = pinnedTabKeysByScope[tabScopeKey] ?? [];
    const activeKeys = new Set(orderedTabs.map(tab => tab.key));
    return pinnedKeys.filter(key => !activeKeys.has(key));
  }, [pinnedTabKeysByScope, tabScopeKey, orderedTabs]);
  const restoredScopesRef = useRef(new Set<string>());
  const skipRestoredActiveAddRef = useRef<string | null>(null);
  const skipPersistenceScopeRef = useRef<string | null>(null);
  // Restore the persisted right-panel workspace once per scope (first mount or
  // the first time a conversation/workspace scope is shown).
  useEffect(() => {
    if (initialTab !== undefined) return;
    const scope = tabScopeKey;
    if (restoredScopesRef.current.has(scope)) return;
    const state = useAppStore.getState();
    const currentScope = state.conversationId || fileWorkspaceScope(state) || "__home__";
    if (currentScope !== scope) return;
    restoredScopesRef.current.add(scope);
    const snapshot = readRightPanelScopeState(scope);
    if (snapshot) {
      skipPersistenceScopeRef.current = scope;
      if (tabsByScope[scope] === undefined) {
        const restored = snapshot.tabs.filter(tab => isPersistedTabAvailable(tab));
        setTabsByScope(previous => previous[scope] !== undefined ? previous : { ...previous, [scope]: restored });
      }
      setTabOrderByScope(previous => previous[scope] !== undefined ? previous : setScopedTabOrder(previous, scope, snapshot.order));
    }
    const persistedPinKeys = snapshot?.pins.map(pin => pin.key) ?? [];
    if (persistedPinKeys.length) {
      setPinnedTabKeysByScope(current => {
        const existing = current[scope] ?? [];
        const merged = [...existing];
        for (const key of persistedPinKeys) if (!merged.includes(key)) merged.push(key);
        if (merged.length === existing.length) return current;
        const next = { ...current, [scope]: merged };
        writeLegacyPinnedTabKeys(next);
        return next;
      });
    }
    const addRestoredPanel = (tab: StackTab) => {
      setTabsByScope(previous => {
        const current = previous[scope] ?? defaultScopedTabsRef.current();
        if (current.includes(tab)) return previous;
        return { ...previous, [scope]: [...current, tab] };
      });
    };
    const legacyPinKeys = readLegacyPinnedTabKeys()[scope] ?? [];
    const pinKeys = [...new Set([...persistedPinKeys, ...legacyPinKeys, ...(pinnedTabKeysByScope[scope] ?? [])])];
    for (const key of pinKeys) {
      const record = snapshot?.pins.find(pin => pin.key === key);
      if (key.startsWith("file:")) {
        const fileId = record?.fileTabId ?? key.slice(5);
        const latest = useAppStore.getState();
        const fileTab = latest.workspaceFileTabs.find(tab => tab.id === fileId);
        if (!fileTab || fileTab.pane !== "right" || fileTab.owner.scopeId !== fileWorkspaceScope(latest)) continue;
        if (!fileTab.open) latest.reopenWorkspaceFileTab(fileId);
        addRestoredPanel(key as StackTab);
        continue;
      }
      const panel = panelForTabKey(key) ?? record?.panel;
      if (!panel || panel === "plan") continue;
      if (key === "preview") {
        const latest = useAppStore.getState();
        if (selectPreviewSurface(latest).previewArtifact || latest.livePreviewUrl) addRestoredPanel("preview");
        continue;
      }
      if (key === "sidechat" || key.startsWith("sidechat:")) {
        if (useAppStore.getState().sideChatOpen) addRestoredPanel("sidechat");
        continue;
      }
      if (key === "browser" || key.startsWith("browser:") || key === "terminal" || key.startsWith("terminal:")) {
        addRestoredPanel(panel);
        continue;
      }
      if (key.startsWith("sources:")) {
        addRestoredPanel(key as StackTab);
        continue;
      }
      if (key.startsWith("mcp-app:") || key.startsWith("automation:") || key.startsWith("plan:")) {
        if (isPersistedTabAvailable(key as StackTab)) addRestoredPanel(key as StackTab);
        continue;
      }
      if (isPersistedTabAvailable(panel)) addRestoredPanel(panel);
    }
    if (snapshot?.active) {
      const latest = useAppStore.getState();
      const active = snapshot.active === "plan" ? "tasks" : snapshot.active;
      let activeAvailable = true;
      if (active === "sidechat") activeAvailable = latest.sideChatOpen;
      else if (active === "inspector") activeAvailable = debugAllowed || focusedRecordAvailable;
      else if (active === "diagnostics") activeAvailable = debugAllowed;
      else if (active === "goal") activeAvailable = goalsEnabled;
      else if (active.startsWith("file:")) {
        const fileId = active.slice(5);
        activeAvailable = latest.workspaceFileTabs.some(tab => tab.id === fileId && tab.pane === "right"
          && tab.owner.scopeId === fileWorkspaceScope(latest) && tab.open);
      } else if (active.startsWith("automation:") || active.startsWith("mcp-app:") || active.startsWith("plan:")) {
        activeAvailable = isPersistedTabAvailable(active);
      }
      if (activeAvailable && !latest.rightStackTabLocked && latest.rightStackTab !== active) {
        skipRestoredActiveAddRef.current = scope;
        useAppStore.setState({ rightStackTab: active });
      }
    }
  }, [initialTab, tabScopeKey, tabsByScope, pinnedTabKeysByScope, isPersistedTabAvailable, debugAllowed, focusedRecordAvailable, goalsEnabled]);
  const openTabIdsPersistenceKey = openTabIds.join("\u0001");
  const tabOrderPersistenceKey = tabOrder.join("\u0001");
  const pinnedKeysPersistenceKey = pinnedKeys.join("\u0001");
  const pinnedFramePersistenceKey = orderedTabs
    .filter(tab => pinnedKeys.includes(tab.key))
    .map(tab => `${tab.key}\u0001${tab.nativeId ?? ""}\u0001${tab.label}`)
    .join("\u0002");
  const persistedScopeSignaturesRef = useRef(new Map<string, string>());
  useEffect(() => {
    if (initialTab !== undefined) return;
    const scope = tabScopeKey;
    if (skipPersistenceScopeRef.current === scope) {
      skipPersistenceScopeRef.current = null;
      return;
    }
    const previous = readRightPanelScopeState(scope);
    const nextPinOrder = Math.max(0, ...Object.values(readRightPanelTabsStore())
      .flatMap(snapshot => snapshot.pins.map(pin => pin.order ?? 0))) + 1;
    const snapshot: RightPanelScopeState = {
      tabs: openTabIds,
      order: tabOrder,
      active: activeTab,
      pins: persistedPinnedTabRecords(pinnedKeys, orderedTabs, workspaceFileTabs, previous?.pins, {
        scope,
        conversationId: conversationId ?? null,
        customTitles: customTabTitlesByScope[scope],
        browserUrls: Object.fromEntries(browserTabs.map(tab => [`browser:${tab.id}`, tab.url])),
        nextOrder: nextPinOrder,
      }),
    };
    const signature = JSON.stringify(snapshot);
    if (persistedScopeSignaturesRef.current.get(scope) === signature) return;
    persistedScopeSignaturesRef.current.set(scope, signature);
    writeRightPanelScopeState(scope, snapshot);
    notifyPinnedContentTabsChanged();
  }, [initialTab, tabScopeKey, openTabIdsPersistenceKey, tabOrderPersistenceKey, activeTab, pinnedKeysPersistenceKey,
    pinnedFramePersistenceKey, workspaceFileTabs, conversationId, customTabTitlesByScope, browserTabs]);
  const unpinPinnedTabKeys = useCallback((scope: string, keys: string[]) => {
    if (!keys.length) return;
    const targets = new Set(keys);
    setPinnedTabKeysByScope((current) => {
      const existing = current[scope] ?? [];
      const nextList = existing.filter(key => !targets.has(key));
      if (nextList.length === existing.length) return current;
      const next = { ...current, [scope]: nextList };
      writeLegacyPinnedTabKeys(next);
      return next;
    });
    for (const key of keys) {
      if (key.startsWith("file:")) useAppStore.getState().pinWorkspaceFileTab(key.slice(5), false);
    }
  }, []);
  const unavailablePinnedKeysRef = useRef(unavailablePinnedKeys);
  unavailablePinnedKeysRef.current = unavailablePinnedKeys;
  const notifiedUnavailablePinnedRef = useRef(new Set<string>());
  const unavailablePinnedSignature = unavailablePinnedKeys.join("\u0001");
  useEffect(() => {
    if (initialTab !== undefined || !ownerVisible || unavailablePinnedKeys.length === 0) return;
    const scope = tabScopeKey;
    const pending = unavailablePinnedKeys.filter(key => !notifiedUnavailablePinnedRef.current.has(`${scope}\u0000${key}`));
    if (pending.length === 0) return;
    const timer = window.setTimeout(() => {
      if (tabScopeKeyRef.current !== scope || !tabFocusOwnerVisibleRef.current) return;
      const stillUnavailable = unavailablePinnedKeysRef.current.filter(key => pending.includes(key));
      if (stillUnavailable.length === 0) return;
      for (const key of stillUnavailable) notifiedUnavailablePinnedRef.current.add(`${scope}\u0000${key}`);
      pushToast(
        formatMessage({
          id: "codex.pinnedContentTabs.unavailable",
          defaultMessage: isEn
            ? "This source tab is unavailable. You can keep it pinned or unpin it."
            : "此来源标签页不可用。你可以保留置顶状态，也可以取消置顶。",
        }),
        "info",
        6000,
        {
          id: `right-pinned-unavailable:${scope}`,
          label: formatMessage({
            id: "codex.tabs.contextMenu.unpinFromSidebar",
            defaultMessage: isEn ? "Unpin from sidebar" : "从侧边栏取消置顶",
          }),
          onClick: () => unpinPinnedTabKeys(scope, stillUnavailable),
        },
        { id: `right-pinned-unavailable:${scope}` },
      );
    }, PINNED_TAB_UNAVAILABLE_TOAST_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [initialTab, ownerVisible, tabScopeKey, unavailablePinnedSignature, formatMessage, isEn, unpinPinnedTabKeys]);
  useEffect(() => {
    if (!pendingFileTabId) return;
    const tab = workspaceFileTabs.find(value => value.id === pendingFileTabId)!;
    const ownerId = tab.owner.scopeId.startsWith("conversation:") ? tab.owner.scopeId.slice(13) : tab.owner.conversationId;
    if (ownerId !== conversationId || useAppStore.getState().pendingConversationSwitchId) return;
    useAppStore.setState({ pendingWorkspaceFileTabId: null });
    useAppStore.getState().activateWorkspaceFileTab(tab.id);
  }, [pendingFileTabId, conversationId, workspaceFileTabs]);
  useEffect(() => {
    const ids = workspaceFileTabs.filter(tab => tab.open && tab.pane === "right" && tab.owner.scopeId === fileScope).map(tab => `file:${tab.id}` as StackTab);
    setOpenTabIds(current => [...current.filter(id => !id.startsWith("file:") || tabById.has(id)), ...ids.filter(id => !current.includes(id))]);
  }, [workspaceFileTabs, fileScope, setOpenTabIds, tabById]);
  const closeGoalEditor = useCallback(() => closeOpenTab("goal"), [closeOpenTab]);
  useEffect(() => {
    const close = (event: Event) => {
      if ((event as CustomEvent<{ conversationId: string }>).detail.conversationId === conversationId) closeGoalEditor();
    };
    window.addEventListener("goal:close-editor", close);
    return () => window.removeEventListener("goal:close-editor", close);
  }, [conversationId, closeGoalEditor]);
  const nativeTabClosed = (panel: "browser" | "terminal", id: string, wasActive: boolean) => {
    if (tabScopeKey !== tabScopeKeyRef.current) return;
    const key = `${panel}:${id}`;
    closedNativeKeys.current.add(key);
    setTabOrderByScope(previous => removeScopedTabOrderKeys(previous, tabScopeKey, [key]));
    if (!wasActive || (initialTab === undefined ? useAppStore.getState().rightStackTab : activeTab) !== panel) return;
    const tabs = orderedTabsRef.current;
    const index = tabs.findIndex(tab => tab.key === key);
    if (index < 0) return;
    const live = (tab: SharedTab) => !closedNativeKeys.current.has(tab.key);
    const adjacent = tabs.slice(index + 1).find(live) ?? tabs.slice(0, index).reverse().find(live);
    if (!adjacent) { closeOpenTab(panel); return; }
    setActiveTab(adjacent.panel.id);
    scheduleTabActivation(adjacent.key, key);
  };
  useEffect(() => {
    if (initialTab !== undefined) return;
    const run = (event: Event) => {
      const state = useAppStore.getState();
      const close = event.type === "close-tab" ? (event as CustomEvent<DesktopCloseTabDetail>).detail : undefined;
      const workspaceVisible = !state.settingsOpen && !state.skillsMarketplaceOpen && !state.projectsOpen;
      if (close?.browserTab) {
        // A delayed guest command must never fall through to another tab, dock, or window.
        const { conversationId, id } = close.browserTab;
        if (ownerVisible && workspaceVisible && !state.pendingConversationSwitchId && browserOwnerId(state) === conversationId
          && state.rightStackTab === "browser" && browserTabs.some(tab => tab.id === id && tab.active)) {
          void closeSharedTabsRef.current([`browser:${id}`]);
        }
        return;
      }
      const numbered = event.type === "select-numbered-tab" ? (event as CustomEvent<{ index: number; conversationId: string | null; surface?: "sidebar" }>).detail : null;
      if (numbered && (numbered.conversationId !== state.conversationId || state.pendingConversationSwitchId || !workspaceVisible)) return;
      // Native commands target Window, so an earlier sidebar listener can run
      // before the dock's capture listener. Leave the focused dock its action.
      if (!numbered && !state.dockCollapsed && document.activeElement?.closest('.mc-bottom-drawer[data-open="true"]')) return;
      const inSidebar = sidebarRef.current?.contains(document.activeElement) || tabListRef.current?.contains(document.activeElement);
      const editorFocused = workspaceVisible && numbered?.surface !== "sidebar" && state.appMode === "code" && !inSidebar
        && state.panelSlots.find(slot => slot.focused)?.kind === "editor";
      if (event.type === "workspace:reopen-closed-tab") {
        if (event.defaultPrevented || !workspaceVisible || editorFocused || state.pendingConversationSwitchId
          || getAutomationsPageState().open || getCodeReviewRoute().open) return;
        const stack = closedBrowserTabs.current.get(browserOwnerId(state));
        const route = stack?.pop();
        if (!route) return;
        // 151612.nf restores the previous position, clamped to the remaining strip.
        event.preventDefault();
        const key = `browser:${route.targetId}`;
        closedNativeKeys.current.delete(key);
        const order = orderedTabsRef.current.map(item => item.key).filter(id => id !== key);
        order.splice(Math.min(route.index, order.length), 0, key);
        setTabOrderByScope(previous => setScopedTabOrder(previous, tabScopeKeyRef.current, order));
        addOpenTab("browser");
        reopenBrowserTab(route);
        return;
      }
      if (editorFocused && state.activeTabPath) {
        if (numbered) {
          const tab = tabAtShortcut(state.editorTabs, numbered.index);
          if (tab) state.setActiveTab(tab.path);
          return;
        }
        if (event.type === "close-tab") window.dispatchEvent(new Event("editor:close-tab"));
        else {
          const index = state.editorTabs.findIndex(tab => tab.path === state.activeTabPath);
          const next = (index + (event.type === "next-tab" ? 1 : -1) + state.editorTabs.length) % state.editorTabs.length;
          state.setActiveTab(state.editorTabs[next].path);
        }
        return;
      }
      if (workspaceVisible && state.rightPanelOpen && orderedTabs.length > 0) {
        if (numbered) {
          const tab = tabAtShortcut(orderedTabs, numbered.index, tabListRef.current);
          if (tab) {
            cancelTabFocus();
            activateSharedTab(tab.key);
          }
          return;
        }
        const index = orderedTabs.findIndex(tab => tab.panel.id === state.rightStackTab
          && (!tab.nativeId || nativeTabActive(tab)));
        if (event.type === "close-tab") {
          // Codex 40556, ZU27: closeActiveTab and closeTab share the pinned confirmation in eO.
          const tab = orderedTabs[index];
          if (tab) void closeSharedTabsRef.current([tab.key]);
        } else {
          const next = (index + (event.type === "next-tab" ? 1 : -1) + orderedTabs.length) % orderedTabs.length;
          scheduleTabActivation(orderedTabs[next].key);
        }
        return;
      }
      if (event.type === "close-tab") {
        const source = close?.source;
        void (source === "button" || source === "keyboard"
          ? window.__MINICODE_RUNTIME__?.desktop?.windowControls.close(source)
          : window.__MINICODE_RUNTIME__?.desktop?.windowControls.close());
      }
    };
    window.addEventListener("previous-tab", run);
    window.addEventListener("workspace:reopen-closed-tab", run);
    window.addEventListener("next-tab", run);
    window.addEventListener("close-tab", run);
    window.addEventListener("select-numbered-tab", run);
    return () => {
      window.removeEventListener("previous-tab", run);
      window.removeEventListener("workspace:reopen-closed-tab", run);
      window.removeEventListener("next-tab", run);
      window.removeEventListener("close-tab", run);
      window.removeEventListener("select-numbered-tab", run);
    };
  }, [initialTab, ownerVisible, orderedTabs, browserTabs, terminalTabs]);
  const prevSideChatStateRef = useRef({ open: false, scope: tabScopeKey });
  // openPreviewSurface selects the tab explicitly. Restoring cached content is not an open action.
  useEffect(() => {
    // The persisted active tab replaced the store tab in the restore effect
    // above for this commit; do not resurrect the superseded default tab.
    if (skipRestoredActiveAddRef.current === tabScopeKey) {
      skipRestoredActiveAddRef.current = null;
      return;
    }
    if (
      rightPanelOpen
      && (activeTab !== "sidechat" || sideChatOpen)
      && (activeTab !== "inspector" || debugAllowed || focusedRecordAvailable)
      && (activeTab !== "diagnostics" || debugAllowed)
    ) {
      addOpenTab(activeTab);
    }
  }, [activeTab, addOpenTab, debugAllowed, focusedRecordAvailable, rightPanelOpen, sideChatOpen, tabScopeKey]);

  const prevInspectorScopeRef = useRef<string | null>(null);
  useEffect(() => {
    const scopeChanged = prevInspectorScopeRef.current !== tabScopeKey;
    prevInspectorScopeRef.current = tabScopeKey;
    if (initialTab !== undefined || pendingConversationSwitchId || debugAllowed || focusedRecordAvailable) return;
    const hasStaleInspectorTab = openTabIds.includes("inspector");
    const activeStaleInspector = (hasStaleInspectorTab || scopeChanged) && rightPanelOpen && activeTab === "inspector";
    if (!hasStaleInspectorTab && !activeStaleInspector) return;

    const previousIndex = openTabIds.indexOf("inspector");
    const nextTabs = openTabIds.filter((id) => id !== "inspector" && tabById.has(id));
    if (hasStaleInspectorTab) {
      const scope = tabScopeKeyRef.current;
      setOpenTabIds(nextTabs);
      setTabOrderByScope((previous) => removeScopedTabOrderKeys(previous, scope, ["inspector"]));
    }
    if (!activeStaleInspector) return;
    if (nextTabs.length > 0) {
      const adjacentIndex = previousIndex >= 0
        ? Math.min(previousIndex, nextTabs.length - 1)
        : nextTabs.length - 1;
      setActiveTab(nextTabs[adjacentIndex]);
      return;
    }
    setActiveTab("tasks");
    if (useAppStore.getState().rightPanelOpen) {
      toggleRightPanel();
    }
  }, [
    activeTab,
    debugAllowed,
    focusedRecordAvailable,
    initialTab,
    openTabIds,
    pendingConversationSwitchId,
    rightPanelOpen,
    setActiveTab,
    setOpenTabIds,
    tabById,
    tabScopeKey,
    toggleRightPanel,
  ]);

  useEffect(() => {
    const prev = prevSideChatStateRef.current;
    prevSideChatStateRef.current = { open: sideChatOpen, scope: tabScopeKey };
    if (sideChatOpen && !prev.open) {
      const suppressFocus = suppressSideChatOpenFocusRef.current;
      suppressSideChatOpenFocusRef.current = false;
      if (!suppressFocus) requestSideChatComposerFocus();
      addOpenTab("sidechat");
      setActiveTab("sidechat");
      return;
    }
    if (!sideChatOpen && prev.open && prev.scope === tabScopeKey && openTabIds.includes("sidechat")) {
      closeOpenTab("sidechat", false);
    }
  }, [sideChatOpen, tabScopeKey, openTabIds, addOpenTab, setActiveTab, closeOpenTab]);

  useEffect(() => {
    if (activeTab.startsWith("mcp-app:") && openTabIds.includes(activeTab)
        && !mcpAppPanels.some(panel => mcpAppTabId(panel.id) === activeTab)) {
      closeOpenTab(activeTab);
    }
  }, [activeTab, closeOpenTab, mcpAppPanels, openTabIds]);

  // Admission can arrive while a different tab is active. Keep the viewer in
  // its original position without moving focus back to it.
  useLayoutEffect(() => {
    for (const { previousId, id } of mcpAppPanels) {
      if (!previousId || !openTabIds.includes(mcpAppTabId(previousId))) continue;
      setOpenTabIds(tabs => [...new Set(tabs.map(tab => tab === mcpAppTabId(previousId) ? mcpAppTabId(id) : tab))]);
    }
  }, [mcpAppPanels, openTabIds, setOpenTabIds]);

  useEffect(() => {
    if (initialTab !== undefined) return;
    return registerPlanSidePanelCloseHandler((tabId) => {
      closeOpenTabRef.current(tabId);
    });
  }, [initialTab]);

  useLayoutEffect(() => {
    if (!embedded && !rightPanelOpen) {
      for (const panel of mcpAppPanels) closeMcpAppPanel(panel.id);
    }
  }, [embedded, mcpAppPanels, rightPanelOpen]);


  useEffect(() => {
    if (diffReview || gitChangeCount > 0) addOpenTab("diff");
  }, [addOpenTab, diffReview, gitChangeCount]);

  const mainContentWidth = measuredMainContentWidth ?? viewport.width - leftSidebarWidth;
  const pixelScale = useSyncExternalStore(subscribeToDisplayScale, displayScale);
  const effectiveResizeMin = embedded ? 0 : rightPanelMinimumWidth(mainContentWidth, unified);
  const effectiveResizeMax = rightPanelMaximumWidth(mainContentWidth, unified);
  const defaultSidebarWidth = !embedded && initialTab === undefined && codeChatSplitShare !== null
    ? codeRightPanelDefaultWidth(mainContentWidth, codeChatSplitShare)
    : rightPanelDefaultWidth(mainContentWidth, viewport.height);
  const boundWidth = (width: number) => Math.min(effectiveResizeMax, Math.max(effectiveResizeMin, width));
  const requestedWidth = rightSidebarWidthRatio === null
    ? rightSidebarWidth === RIGHT_SIDEBAR_DEFAULT_WIDTH ? defaultSidebarWidth : rightSidebarWidth
    : rightPanelWidthFromRatio(rightSidebarWidthRatio, mainContentWidth, unified);
  // Keep stored ratios precise. Only the shared rendered boundary snaps to a pixel.
  const sidebarWidth = boundWidth(unified ? Math.round(requestedWidth * pixelScale) / pixelScale : requestedWidth);
  const sidebarWidthStyle = expanded || embedded ? "100%" : rightPanelOpen ? `${sidebarWidth}px` : "0px";
  const activateTab = (tab: StackTab) => {
    cancelTabFocus();
    clearSideChatComposerFocus();
    if (tab === "sidechat") suppressSideChatOpenFocusRef.current = true;
    addOpenTab(tab);
    setActiveTab(tab);

    setOpenedPanelAnchor(null);
  };
  // Codex UpVR.q → O.p: reveal an exact pinned source tab in this scope.
  const pinnedRevealHandlerRef = useRef<PinnedTabRevealHandler>(async () => "unavailable");
  pinnedRevealHandlerRef.current = async (pin: PinnedContentTabRecord) => {
    if (initialTab !== undefined || tabScopeKeyRef.current !== pin.scope) return "unavailable";
    const key = pin.key as StackTab;
    const panel = panelForTabKey(key) ?? pin.panel;
    if (!panel) return "unavailable";
    const latest = useAppStore.getState();
    if (!latest.rightPanelOpen) latest.setRightPanelOpen(true);
    if (key.startsWith("file:")) {
      const fileId = pin.fileTabId ?? key.slice(5);
      const fileTab = latest.workspaceFileTabs.find(tab => tab.id === fileId);
      if (!fileTab || fileTab.pane !== "right") return "unavailable";
      if (!fileTab.open) latest.reopenWorkspaceFileTab(fileId);
    }
    const target = (panel === key ? key : panel) as StackTab;
    setOpenTabIds(current => current.includes(target) ? current : [...current, target]);
    const started = Date.now();
    for (;;) {
      const frame = orderedTabsRef.current.find(tab => tab.key === key);
      if (frame) {
        const { panel: framePanel, nativeId } = frame;
        if (nativeId && framePanel.id === "browser") browserPanelRef.current?.activate?.(nativeId);
        if (nativeId && framePanel.id === "sidechat") useAppStore.setState({ activeSideChatId: nativeId });
        activateTab(framePanel.id);
        if (nativeId && framePanel.id === "terminal") useAppStore.getState().setActiveTerminalSession(nativeId);
        return "revealed";
      }
      // Native panels publish their complete tab list; once another tab of the
      // panel is visible, a missing exact tab can no longer be revealed.
      if (panel !== key && orderedTabsRef.current.some(tab => tab.panel.id === panel)) return "unavailable";
      if (Date.now() - started >= PINNED_TAB_REVEAL_TIMEOUT_MS) break;
      await new Promise<void>(resolve => window.setTimeout(resolve, 25));
    }
    return "unavailable";
  };
  useEffect(() => {
    if (initialTab !== undefined) return;
    return registerPinnedContentTabRevealHandler(tabScopeKey, pin => pinnedRevealHandlerRef.current(pin));
  }, [tabScopeKey, initialTab]);
  useEffect(() => {
    if (initialTab !== undefined) return;
    const onUnpinned = (event: Event) => {
      const detail = (event as CustomEvent<{ scope?: string; keys?: string[] }>).detail;
      if (!detail?.scope || !Array.isArray(detail.keys) || detail.keys.length === 0) return;
      const scope = detail.scope;
      const targets = new Set(detail.keys);
      setPinnedTabKeysByScope(current => {
        const existing = current[scope] ?? [];
        const nextList = existing.filter(item => !targets.has(item));
        if (nextList.length === existing.length) return current;
        return { ...current, [scope]: nextList };
      });
    };
    window.addEventListener(PINNED_CONTENT_TAB_UNPINNED_EVENT, onUnpinned);
    return () => window.removeEventListener(PINNED_CONTENT_TAB_UNPINNED_EVENT, onUnpinned);
  }, [initialTab]);
  // Codex new tab page: the chosen destination replaces the new tab in place.
  const newTabActions: NewTabAction[] = [
    { id: "sidechat", title: tr("侧边聊天"), keyboardShortcut: formatShortcutForDisplay(shortcutBindings.openSideChat), icon: <NewTabSideChatIcon {...sidebarIconProps} /> },
    { id: "diff", title: tr("变更"), keyboardShortcut: formatShortcutForDisplay(shortcutBindings.openReviewTab), icon: <NewTabChangesIcon {...sidebarIconProps} /> },
    { id: "terminal", title: tr("终端"), keyboardShortcut: formatShortcutForDisplay(shortcutBindings.terminal), icon: <NewTabTerminalIcon {...sidebarIconProps} /> },
    { id: "files", title: isEn ? "Files" : tr("文件"), keyboardShortcut: formatShortcutForDisplay(shortcutBindings.fileTree), icon: <NewTabFilesIcon {...sidebarIconProps} /> },
    ...(appMode === "code" && initialTab === undefined ? [{ id: "browse-directory", title: tr("浏览另一目录…"), menuOnly: true,
      icon: <NewTabFilesIcon {...sidebarIconProps} /> }] : []),
    { id: "browser", title: tr("浏览器"), isDefaultShortcut: false, keyboardShortcut: formatShortcutForDisplay(shortcutBindings.browserTab), icon: <BrowserLinkIcon {...sidebarIconProps} /> },
    { id: "bottom-terminal", title: tr("打开底部终端"), menuOnly: true, keyboardShortcut: formatShortcutForDisplay(shortcutBindings.bottomPanel), icon: <TerminalSquare {...sidebarIconProps} /> },
  ];
  const isConnected = useAppStore((s) => s.isConnected);
  const wsSessionId = getWebSocket()?.sessionId;
  // Narrow artifact signature selector: streaming text/tool deltas leave this
  // string unchanged so SidebarRight avoids re-rendering on every stream token.
  const artifactDigest = useAppStore((s) => {
    if (!visible) return "";
    let digest = "";
    const seen = new Set<string>();
    for (let i = s.messages.length - 1; i >= 0 && seen.size < 6; i -= 1) {
      const list = s.messages[i].artifacts;
      if (!list?.length) continue;
      for (let j = list.length - 1; j >= 0 && seen.size < 6; j -= 1) {
        const artifact = list[j];
        if ((artifact.kind !== "image" && artifact.kind !== "file") || seen.has(artifact.artifactId)) continue;
        seen.add(artifact.artifactId);
        digest += `${artifact.artifactId}\0${artifact.summary ?? ""}\0${artifact.url ?? ""}\0${artifact.source ?? ""}\0${artifact.mediaType ?? ""}\n`;
      }
    }
    return digest;
  });
  // Codex "在聊天中创建": files and images produced in this chat, newest first.
  const newTabArtifacts = useMemo<NewTabArtifact[]>(() => {
    if (!visible || !artifactDigest) return [];
    const activeOwner = !pendingConversationSwitchId ? (conversationId || undefined) : undefined;
    const seen = new Set<string>();
    return useAppStore.getState().messages.flatMap(message => message.artifacts ?? []).reverse()
      .filter(artifact => (artifact.kind === "image" || artifact.kind === "file") && !seen.has(artifact.artifactId) && Boolean(seen.add(artifact.artifactId)))
      .slice(0, 6).map(artifact => {
        const resolvedUrl = artifact.kind === "image"
          ? artifactResourceUrl({
              artifactId: artifact.artifactId,
              conversationId: activeOwner,
              sessionId: wsSessionId,
              source: "artifact",
              originalUrl: artifact.url,
              isConnected: isConnected && !pendingConversationSwitchId,
            })
          : undefined;
        return {
          artifactId: artifact.artifactId,
          title: artifact.summary || artifact.artifactId,
          kind: artifact.kind,
          mediaType: artifact.mediaType,
          url: resolvedUrl || undefined,
          generated: artifact.source === "image_generation",
        };
      });
  }, [artifactDigest, visible, conversationId, isConnected, pendingConversationSwitchId, wsSessionId]);
  const openNewTabArtifact = (artifact: NewTabArtifact, replaceNewTab = true) => {
    if (!openArtifactPreview({ artifactId: artifact.artifactId, name: artifact.title, kind: artifact.kind, mediaType: artifact.mediaType,
      conversationId: conversationId || undefined })) return;
    if (replaceNewTab) setOpenTabIds(current => current.filter(value => value !== "newtab"));
  };
  // 11550 p4D9.p opens Jlvt.C on contextmenu. Its panel-launcher actions
  // leave any existing new-tab page in place, unlike picking from that page.
  const openLauncherAction = (tab: StackTab) => {
    if (!tabFocusOwnerVisibleRef.current || tabScopeKeyRef.current !== tabScopeKey
      || useAppStore.getState().pendingConversationSwitchId) return;
    const hasTerminal = terminalPanelRef.current !== null;
    if (tab === "files" || tab === "browser" || tab === "terminal") {
      flushSync(() => {
        setLauncherAnchor(null);
        activateTab(tab);
      });
    } else activateTab(tab);
    if (tab === "browser") openNewBrowserTab();
    if (tab === "terminal" && hasTerminal) void terminalPanelRef.current?.create();
    if (tab === "sidechat") {
      suppressSideChatOpenFocusRef.current = false;
      requestSideChatComposerFocus();
    }
  };
  const launcherOrder: StackTab[] = gitWorkspace
    ? ["diff", "terminal", "browser", "files", "sidechat"]
    : ["files", "sidechat", "browser", "diff", "terminal"];
  const chooseNewTabAction = (id: string) => {
    if (id === "browse-directory") {
      void pickFilesBrowserDirectory().then(accepted => { if (accepted) chooseNewTabAction("files"); })
        .catch(error => pushToast(String(error), "error"));
      return;
    }
    if (id === "bottom-terminal") {
      const state = useAppStore.getState();
      state.setRightPanelExpanded(false);
      state.openBottomTab("terminal");
      return;
    }
    const tab = id as StackTab;
    const scope = tabScopeKeyRef.current;
    if (tab === "sidechat") {
      suppressSideChatOpenFocusRef.current = false;
      requestSideChatComposerFocus();
    }
    setOpenTabIds(current => current.includes(tab) ? current.filter(value => value !== "newtab")
      : current.map(value => value === "newtab" ? tab : value));
    setTabOrderByScope(previous => replaceScopedTabOrderKey(previous, scope, "newtab", tab));
    if (tab === "sidechat") useAppStore.getState().setRightStackTab("sidechat");
    // A retained blank tab focuses its address synchronously on a new request.
    // Commit the visible owner before dispatching it.
    if (tab === "browser") {
      flushSync(() => setActiveTab(tab));
      openNewBrowserTab();
    } else setActiveTab(tab);
  };
  const openNewTabFile = (file: { path: string; name: string }) => {
    const state = useAppStore.getState();
    const id = state.openWorkspaceFileTab(currentFileWorkspaceOwner(state), file.path, file.name);
    const tab = `file:${id}` as StackTab;
    const scope = tabScopeKeyRef.current;
    setOpenTabIds(current => current.includes(tab) ? current.filter(value => value !== "newtab")
      : current.map(value => value === "newtab" ? tab : value));
    setTabOrderByScope(previous => replaceScopedTabOrderKey(previous, scope, "newtab", tab));
    setActiveTab(tab);
  };
  const openNewTabUrl = (url: string) => {
    const accepted = parseLocalFileUrl(url) ? openLocalFileInBrowser(url, browserOwnerId(useAppStore.getState())) : openWebInBrowser(url);
    if (!accepted) return;
    const scope = tabScopeKeyRef.current;
    setOpenTabIds(current => current.includes("browser") ? current.filter(value => value !== "newtab")
      : current.map(value => value === "newtab" ? "browser" : value));
    setTabOrderByScope(previous => replaceScopedTabOrderKey(previous, scope, "newtab", "browser"));
    setActiveTab("browser");
  };
  // Codex 219529 eLmW.H: new-tab search suggests switching to open tabs and launching panel actions.
  const newTabSearchOpenTabs = orderedTabs
    .filter(tab => tab.panel.id !== "newtab")
    .map(tab => ({
      id: tab.key,
      title: customTabTitlesByScope[tabScopeKey]?.[tab.key] || tab.label,
      icon: tab.panel.icon,
    }));
  const newTabSearchActions = newTabActions
    .filter(action => !action.menuOnly && !openTabIds.includes(action.id as StackTab))
    .map(action => ({ id: action.id, title: action.title, icon: action.icon }));
  const selectNewTabSearchAction = (id: string) => {
    if (!tabFocusOwnerVisibleRef.current || tabScopeKeyRef.current !== tabScopeKey
      || useAppStore.getState().pendingConversationSwitchId) return;
    chooseNewTabAction(id);
  };
  const switchNewTabToOpenTab = (key: string) => {
    if (!tabFocusOwnerVisibleRef.current || tabScopeKeyRef.current !== tabScopeKey
      || useAppStore.getState().pendingConversationSwitchId) return;
    const frame = orderedTabs.find(tab => tab.key === key);
    if (!frame) return;
    const scope = tabScopeKeyRef.current;
    setOpenTabIds(current => current.includes(frame.panel.id)
      ? current.filter(id => id !== "newtab")
      : current.map(id => id === "newtab" ? frame.panel.id : id));
    setTabOrderByScope(previous => replaceScopedTabOrderKey(previous, scope, "newtab", key));
    const isExternalNative = Boolean(frame.nativeId && (frame.panel.id === "browser" || frame.panel.id === "terminal"));
    if (isExternalNative && frame.panel.id === "browser") {
      browserPanelRef.current?.activate(frame.nativeId!);
      return;
    }
    clearSideChatComposerFocus();
    if (frame.panel.id === "sidechat") {
      suppressSideChatOpenFocusRef.current = true;
      if (frame.nativeId) useAppStore.setState({ activeSideChatId: frame.nativeId });
    }
    activateTab(frame.panel.id);
    if (isExternalNative && frame.panel.id === "terminal" && frame.nativeId) {
      useAppStore.getState().setActiveTerminalSession(frame.nativeId);
    }
  };

  const blurRightPanelFocus = () => {
    // The close control lives inside the panel. Blur it before the next render
    // marks the aside aria-hidden; otherwise Chromium retains focus in a
    // hidden subtree and reports a real accessibility violation.
    const active = document.activeElement;
    if (active instanceof HTMLElement && (sidebarRef.current?.contains(active) || titlebar?.contains(active))) {
      active.blur();
    }
  };
  const closeRightPanel = () => {
    blurRightPanelFocus();
    useAppStore.getState().setRightPanelOpen(false);
  };

  useLayoutEffect(() => {
    if (initialTab !== undefined || activeTab !== "files" || !ownerVisible || !rightPanelOpen || !reuseCodeExplorer) return;
    blurRightPanelFocus();
    reuseCodeExplorerForFiles();
  }, [activeTab, initialTab, ownerVisible, reuseCodeExplorer, rightPanelOpen]);

  const returnToCodeMainChat = () => {
    closeRightPanel();
    setCodeMainChatVisible(true);
    const scope = fileWorkspaceScope(useAppStore.getState());
    requestAnimationFrame(() => {
      if (fileWorkspaceScope(useAppStore.getState()) !== scope) return;
      const composer = getActiveComposerPromptInput();
      if (composer?.isPrimaryComposer) composer.input.focus({ preventScroll: true });
    });
  };

  useLayoutEffect(() => {
    if (!ownerVisible) blurRightPanelFocus();
  }, [ownerVisible, titlebar]);

  useLayoutEffect(() => {
    if (!sidebarRef.current) return;
    (sidebarRef.current as HTMLElement & { inert: boolean }).inert = !ownerVisible;
  }, [ownerVisible]);


  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (embedded || event.button !== 0 || resizeCleanupRef.current) return;
    event.preventDefault();
    const handle = event.currentTarget;
    const pointerId = event.pointerId;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    const previouslyDragging = document.body.classList.contains("layout-dragging");
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    let nextWidth = startWidth;
    let didMove = false;
    let frame: number | null = null;
    const widthAt = (clientX: number) => boundWidth(startWidth + startX - clientX);
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId || (!didMove && moveEvent.clientX === startX)) return;
      didMove = true;
      nextWidth = widthAt(moveEvent.clientX);
      if (frame === null) frame = requestAnimationFrame(() => {
        frame = null;
        setRightSidebarWidth(nextWidth, { mainContentWidth, persist: false });
      });
    };
    const cleanup = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      handle.removeEventListener("lostpointercapture", finishResize);
      if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      if (!previouslyDragging) document.body.classList.remove("layout-dragging");
      setIsResizing(false);
      resizeCleanupRef.current = null;
    };
    const finishResize = (event?: PointerEvent) => {
      if (event?.pointerId != null && event.pointerId !== pointerId) return;
      if (didMove) setRightSidebarWidth(nextWidth, { mainContentWidth });
      cleanup();
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== pointerId) return;
      if (upEvent.type === "pointerup") nextWidth = widthAt(upEvent.clientX);
      finishResize();
    };
    resizeCleanupRef.current = cleanup;
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    document.body.classList.add("layout-dragging");
    setIsResizing(true);
    handle.setPointerCapture(pointerId);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    handle.addEventListener("lostpointercapture", finishResize);
  };

  const resetSidebarWidth = () => {
    if (embedded) return;
    setRightSidebarWidth(defaultSidebarWidth, { mainContentWidth });
  };
  const handleResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = 10;
    let nextWidth: number | null = null;
    if (event.key === "ArrowLeft") nextWidth = sidebarWidth + step;
    else if (event.key === "ArrowRight") nextWidth = sidebarWidth - step;
    else if (event.key === "Home") nextWidth = effectiveResizeMin;
    else if (event.key === "End") nextWidth = effectiveResizeMax;
    if (nextWidth == null) return;
    event.preventDefault();
    event.stopPropagation();
    setRightSidebarWidth(boundWidth(nextWidth), { mainContentWidth });
  };

  const panelSizeStyle = {
    "--right-sidebar-width": `${sidebarWidth}px`,
    "--right-panel-pixel": `${1 / pixelScale}px`,
  } as React.CSSProperties;
  const addTabLabel = tr(activeTab === "terminal" ? "新建终端" : "新标签页");
  const fullViewLabel = formatMessage({ id: expanded ? "threadWorkspace.layout.exitFullView" : "threadWorkspace.layout.enterFullView" });
  const panelHeader = (
      <div className="mc-sidebar-right-header" data-full-view={expanded || undefined} data-collapsed={titlebar && !ownerVisible || undefined}
        // Codex lixQ.X also retires the portaled content controls independently
        // of the retained panel body. See NOTICE.source-right-panel-visibility.
        aria-hidden={!ownerVisible || undefined} {...(!ownerVisible ? { inert: "" } : {})}
        style={titlebar ? panelSizeStyle : undefined}>
        {(expanded || (appMode === "code" && !embedded && initialTab === undefined)) && <button
          type="button"
          className="mc-sidebar-return-chat"
          aria-label={tr("返回主聊天")}
          title={tr("返回主聊天")}
          onClick={() => appMode === "code" && initialTab === undefined ? returnToCodeMainChat() : setRightPanelExpanded(false)}
        ><MessageCircle size={15} /><span>{expanded ? mainConversationTitle : tr("主聊天")}</span></button>}
        <PanelTabStrip key={tabScopeKey} ref={tabListRef} scope={tabScopeKey} label={formatMessage({ id: "threadWorkspace.tabList" })}
          dragging={draggingTab} reducedMotion={reducedMotion} tabs={orderedTabs.map(({ panel: t, nativeId, key, label }) => {
            const isExternalNative = Boolean(nativeId && (t.id === "browser" || t.id === "terminal"));
            const isSideChatNative = Boolean(nativeId && t.id === "sidechat");
            const isTabActive = t.id === activeTab && (!nativeId || Boolean(nativeTabActive({ key, panel: t, nativeId, label })));
            const unreadCount = isSideChatNative ? sideChatUnreadCounts[nativeId!] ?? 0 : 0;
            const tabBadge = unreadCount > 0 ? String(unreadCount) : t.badge;
            const isPinnedTab = pinnedKeys.includes(key);
            const displayLabel = customTabTitlesByScope[tabScopeKey]?.[key] || label;
            const onActivate = () => {
              if (isExternalNative && t.id === "browser") {
                browserPanelRef.current?.activate(nativeId!);
                return;
              }
              if (isSideChatNative) useAppStore.setState({ activeSideChatId: nativeId! });
              activateTab(t.id);
              if (isExternalNative && t.id === "terminal") useAppStore.getState().setActiveTerminalSession(nativeId!);
            };
            return {
            key, active: isTabActive, minWidth: Math.max(renameFor(key) ? 160 : 90, 90 + (tabActionWidths[key] ?? 0)),
            className: isExternalNative ? t.id === "browser" ? "mc-sidebar-browser-tab-host" : "mc-terminal-tab-host" : undefined,
            render: disabled => isExternalNative ? t.id === "browser"
              ? <BrowserTab tab={browserTabs.find(tab => tab.id === nativeId)!} selected={activeTab === "browser" && Boolean(browserTabs.find(tab => tab.id === nativeId)?.active)}
                  shared disabled={disabled} titleOverride={displayLabel} rename={disabled ? undefined : renameFor(key)}
                  onActionsWidthChange={width => setTabActionWidths(previous => previous[key] === width ? previous : { ...previous, [key]: width })} interactions={tabInteractions(key, onActivate)} onActivate={onActivate} onClose={() => void closeSharedTabs([key])}
                  onToggleAudioMute={() => void browserPanelRef.current?.toggleMute?.(nativeId!)} />
              : <TerminalTab tab={terminalTabs.find(tab => tab.id === nativeId)!} selected={activeTab === "terminal" && Boolean(terminalTabs.find(tab => tab.id === nativeId)?.active)}
                  shared disabled={disabled} titleOverride={displayLabel} rename={disabled ? undefined : renameFor(key)} tabIdPrefix="right-terminal-tab" panelId="right-panel-terminal" interactions={tabInteractions(key, onActivate)}
                  onActivate={onActivate} onClose={() => void closeSharedTabs([key])} />
              : (
              <div
                {...tabInteractions(key, onActivate)}
                className="mc-sidebar-right-tab-frame"
                data-active={isTabActive ? "true" : "false"}
                data-pinned={isPinnedTab ? "true" : undefined}
                data-sidebar-tab-frame={t.id}
                data-sidechat-id={isSideChatNative ? nativeId : undefined}
                data-sidechat-unread={unreadCount > 0 ? "true" : undefined}
              >
                {!disabled && renameFor(key) && <PanelTabRename icon={t.icon} rename={renameFor(key)!} label={formatMessage({ id: "codex.tabs.renameTitleAriaLabel", defaultMessage: isEn ? "Tab title" : "标签页标题" })} />}
                <button
                  hidden={!disabled && Boolean(renameFor(key))}
                  type="button"
                  role="tab"
                  disabled={disabled}
                  id={isSideChatNative ? `right-tab-sidechat-${nativeId}` : `right-tab-${t.id}`}
                  aria-selected={isTabActive}
                  aria-keyshortcuts="Delete"
                  tabIndex={isTabActive ? 0 : -1}
                  aria-controls={`right-panel-${t.id}`}
                  data-sidebar-tab={t.id}
                  data-sidechat-id={isSideChatNative ? nativeId : undefined}
                  onClick={onActivate}
                  onKeyDown={event => {
                    if (event.key !== "F2" || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
                    event.preventDefault();
                    event.stopPropagation();
                    beginTabRename(key);
                  }}
                  title={displayLabel}
                  aria-label={t.id === "files" ? formatMessage({ id: "thread.sidePanel.openFile", defaultMessage: "Files" }) : tr("打开{label}", { label: displayLabel })}
                  className="mc-sidebar-right-tab"
                >
                  {isPinnedTab && <Pin size={11} aria-hidden="true" style={{ flexShrink: 0, opacity: 0.8 }} />}
                  <PanelTabContent icon={t.icon} title={displayLabel} trailingContent={tabBadge && (
                    <span
                      className="mc-sidebar-tab-badge"
                      aria-label={unreadCount > 0 ? (isEn ? `${unreadCount} unread response` : `${unreadCount} 条未读回复`) : undefined}
                      title={unreadCount > 0 ? (isEn ? `${unreadCount} unread response` : `${unreadCount} 条未读回复`) : undefined}
                    >
                      {tabBadge}
                    </span>
                  )} />
                </button>
                {!renameFor(key) && (
                  <PanelTabCloseButton
                    data-app-shell-tab-close-button={true}
                    disabled={disabled}
                    title={formatMessage({ id: "codex.tabs.closeNamed", defaultMessage: isEn ? "Close {title} tab" : "关闭{title}标签页" }, { title: label })}
                    aria-label={formatMessage({ id: "codex.tabs.closeNamed", defaultMessage: isEn ? "Close {title} tab" : "关闭{title}标签页" }, { title: label })}
                    onClose={() => {
                      if (pinnedKeys.includes(key)) void closeSharedTabs([key]);
                      else if (isSideChatNative) void closeSideChatTab(nativeId!);
                      else closeOpenTab(t.id);
                    }}
                  />
                )}
              </div>
            ),
            };
          })} actions={tabsOverflow => <>
            {/* Codex 49173 lVuL → FGgR → L9Cy: a clipped workspace row scrolls
                through the fade. Only the Code workbench has a panel chooser. */}
            {appMode === "code" && tabsOverflow && <button
              data-panel-tab-overflow
              type="button"
              className="mc-sidebar-right-action mc-icon-button"
              aria-label={tr("已打开的面板")}
              title={tr("已打开的面板")}
              aria-haspopup="menu"
              aria-expanded={openedPanelAnchor !== null}
              onClick={(event) => {
                const trigger = event.currentTarget;
                setOpenedPanelAnchor((anchor) => anchor ? null : trigger);
              }}
            ><ChevronDown size={15} /></button>}
            <HeaderShortcutTip title={addTabLabel} bindings={activeTab === "terminal" ? shortcutBindings.terminal : shortcutBindings.browserTab} delayDuration={250}>
              <button
                type="button"
                onClick={() => { setLauncherAnchor(null); setOpenedPanelAnchor(null); if (activeTab === "terminal") void terminalPanelRef.current!.create(); else activateTab("newtab"); }}
                onContextMenu={event => {
                  event.preventDefault();
                  event.stopPropagation();
                  if (pendingConversationSwitchId) return;
                  setOpenedPanelAnchor(null);
                  setTabMenu(null);
                  setLauncherAnchor(event.currentTarget);
                }}
                disabled={activeTab === "terminal" && !terminalPanelRef.current}
                aria-label={addTabLabel}
                aria-haspopup="menu"
                aria-expanded={launcherAnchor !== null}
                className="mc-sidebar-right-action mc-sidebar-right-action-add mc-icon-button mc-panel-toolbar-button"
              >
                <NewTabIcon />
              </button>
            </HeaderShortcutTip>
          </>} />
        <div className="mc-sidebar-right-actions" data-testid="right-sidebar-actions">
          {canExpand && <HeaderShortcutTip title={fullViewLabel} bindings={shortcutBindings.showWorkspaceTabView} delayDuration={250}>
            <button
              type="button"
              className="mc-sidebar-right-action mc-sidebar-right-action-expand mc-icon-button mc-panel-toolbar-button"
              aria-label={fullViewLabel}
              aria-pressed={expanded}
              onClick={() => setRightPanelExpanded(!expanded)}
            >{expanded ? <><RestorePanelCorners size={16} aria-hidden="true" />{fullViewLabel}</> : <ExpandPanelCorners size={16} aria-hidden="true" />}</button>
          </HeaderShortcutTip>}
          {!embedded && !closeInTitlebar && (
            <button
            type="button"
            onClick={closeRightPanel}
            title={tr("关闭面板")}
            aria-label={tr("关闭右侧栏")}
            className="mc-sidebar-right-action mc-icon-button"
          >
              <PanelRightClose size={16} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
  );

  return (
    <aside
      ref={sidebarRef}
      id="workbench-right-sidebar"
      className="mc-sidebar-right relative flex flex-col"
      data-embedded={embedded ? "true" : "false"}
      data-expanded={expanded ? "true" : "false"}
      data-open={ownerVisible ? "true" : "false"}
      data-titlebar-tabs={titlebar ? "true" : undefined}
      aria-hidden={!ownerVisible}
      style={{
        ...panelSizeStyle,
        position: "relative",
        alignSelf: "stretch",
        margin: 0,
        zIndex: embedded ? undefined : "var(--z-content)",
        display: "flex",
        flexDirection: "column",
        overflow: "visible",
        width: sidebarWidthStyle,
        minWidth: 0,
        flex: expanded || embedded ? "1 1 auto" : "0 0 var(--right-panel-visible-width, auto)",
        background: "var(--surface-base)",
        border: 0,
        borderRadius: 0,
        boxShadow: "none",
        visibility: embedded || rightPanelOpen ? "visible" : "hidden",
        pointerEvents: embedded || rightPanelOpen ? "auto" : "none",
      } as React.CSSProperties}
    >
      {!embedded && !expanded && (ownerVisible || isResizing) && (
        <div
          className="mc-sidebar-right-resize-handle"
          data-resizing={isResizing || undefined}
          role="separator"
          aria-orientation="vertical"
          aria-label={tr("调整右侧栏宽度")}
          aria-valuemin={effectiveResizeMin}
          aria-valuemax={effectiveResizeMax}
          aria-valuenow={sidebarWidth}
          aria-valuetext={tr("{count} 像素", { count: Math.round(sidebarWidth) })}
          tabIndex={0}
          title={tr("调整侧栏宽度")}
          onPointerDown={startResize}
          onDoubleClick={resetSidebarWidth}
          onKeyDown={handleResizeKeyDown}
          onFocus={(event) => setResizeFocusVisible(event.currentTarget.matches(":focus-visible"))}
          onBlur={() => setResizeFocusVisible(false)}
          style={{ ...resizeHandleStyle, anchorName: resizeAnchorName } as React.CSSProperties}
        >
          {createPortal(<div className="mc-sidebar-right-resize-boundary">
            <div className="mc-sidebar-right-resize-overlay"
              data-resizing={isResizing || undefined} data-focus-visible={resizeFocusVisible || undefined}
              style={{ positionAnchor: resizeAnchorName } as React.CSSProperties}>
              <div className="mc-sidebar-right-resize-target" aria-hidden="true" data-resizing={isResizing || undefined}>
                <div className="mc-sidebar-right-resize-line" />
              </div>
            </div>
          </div>, document.body)}
        </div>
      )}
      <div className="mc-sidebar-right-content">
      <div className="mc-sidebar-right-inner" style={{ width: expanded || embedded ? "100%" : `${sidebarWidth}px` }}>
      {titlebar ? createPortal(panelHeader, titlebar) : panelHeader}
      {ownerVisible && launcherAnchor && !pendingConversationSwitchId && <ContextMenu
        position={{ x: 0, y: 0 }} anchor={launcherAnchor} returnFocusTo={launcherAnchor} align="start"
        ariaLabel={addTabLabel} compactDropdown="pointer" className="mc-panel-tab-launcher"
        onClose={() => setLauncherAnchor(null)}
        items={[
          ...launcherOrder.flatMap(tab => {
            if ((tab === "files" || tab === "terminal") && !workingDirectory) return [];
            if (tab === "sidechat" && !conversationId) return [];
            if (tab === "diff" && !gitWorkspace && !gitChangeCount) return [];
            const action = newTabActions.find(candidate => candidate.id === tab);
            return action ? [{ id: tab, label: action.title, icon: action.icon, shortcut: action.keyboardShortcut,
              onClick: () => openLauncherAction(tab) }] : [];
          }),
          ...(newTabArtifacts.length ? [
            { label: "", separator: true },
            { label: isEn ? "Suggested" : tr("推荐"), sectionHeader: true },
            ...newTabArtifacts.map(artifact => ({
              id: `artifact:${artifact.artifactId}`, label: artifact.title,
              icon: <Suspense fallback={<FileText size={16} />}><LazyLauncherPreview artifact={artifact} compact /></Suspense>,
              onClick: () => openNewTabArtifact(artifact, false),
            })),
          ] : []),
        ]}
      />}
      {ownerVisible && appMode === "code" && openedPanelAnchor && <ContextMenu
        position={{ x: 0, y: 0 }} anchor={openedPanelAnchor} returnFocusTo={openedPanelAnchor} side="bottom" align="end"
        onClose={() => setOpenedPanelAnchor(null)}
        items={orderedTabs.map((tab) => ({
          label: `${tab.label}${activeTab === tab.panel.id && (!tab.nativeId || nativeTabActive(tab)) ? tr(" · 当前") : ""}`,
          icon: tab.panel.icon,
          onClick: () => activateSharedTab(tab.key),
        }))}
      />}
      {ownerVisible && tabMenu && tabMenuFrame && (() => {
        const frame = tabMenuFrame;
        const file = frame.panel.id.startsWith("file:") ? workspaceFileTabs.find(tab => `file:${tab.id}` === frame.panel.id) : undefined;
        const isBrowserTab = frame.panel.id === "browser" && Boolean(frame.nativeId);
        const browserTabInfo = isBrowserTab ? browserPanelRef.current?.getTab?.(frame.nativeId!) : null;
        const isPinned = pinnedKeys.includes(frame.key);
        const eligible = orderedTabs.filter(tab => !pinnedKeys.includes(tab.key));
        const others = eligible.filter(tab => tab.key !== frame.key).map(tab => tab.key);
        const right = orderedTabs.slice(orderedTabs.indexOf(frame) + 1).filter(tab => !pinnedKeys.includes(tab.key)).map(tab => tab.key);
        const close = () => { void closeSharedTabs([frame.key]); };
        const closeOthers = () => { void closeSharedTabs(others, { kind: "others", anchor: frame.key }); };
        const closeRight = () => { void closeSharedTabs(right, { kind: "right", anchor: frame.key }); };
        const closeIcon = <CloseTabIcon size={16} aria-hidden="true" />;
        const closeAllItem = {
          label: formatMessage({ id: "codex.tabs.contextMenu.closeAllTabs", defaultMessage: "Close all tabs" }),
          disabled: orderedTabs.length <= 1 || eligible.length === 0,
          icon: closeIcon,
          onClick: () => { void closeSharedTabs(eligible.map(tab => tab.key), { kind: "all", anchor: frame.key }); },
        };
        const closeItems = [
          { label: formatMessage({ id: "codex.tabs.contextMenu.close", defaultMessage: isEn ? "Close" : "关闭" }), menuShortcut: "W", icon: closeIcon, onClick: close },
          { label: formatMessage({ id: "codex.tabs.contextMenu.closeOtherTabs", defaultMessage: isEn ? "Close other tabs" : "关闭其他标签页" }), menuShortcut: "O", icon: closeIcon, disabled: !others.length, onClick: closeOthers },
          { label: formatMessage({ id: "codex.tabs.contextMenu.closeTabsToTheRight", defaultMessage: "Close tabs to the right" }), icon: closeIcon, disabled: !right.length, onClick: closeRight },
          closeAllItem,
        ];
        const renameTab = () => beginTabRename(frame.key);
        const pinItem = {
          label: formatMessage({
            id: isPinned ? "codex.tabs.contextMenu.unpinFromSidebar" : "codex.tabs.contextMenu.pinToSidebar",
            defaultMessage: isPinned
              ? (isEn ? "Unpin from sidebar" : "从侧边栏取消置顶")
              : (isEn ? "Pin to sidebar" : "置顶到侧边栏"),
          }),
          menuShortcut: "P",
          icon: isPinned ? <UnpinTabIcon aria-hidden="true" /> : <PinTabIcon aria-hidden="true" />,
          onClick: () => {
            const nextPinned = !isPinned;
            togglePinTabKey(tabScopeKey, frame.key, nextPinned);
            if (file) useAppStore.getState().pinWorkspaceFileTab(file.id, nextPinned);
          },
        };
        const renameItem = {
          label: isEn ? "Rename…" : "重命名…",
          icon: <RenameTabIcon aria-hidden="true" />,
          onClick: renameTab,
        };
        const insertBrowserTab = (command: "duplicate" | "newTabRight") => {
          if (!frame.nativeId || tabScopeKeyRef.current !== tabScopeKey) return;
          const id = browserPanelRef.current?.[command]?.(frame.nativeId);
          if (!id) return;
          // The strip may interleave manually ordered browser, file and terminal tabs.
          const keys = orderedTabs.map(tab => tab.key);
          keys.splice(keys.indexOf(frame.key) + 1, 0, "browser:" + id);
          setTabOrderByScope(previous => setScopedTabOrder(previous, tabScopeKey, keys));
          activateTab("browser");
        };
        // Codex oHIl.B wraps the browser tab actions with pin and close groups.
        // Read the URL again on selection in case the page navigated while open.
        const currentBrowserUrl = () => browserPanelRef.current?.getTab?.(frame.nativeId!)?.url;
        const canCopyUrl = (url?: string): url is string => !!url && URL.canParse(url) && !url.startsWith("about:blank");
        const browserMenuItems = isBrowserTab && frame.nativeId ? [
          pinItem,
          { label: "", separator: true },
          {
            label: isEn ? "New tab to the right" : "在右侧打开新标签页",
            icon: <NewTabRightIcon aria-hidden="true" />, menuShortcut: "T",
            onClick: () => insertBrowserTab("newTabRight"),
          },
          {
            label: isEn ? "Reload" : "重新加载",
            icon: <RefreshCw size={16} aria-hidden="true" />, menuShortcut: "R",
            onClick: () => { void browserPanelRef.current?.reload?.(frame.nativeId!); },
          },
          {
            label: isEn ? "Duplicate" : "复制标签页",
            icon: <DuplicateTabIcon aria-hidden="true" />, menuShortcut: "D",
            onClick: () => insertBrowserTab("duplicate"),
          },
          ...(canCopyUrl(browserTabInfo?.url) ? [{
            label: isEn ? "Copy URL" : "复制 URL",
            icon: <CopyUrlIcon aria-hidden="true" />, menuShortcut: "C",
            onClick: () => {
              const url = currentBrowserUrl();
              if (canCopyUrl(url)) void copyText(url, isEn ? "URL" : "网址");
            },
          }] : []),
          ...(browserTabInfo?.url ? [{
            label: isEn ? "Open in external browser" : "在外部浏览器中打开",
            icon: <OpenExternalTabIcon aria-hidden="true" />,
            onClick: () => {
              const url = currentBrowserUrl();
              if (url) void openExternal(url);
            },
          }] : []),
          { label: "", separator: true },
          { ...renameItem, label: isEn ? "Rename" : "重命名", menuShortcut: "E" },
          ...(browserTabInfo?.url && !browserTabInfo.isSuspended ? [{
            label: browserTabInfo.muted
              ? (isEn ? "Unmute tab" : "取消标签页静音")
              : (isEn ? "Mute tab" : "将标签页静音"),
            icon: browserTabInfo.muted ? <SpeakerSoundWaveIcon size={16} aria-hidden="true" /> : <MuteTabIcon aria-hidden="true" />,
            menuShortcut: "M",
            onClick: () => { void browserPanelRef.current?.toggleMute?.(frame.nativeId!); },
          }] : []),
          // 49173 oHIl.B places native workspace transfers before Close.
          ...(browserPanelRef.current?.detach ? [
            { label: "", separator: true },
            {
              label: isEn ? "Move to new window" : "移至新窗口",
              icon: <MoveToWindowIcon aria-hidden="true" />,
              disabled: !browserTabInfo?.canDetach,
              onClick: () => {
                if (tabScopeKeyRef.current === tabScopeKey) void browserPanelRef.current?.detach?.(frame.nativeId!);
              },
            },
          ] : []),
          { label: "", separator: true },
          ...closeItems,
        ] : null;
        return <DesktopContextMenu menuShortcuts anchor={tabMenu.anchor} position={tabMenu}
          ariaLabel={tr("标签页操作")} onClose={() => setTabMenu(null)} items={file ? [
          ...workspaceFileTabMenuItems(file, tr, {
            includePin: false,
            close, closeOthers, closeRight, otherCount: others.length, rightCount: right.length,
            move: pane => { useAppStore.getState().moveWorkspaceFileTab(file.id, pane); if (pane === "left") closeOpenTab(frame.panel.id, false); },
          }),
          { label: "", separator: true },
          pinItem,
          renameItem,
          closeAllItem,
        ] : browserMenuItems ?? [
          pinItem,
          renameItem,
          { label: "", separator: true },
          ...closeItems,
        ]} />;
      })()}
      {openedTabs.filter(({ id }) => !id.startsWith("automation:")).map(({ id: panelTab }) => <div
        key={panelTab}
        className="mc-sidebar-panel-view flex-1 overflow-hidden text-sm flex flex-col"
        id={`right-panel-${panelTab}`}
        role="tabpanel"
        tabIndex={-1}
        aria-labelledby={panelTab === "browser" ? `right-browser-tab-${browserTabs.find(tab => tab.active)?.id}`
          : panelTab === "terminal" && terminalTabs.length ? `right-terminal-tab-${terminalTabs.find(tab => tab.active)?.id}`
          : panelTab === "sidechat" && resolvedActiveSideChatId ? `right-tab-sidechat-${resolvedActiveSideChatId}` : `right-tab-${panelTab}`}
        hidden={activeTab !== panelTab}
        style={{ display: activeTab === panelTab ? "flex" : "none" }}
      >
        <div className="panel-content-wrapper" style={{ minHeight: 0, minWidth: 0, overflow: "hidden" }}>
          <PanelVisibilityContext.Provider value={ownerVisible && activeTab === panelTab}>
          {panelTab.startsWith("sources:") && <Suspense fallback={<PanelSkeleton kind="inspector" />}>
            <LazySourcesTab conversationId={panelTab.slice("sources:".length)} active={ownerVisible && activeTab === panelTab} />
          </Suspense>}
          {panelTab.startsWith("mcp-app:") && <McpAppPanelSlot id={panelTab.slice("mcp-app:".length)} />}
          {panelTab.startsWith("plan:") && (
            <Suspense fallback={<PanelSkeleton kind="inspector" />}>
              <LazyProposedPlanSidePanel
                planKey={panelTab.slice("plan:".length)}
                onClose={() => closeOpenTab(panelTab)}
              />
            </Suspense>
          )}
          {panelTab.startsWith("file:") && <Suspense fallback={<PanelSkeleton kind="preview" />}><LazyFileViewerPanel tabId={panelTab.slice(5)} active={ownerVisible && activeTab === panelTab} /></Suspense>}
          {panelTab === "sidechat" && <Suspense fallback={<PanelSkeleton kind="preview" />}>
            <LazySideChatPanel active={ownerVisible && activeTab === "sidechat" && (sideChatOpen || ownedSideChats.length > 0 || initialTab === "sidechat")} />
          </Suspense>}
          {panelTab === "preview" && (
            <ChunkErrorBoundary>
              <Suspense fallback={<PanelSkeleton kind="preview" />}>
                <SafeBoundary fallback={<PanelErrorFallback panelName={tr("预览")} />}>
                  <LazyPreviewPanel />
                </SafeBoundary>
              </Suspense>
            </ChunkErrorBoundary>
          )}
          {panelTab === "browser" && (
            <ChunkErrorBoundary>
              <Suspense fallback={<PanelSkeleton kind="browser" />}>
                <SafeBoundary fallback={<PanelErrorFallback panelName={tr("浏览器")} />}>
                  <LazyBrowserPanel ref={browserPanelRef} externalTabs tabDrag={browserDrag} onTabsChanged={setBrowserTabs} onTabClosed={(id, active) => nativeTabClosed("browser", id, active)} onLastTabClosed={() => closeOpenTab("browser")} />
                </SafeBoundary>
              </Suspense>
            </ChunkErrorBoundary>
          )}
          {panelTab === "terminal" && (embedded || rightPanelOpen) && <Suspense fallback={<PanelSkeleton kind="terminal" />}>
            <LazyTerminalPanel ref={terminalPanelRef} visible={ownerVisible && activeTab === "terminal"} hostLocation="right" externalTabs
              tabIdPrefix="right-terminal-tab" panelId="right-panel-terminal"
              onTabsChanged={setTerminalTabs} onActivateTab={() => activateTab("terminal")}
              onTabClosed={(id, active) => nativeTabClosed("terminal", id, active)} onLastTabClosed={() => closeOpenTab("terminal")} />
          </Suspense>}
          {panelTab === "files" && <Suspense fallback={<PanelSkeleton kind="inspector" />}><LazyFilesPanel active={ownerVisible && activeTab === "files"}
            reuseCodeExplorer={initialTab === undefined && reuseCodeExplorer} /></Suspense>}
          {panelTab === "newtab" && (
            <Suspense fallback={<PanelSkeleton kind="preview" />}>
              <LazyNewTabPage actions={newTabActions} onSelect={chooseNewTabAction} artifacts={newTabArtifacts} onOpenArtifact={openNewTabArtifact}
                active={ownerVisible && activeTab === "newtab"} onOpenFile={openNewTabFile} onOpenUrl={openNewTabUrl}
                openTabs={newTabSearchOpenTabs} onSwitchTab={switchNewTabToOpenTab}
                searchActions={newTabSearchActions} onSelectSearchAction={selectNewTabSearchAction} />
            </Suspense>
          )}
          {panelTab === "goal" && goalsEnabled && <Suspense fallback={<PanelSkeleton kind="inspector" />}><LazyGoalPanel key={conversationId || ""}
            active={ownerVisible && activeTab === "goal"} onClose={closeGoalEditor} /></Suspense>}
          {panelTab === "tasks" && <Suspense fallback={<PanelSkeleton kind="tasks" />}><ScrollablePanel><LazyActivityTab /></ScrollablePanel></Suspense>}
          {panelTab === "diff" && (
            <ChunkErrorBoundary>
              <Suspense fallback={<PanelSkeleton kind="diff" />}>
                <SafeBoundary fallback={<PanelErrorFallback panelName={tr("变更")} />}>
                  <LazyDiffPanel readerOwnerId={`changes:${draftWindowOwnerId()}`} />
                </SafeBoundary>
              </Suspense>
            </ChunkErrorBoundary>
          )}
          {panelTab === "subagents" && (
            <ChunkErrorBoundary>
              <Suspense fallback={<PanelSkeleton kind="subagents" />}>
                <div style={{ display: "flex", flex: 1, minHeight: 0, minWidth: 0, overflow: "hidden" }}><LazySubagentsTab /></div>
              </Suspense>
            </ChunkErrorBoundary>
          )}
          {panelTab === "artifacts" && <Suspense fallback={<PanelSkeleton kind="artifacts" />}><ScrollablePanel><LazyArtifactsTab /></ScrollablePanel></Suspense>}
          {panelTab === "inspector" && <Suspense fallback={<PanelSkeleton kind="inspector" />}><ScrollablePanel><LazyInspectorTab /></ScrollablePanel></Suspense>}
          {panelTab === "diagnostics" && debugAllowed && <Suspense fallback={<PanelSkeleton kind="diagnostics" />}><ScrollablePanel><LazyDiagnosticsTab /></ScrollablePanel></Suspense>}
          </PanelVisibilityContext.Provider>
        </div>
      </div>)}
      {automationEditors.filter(editor => mountedAutomationEditors.current.has(editor.id)).map(editor => {
        const panelTab = `automation:${editor.id}`;
        const active = editor.open && editor.owner.id === conversationId && activeTab === panelTab;
        return <div key={panelTab} className="mc-sidebar-panel-view flex-1 overflow-hidden text-sm flex flex-col" tabIndex={-1}
          id={`right-panel-${panelTab}`} role="tabpanel" aria-labelledby={`right-tab-${panelTab}`} hidden={!active}
          style={{ display: active ? "flex" : "none" }}>
          <Suspense fallback={<PanelSkeleton kind="inspector" />}>
            <LazySchedulerTab editor={editor} active={ownerVisible && active} onClose={() => closeOpenTab(panelTab as StackTab)} />
          </Suspense>
        </div>;
      })}
      </div>
      </div>
    </aside>
  );
});

// ── Styles ─────────────────────────────────────────────────────

const resizeHandleStyle: React.CSSProperties = {
  position: "absolute",
  bottom: 0,
  // The document overlay is anchored to this centered separator.
  left: 0,
  width: 16,
  transform: "translateX(-50%)",
  pointerEvents: "none",
  cursor: "col-resize",
  zIndex: 40,
  background: "transparent",
  touchAction: "none",
};
