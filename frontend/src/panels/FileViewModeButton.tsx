import { useI18n } from "../i18n";
import "./FileViewModeButton.css";

type FileViewMode = "preview" | "source";

// Codex ndcn.j, non-split branch. The label describes the next action.
export function FileViewModeButton({ mode, onModeChange }: {
  mode: FileViewMode;
  onModeChange: (mode: FileViewMode) => void;
}) {
  const { t } = useI18n();
  const next = mode === "preview" ? "source" : "preview";
  return <button type="button" className="mc-file-view-mode" onClick={() => onModeChange(next)}>
    {t(next === "source" ? "查看源代码" : "查看预览")}
  </button>;
}
