import { userAttachmentFileIcon, userAttachmentIconKind } from "../chat/components/user-attachment-icons";
import { SourceFolderIcon } from "../lib/SourceFolderIcon";

// D1Hc.u selects bgOt.U.folder explicitly for directories, even with file-like names.
export function ComposerMentionIcon({ name, folder }: { name: string; folder: boolean }) {
  if (!folder && userAttachmentIconKind(name) !== "folder") {
    return userAttachmentFileIcon(name, { size: 16, className: "composer-context-icon-svg" });
  }
  // zeOu.hm → LhgS.M, folder-light-16. See NOTICE.source-directory-mention.
  return <SourceFolderIcon className="composer-context-icon-svg" />;
}
