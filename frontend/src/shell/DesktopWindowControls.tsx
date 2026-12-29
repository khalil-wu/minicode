import type { ReactNode } from "react";
import { desktop } from "../desktop/runtime";
import { useI18n } from "../i18n";
import { Copy, Minus, Square, X } from "../lib/icons";

export function DesktopWindowControls({ windowMaximized }: { windowMaximized: boolean }) {
  const { t: tr } = useI18n();
  return (
    <div className="mc-window-controls">
      <WindowControlButton label={tr("最小化")} onClick={() => desktop()?.windowControls.minimize()}>
        <Minus size={14} />
      </WindowControlButton>
      <WindowControlButton label={windowMaximized ? tr("还原窗口") : tr("最大化")} onClick={() => desktop()?.windowControls.maximize()}>
        {windowMaximized ? <Copy size={14} /> : <Square size={14} />}
      </WindowControlButton>
      <WindowControlButton label={tr("关闭")} onClick={() => desktop()?.windowControls.close()} danger>
        <X size={14} />
      </WindowControlButton>
    </div>
  );
}

const WindowControlButton = ({
  children,
  danger,
  label,
  onClick,
}: {
  children: ReactNode;
  danger?: boolean;
  label: string;
  onClick: () => void;
}) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    onClick={onClick}
    className={`mc-window-control${danger ? " mc-window-control-danger" : ""}`}
  >
    {children}
  </button>
);
