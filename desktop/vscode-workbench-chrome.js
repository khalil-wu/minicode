"use strict";

// This function runs in the original, owned source workbench. Every control is
// rendered by its MenuRegistry -> BrowserTitlebarPart -> WorkbenchToolBar.
// See NOTICE.source-vscode-workbench-chrome and Microsoft's original MIT notices.
async function installSourceChrome(source, initial) {
  const key = "__minicodeSourceChrome";
  if (window[key]) return window[key].update(initial);
  if (!source.CommandsRegistry || !source.MenuRegistry || !source.IContextKeyService) return null;
  const registrations = [];
  const actions = [];
  let waiting;
  let chrome = null, context, enabled, chatVisible, themeListener, layoutListener;
  let state = initial;
  const style = document.createElement("style");
  // Same container and native-controls reservation as titlebarpart.css. The
  // actual parent owns macOS traffic lights; the web workbench owns all actions.
  style.textContent = ".monaco-workbench.web.mac .part.titlebar .titlebar-left .window-controls-container { width: var(--minicode-native-controls-inset, 0px); }";
  document.head.appendChild(style);
  const publish = () => {
    const root = document.querySelector(".monaco-workbench");
    const titlebar = root?.querySelector(".part.titlebar");
    if (!root || !titlebar) return;
    const colors = getComputedStyle(root);
    const height = titlebar.getBoundingClientRect().height;
    chrome = { height, title: document.title, titleBackground: colors.getPropertyValue("--vscode-titleBar-activeBackground").trim(),
      panelBackground: colors.getPropertyValue("--vscode-sideBar-background").trim(),
      foreground: colors.getPropertyValue("--vscode-sideBar-foreground").trim()
        || colors.getPropertyValue("--vscode-foreground").trim(),
      border: colors.getPropertyValue("--vscode-sideBar-border").trim()
        || colors.getPropertyValue("--vscode-widget-border").trim() };
  };
  const append = (menu, item) => registrations.push(source.MenuRegistry.appendMenuItem(menu, item));
  const command = (id, handler) => registrations.push(source.CommandsRegistry.registerCommand(id, handler));
  const drain = () => { publish(); return { chrome, actions: actions.splice(0, actions.length) }; };
  const enqueue = action => {
    actions.push({ ...action, epoch: state.epoch });
    if (waiting) { const resolve = waiting; waiting = null; resolve(drain()); }
  };
  const modeMenu = source.MenuId.for("MiniCodeSourceMode");
  const labels = initial.labels;
  command("_minicode.shell.cowork", () => { enqueue({ kind: "mode", mode: "cowork" }); });
  command("_minicode.shell.code", () => {});
  command("_minicode.shell.chat", () => { enqueue({ kind: "toggle-chat" }); });
  append(modeMenu, { command: { id: "_minicode.shell.cowork", title: "MiniCode" }, group: "navigation", order: 1 });
  append(modeMenu, { command: { id: "_minicode.shell.code", title: "Code", toggled: source.ContextKeyExpr.true() }, group: "navigation", order: 2 });
  append(source.MenuId.TitleBar, { submenu: modeMenu, title: labels.mode, icon: source.Codicon.code,
    when: source.ContextKeyExpr.has("minicode.shell.enabled"), group: "0_leading", order: 0 });
  append(source.MenuId.TitleBar, { command: { id: "_minicode.shell.chat", title: labels.chat,
    icon: source.Codicon.layoutSidebarRight, toggled: source.ContextKeyExpr.has("minicode.shell.chatVisible") },
    when: source.ContextKeyExpr.has("minicode.shell.enabled"), group: "navigation", order: 100 });
  command("_minicode.shell.state", (accessor, value) => {
    if (!context) {
      context = accessor.get(source.IContextKeyService);
      enabled = context.createKey("minicode.shell.enabled", false);
      chatVisible = context.createKey("minicode.shell.chatVisible", true);
      themeListener = accessor.get(source.IThemeService).onDidColorThemeChange(publish);
      layoutListener = accessor.get(source.IWorkbenchLayoutService).onDidLayoutMainContainer(publish);
    }
    state = value;
    enabled.set(true);
    chatVisible.set(state.chatOpen);
    document.documentElement.style.setProperty("--minicode-native-controls-inset", `${state.nativeInset}px`);
    publish();
    return chrome;
  });
  const bridge = {
    async update(value) { return source.commands.executeCommand("_minicode.shell.state", value); },
    drain,
    next() { return actions.length ? Promise.resolve(drain()) : new Promise(resolve => { waiting = resolve; }); },
    dispose() {
      enabled?.reset(); chatVisible?.reset();
      themeListener?.dispose(); layoutListener?.dispose();
      for (const registration of registrations.reverse()) registration.dispose();
      style.remove(); document.documentElement.style.removeProperty("--minicode-native-controls-inset");
      if (waiting) { waiting(null); waiting = null; }
      delete window[key];
    },
  };
  window[key] = bridge;
  return bridge.update(initial);
}

function sourceChromeInstallScript(facadeModule, state) {
  return `(async () => {
    const base = document.getElementById('vscode-workbench-web-base-url').getAttribute('data-settings');
    const source = await import(base + '/' + ${JSON.stringify(facadeModule)});
    return (${installSourceChrome.toString()})(source, ${JSON.stringify(state)});
  })()`;
}

module.exports = { installSourceChrome, sourceChromeInstallScript };
