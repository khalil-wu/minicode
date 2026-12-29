import type { BrowserSiteCategory } from "../desktop/runtime";

// 49173 webview.asar 560234.f01da82150.js WWB7.V / WWB7.Y. Preserve
// source path spelling and order; the second column is the local policy ID.
const siteEntries = [
  ["camera", "camera", "摄像头", "Camera"],
  ["microphone", "microphone", "麦克风", "Microphone"],
  ["location", "geolocation", "位置", "Location"],
  ["clipboard", "clipboard-read", "剪贴板", "Clipboard"],
  ["localNetwork", "localNetwork", "本地网络", "Local network"],
  ["loopbackNetwork", "loopbackNetwork", "设备上的应用", "Apps on device"],
  ["ads", "ads", "干扰性广告", "Intrusive ads"],
  ["automaticDownloads", "automaticDownloads", "自动下载", "Automatic downloads"],
  ["backgroundSync", "backgroundSync", "后台同步", "Background sync"],
  ["cookies", "cookies", "第三方 Cookie", "Third-party cookies"],
  ["federatedIdentityApi", "embeddedContent", "嵌入内容", "Embedded content"],
  ["images", "images", "图像", "Images"],
  ["javascript", "javascript", "JavaScript", "JavaScript"],
  ["notifications", "notifications", "通知", "Notifications"],
  ["popups", "popups", "弹出式窗口和重定向", "Pop-ups and redirects"],
  ["handlers", "handlers", "协议处理程序", "Protocol handlers"],
  ["protectedContent", "mediaKeySystem", "受保护内容 ID", "Protected content IDs"],
  ["sound", "sound", "声音", "Sound"],
  ["usbDevices", "usb", "USB 设备", "USB devices"],
] as const satisfies ReadonlyArray<readonly [string, BrowserSiteCategory, string, string]>;

export const browserSiteEntries = siteEntries.map(([path, category, title, enTitle]) => ({
  path, category, title, enTitle,
  settingId: "browser-site-" + path.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase()),
}));

export type BrowserSitePage = { category: BrowserSiteCategory | null; origin: string };

export function browserSiteSearchCategory(settingId?: string) {
  if (!settingId?.startsWith("browser-site-")) return;
  return browserSiteEntries.find(entry => entry.settingId === settingId)?.category;
}

// CBcf.e8 and zi5V.eD: a site URL takes precedence over a category. This
// destination displays local permissions only. It never visits the URL.
export function browserSitePageForRoute(path: string, site?: string): BrowserSitePage {
  if (site) {
    try {
      const url = new URL(site);
      if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
        return { category: null, origin: url.origin };
      }
    } catch { /* Invalid site queries fall through to the category. */ }
  }
  if (path === "third-party-cookies") path = "cookies";
  if (path === "protocol-handlers") path = "handlers";
  const category = path === "pdfDocuments" || path === "insecureContent" ? path
    : browserSiteEntries.find(entry => entry.path === path || entry.category === path)?.category;
  return { category: category ?? null, origin: "" };
}
