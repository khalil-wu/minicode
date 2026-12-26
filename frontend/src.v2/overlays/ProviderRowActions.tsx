/* ChatGPT 26.1218.51550, webview.asar:
 * - 999019.448739ec49.js (WX8l ed/eu/ec): provider row Actions menu,
 *   active-row connection status pill, and failed-check retry panel.
 * - 953835.37b8cf3858.js (IRdD): arrow-left-arrow-right-light-16 artwork.
 * - 509236.9d5822ab29.js (EYq1.m): 8px circular status indicator dot.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import { Check, Copy, LoaderCircle, MoreHorizontal, RefreshCw, SquarePen, Trash2 } from "../lib/icons";
import { copyText } from "../lib/clipboard";
import { createSourceIconFactory } from "../lib/source-icon";
import { useI18n, type TranslationKey } from "../i18n";
import { ContextMenu, type ContextMenuItem } from "../components/ContextMenu";
import "./ProviderRowFailure.css";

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
  const passedBase = message || label;
  const mentionsModelList = /模型列表|model list/i.test(passedBase);
  const title = status === "passed"
    ? `${passedBase}${isEn
      ? (mentionsModelList ? " (not an inference turn)" : " (model list check, not an inference turn)")
      : (mentionsModelList ? "（未执行推理回合）" : "（模型列表可达性检查，未执行推理回合）")}`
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

const SAFE_FAILURE_I18N_KEYS: readonly TranslationKey[] = [
  "请先填写接口地址",
  "接口地址必须是以 http:// 或 https:// 开头的有效 URL。",
  "配置不完整",
  "鉴权失败",
  "模型列表接口不存在",
  "请求频率受限",
  "Provider 暂时不可用",
  "网络连接失败",
  "Provider 返回了空模型列表",
  "模型发现失败",
  "可以重试",
  "已保留手动输入的模型",
];

const STATIC_SAFE_FAILURE_SEGMENTS: readonly string[] = [
  ...SAFE_FAILURE_I18N_KEYS,
  "仅返回了缓存的模型列表，尚未完成实时连接验证，请重试。",
  "连接测试超时，请检查接口地址与网络代理。",
  "Only cached model data was returned; live connection is not verified. Retry to check connectivity.",
  "Connection test timed out.",
  "Request failed",
  "Model discovery failed.",
  "The provider model-list endpoint returned no models.",
  "The provider does not expose a compatible /models endpoint. Keep the manual model or correct the Base URL.",
  "The provider could not be reached. Check the Base URL, proxy, DNS, and network, then retry.",
  "Complete the listed provider configuration before discovering models.",
  "Keep the manually configured model or retry model discovery later.",
  "The managed application network policy must permit this operation.",
  "Enter a valid http:// or https:// Base URL before discovering models.",
  "Enter an endpoint first",
  "Endpoint must be a valid http:// or https:// URL.",
  "Incomplete configuration",
  "Authentication failed",
  "Model listing endpoint not found",
  "Rate limited",
  "Provider unavailable",
  "Network connection failed",
  "Provider returned an empty model list",
  "Model discovery failed",
  "You can try again",
  "Manually entered models are preserved",
];

const SAFE_FAILURE_PATTERNS: RegExp[] = [
  /^HTTP\s+[1-5]\d{2}$/i,
  /^Missing provider configuration:\s*[a-z0-9_,\s]+\.?$/i,
  /^(?:Bad Request|Unauthorized|Forbidden|Not Found|Request Timeout|Conflict|Too Many Requests|Internal Server Error|Bad Gateway|Service Unavailable|Gateway Timeout)$/i,
];

function isSafeFailureSegment(segment: string, allowedSegments: ReadonlySet<string>): boolean {
  if (!segment) return false;
  return allowedSegments.has(segment) || SAFE_FAILURE_PATTERNS.some((pattern) => pattern.test(segment));
}

function collectSafeSegments(
  raw: string | undefined,
  allowedSegments: ReadonlySet<string>,
  seen: Set<string>,
  out: string[],
  statusCodes: Set<string>,
): void {
  if (!raw) return;
  for (const part of raw.split(/\r?\n|\s·\s/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    for (const match of trimmed.matchAll(/\bHTTP\s+([1-5]\d{2})\b/gi)) {
      statusCodes.add(`HTTP ${match[1]}`);
    }
    if (isSafeFailureSegment(trimmed, allowedSegments) && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
}

function buildSafeFailureSummary(
  message: string,
  hint: string | undefined,
  isEn: boolean,
  allowedSegments: ReadonlySet<string>,
): string {
  const seen = new Set<string>();
  const statusCodes = new Set<string>();
  const messageParts: string[] = [];
  const hintParts: string[] = [];
  collectSafeSegments(message, allowedSegments, seen, messageParts, statusCodes);
  collectSafeSegments(hint, allowedSegments, seen, hintParts, statusCodes);

  if (messageParts.length === 0 && hintParts.length === 0) {
    const fallback = isEn ? "Model list check failed." : "模型列表检查失败。";
    const statusPrefix = Array.from(statusCodes).join(" · ");
    return statusPrefix ? `${statusPrefix} · ${fallback}` : fallback;
  }

  const lines: string[] = [];
  if (messageParts.length > 0) {
    for (const code of statusCodes) {
      if (!messageParts.includes(code)) messageParts.unshift(code);
    }
    lines.push(messageParts.join(" · "));
  }
  if (hintParts.length > 0) {
    if (messageParts.length === 0) {
      for (const code of statusCodes) {
        if (!hintParts.includes(code)) hintParts.unshift(code);
      }
    }
    lines.push(hintParts.join(" · "));
  }
  return lines.join("\n");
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
  const { t } = useI18n();
  const { isEn, gatewayMessage } = useGatewayMessage();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const copySeqRef = useRef(0);
  const mountedRef = useRef(true);
  const allowedSegments = useMemo(() => {
    const allowed = new Set<string>(STATIC_SAFE_FAILURE_SEGMENTS);
    for (const key of SAFE_FAILURE_I18N_KEYS) {
      const localized = t(key).trim();
      if (localized) allowed.add(localized);
    }
    return allowed;
  }, [t]);
  const safeDetails = buildSafeFailureSummary(message, hint, isEn, allowedSegments);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = undefined;
      }
    };
  }, []);

  useEffect(() => {
    copySeqRef.current += 1;
    setCopied(false);
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = undefined;
    }
  }, [safeDetails]);

  const handleCopy = async () => {
    const seq = ++copySeqRef.current;
    const ok = await copyText(safeDetails, isEn ? "error summary" : "失败摘要");
    if (!ok || !mountedRef.current || seq !== copySeqRef.current) return;
    setCopied(true);
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current && seq === copySeqRef.current) {
        setCopied(false);
        copyTimerRef.current = undefined;
      }
    }, 2000);
  };

  const retryLabel = gatewayMessage("settings.gateways.test.retry", "Retry", "重试");
  const copyLabel = copied
    ? (isEn ? "Copied" : "已复制")
    : (isEn ? "Copy" : "复制");
  const statusText = gatewayMessage(
    "settings.gateways.error.listCheck",
    "Model list check failed. Check the endpoint, model, and credentials, then try again.",
    "模型列表检查失败。请检查接口地址、模型和凭据后重试。",
  );

  return (
    <div className="provider-row-test-error" role="alert">
      <div className="provider-row-test-error-details">
        <pre className="provider-row-test-error-pre"><code>{safeDetails}</code></pre>
        <button
          type="button"
          className="settings-action-button provider-row-copy-button"
          aria-label={copyLabel}
          title={copyLabel}
          data-copied={copied ? "true" : undefined}
          onClick={() => void handleCopy()}
        >
          {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
        </button>
      </div>
      <div className="provider-row-test-error-footer">
        <p className="provider-row-test-error-status">{statusText}</p>
        <button
          type="button"
          className="settings-action-button provider-row-retry-button"
          disabled={busy}
          onClick={onRetry}
        >
          {retryLabel}
        </button>
      </div>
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
  const triggerRef = useRef<HTMLButtonElement | null>(null);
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
      onClick: () => {
        // Ensure the actions trigger owns focus before the delete dialog mounts
        // (pointer-opened compact menus intentionally skip focus restoration on select).
        const anchor = menuState?.anchor ?? triggerRef.current;
        if (anchor && document.activeElement !== anchor) {
          anchor.focus({ preventScroll: true });
        }
        onDelete();
      },
    });
  }

  const open = Boolean(menuState && isPageActive && !busy);

  return (
    <div className="provider-card-actions">
      {active && <ProviderRowStatus status={testState.status} message={testState.message} />}
      <button
        ref={triggerRef}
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
