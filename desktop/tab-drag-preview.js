"use strict";

// Codex 49173 early-bootstrap-601-25fd1694ab86a9a9.js, eN4/eN7/eN9.
// Use the owner's rendered pixels instead of accepting HTML via IPC. The
// transparent window has no preload, external image access or script runtime.
const PAGE = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<style>html,body,img{width:100%;height:100%;margin:0;display:block;overflow:hidden;background:transparent}</style>`;
const hidden = () => ({ visible: false });

function createTabDragPreview({ BrowserWindow, screen, platform = process.platform }) {
  let current = null;

  function disposeTabDragPreview() {
    const session = current;
    if (!session) return;
    current = null;
    session.cancel?.();
    clearTimeout(session.deadline);
    clearInterval(session.timer);
    const preview = session.preview;
    if (preview && !preview.isDestroyed()) {
      try { preview.hide(); } catch {}
      try { preview.destroy(); } catch {}
    }
  }

  function hideTabDragPreview(owner) {
    if (!owner || current?.owner === owner) disposeTabDragPreview();
    return hidden();
  }

  function createWindow(session, bounds) {
    const preview = new BrowserWindow({
      ...bounds, title: "", frame: false, transparent: true, backgroundColor: "#00000000",
      resizable: false, movable: false, minimizable: false, maximizable: false,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, hasShadow: true,
      enableLargerThanScreen: platform === "darwin", show: false,
      webPreferences: {
        contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
        sandbox: true, webSecurity: true, javascript: false, webviewTag: false,
        allowRunningInsecureContent: false, partition: "minicode-tab-drag",
      },
    });
    session.preview = preview;
    const close = () => { if (current === session) disposeTabDragPreview(); };
    preview.webContents?.setWindowOpenHandler?.(() => ({ action: "deny" }));
    preview.webContents?.on?.("will-navigate", event => event.preventDefault());
    preview.webContents?.on?.("will-redirect", event => event.preventDefault());
    preview.webContents?.on?.("render-process-gone", close);
    preview.setIgnoreMouseEvents(true);
    preview.on("closed", close);
    return preview;
  }

  function eligible(owner) {
    return owner && !owner.isDestroyed() && owner.isVisible() && !owner.webContents.isDestroyed()
      && !(platform === "darwin" && owner.isFullScreen())
      && typeof screen?.getCursorScreenPoint === "function" && screen.isCursorScreenPointSupported?.() !== false;
  }

  async function showSnapshot(owner, { id, bounds, grabOffset }) {
    if (!eligible(owner) || typeof id !== "string" || !/^[\w-]{1,64}$/.test(id)
      || !bounds || !grabOffset || (current && current.owner !== owner)) return hidden();
    const { x, y, width, height } = bounds;
    const zoom = owner.webContents.getZoomFactor();
    if (![x, y, width, height, grabOffset.x, grabOffset.y, zoom].every(Number.isFinite)
      || zoom < .25 || zoom > 4 || x < 0 || y < 0 || width < 1 || width > 320 || height < 1 || height > 240
      || Math.abs(grabOffset.x) > width || Math.abs(grabOffset.y) > height) return hidden();
    const [maxWidth, maxHeight] = owner.getContentSize();
    const rect = { x: Math.round(x * zoom), y: Math.round(y * zoom), width: Math.round(width * zoom), height: Math.round(height * zoom) };
    if (!rect.width || !rect.height || rect.x + rect.width > maxWidth || rect.y + rect.height > maxHeight) return hidden();

    disposeTabDragPreview();
    const session = current = { owner, id };
    const valid = () => current === session && eligible(owner) && zoom === owner.webContents.getZoomFactor();
    const fail = () => {
      if (current === session) disposeTabDragPreview();
      return hidden();
    };
    const cancelled = new Promise(resolve => { session.cancel = () => resolve(hidden()); });
    session.deadline = setTimeout(fail, 3000);
    const present = async () => {
      const capture = await owner.webContents.capturePage(rect);
      if (!valid() || capture.isEmpty()) return fail();
      const png = capture.toPNG();
      if (!png.length || png.length > 2_000_000) return fail();
      const preview = createWindow(session, { width: rect.width, height: rect.height });
      preview.setOpacity(0);
      preview.setSize(rect.width, rect.height);
      const radius = Math.min(12 * zoom, rect.width / 2, rect.height / 2);
      // Keep the page's pixels out of navigation history, URLs and diagnostics.
      const html = PAGE + `<img id="card" style="border-radius:${radius}px">`;
      await preview.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
      if (!valid()) return fail();
      await preview.webContents.executeJavaScriptInIsolatedWorld(1001, [{
        code: `(async () => {
          const card = document.getElementById("card");
          card.src = "data:image/png;base64,${png.toString("base64")}";
          await card.decode();
        })()`,
      }]);
      if (!valid()) return fail();
      if (preview.webContents.waitForFrameReady) await preview.webContents.waitForFrameReady();
      else if ((await preview.webContents.capturePage()).isEmpty()) return fail();
      if (!valid()) return fail();
      const follow = () => {
        try {
          if (!valid()) return fail();
          const point = screen.getCursorScreenPoint();
          const left = Math.round(point.x - grabOffset.x * zoom);
          const top = Math.round(point.y - grabOffset.y * zoom);
          if (left !== session.x || top !== session.y) {
            preview.setPosition(left, top);
            session.x = left; session.y = top;
          }
        } catch { fail(); }
      };
      follow();
      if (!valid()) return fail();
      clearTimeout(session.deadline);
      preview.setOpacity(1);
      preview.showInactive();
      if (!valid()) return fail();
      session.timer = setInterval(follow, 16);
      return { visible: true };
    };
    return Promise.race([present(), cancelled]).catch(fail);
  }

  function updateTabDragPreview(payload = {}, owner) {
    if (!payload || (current && current.owner !== owner)) return hidden();
    if (payload.action === "snapshot") return showSnapshot(owner, payload).catch(hidden);
    if (payload.action === "cancel") return current?.id === payload.id ? hideTabDragPreview(owner) : hidden();
    if (payload.action === "hide" || payload.visible === false) return hideTabDragPreview(owner);
    if (current?.id) return hidden();
    // Existing label-only host calls update the same window without reloading on move.
    const session = current ??= { owner };
    const previous = session.state ?? {};
    const label = (key, max) => String(payload[key] ?? previous[key] ?? "").trim().slice(0, max);
    const value = (key, fallback) => Number.isFinite(payload[key]) ? Math.round(payload[key]) : previous[key] ?? fallback;
    const title = label("title", 120), subtitle = label("subtitle", 160);
    const bounds = { x: value("x", 0), y: value("y", 0),
      width: Math.max(140, Math.min(480, value("width", 240))),
      height: Math.max(36, Math.min(160, value("height", 48))) };
    try {
      const preview = session.preview ?? createWindow(session, bounds);
      if (title !== previous.title || subtitle !== previous.subtitle) {
        const escape = s => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
        const html = PAGE + `<body style="box-sizing:border-box;padding:8px 12px;font:500 12px/1.3 -apple-system,system-ui,sans-serif;color:#f8fafc;background:rgba(15,23,42,.88);border:1px solid rgba(148,163,184,.35);border-radius:10px;white-space:nowrap;text-overflow:ellipsis"><div>${escape(title || "Tab")}</div><div style="font-size:11px;opacity:.75">${escape(subtitle)}</div></body>`;
        void preview.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html))?.catch(() => {
          if (current === session) disposeTabDragPreview();
        });
      }
      preview.setBounds(bounds);
      preview.showInactive();
      session.state = { visible: true, title, subtitle, ...bounds };
      return { ...session.state };
    } catch { return hideTabDragPreview(owner); }
  }
  return { hideTabDragPreview, disposeTabDragPreview, updateTabDragPreview };
}

module.exports = { createTabDragPreview };
