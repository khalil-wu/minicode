"use strict";

// This function runs in the original, owned source workbench. Every control is
// rendered by its MenuRegistry -> BrowserTitlebarPart -> WorkbenchToolBar.
// See NOTICE.source-vscode-workbench-chrome and Microsoft's original MIT notices.
async function installSourceChrome(source, initial) {
  const key = "__minicodeSourceChrome";
  if (window[key]) return window[key].update(initial);
  if (!source.CommandsRegistry || !source.MenuRegistry || !source.IContextKeyService) return null;
  const registrations = [];
  let labelRegistrations = [], registeredLabels;
  const actions = [];
  let waiting, chromeDirty = false;
  let chrome = null, chromeKey, sourceRevision = 0, context, enabled, chatVisible, themeService, themeListener, layoutListener;
  let state = initial;
  const style = document.createElement("style");
  // Same container and native-controls reservation as titlebarpart.css. The
  // actual parent owns macOS traffic lights; the web workbench owns all actions.
  style.textContent = ".monaco-workbench.web.mac .part.titlebar .titlebar-left .window-controls-container { width: var(--minicode-native-controls-inset, 0px); }";
  document.head.appendChild(style);
  const dispose = () => {
    enabled?.reset(); chatVisible?.reset();
    themeListener?.dispose(); layoutListener?.dispose();
    for (const registration of labelRegistrations) registration.dispose();
    for (const registration of registrations.reverse()) registration.dispose();
    style.remove(); document.documentElement.style.removeProperty("--minicode-native-controls-inset");
    if (waiting) { waiting(null); waiting = null; }
    delete window[key];
  };
  try {
    // Original WebviewThemeDataProvider projects the current source theme;
    // keep this limited role snapshot on that same live IThemeService.
    const colorKeys = [
      "foreground", "descriptionForeground", "disabledForeground", "errorForeground", "focusBorder", "contrastBorder", "contrastActiveBorder",
      "textLink-foreground", "textLink-activeForeground", "editor-background", "editor-foreground",
      "sideBar-background", "sideBar-foreground", "sideBar-border",
      "menu-background", "menu-foreground", "menu-border", "menu-selectionBackground", "menu-selectionForeground", "menu-selectionBorder", "menu-separatorBackground",
      "dropdown-background", "dropdown-foreground", "dropdown-border", "input-background", "input-foreground", "input-border", "input-placeholderForeground",
      "list-hoverBackground", "list-hoverForeground", "list-activeSelectionBackground", "list-activeSelectionForeground",
      "button-background", "button-foreground", "button-hoverBackground", "button-border",
      "editorHoverWidget-background", "editorHoverWidget-foreground", "editorHoverWidget-border",
      "editorWidget-background", "editorWidget-foreground", "editorWidget-border", "widget-shadow", "toolbar-hoverBackground", "toolbar-hoverOutline",
    ];
    const readChrome = () => {
      const root = document.querySelector(".monaco-workbench");
      const titlebar = root?.querySelector(".part.titlebar");
      if (!root || !titlebar) return;
      const colors = getComputedStyle(root);
      const titleStyle = getComputedStyle(titlebar);
      const height = titlebar.getBoundingClientRect().height;
      const themeType = themeService?.getColorTheme().type;
      const themeColors = {};
      for (const key of colorKeys) {
        const name = `--vscode-${key}`, value = colors.getPropertyValue(name).trim();
        if (value) themeColors[name] = value;
      }
      const nextChrome = { height, title: document.title, titleBackground: titleStyle.backgroundColor, titleForeground: titleStyle.color,
        panelBackground: colors.getPropertyValue("--vscode-sideBar-background").trim(),
        foreground: colors.getPropertyValue("--vscode-sideBar-foreground").trim()
          || colors.getPropertyValue("--vscode-foreground").trim(),
        border: colors.getPropertyValue("--vscode-sideBar-border").trim()
          || colors.getPropertyValue("--vscode-contrastBorder").trim(),
        ...(["light", "dark", "hcDark", "hcLight"].includes(themeType) ? { theme: { type: themeType, colors: themeColors } } : {}) };
      const nextKey = JSON.stringify(nextChrome);
      if (nextKey !== chromeKey) {
        chromeKey = nextKey;
        chrome = { ...nextChrome, sourceRevision: ++sourceRevision };
        chromeDirty = true;
      }
    };
    const append = (menu, item) => registrations.push(source.MenuRegistry.appendMenuItem(menu, item));
    const command = (id, handler) => registrations.push(source.CommandsRegistry.registerCommand(id, handler));
    const drain = () => { readChrome(); chromeDirty = false; return { epoch: state.epoch, chrome, actions: actions.splice(0, actions.length) }; };
    const wake = () => {
      if (waiting && (chromeDirty || actions.length)) { const resolve = waiting; waiting = null; resolve(drain()); }
    };
    const publish = () => { readChrome(); wake(); };
    const enqueue = action => {
      actions.push({ ...action, epoch: state.epoch });
      wake();
    };
    const modeMenu = source.MenuId.for("MiniCodeSourceMode");
    command("_minicode.shell.cowork", () => { enqueue({ kind: "mode", mode: "cowork" }); });
    command("_minicode.shell.code", () => {});
    command("_minicode.shell.chat", () => { enqueue({ kind: "toggle-chat" }); });
    append(modeMenu, { command: { id: "_minicode.shell.cowork", title: "MiniCode" }, group: "navigation", order: 1 });
    append(modeMenu, { command: { id: "_minicode.shell.code", title: "Code", toggled: source.ContextKeyExpr.true() }, group: "navigation", order: 2 });
    const updateLabels = labels => {
      if (registeredLabels?.mode === labels.mode && registeredLabels?.chat === labels.chat) return;
      for (const registration of labelRegistrations) registration.dispose();
      labelRegistrations = [
        source.MenuRegistry.appendMenuItem(source.MenuId.TitleBar, { submenu: modeMenu, title: labels.mode, icon: source.Codicon.code,
          when: source.ContextKeyExpr.has("minicode.shell.enabled"), group: "0_leading", order: 0 }),
        source.MenuRegistry.appendMenuItem(source.MenuId.TitleBar, { command: { id: "_minicode.shell.chat", title: labels.chat,
          icon: source.Codicon.layoutSidebarRight, toggled: source.ContextKeyExpr.has("minicode.shell.chatVisible") },
          when: source.ContextKeyExpr.has("minicode.shell.enabled"), group: "navigation", order: 100 }),
      ];
      registeredLabels = { ...labels };
    };
    command("_minicode.shell.state", (accessor, value) => {
      if (!context) {
        context = accessor.get(source.IContextKeyService);
        enabled = context.createKey("minicode.shell.enabled", false);
        chatVisible = context.createKey("minicode.shell.chatVisible", true);
        themeService = accessor.get(source.IThemeService);
        themeListener = themeService.onDidColorThemeChange(publish);
        layoutListener = accessor.get(source.IWorkbenchLayoutService).onDidLayoutMainContainer(publish);
      }
      if (state.epoch !== value.epoch) chromeDirty = true;
      state = value;
      updateLabels(state.labels);
      enabled.set(true);
      chatVisible.set(state.chatOpen);
      document.documentElement.style.setProperty("--minicode-native-controls-inset", `${state.nativeInset}px`);
      publish();
      return chrome;
    });
    const bridge = {
      async update(value) { return source.commands.executeCommand("_minicode.shell.state", value); },
      drain,
      next() { return chromeDirty || actions.length ? Promise.resolve(drain()) : new Promise(resolve => { waiting = resolve; }); },
      dispose,
    };
    window[key] = bridge;
    return await bridge.update(initial);
  } catch (error) { dispose(); throw error; }
}

function sourceChromeInstallScript(facadeModule, state) {
  return `(async () => {
    const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
    const source = await import(base + '/' + ${JSON.stringify(facadeModule)});
    return (${installSourceChrome.toString()})(source, ${JSON.stringify(state)});
  })()`;
}

module.exports = { installSourceChrome, sourceChromeInstallScript };
