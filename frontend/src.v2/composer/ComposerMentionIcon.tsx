import { userAttachmentFileIcon, userAttachmentIconKind } from "../chat/components/user-attachment-icons";

// D1Hc.u selects bgOt.U.folder explicitly for directories, even with file-like names.
export function ComposerMentionIcon({ name, folder }: { name: string; folder: boolean }) {
  if (!folder && userAttachmentIconKind(name) !== "folder") {
    return userAttachmentFileIcon(name, { size: 16, className: "composer-context-icon-svg" });
  }
  // zeOu.hm → LhgS.M, folder-light-16. See NOTICE.source-directory-mention.
  return <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false"
    xmlns="http://www.w3.org/2000/svg" data-source-icon="folder-light-16" className="composer-context-icon-svg">
    <path d="M5.6 2.2c0.35 0 0.7 0.1 1 0.3l1.325 0.8875c0.1375 0.1 0.3125 0.15 0.475 0.15h3.8c1.25 0 2.2625 1.0125 2.2625 2.2625v5.6625c0 1.2875-1.0375 2.3375-2.325 2.3375h-8.275c-1.2875 0-2.325-1.05-2.325-2.3375v-6.925c0-1.2875 1.0375-2.3375 2.325-2.3375h1.7375zM13.5375 7.8h-11.075v3.6625c0 0.775 0.625 1.4 1.4 1.4h8.275c0.775 0 1.4-0.625 1.4-1.4v-3.6625zM2.4625 6.8625h11.075v-1.0625c0-0.7375-0.6-1.3375-1.3375-1.3375h-3.8c-0.35 0-0.7-0.1-1-0.3l-1.325-0.8875c-0.1375-0.0875-0.3125-0.1375-0.475-0.1375h-1.7375c-0.775 0-1.4 0.625-1.4 1.4v2.325z" fillRule="evenodd" clipRule="evenodd" fill="currentColor" />
  </svg>;
}
