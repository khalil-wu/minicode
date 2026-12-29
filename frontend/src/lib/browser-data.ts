import { createElement, useSyncExternalStore } from "react";
import {
  embeddedBrowserClearBrowsingData,
  embeddedBrowserGetBrowsingDataSummary,
  type BrowserDataSummary,
  type BrowserDataType,
} from "../desktop/runtime";
import { formatSourceMessage, getAppLocale, translateApp, type TranslationKey } from "../i18n";
import { ClearBrowsingDataDialog } from "../overlays/ClearBrowsingDataDialog";
import { mountDialog, showConfirm } from "../overlays/DialogService";
import { pushToast } from "../overlays/ToastContainer";

const DATA_LABEL_KEYS: Record<BrowserDataType, TranslationKey> = {
  cookies: "Cookie",
  siteData: "网站数据",
  cache: "缓存的图片和文件",
  downloads: "下载记录",
  history: "浏览历史",
  formData: "自动填充表单数据",
  siteSettings: "网站设置",
};

// 49173 v3xY.K / LTJV.l. The menu unmounts as soon as an item is chosen.
// Own the operation alongside the dialog so reopening the menu or settings
// cannot submit a second clear before the first one finishes.
let clearing = false;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
function setClearing(value: boolean) {
  clearing = value;
  listeners.forEach(listener => listener());
}

export function useBrowserDataClearing() {
  return useSyncExternalStore(subscribe, () => clearing);
}

export async function clearBrowserData(dataType?: BrowserDataType): Promise<boolean> {
  if (clearing) return false;
  setClearing(true);
  try {
    return await confirmAndClear(dataType);
  } finally {
    setClearing(false);
  }
}

async function confirmAndClear(dataType?: BrowserDataType): Promise<boolean> {
  if (!dataType) {
    let initialSummary: BrowserDataSummary | undefined;
    let initialSummaryFailed = false;
    try {
      initialSummary = await embeddedBrowserGetBrowsingDataSummary("lastHour");
      if (!initialSummary) {
        console.error("[browser-data] load_summary_empty");
        initialSummaryFailed = true;
      }
    } catch (error) {
      console.error("[browser-data] load_summary_failed", error);
      initialSummaryFailed = true;
    }
    return mountDialog<boolean>((finish) => createElement(ClearBrowsingDataDialog, {
      initialSummary,
      initialSummaryFailed,
      onResult: finish,
    }));
  }
  const label = translateApp(DATA_LABEL_KEYS[dataType]);
  if (!await showConfirm({
    title: translateApp("清除{label}", { label }),
    message: translateApp("清除内置浏览器的{label}？", { label }),
    confirmLabel: translateApp("清除"),
    danger: true,
  })) return false;
  const dataTypes: BrowserDataType[] = dataType === "siteData" ? ["cookies", "siteData"] : [dataType];
  const cleared = await embeddedBrowserClearBrowsingData({ dataTypes, timeRange: "allTime" });
  if (cleared === false) throw new Error(translateApp("无法清除浏览数据"));
  const success = dataType === "cookies" ? "settings.browserUse.browser.cookiesCleared"
    : dataType === "downloads" ? "settings.browserUse.browser.downloadsCleared"
    : dataType === "cache" ? "settings.browserUse.browser.cacheCleared" : null;
  pushToast(success ? formatSourceMessage(getAppLocale(), { id: success }) : translateApp("{label}已清除", { label }), "success");
  return true;
}
