"use strict";

const THREAD_MENU_ID_PREFIX = "minicode-thread:";
const DEFAULT_WINDOWS_TRAY_GUID = "e5768d8b-6936-4f45-b1ad-4c5fb414cb35";

function truncateThreadLabel(title) {
  const chars = Array.from(String(title || ""));
  return chars.length <= 35 ? String(title || "") : `${chars.slice(0, 34).join("").trimEnd()}…`;
}

function normalizeUsageLimits(raw) {
  if (!Array.isArray(raw)) return [];
  const items = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      items.push({ label: entry.trim() });
    } else if (entry && typeof entry === "object" && typeof entry.label === "string" && entry.label.trim()) {
      items.push({ label: entry.label.trim() });
    }
  }
  return items;
}

function createIndexedMenu(Menu, template) {
  const menu = Menu.buildFromTemplate(template);
  const itemsByThreadKey = new Map();

  function indexItems(list) {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const submenuItems = Array.isArray(item.submenu)
        ? item.submenu
        : Array.isArray(item.submenu?.items)
          ? item.submenu.items
          : null;
      if (submenuItems) indexItems(submenuItems);
      if (typeof item.id !== "string" || !item.id.startsWith(THREAD_MENU_ID_PREFIX)) continue;
      const sepIndex = item.id.indexOf(":", THREAD_MENU_ID_PREFIX.length);
      if (sepIndex < 0) continue;
      const key = item.id.slice(sepIndex + 1);
      const existing = itemsByThreadKey.get(key);
      if (existing) existing.push(item);
      else itemsByThreadKey.set(key, [item]);
    }
  }

  indexItems(Array.isArray(menu) ? menu : menu?.items);

  return {
    menu,
    rename(key, nextTitle) {
      const targets = itemsByThreadKey.get(key);
      if (!targets || targets.length === 0) return false;
      const nextLabel = truncateThreadLabel(nextTitle);
      let changed = false;
      for (const item of targets) {
        if (item.label !== nextLabel) {
          item.label = nextLabel;
          changed = true;
        }
      }
      return changed;
    },
  };
}

function createTaskPresence({
  app,
  Tray,
  Menu,
  nativeImage,
  nativeTheme = null,
  powerSaveBlocker,
  getPreferences,
  iconPath,
  lightIconPath = null,
  darkIconPath = null,
  linuxIconPath = null,
  trayGuid = DEFAULT_WINDOWS_TRAY_GUID,
  onOpenApp,
  onNewChat,
  onOpenThread,
  onSendFeedback = null,
  onError = () => {},
  platform = process.platform,
}) {
  const owners = new Map();
  const catalogs = new Map();
  const trackedContents = new Set();
  const displaySleepBlockers = new Set();
  let tray = null;
  let blockerId = null;
  let blockerMode = null;
  let cachedMenu = null;
  let openMenu = null;
  let dockMenu = null;
  let pendingLinuxMenuUpdate = null;
  let nativeTrayClickSuppressionReason = null;
  let clearNativeTrayClickSuppressionTimeout = null;
  let isNativeTrayMenuOpen = false;
  let themeUpdatedListener = null;

  const label = (zh, en) => /^zh(?:[-_](?:cn|sg|hans.*))?$/i.test(getPreferences().localeOverride ?? app.getLocale()) ? zh : en;
  const invoke = action => {
    if (typeof action !== "function") return;
    void Promise.resolve(action()).catch(onError);
  };
  const threadKey = thread => `${thread.remoteHostId ?? "local"}:${thread.conversationId}`;
  const uniqueThreads = threads => [...new Map(threads.map(thread => [threadKey(thread), thread])).values()];
  const withHost = (threads, remoteHostId) => (Array.isArray(threads) ? threads : []).map(thread => ({ ...thread, remoteHostId }));

  function threadItem(section, thread) {
    const key = threadKey(thread);
    const sublabel = thread.isProjectless ? label("聊天", "Chats") : thread.projectLabel;
    return {
      id: `${THREAD_MENU_ID_PREFIX}${encodeURIComponent(section)}:${key}`,
      label: truncateThreadLabel(thread.title),
      ...(sublabel ? { sublabel } : {}),
      click: () => invoke(() => onOpenThread(thread)),
    };
  }

  function group(sectionId, title, threads) {
    if (threads.length === 0) return [];
    return [
      { label: title, enabled: false },
      ...threads.slice(0, 3).map(thread => threadItem(sectionId, thread)),
      ...(threads.length > 3 ? [{ label: label("更多", "More"), submenu: threads.slice(3).map(thread => threadItem(sectionId, thread)) }] : []),
    ];
  }

  function collectUsageLimits() {
    const localCatalog = catalogs.get(null);
    if (localCatalog?.usageLimits?.length) return localCatalog.usageLimits;
    for (const catalog of catalogs.values()) {
      if (catalog.usageLimits?.length) return catalog.usageLimits;
    }
    return [];
  }

  function buildTrayTemplate() {
    const inventories = [...catalogs.values()];
    const usageLimits = platform === "darwin" ? collectUsageLimits() : [];
    const groups = [
      group("running", label("正在运行", "Running"), uniqueThreads([...owners.values()].flatMap(owner => owner.runningThreads))),
      group("unread", label("未读", "Unread"), uniqueThreads(inventories.flatMap(catalog => catalog.unreadThreads))),
      group("pinned", label("已置顶", "Pinned"), uniqueThreads(inventories.flatMap(catalog => catalog.pinnedThreads))),
      group("recent", label("最近", "Recent"), uniqueThreads(inventories.flatMap(catalog => catalog.recentThreads))),
      ...(usageLimits.length > 0
        ? [[{ label: label("用量", "Usage"), enabled: false }, ...usageLimits.map(item => ({ label: item.label, enabled: false }))]]
        : []),
    ].filter(items => items.length > 0);
    const sections = groups.flatMap((items, index) => index === 0 ? items : [{ type: "separator" }, ...items]);
    return [
      ...sections,
      ...(sections.length ? [{ type: "separator" }] : []),
      { label: label("新聊天", "New Chat"), click: () => invoke(onNewChat) },
      ...(platform === "win32"
        ? [{ label: label("发送反馈", "Send Feedback"), click: () => invoke(onSendFeedback || onOpenApp) }]
        : []),
      { type: "separator" },
      ...(platform !== "win32"
        ? [{ label: label("打开 MiniCode", "Open MiniCode"), click: () => invoke(onOpenApp) }, { type: "separator" }]
        : []),
      { label: label("退出 MiniCode", "Quit MiniCode"), click: () => app.quit() },
    ];
  }

  function refreshDockMenu() {
    if (platform !== "darwin" || !app.dock || typeof app.dock.setMenu !== "function") return;
    const inventories = [...catalogs.values()];
    const mergedThreads = uniqueThreads([
      ...inventories.flatMap(catalog => catalog.unreadThreads),
      ...inventories.flatMap(catalog => catalog.recentThreads),
    ]);
    const template = [
      ...group("dock", label("最近", "Recent"), mergedThreads),
      ...(mergedThreads.length ? [{ type: "separator" }] : []),
      { label: label("新聊天", "New Chat"), click: () => invoke(onNewChat) },
    ];
    dockMenu = createIndexedMenu(Menu, template);
    app.dock.setMenu(dockMenu.menu);
  }

  function clearPendingNativeTrayClickSuppression() {
    if (clearNativeTrayClickSuppressionTimeout !== null) {
      clearTimeout(clearNativeTrayClickSuppressionTimeout);
      clearNativeTrayClickSuppressionTimeout = null;
    }
    nativeTrayClickSuppressionReason = null;
  }

  function handleNativeTrayMenuClosed() {
    if (nativeTrayClickSuppressionReason !== "close") {
      clearPendingNativeTrayClickSuppression();
      return;
    }
    if (clearNativeTrayClickSuppressionTimeout !== null) {
      clearTimeout(clearNativeTrayClickSuppressionTimeout);
    }
    clearNativeTrayClickSuppressionTimeout = setTimeout(() => {
      clearNativeTrayClickSuppressionTimeout = null;
      if (nativeTrayClickSuppressionReason === "close") {
        nativeTrayClickSuppressionReason = null;
      }
    }, 0);
    clearNativeTrayClickSuppressionTimeout.unref?.();
  }

  function consumeIgnoredNativeTrayClick() {
    if (nativeTrayClickSuppressionReason === null) return false;
    clearPendingNativeTrayClickSuppression();
    return true;
  }

  function openNativeTrayMenu() {
    if (!tray) return;
    const indexed = cachedMenu ?? createIndexedMenu(Menu, buildTrayTemplate());
    const menu = indexed.menu;
    openMenu = indexed;
    if (typeof menu?.on === "function" || typeof menu?.once === "function") {
      if (!indexed._lifecycleAttached) {
        indexed._lifecycleAttached = true;
        const onWillShow = () => {
          isNativeTrayMenuOpen = true;
        };
        const onWillClose = () => {
          if (openMenu === indexed) openMenu = null;
          isNativeTrayMenuOpen = false;
          handleNativeTrayMenuClosed();
        };
        if (typeof menu.on === "function") {
          menu.on("menu-will-show", onWillShow);
          menu.on("menu-will-close", onWillClose);
        } else {
          indexed._lifecycleAttached = false;
          menu.once("menu-will-show", onWillShow);
          menu.once("menu-will-close", onWillClose);
        }
      }
    }
    if (typeof tray.popUpContextMenu === "function") {
      tray.popUpContextMenu(menu);
    } else if (typeof tray.setContextMenu === "function") {
      tray.setContextMenu(menu);
    }
  }

  function scheduleLinuxContextMenuFlush() {
    if (platform !== "linux" || !tray || pendingLinuxMenuUpdate !== null) return;
    pendingLinuxMenuUpdate = setImmediate(() => {
      pendingLinuxMenuUpdate = null;
      if (tray && cachedMenu && typeof tray.setContextMenu === "function") {
        tray.setContextMenu(cachedMenu.menu);
      }
    });
  }

  function refreshMenu() {
    refreshDockMenu();
    if (!tray) return;
    cachedMenu = createIndexedMenu(Menu, buildTrayTemplate());
    const usesManualDarwinPopup = platform === "darwin"
      && typeof tray.on === "function"
      && typeof tray.popUpContextMenu === "function";
    if (platform === "linux") {
      if (typeof tray.setContextMenu === "function") {
        tray.setContextMenu(cachedMenu.menu);
      }
    } else if (platform === "darwin" && !usesManualDarwinPopup) {
      if (typeof tray.setContextMenu === "function") {
        tray.setContextMenu(cachedMenu.menu);
      }
    }
  }

  function resolvePlatformIcon() {
    if (platform === "darwin") {
      const icon = nativeImage.createFromPath(iconPath).resize({ width: 22, height: 22 });
      icon.setTemplateImage?.(true);
      return icon;
    }
    if (platform === "linux") {
      const targetPath = linuxIconPath || iconPath;
      const base = nativeImage.createFromPath(targetPath);
      return typeof base?.resize === "function" ? base.resize({ width: 16, height: 16, quality: "best" }) : base;
    }
    // Windows: switch tray icon between dark and light variants according to nativeTheme.
    const wantsDark = Boolean(nativeTheme?.shouldUseDarkColors);
    const targetPath = wantsDark
      ? (darkIconPath || lightIconPath || iconPath)
      : (lightIconPath || darkIconPath || iconPath);
    const base = nativeImage.createFromPath(targetPath);
    return typeof base?.resize === "function" ? base.resize({ width: 16, height: 16, quality: "best" }) : base;
  }

  function destroyTray() {
    if (pendingLinuxMenuUpdate !== null) {
      clearImmediate(pendingLinuxMenuUpdate);
      pendingLinuxMenuUpdate = null;
    }
    clearPendingNativeTrayClickSuppression();
    if (themeUpdatedListener && nativeTheme) {
      if (typeof nativeTheme.off === "function") nativeTheme.off("updated", themeUpdatedListener);
      else if (typeof nativeTheme.removeListener === "function") nativeTheme.removeListener("updated", themeUpdatedListener);
      themeUpdatedListener = null;
    }
    openMenu = null;
    cachedMenu = null;
    isNativeTrayMenuOpen = false;
    if (tray) {
      tray.destroy();
      tray = null;
    }
  }

  function createPlatformTray() {
    const icon = resolvePlatformIcon();
    if (platform === "win32" && trayGuid && app.isPackaged !== false) {
      tray = new Tray(icon, trayGuid);
    } else {
      tray = new Tray(icon);
    }
    tray.setToolTip(app.getName());

    if (platform === "win32" && nativeTheme && typeof nativeTheme.on === "function") {
      if (darkIconPath && lightIconPath && darkIconPath !== lightIconPath) {
        themeUpdatedListener = () => {
          if (!tray || typeof tray.setImage !== "function") return;
          const updatedIcon = resolvePlatformIcon();
          if (updatedIcon) tray.setImage(updatedIcon);
        };
        nativeTheme.on("updated", themeUpdatedListener);
      }
    }

    if (typeof tray.on === "function") {
      if (platform === "darwin" && typeof tray.popUpContextMenu === "function") {
        tray.on("mouse-down", () => {
          clearPendingNativeTrayClickSuppression();
          if (isNativeTrayMenuOpen) {
            nativeTrayClickSuppressionReason = "close";
            return;
          }
          nativeTrayClickSuppressionReason = "open";
          openNativeTrayMenu();
        });
        tray.on("click", () => {
          if (!consumeIgnoredNativeTrayClick()) openNativeTrayMenu();
        });
        tray.on("right-click", () => {
          if (!consumeIgnoredNativeTrayClick()) openNativeTrayMenu();
        });
      } else if (platform === "win32") {
        tray.on("click", () => invoke(onOpenApp));
        tray.on("right-click", () => openNativeTrayMenu());
      } else if (platform === "linux") {
        tray.on("click", () => invoke(onOpenApp));
      }
    }
  }

  function syncPower() {
    // Codex parity (early-bootstrap-916 syncPowerSaveBlocker):
    // 1. prevent-display-sleep takes priority when any active CUA/voice/browser session requests it.
    // 2. Otherwise prevent-app-suspension while local tasks run (when preference enabled).
    const needDisplaySleep = displaySleepBlockers.size > 0;
    const needAppSuspension = !needDisplaySleep
      && Boolean(getPreferences().preventSleepWhileRunning)
      && [...owners.values()].some(owner => owner.hasRunningLocalTask);
    const desiredMode = needDisplaySleep
      ? "prevent-display-sleep"
      : needAppSuspension
        ? "prevent-app-suspension"
        : null;
    if (desiredMode === blockerMode) return;
    if (blockerId !== null) {
      powerSaveBlocker.stop(blockerId);
      blockerId = null;
      blockerMode = null;
    }
    if (desiredMode !== null) {
      blockerId = powerSaveBlocker.start(desiredMode);
      blockerMode = desiredMode;
    }
  }

  function setDisplaySleepBlock(contents, active) {
    if (!contents || contents.id == null) return false;
    if (!trackedContents.has(contents.id)) {
      trackedContents.add(contents.id);
      contents.once("destroyed", () => {
        trackedContents.delete(contents.id);
        displaySleepBlockers.delete(contents.id);
        releaseOwner(contents.id);
      });
    }
    if (active) displaySleepBlockers.add(contents.id);
    else displaySleepBlockers.delete(contents.id);
    syncPower();
    return displaySleepBlockers.has(contents.id);
  }

  function syncBadge() {
    const unreadCount = uniqueThreads([...catalogs.values()].flatMap(catalog => catalog.unreadThreads)).length;
    if (typeof app.setBadgeCount === "function") app.setBadgeCount(unreadCount);
    if (platform === "darwin" && app.dock && typeof app.dock.setBadge === "function") {
      app.dock.setBadge(unreadCount > 0 ? String(unreadCount) : "");
    }
  }

  function releaseOwner(id) {
    owners.delete(id);
    displaySleepBlockers.delete(id);
    syncPower();
    refreshMenu();
    syncBadge();
  }

  function update(contents, snapshot, remoteHostId = null) {
    if (!trackedContents.has(contents.id)) {
      trackedContents.add(contents.id);
      contents.once("destroyed", () => {
        trackedContents.delete(contents.id);
        releaseOwner(contents.id);
      });
    }
    const catalog = {
      runningThreads: withHost(snapshot.runningThreads, remoteHostId),
      unreadThreads: withHost(snapshot.unreadThreads, remoteHostId),
      pinnedThreads: withHost(snapshot.pinnedThreads, remoteHostId),
      recentThreads: withHost(snapshot.recentThreads, remoteHostId),
      usageLimits: normalizeUsageLimits(snapshot.usageLimits),
    };
    catalogs.set(remoteHostId, catalog);
    owners.set(contents.id, { runningThreads: catalog.runningThreads, hasRunningLocalTask: !remoteHostId && snapshot.hasRunningLocalTask });
    syncPower();
    refreshMenu();
    syncBadge();
  }

  function updateThreadTitle(remoteHostId, conversationId, title) {
    if (!conversationId || typeof title !== "string") return false;
    const resolvedHostId = remoteHostId ?? null;
    const catalog = catalogs.get(resolvedHostId);
    if (!catalog) return false;
    let updated = false;
    for (const bucket of ["runningThreads", "unreadThreads", "pinnedThreads", "recentThreads"]) {
      for (const thread of catalog[bucket]) {
        if (thread.conversationId === conversationId && thread.title !== title) {
          thread.title = title;
          updated = true;
        }
      }
    }
    if (!updated) return false;

    const key = `${resolvedHostId ?? "local"}:${conversationId}`;
    const renamedCached = cachedMenu?.rename(key, title) ?? false;
    const renamedOpen = openMenu && openMenu !== cachedMenu ? openMenu.rename(key, title) : false;
    if (renamedCached && platform === "linux") {
      scheduleLinuxContextMenuFlush();
    } else if (!renamedCached && !renamedOpen && tray) {
      refreshMenu();
    }
    if (dockMenu?.rename(key, title) && platform === "darwin" && app.dock && typeof app.dock.setMenu === "function") {
      app.dock.setMenu(dockMenu.menu);
    }
    return true;
  }

  function shouldShowTray() {
    if (platform === "darwin") return Boolean(getPreferences().macMenuBarEnabled);
    if (platform === "win32" || platform === "linux") return true;
    return false;
  }

  function syncPreferences() {
    if (shouldShowTray()) {
      if (!tray) createPlatformTray();
      refreshMenu();
    } else if (tray) {
      destroyTray();
    }
    syncPower();
    syncBadge();
  }

  function dispose() {
    owners.clear();
    catalogs.clear();
    displaySleepBlockers.clear();
    dockMenu = null;
    syncPower();
    syncBadge();
    destroyTray();
  }

  return {
    update,
    updateThreadTitle,
    releaseOwner,
    setDisplaySleepBlock,
    getPowerSaveMode: () => blockerMode,
    syncPreferences,
    dispose,
  };
}

module.exports = {
  createTaskPresence,
  DEFAULT_WINDOWS_TRAY_GUID,
  THREAD_MENU_ID_PREFIX,
  truncateThreadLabel,
};
