import { useI18n } from "../i18n";

// Port of FrrB(icon layout) and CgzB from the installed Codex webview:
// 710843.f4148803f3.js / 816708.7f0cfc0176.js. Caller: 383809.738f03015b.js.
// Preserve the native element nesting, glyph paths and locale message IDs.
export function SideChatEmptyState() {
  const { formatMessage } = useI18n();
  return <div className="side-chat-empty">
    <div className="side-chat-empty-content">
      <div className="side-chat-empty-illustration">
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" fill="currentColor" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M3.165 10c0-3.51 3.024-6.418 6.835-6.418S16.835 6.49 16.835 10a6.138 6.138 0 0 1-1.388 3.877.667.667 0 0 0-.136.54c.095.508.23 1.003.384 1.487a12.883 12.883 0 0 1-1.823-.376l-.126-.022a.664.664 0 0 0-.369.076 7.145 7.145 0 0 1-3.377.837c-3.811 0-6.835-2.91-6.835-6.42Zm-1.33 0c0 4.314 3.692 7.749 8.165 7.749a8.487 8.487 0 0 0 3.766-.873c.92.242 1.865.393 2.86.455a.665.665 0 0 0 .661-.903l-.207-.565c-.162-.468-.3-.933-.402-1.402A7.45 7.45 0 0 0 18.165 10c0-4.315-3.692-7.748-8.165-7.748-4.473 0-8.165 3.433-8.165 7.748Z" />
          <path d="M10 6.335A.665.665 0 0 0 9.335 7v2.335L7 9.349l-.134.013a.665.665 0 0 0 0 1.303L7 10.68l2.335-.014V13a.665.665 0 0 0 1.33 0v-2.335L13 10.68a.665.665 0 0 0 0-1.33l-2.335-.014V7A.665.665 0 0 0 10 6.335Z" />
        </svg>
      </div>
      <div className="side-chat-empty-copy">
        <div className="side-chat-empty-title">{formatMessage({ id: "localConversation.sideChat.empty.title", defaultMessage: "Side chat" })}</div>
        <div className="side-chat-empty-description">{formatMessage({ id: "localConversation.sideChat.empty.description", defaultMessage: "Ask a follow-up here without interrupting the main chat" })}</div>
      </div>
    </div>
  </div>;
}
