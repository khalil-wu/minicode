import { Tip } from "../components/Tooltip";
import { useI18n } from "../i18n";
import { formatShortcutForDisplay } from "../lib/keyboard-shortcuts";
import { createSourceIconFactory } from "../lib/source-icon";
import "./BrowserAnnotationButton.css";

// Codex 49173 webview.asar, 853387.958d54e856.js JMlj → A2SN.a, secondary.
const AnnotationIcon = createSourceIconFactory({
  "cursor-frame-light-16": {
    viewBox: "0 0 16 16",
    body: '<path fill-rule="evenodd" clip-rule="evenodd" d="M7.8625 9.3125c-0.2875-0.9 0.575-1.75 1.475-1.4375l5.025 1.75c0.975 0.3375 1.0375 1.7 0.0875 2.125l-1.825 0.825c-0.025 0.0125-0.0375 0.025-0.05 0.05l-0.95 1.9c-0.45 0.9125-1.8 0.8125-2.1125-0.1625l-1.65-5.05zM8.9875 8.8625c-0.075-0.025-0.15 0.05-0.125 0.125l1.65 5.05c0.0125 0.025 0.025 0.0375 0.025 0.05 0.0125 0.0125 0.0375 0.0125 0.0625 0.0125 0.0125 0 0.0375 0 0.05 0 0.0125-0.0125 0.025-0.025 0.0375-0.05l0.95-1.9c0.125-0.2375 0.3125-0.425 0.5625-0.5375l1.825-0.8125c0.025-0.0125 0.0375-0.0375 0.0375-0.0375 0.0125-0.0125 0.0125-0.0375 0.0125-0.0625 0-0.025 0-0.0375-0.0125-0.05-0.0125-0.0125-0.025-0.025-0.05-0.0375l-5.025-1.75z" fill="currentColor"/> <path d="M2.6625 9.475c0.3 0 0.525 0.2375 0.525 0.525v1.4625c0 0.75 0.6 1.35 1.35 1.35h1.4625c0.2875 0 0.525 0.225 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-1.4625c-1.325 0-2.4-1.075-2.4-2.4v-1.4625c0-0.2875 0.2375-0.525 0.525-0.525z" fill="currentColor"/> <path d="M11.4625 2.1375c1.325 0 2.4 1.075 2.4 2.4v1.4625c0 0.2875-0.2375 0.525-0.525 0.525-0.3 0-0.525-0.2375-0.525-0.525v-1.4625c0-0.75-0.6-1.35-1.35-1.35h-1.4625c-0.2875 0-0.525-0.225-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h1.4625z" fill="currentColor"/> <path d="M6 3.1875h-1.4625c-0.75 0-1.35 0.6-1.35 1.35v1.4625h-1.05v-1.4625c0-1.325 1.075-2.4 2.4-2.4h1.4625v1.05z" fill="currentColor"/>',
  },
})(["cursor-frame-light-16"]);

// BPD7.I / GFYc.j. This classification only selects copy. It is not an
// origin permission or a grant of network access.
function actionId(pageUrl: string) {
  let url: URL;
  try { url = new URL(pageUrl); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname.replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host)
    || host === "[::1]" || host === "0.0.0.0" ? "annotationMode.askForChanges" : "annotationMode.askChatGpt";
}

// 853387 rJ → e_ → sIZC.W → nmrx.b. The label collapses with the
// toolbar's content width, independently of the window width.
export function BrowserAnnotationButton({ pageUrl, active, disabled, binding, onToggle, onAdvanced }: {
  pageUrl: string;
  active: boolean;
  disabled: boolean;
  binding?: string;
  onToggle: () => void;
  onAdvanced: () => void;
}) {
  const { formatMessage, formatRichMessage } = useI18n();
  const id = actionId(pageUrl);
  const label = formatMessage({ id: id ?? "thread.browser.commentMode" });
  const hint = disabled
    ? formatMessage({ id: "thread.browser.commentModeUnavailableForSite" })
    : active
      ? formatRichMessage({ id: "thread.browser.commentModeBrowseShortcutWithKeycap" }, { key: chunks => <kbd className="mc-browser-inline-key">{chunks}</kbd> })
      : formatMessage({ id: "thread.browser.commentModeTooltip" });
  const shortcut = !disabled && !active && binding ? formatShortcutForDisplay(binding) : undefined;
  return <Tip side="bottom" content={hint} shortcut={shortcut} contentClassName="mc-browser-annotation-hint">
    <div role="group" aria-label={label} className="mc-browser-annotation-control">
      <button type="button" aria-label={label} aria-pressed={active} disabled={disabled} onClick={onToggle}
        aria-keyshortcuts="Shift+F10"
        onContextMenu={event => {
          event.preventDefault();
          if (!disabled) onAdvanced();
        }}
        onKeyDown={event => {
          if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
          event.preventDefault();
          if (!event.repeat && !disabled) onAdvanced();
        }}>
        <AnnotationIcon aria-hidden="true" />
        <span>{id ? label : formatMessage({ id: "thread.browser.commentModeLabel" })}</span>
      </button>
    </div>
  </Tip>;
}
