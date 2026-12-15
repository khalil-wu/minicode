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

// Codex 41015, rwQ5.s → bVeK.Fi (Yz2n, sliders-light-16).
export function FileViewOptionsIcon() {
  return <svg aria-hidden="true" focusable="false" width="16" height="16" viewBox="0 0 16 16">
    <path d="M6.3375 8.975c1.2125 0 2.225 0.8625 2.4625 2h4.5375c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-4.5375c-0.2375 1.1375-1.25 2-2.4625 2-1.2125 0-2.2375-0.8625-2.475-2l-1.2 0c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h1.2c0.2375-1.1375 1.2625-2 2.475-2zM6.3375 10.025c-0.8125 0-1.475 0.6625-1.475 1.475 0 0.8125 0.6625 1.475 1.475 1.475 0.8125 0 1.475-0.6625 1.475-1.475 0-0.8125-0.6625-1.475-1.475-1.475z" fillRule="evenodd" clipRule="evenodd" fill="currentColor"/>
    <path d="M9.6625 1.975c1.2125 0 2.225 0.8625 2.475 2h1.2c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-1.2c-0.2375 1.1375-1.2625 2-2.475 2-1.2125 0-2.225-0.8625-2.4625-2h-4.5375c-0.2875 0-0.525-0.2375-0.525-0.525 0-0.2875 0.2375-0.525 0.525-0.525h4.5375c0.2375-1.1375 1.25-2 2.4625-2zM9.6625 3.025c-0.8125 0-1.475 0.6625-1.475 1.475 0 0.8125 0.6625 1.475 1.475 1.475 0.825 0 1.475-0.6625 1.475-1.475 0-0.8125-0.65-1.475-1.475-1.475z" fillRule="evenodd" clipRule="evenodd" fill="currentColor"/>
  </svg>;
}
