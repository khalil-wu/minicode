"use strict";

// Codex 26.1218.102019 (49173), early-bootstrap-601 showPreviewWindow,
// applyWindowInteractivityPolicy, 53630.tp and 61361.l. The preview is a
// click-through child of the page owner, never injected into the guest.
const PREVIEW_WORLD = 1002;
const PAD_X = 12;
const PAD_Y = 10;
const WIDTH = 294;
const TEMPLATE = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<style>
/* 49173 webview 80172 nFeD.t5. */
html,body{margin:0;background:transparent;overflow:hidden;user-select:none;-webkit-font-smoothing:antialiased}
#bubble{position:absolute;left:${PAD_X}px;top:${PAD_Y}px;box-sizing:border-box;display:flex;align-items:center;
  width:max-content;height:44px;overflow:hidden;border-radius:22px;padding:0 16px;color:rgb(26,28,31);background:#fff;
  font:430 13px/24px -apple-system,"system-ui","SF Pro Text","SF Pro","Segoe UI",sans-serif;
  box-shadow:0 0 0 1px rgba(26,28,31,.047),0 2px 4px -1px rgba(0,0,0,.08)}
#bubble.dark{color:#dfdfdf;background:#2d2d2d;box-shadow:0 0 0 1px rgba(255,255,255,.043),0 2px 4px -1px rgba(0,0,0,.08)}
#body{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#bubble.lines{align-items:flex-start;height:68px;padding-block:8px}
.lines #body{white-space:pre-wrap;overflow-wrap:break-word}
</style><div id="bubble"><div id="body" dir="auto"></div></div>`;
const URL = "data:text/html;charset=utf-8," + encodeURIComponent(TEMPLATE);

// Run only against our constant, non-navigable template. No user content
// appears in the URL, markup, style sheet, or an executable code fragment.
function render(encoded, maxWidth, dark) {
  const body = new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
  const card = document.getElementById("bubble");
  card.classList.toggle("lines", /\r?\n/.test(body));
  card.classList.toggle("dark", dark);
  card.style.maxWidth = maxWidth + "px";
  document.getElementById("body").textContent = body;
  return Math.ceil(card.getBoundingClientRect().width);
}

const clamp = (v, min, max) => Math.max(min, Math.min(Math.round(v), max));

function previewRect(frame, point, size) {
  const right = frame.width - 16, bottom = frame.height - 16;
  const { width, height } = size;
  const x = clamp(point.x * frame.width / point.width, 29, frame.width - 29);
  const y = clamp(point.y * frame.height / point.height, 29, frame.height - 29);
  const roomForEdit = Math.min(WIDTH, frame.width - 32);
  const top = clamp(y - height / 2, 16, bottom - height);
  let left, offset;
  if (x + 25 + roomForEdit <= right) {
    left = x + 25;
    offset = top;
  } else if (x - 25 - roomForEdit >= 16) {
    left = x - 25 - width;
    offset = top;
  } else {
    left = clamp(x - width / 2, 16, right - width);
    offset = y + 25 + 120 <= bottom ? y + 25 : Math.max(16, y - 25 - height);
  }
  return {
    x: frame.x + left - PAD_X, y: frame.y + offset - PAD_Y,
    width: width + 2 * PAD_X, height: height + 2 * PAD_Y,
  };
}

function createCommentPreviews(BrowserWindow) {
  const sessions = new WeakMap();
  function dispose(entry) {
    const session = sessions.get(entry);
    if (!session) return;
    sessions.delete(entry);
    clearTimeout(session.idle);
    session.request = null;
    for (const off of session.dispose) off();
    if (!session.window.isDestroyed()) session.window.destroy();
  }
  function hide(entry, anchorId) {
    const session = sessions.get(entry);
    if (!session || (anchorId != null && anchorId !== session.request?.anchorId)) return;
    session.request = null;
    if (!session.window.isDestroyed()) session.window.hide();
    clearTimeout(session.idle);
    session.idle = setTimeout(() => dispose(entry), 1500);
    session.idle.unref?.();
  }
  function create(entry) {
    const owner = entry.window, view = entry.view;
    const win = new BrowserWindow({
      parent: owner, title: "", width: WIDTH + PAD_X * 2, height: 88,
      show: false, frame: false, transparent: true, backgroundColor: "#00000000",
      focusable: false, movable: false, resizable: false, hasShadow: false,
      minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      enableLargerThanScreen: process.platform === "darwin",
      webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
        webSecurity: true, webviewTag: false, allowRunningInsecureContent: false,
        javascript: false, navigateOnDragDrop: false, partition: "minicode-browser-comment-preview",
      },
    });
    const session = { window: win, owner, view, dispose: [], request: null, idle: null };
    sessions.set(entry, session);
    win.setIgnoreMouseEvents(true, { forward: true });
    const close = () => { if (sessions.get(entry) === session) dispose(entry); };
    const listen = (target, name, callback = close) => {
      target.on(name, callback);
      session.dispose.push(() => target.off(name, callback));
    };
    const deny = event => event.preventDefault();
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    listen(win.webContents, "will-navigate", deny);
    listen(win.webContents, "will-redirect", deny);
    listen(win.webContents, "render-process-gone");
    listen(win, "closed");
    for (const name of ["closed", "hide", "minimize", "blur", "resize"]) listen(owner, name);
    for (const name of ["destroyed", "render-process-gone"]) listen(view.webContents, name);
    listen(view.webContents, "did-navigate");
    listen(view.webContents, "did-navigate-in-page", (_, _url, main) => { if (main) close(); });
    listen(view, "bounds-changed");
    listen(owner, "move", () => {
      const request = session.request;
      if (request?.size) place(entry, session, request);
    });
    session.ready = win.loadURL(URL);
    return session;
  }
  function place(entry, session, request) {
    if (sessions.get(entry) !== session || session.request !== request) return false;
    if (!request.live() || session.window.isDestroyed() || session.owner.isDestroyed()) {
      dispose(entry);
      return false;
    }
    const origin = session.owner.getContentBounds();
    const bounds = session.view.getBounds();
    const frame = { ...bounds, x: origin.x + bounds.x, y: origin.y + bounds.y };
    if (frame.width < 64 || frame.height < request.size.height + 32) {
      dispose(entry);
      return false;
    }
    session.window.setBounds(previewRect(frame, request.point, request.size));
    return true;
  }
  async function show(entry, request) {
    const { point, text } = request;
    if (!point || ![point.x, point.y, point.width, point.height].every(Number.isFinite)
      || point.x < 0 || point.x > point.width || point.y < 0 || point.y > point.height
      || point.width <= 0 || point.height <= 0 || !text || !request.live()) return false;
    let session = sessions.get(entry);
    if (session && (session.owner !== entry.window || session.view !== entry.view || session.window.isDestroyed())) {
      dispose(entry);
      session = null;
    }
    try {
      session ??= create(entry);
      clearTimeout(session.idle);
      session.request = request;
      const win = session.window;
      if (win.isVisible()) win.hide();
      await session.ready;
      if (sessions.get(entry) !== session || session.request !== request) return false;
      if (!request.live() || win.isDestroyed() || win.webContents.getURL() !== URL) {
        dispose(entry);
        return false;
      }
      const limit = Math.min(WIDTH, Math.max(1, entry.view.getBounds().width - 32));
      const encoded = Buffer.from(text, "utf8").toString("base64");
      const width = await win.webContents.executeJavaScriptInIsolatedWorld(PREVIEW_WORLD, [{
        code: `(${render})("${encoded}",${limit},${request.dark === true})`,
      }]);
      if (!Number.isFinite(width) || width < 1 || width > limit) throw new Error("Invalid preview size");
      request.size = { width, height: /\r?\n/.test(text) ? 68 : 44 };
      if (!place(entry, session, request)) return false;
      if (session.owner.isVisible() && session.owner.isFocused()) win.showInactive();
      return true;
    } catch {
      if (!session || session.request === request) dispose(entry);
      return false;
    }
  }
  return { show, hide, dispose };
}

module.exports = { createCommentPreviews, previewRect };
