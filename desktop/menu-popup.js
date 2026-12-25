"use strict";

const NATIVE_MENU_KEYS = new Set(["file", "edit", "view", "help"]);

function popupApplicationMenu(menu, key, window) {
  if (!menu || typeof menu.getMenuItemById !== "function" || !window) {
    return Promise.resolve();
  }
  if (typeof window.isDestroyed === "function" && window.isDestroyed()) {
    return Promise.resolve();
  }
  const item = menu.getMenuItemById(`minicode-menu-${key}`);
  const submenu = item?.submenu;
  if (!submenu || typeof submenu.popup !== "function") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeListener?.("closed", finish);
      if (typeof window.isDestroyed !== "function" || !window.isDestroyed()) {
        window.focus?.();
      }
      resolve();
    };
    window.once?.("closed", finish);
    try {
      submenu.popup({
        window,
        callback: finish,
      });
    } catch (error) {
      window.removeListener?.("closed", finish);
      reject(error);
    }
  });
}

const IMAGE_CONTEXT_MENU_IDS = new Set([
  "open-image-in-new-tab", "copy-image-address", "add-to-chat", "copy-image",
  "open-in-file-manager", "download-a-copy",
]);

function popupImageContextMenu(Menu, items, position, window) {
  if (!Array.isArray(items) || items.length === 0 || items.length > IMAGE_CONTEXT_MENU_IDS.size
    || new Set(items.map(item => item?.id)).size !== items.length
    || items.some(item => !item || Object.keys(item).length !== 3 || !IMAGE_CONTEXT_MENU_IDS.has(item.id)
      || typeof item.label !== "string" || !item.label.trim() || item.label.length > 256 || typeof item.enabled !== "boolean")
    || !position || Object.keys(position).length !== 2 || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
    throw new TypeError("Invalid image context menu");
  }
  if (window.isDestroyed()) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let selected = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeListener?.("closed", finish);
      if (!window.isDestroyed()) window.focus();
      resolve(selected);
    };
    const menu = Menu.buildFromTemplate(items.map(item => ({
      id: item.id, label: item.label, enabled: item.enabled,
      click: () => { if (item.enabled) selected = item.id; },
    })));
    const zoom = window.webContents.getZoomFactor();
    const bounds = window.getContentBounds();
    const coordinate = (value, limit) => Math.max(0, Math.min(limit - 1, Math.round(value * zoom)));
    window.once?.("closed", finish);
    try {
      menu.popup({ window, x: coordinate(position.x, bounds.width), y: coordinate(position.y, bounds.height), callback: finish });
    } catch (error) {
      window.removeListener?.("closed", finish);
      reject(error);
    }
  });
}

const CONTEXT_MENU_ALLOWED_TYPES = new Set(["normal", "separator", "checkbox", "radio", "submenu"]);
const CONTEXT_MENU_ALLOWED_ROLES = new Set([
  "undo", "redo", "cut", "copy", "paste", "pasteAndMatchStyle", "delete", "selectAll",
]);
const MAX_CONTEXT_MENU_ITEMS = 200;
const MAX_CONTEXT_MENU_DEPTH = 6;

// macOS uses only the alpha of a template image. Accept square masks up to
// 16pt at 4x. Never interpret renderer input as a file path or encoded image.
function contextMenuIcon(mask, nativeImage) {
  if (!nativeImage || !(mask instanceof Uint8Array) || !mask.length || mask.length > 64 * 64) return;
  const size = Math.sqrt(mask.length);
  if (!Number.isInteger(size)) return;
  try {
    const bitmap = Buffer.alloc(mask.length * 4);
    for (let i = 0; i < mask.length; i++) bitmap[i * 4 + 3] = mask[i];
    const icon = nativeImage.createFromBitmap(bitmap, { width: size, height: size, scaleFactor: size / 16 });
    icon.setTemplateImage(true);
    return icon;
  } catch {
    // Keep the menu usable if the native image service is unavailable.
  }
}

function sanitizeContextMenuItems(items, onSelect, state, depth = 0) {
  if (!Array.isArray(items) || depth > MAX_CONTEXT_MENU_DEPTH) {
    throw new TypeError("Invalid context menu items");
  }
  if (depth === 0 && items.length === 0) {
    throw new TypeError("Context menu requires at least one item");
  }
  const built = [];
  for (const raw of items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new TypeError("Invalid context menu entry");
    }
    state.count += 1;
    if (state.count > MAX_CONTEXT_MENU_ITEMS) {
      throw new TypeError("Context menu exceeds maximum item limit");
    }
    const type = raw.type === undefined ? (Array.isArray(raw.submenu) ? "submenu" : "normal") : raw.type;
    if (!CONTEXT_MENU_ALLOWED_TYPES.has(type)) {
      throw new TypeError(`Unsupported context menu item type: ${String(type)}`);
    }
    if (type === "separator") {
      built.push({ type: "separator" });
      continue;
    }
    const label = typeof raw.label === "string" ? raw.label.trim() : "";
    const role = typeof raw.role === "string" && CONTEXT_MENU_ALLOWED_ROLES.has(raw.role) ? raw.role : undefined;
    if (!label && !role) {
      throw new TypeError("Context menu item requires a non-empty label or supported role");
    }
    if (label.length > 256) {
      throw new TypeError("Context menu label exceeds maximum length");
    }
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim().slice(0, 128) : undefined;
    const enabled = raw.enabled === undefined ? true : Boolean(raw.enabled);
    const icon = contextMenuIcon(raw.iconMask, state.nativeImage);
    const entry = {
      ...(id ? { id } : {}),
      ...(label ? { label: label.replaceAll("&", "&&") } : {}),
      ...(icon ? { icon } : {}),
      ...(role ? { role } : {}),
      type,
      enabled,
      registerAccelerator: false,
      ...(typeof raw.checked === "boolean" && (type === "checkbox" || type === "radio") ? { checked: raw.checked } : {}),
      ...(typeof raw.accelerator === "string" && raw.accelerator.trim() && raw.accelerator.length <= 64
        ? { accelerator: raw.accelerator.trim() }
        : {}),
    };
    if (Array.isArray(raw.submenu)) {
      entry.type = "submenu";
      entry.submenu = sanitizeContextMenuItems(raw.submenu, onSelect, state, depth + 1);
    } else if (!role && id) {
      entry.click = () => { if (enabled) onSelect(id); };
    }
    built.push(entry);
  }
  return built;
}

function showContextMenu(Menu, items, position, window, nativeImage) {
  if (!Menu || typeof Menu.buildFromTemplate !== "function") {
    throw new TypeError("Context menu service is unavailable");
  }
  if (
    position !== undefined && position !== null
    && (typeof position !== "object" || Array.isArray(position) || !Number.isFinite(position.x) || !Number.isFinite(position.y))
  ) {
    throw new TypeError("Invalid context menu position");
  }
  if (!window || window.isDestroyed?.()) return Promise.resolve(null);
  let selected = null;
  const template = sanitizeContextMenuItems(items, (id) => { selected = id; }, { count: 0, nativeImage });
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.removeListener?.("closed", finish);
      if (!window.isDestroyed?.()) window.focus?.();
      resolve(selected);
    };
    const menu = Menu.buildFromTemplate(template);
    const popupOptions = { window, callback: finish };
    if (position && Number.isFinite(position.x) && Number.isFinite(position.y)) {
      const zoom = typeof window.webContents?.getZoomFactor === "function" ? window.webContents.getZoomFactor() : 1;
      const bounds = typeof window.getContentBounds === "function" ? window.getContentBounds() : { width: 4096, height: 4096 };
      const clamp = (value, limit) => Math.max(0, Math.min(Math.max(0, limit - 1), Math.round(value * zoom)));
      popupOptions.x = clamp(position.x, bounds.width);
      popupOptions.y = clamp(position.y, bounds.height);
    }
    window.once?.("closed", finish);
    try {
      menu.popup(popupOptions);
    } catch (error) {
      window.removeListener?.("closed", finish);
      reject(error);
    }
  });
}

function isSafeExternalLink(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function buildMainWindowContextMenuTemplate(webContents, params = {}, {
  clipboard,
  shell,
  locale = "en-US",
  platform = process.platform,
} = {}) {
  const chinese = /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(String(locale || ""));
  const t = (zh, en) => (chinese ? zh : en);
  const template = [];
  const pushSep = () => {
    if (template.length > 0 && template[template.length - 1].type !== "separator") {
      template.push({ type: "separator" });
    }
  };

  // 1) Spellcheck suggestions + Add to Dictionary
  const misspelled = typeof params.misspelledWord === "string" ? params.misspelledWord.trim() : "";
  if (misspelled) {
    const suggestions = Array.isArray(params.dictionarySuggestions) ? params.dictionarySuggestions.slice(0, 6) : [];
    if (suggestions.length > 0) {
      for (const word of suggestions) {
        if (typeof word !== "string" || !word) continue;
        template.push({
          label: word,
          click: () => { try { webContents.replaceMisspelling?.(word); } catch {} },
        });
      }
    } else {
      template.push({ label: t("无拼写建议", "No Spelling Suggestions"), enabled: false });
    }
    template.push({
      label: t("添加到词典", "Add to Dictionary"),
      click: () => { try { webContents.session?.addWordToSpellCheckerDictionary?.(misspelled); } catch {} },
    });
    pushSep();
  }

  // 2) macOS Look Up selected text
  const selectionText = typeof params.selectionText === "string" ? params.selectionText.trim() : "";
  if (platform === "darwin" && selectionText && typeof webContents?.showDefinitionForSelection === "function") {
    const snippet = selectionText.length > 32 ? `${selectionText.slice(0, 32)}…` : selectionText;
    template.push({
      label: t(`查询“${snippet}”`, `Look Up "${snippet}"`),
      click: () => { try { webContents.showDefinitionForSelection(); } catch {} },
    });
    pushSep();
  }

  // 3) Clipboard / Editing actions
  const editFlags = params.editFlags && typeof params.editFlags === "object" ? params.editFlags : {};
  if (params.isEditable) {
    template.push(
      { role: "undo", label: t("撤销", "Undo"), enabled: editFlags.canUndo !== false },
      { role: "redo", label: t("重做", "Redo"), enabled: editFlags.canRedo !== false },
      { type: "separator" },
      { role: "cut", label: t("剪切", "Cut"), enabled: Boolean(editFlags.canCut ?? selectionText) },
      { role: "copy", label: t("复制", "Copy"), enabled: Boolean(editFlags.canCopy ?? selectionText) },
      { role: "paste", label: t("粘贴", "Paste"), enabled: editFlags.canPaste !== false },
      { role: "pasteAndMatchStyle", label: t("粘贴并匹配样式", "Paste and Match Style"), enabled: editFlags.canPaste !== false },
      { role: "delete", label: t("删除", "Delete"), enabled: Boolean(editFlags.canDelete ?? selectionText) },
      { type: "separator" },
      { role: "selectAll", label: t("全选", "Select All"), enabled: editFlags.canSelectAll !== false },
    );
    pushSep();
  } else if (selectionText) {
    template.push({ role: "copy", label: t("复制", "Copy") });
    pushSep();
  }

  // 4) Link actions
  if (isSafeExternalLink(params.linkURL)) {
    const linkUrl = params.linkURL.trim();
    template.push(
      {
        label: t("在浏览器中打开链接", "Open Link in Browser"),
        click: () => { try { void shell?.openExternal?.(linkUrl); } catch {} },
      },
      {
        label: t("复制链接地址", "Copy Link Address"),
        click: () => { try { clipboard?.writeText?.(linkUrl); } catch {} },
      },
    );
    pushSep();
  }

  // 5) Image actions
  if (params.mediaType === "image" && typeof params.srcURL === "string" && params.srcURL.trim()) {
    const srcUrl = params.srcURL.trim();
    if (Number.isFinite(params.x) && Number.isFinite(params.y) && typeof webContents?.copyImageAt === "function") {
      template.push({
        label: t("复制图片", "Copy Image"),
        click: () => { try { webContents.copyImageAt(params.x, params.y); } catch {} },
      });
    }
    if (isSafeExternalLink(srcUrl)) {
      template.push({
        label: t("复制图片地址", "Copy Image Address"),
        click: () => { try { clipboard?.writeText?.(srcUrl); } catch {} },
      });
    }
    if ((isSafeExternalLink(srcUrl) || /^data:image\//i.test(srcUrl)) && typeof webContents?.downloadURL === "function") {
      template.push({
        label: t("将图片另存为…", "Save Image As…"),
        click: () => { try { webContents.downloadURL(srcUrl); } catch {} },
      });
    }
    pushSep();
  }

  // 6) Inspect Element
  if (typeof webContents?.inspectElement === "function" && Number.isFinite(params.x) && Number.isFinite(params.y)) {
    template.push({
      label: t("检查元素", "Inspect Element"),
      click: () => { try { webContents.inspectElement(params.x, params.y); } catch {} },
    });
  }

  while (template.length > 0 && template[template.length - 1].type === "separator") {
    template.pop();
  }
  return template;
}

function attachMainWindowContextMenu(win, { Menu, clipboard, shell, getLocale = () => "en-US", platform = process.platform } = {}) {
  if (!win || !win.webContents || typeof win.webContents.on !== "function") return () => {};
  const handler = (_event, params) => {
    if (win.isDestroyed?.()) return;
    if (!Menu || typeof Menu.buildFromTemplate !== "function") return;
    const template = buildMainWindowContextMenuTemplate(win.webContents, params, {
      clipboard,
      shell,
      locale: typeof getLocale === "function" ? getLocale() : "en-US",
      platform,
    });
    if (template.length === 0) return;
    try {
      Menu.buildFromTemplate(template).popup({ window: win });
    } catch {
      // Ignore popup errors while window is closing
    }
  };
  win.webContents.on("context-menu", handler);
  return () => {
    win.webContents?.removeListener?.("context-menu", handler);
  };
}

module.exports = {
  NATIVE_MENU_KEYS,
  popupApplicationMenu,
  IMAGE_CONTEXT_MENU_IDS,
  popupImageContextMenu,
  showContextMenu,
  buildMainWindowContextMenuTemplate,
  attachMainWindowContextMenu,
};
