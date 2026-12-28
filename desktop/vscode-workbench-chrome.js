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
  let chrome = null, chromeKey, sourceRevision = 0, context, enabled, chatVisible, themeService, themeListener, layoutService;
  let observedGrid, gridListener;
  let chatEdge, titleActions, chatObserver;
  let state = initial;
  const style = document.createElement("style");
  // Same container and native-controls reservation as titlebarpart.css. The
  // actual parent owns macOS traffic lights; the web workbench owns all actions.
  // Mirror the right toolbar's min-content floor for the window controls and
  // the collapsed menu. An expanded menu must still shrink to trigger overflow.
  style.textContent =
    ".monaco-workbench.web.mac .part.titlebar .titlebar-left .window-controls-container { width: var(--minicode-native-controls-inset, 0px); }" +
    ".monaco-workbench.web.mac .part.titlebar > .titlebar-container.has-center > .titlebar-left:is(:not(:has(> .menubar)), :has(> .menubar.overflow-menu-only)) { min-width: min-content; }";
  document.head.appendChild(style);
  const dispose = () => {
    enabled?.reset(); chatVisible?.reset();
    themeListener?.dispose(); gridListener?.dispose();
    chatEdge?.dispose();
    chatObserver?.disconnect();
    titleActions?.dispose();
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
      "sash-hoverBorder", "modernSash-gripForeground",
      "sideBar-background", "sideBar-foreground", "sideBar-border",
      "menu-background", "menu-foreground", "menu-border", "menu-selectionBackground", "menu-selectionForeground", "menu-selectionBorder", "menu-separatorBackground",
      "dropdown-background", "dropdown-foreground", "dropdown-border", "input-background", "input-foreground", "input-border", "input-placeholderForeground",
      "list-hoverBackground", "list-hoverForeground", "list-activeSelectionBackground", "list-activeSelectionForeground",
      "button-background", "button-foreground", "button-hoverBackground", "button-border",
      "editorHoverWidget-background", "editorHoverWidget-foreground", "editorHoverWidget-border",
      "editorWidget-background", "editorWidget-foreground", "editorWidget-border", "widget-shadow", "toolbar-hoverBackground", "toolbar-hoverOutline",
    ];
    // Adapted from VS Code part.ts, relayoutWorkbenchParts (Microsoft, MIT).
    // The grid skips unchanged leaves. Reuse the editor's entire allocation,
    // never its already inset content dimensions, when the neighbour changes.
    const relayoutEditor = (editor, node) => {
      if (node.children) {
        node.children.forEach(child => relayoutEditor(editor, child));
      } else if (node.view === editor && node.cachedVisibleSize === undefined && node.box.width > 0 && node.box.height > 0) {
        node.view.layout(node.box.width, node.box.height, node.box.top, node.box.left);
      }
    };
    const syncChatEdge = () => {
      const editor = layoutService?.editorPartView;
      const adjacent = state.chatOpen && !layoutService?.chatPartView && layoutService?.isFloatingPanelsEnabled?.();
      if (chatEdge && (!adjacent || editor !== chatEdge.editor)) chatEdge.dispose();
      if (!adjacent || chatEdge || !editor || editor.layoutService !== layoutService || !layoutService.workbenchGrid?.getViews) return;

      // EditorPart.layout asks getFloatingOuterEdgeOwners for Parts.CHAT_PART
      // and its Position. The parent already allocated that pane to the right.
      // Project it only to the main editor, leaving the real grid, visibility
      // commands, auxiliary bar and getMaximumEditorDimensions on their owner.
      const visible = (part, ...args) => part === "workbench.parts.chat" || layoutService.isVisible(part, ...args);
      const right = () => 1; // Position.RIGHT (layoutService.ts)
      const projection = new Proxy(layoutService, {
        get(target, key) {
          if (key === "isVisible") return visible;
          if (key === "getChatPartPosition") return right;
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      editor.layoutService = projection;
      chatEdge = { editor, dispose() {
        chatEdge = undefined;
        if (editor.layoutService !== projection) return;
        editor.layoutService = layoutService;
        if (editor === layoutService.editorPartView && layoutService.workbenchGrid) {
          relayoutEditor(editor, layoutService.workbenchGrid.getViews());
        }
      } };
      relayoutEditor(editor, layoutService.workbenchGrid.getViews());
    };
    // The embedded workbench can be narrower than a standalone window. Let
    // the existing WorkbenchToolBar move its own actions into More Actions.
    const syncTitleActions = () => {
      const title = layoutService?.titleBarPartView;
      const bar = title?.actionToolBar;
      if (titleActions && titleActions.bar !== bar) titleActions.dispose();
      if (titleActions || !bar?.options || bar.options.responsiveBehavior || typeof bar.relayout !== "function"
        || !title.rootContainer || !title.leftContent || !title.centerContent || !title.actionToolBarElement) return;
      const { rootContainer, leftContent, centerContent, actionToolBarElement } = title;
      const getAvailableWidth = () => {
        const bounds = rootContainer.getBoundingClientRect();
        const picker = centerContent.querySelector(".command-center-center");
        const margin = parseFloat(getComputedStyle(centerContent).marginRight) || 0;
        if (!picker) return Math.max(0, bounds.right - leftContent.getBoundingClientRect().right - 2 * margin);
        // Keep navigation and one square command-center target, including
        // the original margins. Its current width changes with the toolbar.
        const box = picker.getBoundingClientRect();
        return Math.max(0, bounds.right - box.left - box.height - (parseFloat(getComputedStyle(picker).marginRight) || 0) - margin);
      };
      // Same icon width and priority handling as AuxiliaryBarPart. The chat
      // toggle returns first so the adjacent pane can be closed directly.
      const behavior = { enabled: true, kind: "all", actionMinWidth: 22, reserveMinWidth: false,
        overflowsLast: action => action.id === "_minicode.shell.chat", getAvailableWidth };
      bar.options.responsiveBehavior = behavior;
      const minimumWidth = () => {
        // A collapsed menu, native traffic lights and navigation can exceed
        // the grid minimum once the activity bar is hidden. Measure only the
        // fixed controls, never the width of an expanded menu or search box.
        const menu = leftContent.querySelector(".menubar.overflow-menu-only");
        const controls = leftContent.querySelector(".window-controls-container");
        const picker = centerContent.querySelector(".command-center-center");
        if (!menu || !controls || !picker) return 0;
        const box = picker.getBoundingClientRect();
        if (!box.height) return 0;
        const center = centerContent.getBoundingClientRect();
        const margins = getComputedStyle(centerContent);
        const left = controls.getBoundingClientRect().width + menu.getBoundingClientRect().width
          + (parseFloat(getComputedStyle(menu).marginLeft) || 0);
        const target = box.left - center.left + box.height + (parseFloat(getComputedStyle(picker).marginRight) || 0);
        // titlebarpart.css shares the remaining row 60:20 between center
        // and right when the left is at min-content. Keep More Actions too.
        const more = behavior.actionMinWidth + (parseFloat(getComputedStyle(actionToolBarElement).paddingRight) || 0);
        return Math.ceil(left + (parseFloat(margins.marginLeft) || 0) + target + (parseFloat(margins.marginRight) || 0)
          + Math.max(target / 3, more));
      };
      const fit = () => {
        if (title.actionToolBar === bar) bar.relayout();
        publish();
      };
      const observer = new ResizeObserver(fit);
      observer.observe(rootContainer);
      observer.observe(leftContent);
      // Toggling navigation or changing editor action placement can replace
      // the command center or the toolbar without resizing the window.
      const changes = new MutationObserver(fit);
      changes.observe(centerContent, { childList: true, subtree: true });
      changes.observe(actionToolBarElement, { childList: true });
      titleActions = { bar, minimumWidth, dispose() {
        titleActions = undefined;
        observer.disconnect();
        changes.disconnect();
        if (bar.options.responsiveBehavior !== behavior) return;
        behavior.getAvailableWidth = () => Infinity;
        if (title.actionToolBar === bar) bar.relayout();
        delete bar.options.responsiveBehavior;
      } };
      bar.relayout();
    };
    const readSourceMinimumWidth = () => {
      // Layout.applyPartsLayoutState replaces the grid, keeping the same
      // layout service and editor. Follow the live grid on the next layout.
      const grid = layoutService?.workbenchGrid;
      if (grid !== observedGrid) {
        gridListener?.dispose();
        observedGrid = grid;
        gridListener = grid?.onDidChange?.(publish);
      }
      const width = layoutService?.mainContainerDimension?.width;
      if (!grid || !Number.isFinite(width) || width <= 0) return;
      if (!Number.isFinite(grid.minimumWidth)) return;
      const gridMinimum = Math.max(grid.minimumWidth, titleActions?.minimumWidth() ?? 0);
      // Layout.getMaximumEditorDimensions already accounts for visible bars
      // and the panel orientation. EditorPart.minimumWidth is capped by the
      // current viewport, so use the original constraint before that cap.
      const editor = layoutService.editorPartView;
      const editorMinimum = editor?.centeredLayoutWidget?.minimumWidth;
      if (!Number.isFinite(editorMinimum) || !editor.getId || !layoutService.isVisible?.(editor.getId())) return gridMinimum;
      const available = layoutService.getMaximumEditorDimensions?.(layoutService.mainContainer)?.width;
      return Number.isFinite(available) ? Math.max(gridMinimum, width - available + editorMinimum) : gridMinimum;
    };
    // ChatHostPart.layout reserves the editor card's edge inside its own
    // allocation. The retained chat is outside this grid, with its title row
    // already allocated by the parent and no status bar of its own.
    const readFloatingChat = (root, colors) => {
      if (!state.chatOpen || !root.classList.contains("floating-panels")) return;
      const editor = root.querySelector(".part.editor:not(.modal-editor-part)");
      if (!editor) return;
      const style = getComputedStyle(editor);
      const size = value => parseFloat(value) || 0;
      const rowHeight = part => root.querySelector(part)?.getBoundingClientRect().height ?? 0;
      const outer = size(colors.getPropertyValue("--modern-ui-floating-card-outer-margin"));
      const gap = size(colors.getPropertyValue("--modern-ui-floating-card-margin"));
      // A computed 0.833333px stroke at 120% is already snapped to two
      // device pixels. Reusing that rounded string would snap down a second
      // time in the parent. Start from the original stroke token instead.
      const width = size(style.borderTopWidth);
      const stroke = width && (size(colors.getPropertyValue("--vscode-strokeThickness")) || width);
      return {
        gap, outer, top: rowHeight(".part.banner"), bottom: rowHeight(".part.statusbar") + outer,
        radius: size(style.borderTopLeftRadius), stroke, color: style.borderTopColor,
        compact: root.classList.contains("modern-ui-compact"),
      };
    };
    const readChrome = () => {
      const root = document.querySelector(".monaco-workbench");
      const titlebar = root?.querySelector(".part.titlebar");
      if (!root || !titlebar) return;
      syncChatEdge();
      syncTitleActions();
      if (!chatObserver) {
        chatObserver = new MutationObserver(publish);
        chatObserver.observe(root, { attributes: true, attributeFilter: ["class", "data-sash-grippers-hidden"] });
      }
      const colors = getComputedStyle(root);
      const titleStyle = getComputedStyle(titlebar);
      const height = titlebar.getBoundingClientRect().height;
      const themeType = themeService?.getColorTheme().type;
      const themeColors = {};
      for (const key of colorKeys) {
        const name = `--vscode-${key}`, value = colors.getPropertyValue(name).trim();
        if (value) themeColors[name] = value;
      }
      const sourceMinimumWidth = readSourceMinimumWidth();
      const floatingChat = readFloatingChat(root, colors);
      // Use the original SashSettingsController sizes and SashGrippersController idle state.
      const hoverDelay = layoutService?.configurationService?.getValue?.("workbench.sash.hoverDelay");
      const sash = {
        ...(Number.isFinite(hoverDelay) ? { hoverDelay } : {}),
        size: parseFloat(colors.getPropertyValue("--vscode-sash-size")) || 4,
        hoverSize: parseFloat(colors.getPropertyValue("--vscode-sash-hover-size")) || 4,
        modern: root.classList.contains("modern-ui"), compact: root.classList.contains("modern-ui-compact"),
        hidden: root.hasAttribute("data-sash-grippers-hidden"), motion: root.classList.contains("monaco-enable-motion"),
      };
      const nextChrome = { height, sash, ...(sourceMinimumWidth > 0 ? { sourceMinimumWidth } : {}), title: document.title, titleBackground: titleStyle.backgroundColor, titleForeground: titleStyle.color,
        ...(floatingChat ? { floatingChat } : {}),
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
          icon: source.Codicon.chatSparkle, toggled: source.ContextKeyExpr.has("minicode.shell.chatVisible") },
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
        layoutService = accessor.get(source.IWorkbenchLayoutService);
        if (layoutService?.onDidLayoutMainContainer) registrations.push(layoutService.onDidLayoutMainContainer(publish));
        const configuration = layoutService?.configurationService;
        if (configuration?.onDidChangeConfiguration) registrations.push(configuration.onDidChangeConfiguration(event => {
          if (!event.affectsConfiguration("workbench.sash.size") && !event.affectsConfiguration("workbench.sash.hoverDelay")) return;
          // Let SashSettingsController apply its style sheet before reading the resolved sizes.
          queueMicrotask(() => { if (window[key] === bridge) publish(); });
        }));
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
