/* ChatGPT 26.1218.51550, webview.asar:
 * - 999019.448739ec49.js (WX8l ed/eu/ec): provider row Actions menu,
 *   active-row connection status pill, and failed-check retry panel.
 * - 953835.37b8cf3858.js (IRdD): arrow-left-arrow-right-light-16 artwork.
 * - 509236.9d5822ab29.js (EYq1.m): 8px circular status indicator dot.
 */
import { useEffect, useId, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { LoaderCircle, MoreHorizontal, RefreshCw, SquarePen, Trash2 } from "../lib/icons";
import { createSourceIconFactory } from "../lib/source-icon";
import { useI18n } from "../i18n";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";

const switchProviderIcon = createSourceIconFactory({
  "arrow-left-arrow-right-light-16": {
    viewBox: "0 0 16 16",
    body: '<path d="M9.775 8.3375c0.2-0.2 0.5375-0.2125 0.75 0l2.475 2.425 0.0625 0.0625c0.2625 0.3125 0.2625 0.775 0 1.1l-0.0625 0.0625-2.475 2.425c-0.2125 0.2125-0.55 0.2-0.75 0-0.2-0.2125-0.2-0.5375 0.0125-0.75l1.8-1.7625h-7.875c-0.3 0-0.525-0.2375-0.525-0.525 0-0.2875 0.225-0.525 0.525-0.525h7.875l-1.8-1.7625c-0.2125-0.2125-0.2125-0.5375-0.0125-0.75z" fill="currentColor"/> <path d="M5.475 1.6625c0.2125-0.2 0.55-0.2 0.75 0.0125 0.2 0.2125 0.2 0.5375-0.0125 0.7375l-1.8 1.775h7.9625c0.2875 0 0.525 0.2375 0.525 0.525 0 0.2875-0.2375 0.525-0.525 0.525h-7.9625l1.8 1.7625c0.2125 0.2 0.2125 0.5375 0.0125 0.7375-0.2 0.2125-0.5375 0.2125-0.75 0.0125l-2.475-2.425-0.0625-0.075c-0.2625-0.3125-0.2625-0.775 0-1.0875l0.0625-0.0625 2.475-2.4375z" fill="currentColor"/>',
  },
});

const SwitchProviderIcon = switchProviderIcon(["arrow-left-arrow-right-light-16"]);

export type ProviderRowConnectionStatus = "untested" | "testing" | "passed" | "failed";

export interface ProviderRowTestState {
  status: ProviderRowConnectionStatus;
  latencyMs?: number;
  message?: string;
  hint?: string;
  statusCode?: number | null;
}

function useGatewayMessage() {
  const { locale, formatMessage } = useI18n();
  const isZh = locale === "zh-CN";
  const isEn = locale === "en-US";
  const gatewayMessage = (
    id: string,
    defaultMessage: string,
    zhFallback: string,
    values?: Record<string, string>,
  ): string => {
    const formatted = formatMessage({ id, defaultMessage }, values);
    if (isZh && formatted === formatMessage({ id: "__default__", defaultMessage }, values)) {
      return values
        ? zhFallback.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "")
        : zhFallback;
    }
    return formatted;
  };
  return { isZh, isEn, gatewayMessage };
}

function rowStatusLabel(
  gatewayMessage: ReturnType<typeof useGatewayMessage>["gatewayMessage"],
  status: ProviderRowConnectionStatus,
): string {
  const zhFallback = status === "passed"
    ? "已连接"
    : status === "failed"
      ? "连接失败"
      : status === "testing"
        ? "正在检查…"
        : "未测试";
  return gatewayMessage(
    "settings.gateways.connectionStatus.v2",
    "{state, select, passed {Connected} failed {Failed} testing {Checking…} pending {Pending restart} other {Untested}}",
    zhFallback,
    { state: status },
  );
}

export function ProviderRowStatus({
  status,
  message,
}: {
  status: ProviderRowConnectionStatus;
  message?: string;
}) {
  const { isEn, gatewayMessage } = useGatewayMessage();
  const label = rowStatusLabel(gatewayMessage, status);
  const title = status === "passed"
    ? `${message || label}${isEn ? " (model list check, not an inference turn)" : "（模型列表可达性检查，未执行推理回合）"}`
    : status === "failed"
      ? message || label
      : status === "testing"
        ? (isEn ? "Checking model list reachability…" : "正在检查模型列表可达性…")
        : (isEn ? "Not checked yet. Open Actions to test model list reachability." : "尚未测试。打开操作菜单可手动检查模型列表可达性。");

  return (
    <span role="status" className="provider-row-status" data-status={status} title={title}>
      {status === "testing"
        ? <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />
        : <span className="provider-row-status-dot" data-status={status} aria-hidden="true" />}
      <span>{label}</span>
    </span>
  );
}

export function ProviderRowFailure({
  message,
  hint,
  busy,
  onRetry,
}: {
  message: string;
  hint?: string;
  busy: boolean;
  onRetry: () => void;
}) {
  const { gatewayMessage } = useGatewayMessage();
  const retryLabel = gatewayMessage("settings.gateways.test.retry", "Retry", "重试");
  return (
    <div className="provider-row-test-error" role="alert">
      <div className="provider-row-test-error-copy">
        <span className="provider-row-test-error-message">{message}</span>
        {hint && <span className="provider-row-test-error-hint">{hint}</span>}
      </div>
      <button
        type="button"
        className="settings-action-button provider-row-retry-button"
        disabled={busy}
        onClick={onRetry}
      >
        {retryLabel}
      </button>
    </div>
  );
}

export function ProviderRowActions({
  title,
  isCustom,
  active,
  isPageActive,
  busy,
  canDelete,
  deleting,
  testState,
  onTest,
  onSwitch,
  onEdit,
  onDelete,
}: {
  title: string;
  isCustom: boolean;
  active: boolean;
  isPageActive: boolean;
  busy: boolean;
  canDelete: boolean;
  deleting: boolean;
  testState: ProviderRowTestState;
  onTest: () => void;
  onSwitch: () => void;
  onEdit: (triggerEl: HTMLButtonElement) => void;
  onDelete: () => void;
}) {
  const { gatewayMessage } = useGatewayMessage();
  const menuId = useId();
  const [menuState, setMenuState] = useState<{
    anchor: HTMLButtonElement;
    gesture: "pointer" | "keyboard";
  } | null>(null);

  useEffect(() => {
    if (!isPageActive || busy) {
      setMenuState(null);
    }
  }, [isPageActive, busy]);

  const actionsLabel = gatewayMessage(
    "settings.gateways.providerActions",
    "Actions for {name}",
    "{name} 的操作",
    { name: title },
  );

  const openMenu = (anchor: HTMLButtonElement, gesture: "pointer" | "keyboard") => {
    if (busy) return;
    setMenuState((current) => (current ? null : { anchor, gesture }));
  };

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    openMenu(event.currentTarget, event.detail === 0 ? "keyboard" : "pointer");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" && !menuState && !busy) {
      event.preventDefault();
      event.stopPropagation();
      openMenu(event.currentTarget, "keyboard");
    }
  };

  const items: ContextMenuItem[] = [];
  if (active) {
    items.push({
      id: "test",
      label: gatewayMessage("settings.gateways.row.test", "Test connection", "测试连接"),
      icon: <RefreshCw size={14} aria-hidden="true" />,
      disabled: busy || testState.status === "testing",
      onClick: onTest,
    });
  } else {
    items.push({
      id: "switch",
      label: gatewayMessage("settings.gateways.switch", "Switch provider", "切换提供商"),
      icon: <SwitchProviderIcon size={14} aria-hidden="true" />,
      disabled: busy,
      onClick: onSwitch,
    });
  }

  items.push({
    id: "edit",
    label: gatewayMessage(
      "settings.gateways.row.edit",
      "{gateway, select, yes {Edit gateway} other {Edit provider}}",
      isCustom ? "编辑网关" : "编辑提供商",
      { gateway: isCustom ? "yes" : "no" },
    ),
    icon: <SquarePen size={14} aria-hidden="true" />,
    disabled: busy,
    onClick: () => {
      if (menuState?.anchor) onEdit(menuState.anchor);
    },
  });

  if (canDelete) {
    items.push({
      id: "delete",
      label: gatewayMessage(
        "settings.gateways.row.delete",
        "{gateway, select, yes {Delete gateway} other {Delete provider}}",
        isCustom ? "删除网关" : "删除提供商",
        { gateway: isCustom ? "yes" : "no" },
      ),
      icon: deleting
        ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
        : <Trash2 size={14} aria-hidden="true" />,
      danger: true,
      disabled: busy,
      onClick: onDelete,
    });
  }

  const open = Boolean(menuState && isPageActive && !busy);

  return (
    <div className="provider-card-actions">
      {active && <ProviderRowStatus status={testState.status} message={testState.message} />}
      <button
        type="button"
        className="settings-action-button provider-icon-action provider-actions-trigger"
        aria-label={actionsLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={busy}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {open && menuState && (
        <ContextMenu
          id={menuId}
          ariaLabel={actionsLabel}
          anchor={menuState.anchor}
          returnFocusTo={menuState.anchor}
          position={{
            x: menuState.anchor.getBoundingClientRect().right,
            y: menuState.anchor.getBoundingClientRect().bottom,
          }}
          side="bottom"
          align="end"
          compactDropdown={menuState.gesture}
          initialFocus={menuState.gesture === "keyboard" ? "first" : undefined}
          onClose={() => setMenuState(null)}
          items={items}
        />
      )}
    </div>
  );
}
