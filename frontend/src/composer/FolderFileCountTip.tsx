import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Tip } from "../components/Tooltip";
import { desktop } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { FOLDER_FILE_COUNT_LIMIT, folderFileCountQuery } from "./folder-file-count";

export function FolderFileCountTip({ folderPath, children }: { folderPath: string; children: ReactNode }) {
  const { locale, t } = useI18n();
  const [active, setActive] = useState(false);
  const desktopAvailable = typeof desktop()?.attachments?.countFolderFiles === "function";
  const query = folderFileCountQuery(folderPath);
  const { data: count } = useSyncExternalStore(query.subscribe, query.getSnapshot);
  useEffect(() => {
    if (active && desktopAvailable) {
      void query.fetch().catch(() => {});
    }
  }, [active, desktopAvailable, query]);
  const content = !active || !desktopAvailable || count == null ? null : count === FOLDER_FILE_COUNT_LIMIT
    ? t("{count}+ 个文件", { count: new Intl.NumberFormat(locale).format(count) })
    : count === 1 ? t("1 个文件")
      : t("{count} 个文件", { count: new Intl.NumberFormat(locale).format(count) });
  return (
    <Tip content={content}>
      <span className="inline-flex shrink-0"
        onPointerEnter={() => setActive(true)} onPointerLeave={() => setActive(false)}
        onFocus={() => setActive(true)} onBlur={() => setActive(false)}>
        {children}
      </span>
    </Tip>
  );
}
