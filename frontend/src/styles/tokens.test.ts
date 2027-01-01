/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("keeps the navigation unread slot full width inside the More menu's non-flex icon wrapper", async () => {
  const postcss = (await import("postcss")).default;
  const shell = postcss.parse(readFileSync(resolve(__dirname, "../shell/shell.css"), "utf8"));
  const slot: Record<string, string> = {};
  shell.walkRules(".mc-sidebar-unread-dot", rule => {
    rule.walkDecls(decl => { slot[decl.prop] = decl.value; });
  });
  expect(slot).toMatchObject({ "min-width": "20px", height: "20px", "flex-shrink": "0" });
});

it("uses the sidebar unread accent unless the active light or dark preset overrides it", async () => {
  const postcss = (await import("postcss")).default;
  const utilities = postcss.parse(readFileSync(resolve(__dirname, "./utilities.css"), "utf8"));
  for (const selector of [".mc-session-unread-dot", ".mc-sidebar-unread-dot::before"]) {
    const fills: string[] = [];
    utilities.walkRules(rule => {
      if (rule.selectors.includes(selector)) rule.walkDecls("background", decl => { fills.push(decl.value); });
    });
    expect(fills).toEqual(["var(--color-unread, var(--color-accent, var(--codex-switch-track-checked, var(--app-color-accent-blue))))"]);
  }

  const style = document.createElement("style");
  style.textContent = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const root = document.documentElement;
  const { theme, codeTheme } = root.dataset;
  document.head.append(style);
  try {
    for (const variant of ["light", "dark"]) {
      root.dataset.theme = variant;
      for (const preset of ["codex", "catppuccin", "everforest", "rose-pine", "raycast", "absolutely", "monokai", "gruvbox", "sentry", "vscode-plus"]) {
        root.dataset.codeTheme = preset;
        const tokens = getComputedStyle(root);
        const shade = tokens.getPropertyValue("--color-unread").trim();
        if (variant === "light" && ["everforest", "rose-pine", "raycast", "absolutely"].includes(preset)) {
          expect(shade).toMatch(/84%,\s*black\)$/);
        } else if (variant === "dark" && ["gruvbox", "monokai", "vscode-plus", "sentry", "absolutely"].includes(preset)) {
          expect(shade).toMatch(/75%,\s*white\)$/);
        } else {
          expect(shade).toBe("");
        }
        if (preset === "codex") expect(tokens.getPropertyValue("--codex-switch-track-checked").trim()).toBe("#0285ff");
      }
    }
  } finally {
    if (theme === undefined) delete root.dataset.theme;
    else root.dataset.theme = theme;
    if (codeTheme === undefined) delete root.dataset.codeTheme;
    else root.dataset.codeTheme = codeTheme;
    style.remove();
  }
});

it("aligns --codex-shadow-md, --codex-shadow-lg, --codex-shadow-card, --codex-shadow-xl, and --codex-shadow-viewer-surface to upstream a22ebfba2edf.css / c1686baad7bb.css across root, dark, and light themes", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = tokensCss;
  document.head.appendChild(styleEl);
  try {
    const assertShadows = () => {
      const style = getComputedStyle(document.documentElement);
      expect(style.getPropertyValue("--codex-shadow-md").trim()).toBe("0px 2px 4px -1px #00000014");
      expect(style.getPropertyValue("--codex-shadow-lg").trim()).toBe("0px 4px 8px -2px #0000001a");
      expect(style.getPropertyValue("--codex-shadow-card").trim()).toBe("0px 4px 16px 0px #0000000d");
      expect(style.getPropertyValue("--codex-shadow-xl").trim()).toBe("0px 8px 16px -4px #0000001f");
      expect(style.getPropertyValue("--codex-shadow-viewer-surface").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "0 0 0 1px var(--codex-border-subtle), var(--codex-shadow-card)",
      );
      expect(style.getPropertyValue("--hairline-width").trim()).toBe("1px");
    };

    document.documentElement.removeAttribute("data-theme");
    assertShadows();

    document.documentElement.setAttribute("data-theme", "dark");
    assertShadows();

    document.documentElement.setAttribute("data-theme", "light");
    assertShadows();
  } finally {
    document.documentElement.removeAttribute("data-theme");
    styleEl.remove();
  }
});

it("keeps --hairline-width DPR-adaptive (1px base, 0.5px at 2dppx) while --codex-shadow-viewer-surface stays fixed at 1px", async () => {
  const postcss = (await import("postcss")).default;
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const root = postcss.parse(tokensCss);
  const hairlineDecls: Array<{ context: string; value: string }> = [];
  root.walkDecls("--hairline-width", (decl) => {
    const parentRule = decl.parent;
    const grandparent = parentRule?.parent;
    const context =
      grandparent?.type === "atrule"
        ? `@${grandparent.name} ${grandparent.params}`
        : parentRule?.type === "rule"
          ? parentRule.selector
          : "unknown";
    hairlineDecls.push({ context: context.replace(/\s+/g, " ").trim(), value: decl.value.trim() });
  });
  expect(hairlineDecls).toEqual([
    { context: ":root", value: "1px" },
    { context: "@media (-webkit-min-device-pixel-ratio: 2), (min-resolution: 2dppx)", value: "0.5px" },
  ]);

  const styleEl = document.createElement("style");
  styleEl.textContent = tokensCss;
  document.head.appendChild(styleEl);
  try {
    document.documentElement.style.setProperty("--hairline-width", "0.5px");
    const viewerShadow = getComputedStyle(document.documentElement)
      .getPropertyValue("--codex-shadow-viewer-surface")
      .trim()
      .replace(/\s*,\s*/g, ", ");
    expect(viewerShadow).toBe("0 0 0 1px var(--codex-border-subtle), var(--codex-shadow-card)");
  } finally {
    document.documentElement.style.removeProperty("--hairline-width");
    styleEl.remove();
  }
});

it("excludes .mc-file-viewer-directory-menu from superellipse(1.5) 20px context-menu radius while keeping other menus on 20px", async () => {
  const postcss = (await import("postcss")).default;
  const fileViewerCss = readFileSync(resolve(__dirname, "../panels/file-viewer/FileViewerPanel.css"), "utf8");
  const uiPolishCss = readFileSync(resolve(__dirname, "./ui-polish.css"), "utf8");
  const parsed = postcss.parse(uiPolishCss);
  const unwrappedSupports: string[] = [];
  parsed.walkAtRules("supports", (atRule) => {
    if (atRule.params.replace(/\s+/g, " ").includes("corner-shape: superellipse(1.5)")) {
      atRule.nodes?.forEach((node) => unwrappedSupports.push(node.toString()));
    }
  });
  expect(unwrappedSupports.length).toBeGreaterThan(0);

  const styleEl = document.createElement("style");
  styleEl.textContent = `${fileViewerCss}\n${unwrappedSupports.join("\n")}`;
  document.head.appendChild(styleEl);

  const dirMenu = document.createElement("div");
  dirMenu.className = "context-menu-surface mc-file-viewer-directory-menu";
  const dirItem = document.createElement("div");
  dirItem.className = "mc-menu-item";
  dirMenu.appendChild(dirItem);

  const otherMenu = document.createElement("div");
  otherMenu.className = "context-menu-surface";
  const otherItem = document.createElement("div");
  otherItem.className = "mc-menu-item";
  otherMenu.appendChild(otherItem);

  document.body.append(dirMenu, otherMenu);
  try {
    expect(getComputedStyle(dirMenu).borderRadius).toBe("12px");
    expect(getComputedStyle(dirItem).borderRadius).not.toBe("15px");
    expect(getComputedStyle(otherMenu).borderRadius).toBe("20px");
    expect(getComputedStyle(otherItem).borderRadius).toBe("15px");
    expect(unwrappedSupports.join("\n")).toContain(
      ".context-menu-surface:not(.mc-editor-menu-surface, .mc-file-viewer-directory-menu)",
    );
  } finally {
    dirMenu.remove();
    otherMenu.remove();
    styleEl.remove();
  }
});

it("mirrors --color-border in [data-theme=dark] so nested dark containers do not inherit light border ink", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = tokensCss;
  document.head.appendChild(styleEl);
  const lightHost = document.createElement("div");
  lightHost.setAttribute("data-theme", "light");
  const nestedDark = document.createElement("div");
  nestedDark.setAttribute("data-theme", "dark");
  lightHost.appendChild(nestedDark);
  document.body.appendChild(lightHost);
  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  try {
    document.documentElement.removeAttribute("data-theme");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.084)");

    document.documentElement.setAttribute("data-theme", "dark");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.084)");

    document.documentElement.setAttribute("data-theme", "light");
    expect(getComputedStyle(lightHost).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(26, 28, 31, 0.078)");
    expect(getComputedStyle(nestedDark).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.084)");
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    lightHost.remove();
    styleEl.remove();
  }
});

it("defines --theme-variant matching upstream a22ebfba2edf.css across root, dark, light, and nested theme boundaries", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = tokensCss;
  document.head.appendChild(styleEl);

  const lightHost = document.createElement("div");
  lightHost.setAttribute("data-theme", "light");
  const nestedDark = document.createElement("div");
  nestedDark.setAttribute("data-theme", "dark");
  const nestedLight = document.createElement("div");
  nestedLight.setAttribute("data-theme", "light");
  lightHost.appendChild(nestedDark);
  nestedDark.appendChild(nestedLight);
  document.body.appendChild(lightHost);

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  try {
    document.documentElement.removeAttribute("data-theme");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--theme-variant").trim()).toBe("dark");

    document.documentElement.setAttribute("data-theme", "dark");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--theme-variant").trim()).toBe("dark");

    document.documentElement.setAttribute("data-theme", "light");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--theme-variant").trim()).toBe("light");
    expect(getComputedStyle(lightHost).getPropertyValue("--theme-variant").trim()).toBe("light");
    expect(getComputedStyle(nestedDark).getPropertyValue("--theme-variant").trim()).toBe("dark");
    expect(getComputedStyle(nestedLight).getPropertyValue("--theme-variant").trim()).toBe("light");
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    lightHost.remove();
    styleEl.remove();
  }
});

it("aligns --alpha-30, --scrollbar-color, --color-border-subtle, and --color-border-strong across root, dark, light, and nested theme boundaries", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = tokensCss;
  document.head.appendChild(styleEl);

  const lightHost = document.createElement("div");
  lightHost.setAttribute("data-theme", "light");
  const nestedDark = document.createElement("div");
  nestedDark.setAttribute("data-theme", "dark");
  lightHost.appendChild(nestedDark);
  document.body.appendChild(lightHost);

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  try {
    document.documentElement.removeAttribute("data-theme");
    const rootStyle = getComputedStyle(document.documentElement);
    expect(rootStyle.getPropertyValue("--alpha-30").trim()).toBe("#ffffff4d");
    expect(rootStyle.getPropertyValue("--scrollbar-color").trim()).toBe("var(--alpha-30)");
    expect(rootStyle.getPropertyValue("--color-border-subtle").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.042)");
    expect(rootStyle.getPropertyValue("--color-border-strong").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.156)");

    document.documentElement.setAttribute("data-theme", "dark");
    const darkStyle = getComputedStyle(document.documentElement);
    expect(darkStyle.getPropertyValue("--alpha-30").trim()).toBe("#ffffff4d");
    expect(darkStyle.getPropertyValue("--scrollbar-color").trim()).toBe("var(--alpha-30)");
    expect(darkStyle.getPropertyValue("--color-border-subtle").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.042)");
    expect(darkStyle.getPropertyValue("--color-border-strong").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.156)");

    document.documentElement.setAttribute("data-theme", "light");
    const lightStyle = getComputedStyle(lightHost);
    expect(lightStyle.getPropertyValue("--alpha-30").trim()).toBe("#0d0d0d4d");
    expect(lightStyle.getPropertyValue("--scrollbar-color").trim()).toBe("var(--alpha-30)");
    expect(lightStyle.getPropertyValue("--color-border-subtle").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(26, 28, 31, 0.049)");
    expect(lightStyle.getPropertyValue("--color-border-strong").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(26, 28, 31, 0.117)");

    const nestedDarkStyle = getComputedStyle(nestedDark);
    expect(nestedDarkStyle.getPropertyValue("--alpha-30").trim()).toBe("#ffffff4d");
    expect(nestedDarkStyle.getPropertyValue("--scrollbar-color").trim()).toBe("var(--alpha-30)");
    expect(nestedDarkStyle.getPropertyValue("--color-border-subtle").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.042)");
    expect(nestedDarkStyle.getPropertyValue("--color-border-strong").trim().replace(/\s*,\s*/g, ", ")).toBe("rgba(255, 255, 255, 0.156)");
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    lightHost.remove();
    styleEl.remove();
  }
});

it("keeps self-matching :where([data-theme=\"dark\"]) and @container style(--theme-variant: dark) fallback on the 3 controlSurface sites and compiles cleanly in LightningCSS", async () => {
  const postcss = (await import("postcss")).default;
  const lightningcss = await import("lightningcss");
  const expectedRing = "0 0 0 var(--hairline-width) var(--codex-border-default), var(--codex-shadow-xl-spread)";
  const sites = [
    {
      path: "../panels/EditorChrome.css",
      darkSelector: '.mc-editor-breadcrumb-capsule:where([data-theme="dark"])',
      containerSelector: ".mc-editor-breadcrumb-capsule:where(:not([data-theme]))",
    },
    {
      path: "../panels/FileViewModeButton.css",
      darkSelector: '.mc-file-view-mode:where([data-theme="dark"])',
      containerSelector: ".mc-file-view-mode:where(:not([data-theme]))",
    },
    {
      path: "../shell/NewTabPage.css",
      darkSelector: '.mc-new-tab-search-field:where([data-theme="dark"])',
      containerSelector: ".mc-new-tab-search-field:where(:not([data-theme]))",
    },
  ] as const;

  for (const site of sites) {
    const css = readFileSync(resolve(__dirname, site.path), "utf8");
    const root = postcss.parse(css);
    let foundDark = "";
    let foundContainer = "";
    let foundLightOverride = false;
    root.walkRules((rule) => {
      if (rule.parent?.type === "root" && rule.selector.replace(/\s+/g, " ").trim() === site.darkSelector) {
        rule.walkDecls("box-shadow", (decl) => {
          foundDark = decl.value.replace(/\s*,\s*/g, ", ").trim();
        });
      }
      if (site.path === "../shell/NewTabPage.css" && rule.selector.replace(/\s+/g, " ").trim() === '[data-theme="light"] .mc-new-tab-search-field') {
        rule.walkDecls("box-shadow", () => { foundLightOverride = true; });
      }
    });
    root.walkAtRules("container", (atRule) => {
      if (atRule.params.replace(/\s+/g, " ").trim() !== "style(--theme-variant: dark)") return;
      atRule.walkRules((rule) => {
        if (rule.selector.replace(/\s+/g, " ").trim() !== site.containerSelector) return;
        rule.walkDecls("box-shadow", (decl) => {
          foundContainer = decl.value.replace(/\s*,\s*/g, ", ").trim();
        });
      });
    });
    expect(foundDark, `${site.path} self-matching dark`).toBe(expectedRing);
    expect(foundContainer, `${site.path} style container fallback`).toBe(expectedRing);
    expect(foundLightOverride, `${site.path} non-upstream light box-shadow override`).toBe(false);

    const compiled = lightningcss.transform({
      filename: site.path,
      code: Buffer.from(css),
      minify: true,
      targets: { chrome: 148 << 16 },
    });
    expect(compiled.warnings, site.path).toEqual([]);
    const out = compiled.code.toString();
    expect(out, site.path).toContain(site.darkSelector.replace(/"dark"/g, "dark"));
    expect(out, site.path).toContain("@container style(--theme-variant:dark)");
    expect(out, site.path).toContain(site.containerSelector);
  }
});

it("defines --color-text, --alpha-base, and @supports color-mix upgrade for --alpha-30 matching upstream a22ebfba2edf.css@23574", async () => {
  const postcss = (await import("postcss")).default;
  const lightningcss = await import("lightningcss");
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const root = postcss.parse(tokensCss);

  const scopeDecls = new Map<string, Map<string, string>>();
  let supportsAlpha30: { selector: string; value: string } | null = null;
  root.walkRules((rule) => {
    const sel = rule.selector.replace(/\s+/g, " ").trim();
    if (rule.parent?.type === "root" && [":root", '[data-theme="light"]', '[data-theme="dark"]'].includes(sel)) {
      const map = scopeDecls.get(sel) ?? new Map<string, string>();
      rule.walkDecls((decl) => {
        if (decl.prop === "--color-text" || decl.prop === "--alpha-base") {
          map.set(decl.prop, decl.value.trim());
        }
      });
      scopeDecls.set(sel, map);
    }
  });
  root.walkAtRules("supports", (atRule) => {
    if (!atRule.params.replace(/\s+/g, " ").includes("color-mix(in lab, red, red)")) return;
    atRule.walkRules((rule) => {
      rule.walkDecls("--alpha-30", (decl) => {
        supportsAlpha30 = {
          selector: rule.selector.replace(/\s+/g, " ").trim(),
          value: decl.value.replace(/\s+/g, " ").trim(),
        };
      });
    });
  });

  for (const sel of [":root", '[data-theme="light"]', '[data-theme="dark"]']) {
    expect(scopeDecls.get(sel)?.get("--color-text"), `${sel} --color-text`).toBe("var(--text-primary)");
    expect(scopeDecls.get(sel)?.get("--alpha-base"), `${sel} --alpha-base`).toBe("var(--color-text)");
  }
  expect(supportsAlpha30).toEqual({
    selector: ':root, [data-theme="light"], [data-theme="dark"]',
    value: "color-mix(in oklab, var(--alpha-base) 30%, transparent)",
  });

  const compiled = lightningcss.transform({
    filename: "./tokens.css",
    code: Buffer.from(tokensCss),
    minify: true,
    targets: { chrome: 148 << 16 },
  });
  expect(compiled.warnings).toEqual([]);
  const out = compiled.code.toString();
  expect(out).toContain("--color-text:var(--text-primary)");
  expect(out).toContain("--alpha-base:var(--color-text)");
  expect(out).toContain("@supports (color:color-mix(in lab, red, red)){:root,[data-theme=light],[data-theme=dark]{--alpha-30:color-mix(in oklab, var(--alpha-base) 30%, transparent)}}");
});

it("aligns ModelPickerMenu .composer-model-view-panel padding to upstream 4px and removes dead [data-panel=simple] rule", async () => {
  const postcss = (await import("postcss")).default;
  const composerCss = readFileSync(resolve(__dirname, "../composer/composer.css"), "utf8");
  const root = postcss.parse(composerCss);
  const panelDecls: Array<{ selector: string; prop: string; value: string }> = [];
  root.walkRules((rule) => {
    if (!rule.selector.includes(".composer-model-view-panel")) return;
    rule.walkDecls((decl) => {
      panelDecls.push({ selector: rule.selector.trim(), prop: decl.prop, value: decl.value.trim() });
    });
  });
  expect(panelDecls.some((d) => d.selector.includes('data-panel="simple"'))).toBe(false);
  expect(panelDecls).toContainEqual({ selector: ".composer-model-view-panel", prop: "padding", value: "4px" });
});

it("aligns ModelPickerMenu .composer-effort-control (.SimpleView-ZBgvlc) and .composer-model-list-motion (.ModelListMotion-iyH7rX)", async () => {
  const postcss = (await import("postcss")).default;
  const composerCss = readFileSync(resolve(__dirname, "../composer/composer.css"), "utf8");
  const root = postcss.parse(composerCss);
  const declsFor = (selector: string) => {
    const out: Record<string, string> = {};
    root.walkRules((rule) => {
      if (rule.selector.trim() !== selector) return;
      rule.walkDecls((decl) => { out[decl.prop] = decl.value.trim(); });
    });
    return out;
  };
  expect(declsFor(".composer-effort-control")).toMatchObject({
    "box-sizing": "border-box",
    display: "grid",
    "align-items": "center",
    "min-height": "36px",
    "padding-block": "4px",
  });
  expect(declsFor(".composer-effort-control:not(:empty)")).toMatchObject({
    "min-height": "calc(var(--spacing-1, 4px) * 10)",
  });
  expect(declsFor(".composer-model-list-motion")).toMatchObject({
    "margin-block-end": "-4px",
    "margin-inline": "-4px",
  });
  expect(declsFor(".composer-model-options")["margin-block-end"]).toBeUndefined();
});

it("aligns --codex-model-picker-overlay-shadow to single outer .5px ring in light mode and single inset .5px ring in dark mode (c1686baad7bb.css@92936,102504,256880,38154)", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = tokensCss;
  document.head.appendChild(styleEl);

  const lightHost = document.createElement("div");
  lightHost.setAttribute("data-theme", "light");
  const nestedDark = document.createElement("div");
  nestedDark.setAttribute("data-theme", "dark");
  lightHost.appendChild(nestedDark);
  document.body.appendChild(lightHost);

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const expectedLight = "0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f";
  const expectedDark = "inset 0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f";
  try {
    document.documentElement.removeAttribute("data-theme");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--codex-model-picker-overlay-shadow").trim().replace(/\s*,\s*/g, ", ")).toBe(expectedDark);

    document.documentElement.setAttribute("data-theme", "dark");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--codex-model-picker-overlay-shadow").trim().replace(/\s*,\s*/g, ", ")).toBe(expectedDark);

    document.documentElement.setAttribute("data-theme", "light");
    expect(getComputedStyle(lightHost).getPropertyValue("--codex-model-picker-overlay-shadow").trim().replace(/\s*,\s*/g, ", ")).toBe(expectedLight);
    expect(getComputedStyle(nestedDark).getPropertyValue("--codex-model-picker-overlay-shadow").trim().replace(/\s*,\s*/g, ", ")).toBe(expectedDark);
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    lightHost.remove();
    styleEl.remove();
  }
});

it("aligns .context-menu-surface default --menu-shadow with --codex-model-picker-overlay-shadow and preserves menu-specific overrides across ui-polish.css and aura.css", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const uiPolishCss = readFileSync(resolve(__dirname, "./ui-polish.css"), "utf8");
  const auraCss = readFileSync(resolve(__dirname, "./aura.css"), "utf8");
  const sortMenuCss = readFileSync(resolve(__dirname, "../shell/SidebarSortMenu.css"), "utf8");

  const orders: [string, string][] = [
    ["ui-polish-then-aura", `${tokensCss}\n${sortMenuCss}\n${uiPolishCss}\n${auraCss}`],
    ["aura-then-ui-polish", `${tokensCss}\n${sortMenuCss}\n${auraCss}\n${uiPolishCss}`],
  ];

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const expectedLight = "0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f";
  const expectedDark = "inset 0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f";
  const norm = (v: string) => v.trim().replace(/\s*,\s*/g, ", ");

  for (const [, css] of orders) {
    const styleEl = document.createElement("style");
    styleEl.textContent = css;
    document.head.appendChild(styleEl);

    const lightHost = document.createElement("div");
    lightHost.setAttribute("data-theme", "light");
    const nestedDark = document.createElement("div");
    nestedDark.setAttribute("data-theme", "dark");
    const plainMenu = document.createElement("div");
    plainMenu.className = "context-menu-surface";
    const sortMenu = document.createElement("div");
    sortMenu.className = "context-menu-surface mc-sidebar-sort-menu";
    const nestedPlain = document.createElement("div");
    nestedPlain.className = "context-menu-surface";
    const nestedSort = document.createElement("div");
    nestedSort.className = "context-menu-surface mc-sidebar-sort-menu";
    nestedDark.append(nestedPlain, nestedSort);
    lightHost.append(plainMenu, sortMenu, nestedDark);
    document.body.appendChild(lightHost);

    try {
      expect(getComputedStyle(plainMenu).boxShadow.trim()).toBe("var(--menu-shadow)");
      expect(getComputedStyle(sortMenu).boxShadow.trim()).toBe("var(--menu-shadow)");
      expect(getComputedStyle(plainMenu).getPropertyValue("--menu-shadow").trim()).toBe("var(--codex-model-picker-overlay-shadow)");
      expect(norm(getComputedStyle(plainMenu).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedLight);
      expect(norm(getComputedStyle(nestedPlain).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedDark);
      expect(getComputedStyle(sortMenu).getPropertyValue("--menu-shadow").trim()).toContain("var(--sort-menu-ring)");
      expect(getComputedStyle(sortMenu).getPropertyValue("--menu-shadow").trim()).not.toContain("inset");
      expect(getComputedStyle(nestedSort).getPropertyValue("--menu-shadow").trim()).toContain("inset var(--sort-menu-ring)");

      document.documentElement.setAttribute("data-theme", "dark");
      const rootPlain = document.createElement("div");
      rootPlain.className = "context-menu-surface";
      document.body.appendChild(rootPlain);
      try {
        expect(norm(getComputedStyle(rootPlain).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedDark);
        expect(getComputedStyle(rootPlain).getPropertyValue("--menu-shadow").trim()).toBe("var(--codex-model-picker-overlay-shadow)");
      } finally {
        rootPlain.remove();
      }
    } finally {
      if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevRootTheme);
      lightHost.remove();
      styleEl.remove();
    }
  }
});

it("matches SettingsCenter generic select dark inset ring fallback for both root and nested [data-theme=dark]", () => {
  const settingsCss = readFileSync(resolve(__dirname, "../overlays/SettingsCenter.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = settingsCss;
  document.head.appendChild(styleEl);

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const workspace = document.createElement("div");
  workspace.className = "settings-workspace";
  const select = document.createElement("div");
  select.className = "settings-select";
  select.setAttribute("data-open", "true");
  workspace.appendChild(select);

  const popover = document.createElement("div");
  popover.className = "mc-select-popover";
  popover.setAttribute("data-settings-select", "true");

  const darkWrap = document.createElement("div");
  darkWrap.setAttribute("data-theme", "dark");
  const nestedPopover = document.createElement("div");
  nestedPopover.className = "mc-select-popover";
  nestedPopover.setAttribute("data-settings-select", "true");
  darkWrap.appendChild(nestedPopover);

  document.body.append(workspace, popover, darkWrap);
  try {
    document.documentElement.setAttribute("data-theme", "light");
    expect(getComputedStyle(popover).getPropertyValue("box-shadow").trim()).toMatch(
      /^var\(--settings-menu-shadow,\s*0 0 0 \.5px .+,\s*0 8px 16px -4px rgb\(0 0 0 \/ 12%\)\)$/,
    );
    expect(getComputedStyle(popover).getPropertyValue("box-shadow").trim()).not.toContain("inset");
    expect(getComputedStyle(nestedPopover).getPropertyValue("box-shadow").trim()).toMatch(
      /^var\(--settings-menu-shadow,\s*inset 0 0 0 \.5px .+,\s*0 8px 16px -4px rgb\(0 0 0 \/ 12%\)\)$/,
    );

    document.documentElement.setAttribute("data-theme", "dark");
    expect(getComputedStyle(popover).getPropertyValue("box-shadow").trim()).toMatch(
      /^var\(--settings-menu-shadow,\s*inset 0 0 0 \.5px .+,\s*0 8px 16px -4px rgb\(0 0 0 \/ 12%\)\)$/,
    );
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    workspace.remove();
    popover.remove();
    darkWrap.remove();
    styleEl.remove();
  }
});

it("deduplicates AppshotsTab select ring and applies dark inset ring for root and nested [data-theme=dark]", () => {
  const settingsCss = readFileSync(resolve(__dirname, "../overlays/SettingsCenter.css"), "utf8");
  const appshotsCss = readFileSync(resolve(__dirname, "../overlays/AppshotsTab.css"), "utf8");
  const orders: [string, string][] = [
    ["settings-then-appshots", `${settingsCss}\n${appshotsCss}`],
    ["appshots-then-settings", `${appshotsCss}\n${settingsCss}`],
  ];

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  for (const [, css] of orders) {
    const styleEl = document.createElement("style");
    styleEl.textContent = css;
    document.head.appendChild(styleEl);

    const workspace = document.createElement("div");
    workspace.className = "settings-workspace";
    const appshots = document.createElement("div");
    appshots.className = "settings-appshots";
    const select = document.createElement("div");
    select.className = "settings-select";
    select.setAttribute("data-open", "true");
    appshots.appendChild(select);
    workspace.appendChild(appshots);

    const popover = document.createElement("div");
    popover.className = "mc-select-popover";
    popover.setAttribute("data-settings-select", "true");

    const darkWrap = document.createElement("div");
    darkWrap.setAttribute("data-theme", "dark");
    const nestedPopover = document.createElement("div");
    nestedPopover.className = "mc-select-popover";
    nestedPopover.setAttribute("data-settings-select", "true");
    darkWrap.appendChild(nestedPopover);

    document.body.append(workspace, popover, darkWrap);
    try {
      document.documentElement.setAttribute("data-theme", "light");
      const lightVal = getComputedStyle(popover).getPropertyValue("box-shadow").trim();
      expect(lightVal.match(/0 0 0 \.5px/g)).toHaveLength(1);
      expect(lightVal).not.toContain("inset");

      const nestedVal = getComputedStyle(nestedPopover).getPropertyValue("box-shadow").trim();
      expect(nestedVal.match(/inset 0 0 0 \.5px/g)).toHaveLength(1);

      document.documentElement.setAttribute("data-theme", "dark");
      const rootDarkVal = getComputedStyle(popover).getPropertyValue("box-shadow").trim();
      expect(rootDarkVal.match(/inset 0 0 0 \.5px/g)).toHaveLength(1);
    } finally {
      if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevRootTheme);
      workspace.remove();
      popover.remove();
      darkWrap.remove();
      styleEl.remove();
    }
  }
});

it("aligns SkillsMarketplace add menu --menu-shadow with single .5px ring and dark inset ring at root and nested dark scopes", () => {
  const uiPolishCss = readFileSync(resolve(__dirname, "./ui-polish.css"), "utf8");
  const auraCss = readFileSync(resolve(__dirname, "./aura.css"), "utf8");
  const skillsCss = readFileSync(resolve(__dirname, "../overlays/SkillsMarketplace.css"), "utf8");

  const orders: [string, string][] = [
    ["ui-polish-aura-skills", `${uiPolishCss}\n${auraCss}\n${skillsCss}`],
    ["skills-ui-polish-aura", `${skillsCss}\n${uiPolishCss}\n${auraCss}`],
  ];

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  for (const [, css] of orders) {
    const styleEl = document.createElement("style");
    styleEl.textContent = css;
    document.head.appendChild(styleEl);

    const lightHost = document.createElement("div");
    lightHost.setAttribute("data-theme", "light");
    const menu = document.createElement("div");
    menu.className = "context-menu-surface skills-add-menu";
    const darkWrap = document.createElement("div");
    darkWrap.setAttribute("data-theme", "dark");
    const nestedMenu = document.createElement("div");
    nestedMenu.className = "context-menu-surface skills-add-menu";
    darkWrap.appendChild(nestedMenu);
    lightHost.append(menu, darkWrap);
    document.body.appendChild(lightHost);

    try {
      const norm = (v: string) => v.trim().replace(/\s*,\s*/g, ", ");
      document.documentElement.setAttribute("data-theme", "light");
      expect(getComputedStyle(menu).boxShadow.trim()).toBe("var(--menu-shadow)");
      const lightMenuShadow = norm(getComputedStyle(menu).getPropertyValue("--menu-shadow"));
      expect(lightMenuShadow.match(/var\(--skills-add-menu-ring\)/g)).toHaveLength(1);
      expect(lightMenuShadow).not.toContain("inset");
      expect(lightMenuShadow).toContain("0 8px 16px -4px rgba(0, 0, 0, 0.12)");

      const nestedDarkShadow = norm(getComputedStyle(nestedMenu).getPropertyValue("--menu-shadow"));
      expect(nestedDarkShadow.match(/inset var\(--skills-add-menu-ring\)/g)).toHaveLength(1);
      expect(nestedDarkShadow).toContain("0 8px 16px -4px rgba(0, 0, 0, 0.12)");

      document.documentElement.setAttribute("data-theme", "dark");
      const rootMenu = document.createElement("div");
      rootMenu.className = "context-menu-surface skills-add-menu";
      document.body.appendChild(rootMenu);
      try {
        const rootDarkShadow = norm(getComputedStyle(rootMenu).getPropertyValue("--menu-shadow"));
        expect(rootDarkShadow.match(/inset var\(--skills-add-menu-ring\)/g)).toHaveLength(1);
        expect(rootDarkShadow).toContain("0 8px 16px -4px rgba(0, 0, 0, 0.12)");
      } finally {
        rootMenu.remove();
      }
    } finally {
      if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevRootTheme);
      lightHost.remove();
      styleEl.remove();
    }
  }
});

it("harmonizes composer dropdown --menu-shadow in ui-polish.css with --codex-model-picker-overlay-shadow", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const uiPolishCss = readFileSync(resolve(__dirname, "./ui-polish.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = `${tokensCss}\n${uiPolishCss}`;
  document.head.appendChild(styleEl);

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const expectedLight = "0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f";
  const expectedDark = "inset 0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f";
  const norm = (v: string) => v.trim().replace(/\s*,\s*/g, ", ");

  const classes = ["composer-project-menu", "composer-add-menu", "composer-menu-list"];
  const lightHost = document.createElement("div");
  lightHost.setAttribute("data-theme", "light");
  const darkWrap = document.createElement("div");
  darkWrap.setAttribute("data-theme", "dark");
  const lightMenus = classes.map((cls) => {
    const el = document.createElement("div");
    el.className = `mc-dropdown-menu ${cls}`;
    lightHost.appendChild(el);
    return el;
  });
  const nestedMenus = classes.map((cls) => {
    const el = document.createElement("div");
    el.className = `mc-dropdown-menu ${cls}`;
    darkWrap.appendChild(el);
    return el;
  });
  lightHost.appendChild(darkWrap);
  document.body.appendChild(lightHost);

  try {
    document.documentElement.setAttribute("data-theme", "light");
    for (const el of lightMenus) {
      expect(getComputedStyle(el).boxShadow.trim()).toBe("var(--menu-shadow)");
      expect(getComputedStyle(el).getPropertyValue("--menu-shadow").trim()).toBe("var(--codex-model-picker-overlay-shadow)");
      expect(norm(getComputedStyle(el).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedLight);
    }
    for (const el of nestedMenus) {
      expect(getComputedStyle(el).boxShadow.trim()).toBe("var(--menu-shadow)");
      expect(getComputedStyle(el).getPropertyValue("--menu-shadow").trim()).toBe("var(--codex-model-picker-overlay-shadow)");
      expect(norm(getComputedStyle(el).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedDark);
    }
    document.documentElement.setAttribute("data-theme", "dark");
    const rootMenus = classes.map((cls) => {
      const el = document.createElement("div");
      el.className = `mc-dropdown-menu ${cls}`;
      document.body.appendChild(el);
      return el;
    });
    try {
      for (const el of rootMenus) {
        expect(getComputedStyle(el).boxShadow.trim()).toBe("var(--menu-shadow)");
        expect(getComputedStyle(el).getPropertyValue("--menu-shadow").trim()).toBe("var(--codex-model-picker-overlay-shadow)");
        expect(norm(getComputedStyle(el).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedDark);
      }
    } finally {
      for (const el of rootMenus) el.remove();
    }
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    lightHost.remove();
    styleEl.remove();
  }
});

it("keeps manager shadows distinct from 49173 bookmark editor controls in both CSS orders", () => {
  const uiPolishCss = readFileSync(resolve(__dirname, "./ui-polish.css"), "utf8");
  const bookmarksCss = readFileSync(resolve(__dirname, "../overlays/BrowserBookmarksSettings.css"), "utf8");
  const orders = [uiPolishCss + "\n" + bookmarksCss, bookmarksCss + "\n" + uiPolishCss];
  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const norm = (v: string) => v.trim().replace(/\s*,\s*/g, ", ").replace(/\s*\/\s*/g, " / ");
  // rUh1.y / pKMN, RoXY.G and LkTL.N share the same 36px editor actions.
  // Chromium reports two outer 0.5px strokes in dark mode, unlike the single
  // inset stroke in the settings manager.
  const manager = {
    light: "0 0 0 1px rgb(26 28 31 / 5%), 0 4px 16px #0000000d",
    dark: "inset 0 0 0 .5px #ffffff14, 0 8px 16px -4px #0000001f",
  };
  const editor = {
    light: "0 0 0 1px rgb(26 28 31 / 4.7%), 0 4px 16px rgb(0 0 0 / 5%)",
    dark: "0 0 0 .5px var(--bookmark-border), 0 0 0 .5px var(--bookmark-border), var(--codex-shadow-xl)",
  };
  const check = (host: HTMLElement, theme: "light" | "dark") => {
    for (const [className, expected] of [
      ["bookmark-manager", manager], ["bookmark-popover", editor], ["bookmark-dialog", editor],
    ] as const) {
      const surface = document.createElement("div");
      surface.className = className;
      const actions = document.createElement("div");
      actions.className = "bookmark-form-end";
      const button = document.createElement("button");
      button.className = "bookmark-button";
      actions.append(button);
      surface.append(actions);
      host.append(surface);
      try {
        const styles = getComputedStyle(surface);
        const value = norm(styles.getPropertyValue("--bookmark-viewer-shadow"));
        expect(value).toBe(expected[theme]);
        const editorDark = theme === "dark" && expected === editor;
        expect(value.match(/0 0 0 (?:1px|\.5px)/g)).toHaveLength(editorDark ? 2 : 1);
        if (theme === "dark" && expected === manager) {
          expect(value.match(/inset 0 0 0 \.5px #ffffff14/g)).toHaveLength(1);
        } else {
          expect(value).not.toContain("inset");
        }
        if (editorDark) expect(norm(styles.getPropertyValue("--bookmark-border"))).toBe("light-dark(rgb(26 28 31 / 8%), rgb(255 255 255 / 8.2%))");
        expect(getComputedStyle(button).boxShadow.trim()).toBe("var(--bookmark-viewer-shadow)");
      } finally {
        surface.remove();
      }
    }
  };
  for (const css of orders) {
    const style = document.createElement("style");
    style.textContent = css;
    document.head.append(style);
    const lightHost = document.createElement("div");
    lightHost.dataset.theme = "light";
    const darkHost = document.createElement("div");
    darkHost.dataset.theme = "dark";
    lightHost.append(darkHost);
    document.body.append(lightHost);
    try {
      document.documentElement.dataset.theme = "light";
      check(lightHost, "light");
      check(darkHost, "dark");
      document.documentElement.dataset.theme = "dark";
      check(document.body, "dark");
    } finally {
      if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevRootTheme);
      lightHost.remove();
      style.remove();
    }
  }
});

it("deduplicates WorkLocationMenu .work-location-menu shadow and uses single dark inset ring at root and nested dark scopes", () => {
  const uiPolishCss = readFileSync(resolve(__dirname, "./ui-polish.css"), "utf8");
  const workLocationCss = readFileSync(resolve(__dirname, "../composer/WorkLocationMenu.css"), "utf8");

  const orders: [string, string][] = [
    ["ui-polish-work-location", `${uiPolishCss}\n${workLocationCss}`],
    ["work-location-ui-polish", `${workLocationCss}\n${uiPolishCss}`],
  ];

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const norm = (v: string) => v.trim().replace(/\s*,\s*/g, ", ");
  const expectedLight = "0 0 0 .5px var(--work-location-border), 0 8px 16px -4px #0000001f";
  const expectedDark = "inset 0 0 0 .5px var(--work-location-border), 0 8px 16px -4px #0000001f";

  for (const [, css] of orders) {
    const styleEl = document.createElement("style");
    styleEl.textContent = css;
    document.head.appendChild(styleEl);

    const lightHost = document.createElement("div");
    lightHost.setAttribute("data-theme", "light");
    const menu = document.createElement("div");
    menu.className = "work-location-menu";
    const darkWrap = document.createElement("div");
    darkWrap.setAttribute("data-theme", "dark");
    const nestedMenu = document.createElement("div");
    nestedMenu.className = "work-location-menu";
    darkWrap.appendChild(nestedMenu);
    lightHost.append(menu, darkWrap);
    document.body.appendChild(lightHost);

    try {
      document.documentElement.setAttribute("data-theme", "light");
      const lightVal = norm(getComputedStyle(menu).boxShadow);
      expect(lightVal).toBe(expectedLight);
      expect(lightVal.match(/0 0 0 \.5px/g)).toHaveLength(1);
      expect(lightVal).not.toContain("inset");

      const nestedVal = norm(getComputedStyle(nestedMenu).boxShadow);
      expect(nestedVal).toBe(expectedDark);
      expect(nestedVal.match(/inset 0 0 0 \.5px/g)).toHaveLength(1);

      document.documentElement.setAttribute("data-theme", "dark");
      const rootMenu = document.createElement("div");
      rootMenu.className = "work-location-menu";
      document.body.appendChild(rootMenu);
      try {
        const rootVal = norm(getComputedStyle(rootMenu).boxShadow);
        expect(rootVal).toBe(expectedDark);
        expect(rootVal.match(/inset 0 0 0 \.5px/g)).toHaveLength(1);
      } finally {
        rootMenu.remove();
      }
    } finally {
      if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevRootTheme);
      lightHost.remove();
      styleEl.remove();
    }
  }
});

it("aligns ui-polish dropdown, queued, conversation, and prompt-history menus to --menu-shadow across load orders", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const uiPolishCss = readFileSync(resolve(__dirname, "./ui-polish.css"), "utf8");
  const auraCss = readFileSync(resolve(__dirname, "./aura.css"), "utf8");
  const sectionMenuCss = readFileSync(resolve(__dirname, "../shell/SidebarSectionMenu.css"), "utf8");

  const orders: [string, string][] = [
    ["ui-polish-aura-section", `${tokensCss}\n${uiPolishCss}\n${auraCss}\n${sectionMenuCss}`],
    ["section-ui-polish-aura", `${tokensCss}\n${sectionMenuCss}\n${uiPolishCss}\n${auraCss}`],
  ];

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const expectedLight = "0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f";
  const expectedDark = "inset 0 0 0 .5px var(--codex-border-default), 0 8px 16px -4px #0000001f";
  const expectedPointLight = "var(--section-menu-ring), 0 4px 8px -2px #0000001a";
  const expectedPointDark = "inset var(--section-menu-ring), 0 4px 8px -2px #0000001a";
  const norm = (v: string) => v.trim().replace(/\s*,\s*/g, ", ");

  const classes = ["mc-dropdown-menu", "queued-message-menu", "mc-conversation-menu", "prompt-history-card"];

  for (const [, css] of orders) {
    const styleEl = document.createElement("style");
    styleEl.textContent = css;
    document.head.appendChild(styleEl);

    const lightHost = document.createElement("div");
    lightHost.setAttribute("data-theme", "light");
    const darkWrap = document.createElement("div");
    darkWrap.setAttribute("data-theme", "dark");

    const makeSet = (parent: HTMLElement) => classes.map((cls) => {
      const el = document.createElement("div");
      el.className = cls;
      parent.appendChild(el);
      return el;
    });
    const lightMenus = makeSet(lightHost);
    const nestedMenus = makeSet(darkWrap);

    const lightPoint = document.createElement("div");
    lightPoint.className = "context-menu-surface mc-conversation-menu";
    lightPoint.setAttribute("data-point-menu", "");
    lightHost.appendChild(lightPoint);

    const nestedPoint = document.createElement("div");
    nestedPoint.className = "context-menu-surface mc-conversation-menu";
    nestedPoint.setAttribute("data-point-menu", "");
    darkWrap.appendChild(nestedPoint);

    lightHost.appendChild(darkWrap);
    document.body.appendChild(lightHost);

    try {
      document.documentElement.setAttribute("data-theme", "light");
      for (const el of lightMenus) {
        expect(getComputedStyle(el).boxShadow.trim()).toBe("var(--menu-shadow)");
        expect(getComputedStyle(el).getPropertyValue("--menu-shadow").trim()).toBe("var(--codex-model-picker-overlay-shadow)");
        expect(norm(getComputedStyle(el).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedLight);
      }
      for (const el of nestedMenus) {
        expect(getComputedStyle(el).boxShadow.trim()).toBe("var(--menu-shadow)");
        expect(getComputedStyle(el).getPropertyValue("--menu-shadow").trim()).toBe("var(--codex-model-picker-overlay-shadow)");
        expect(norm(getComputedStyle(el).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedDark);
      }
      expect(getComputedStyle(lightPoint).boxShadow.trim()).toBe("var(--menu-shadow)");
      expect(norm(getComputedStyle(lightPoint).getPropertyValue("--menu-shadow"))).toBe(expectedPointLight);
      expect(norm(getComputedStyle(nestedPoint).getPropertyValue("--menu-shadow"))).toBe(expectedPointDark);

      document.documentElement.setAttribute("data-theme", "dark");
      const rootMenus = makeSet(document.body);
      const rootPoint = document.createElement("div");
      rootPoint.className = "context-menu-surface mc-conversation-menu";
      rootPoint.setAttribute("data-point-menu", "");
      document.body.appendChild(rootPoint);
      try {
        for (const el of rootMenus) {
          expect(getComputedStyle(el).boxShadow.trim()).toBe("var(--menu-shadow)");
          expect(getComputedStyle(el).getPropertyValue("--menu-shadow").trim()).toBe("var(--codex-model-picker-overlay-shadow)");
          expect(norm(getComputedStyle(el).getPropertyValue("--codex-model-picker-overlay-shadow"))).toBe(expectedDark);
        }
        expect(norm(getComputedStyle(rootPoint).getPropertyValue("--menu-shadow"))).toBe(expectedPointDark);
      } finally {
        for (const el of rootMenus) el.remove();
        rootPoint.remove();
      }
    } finally {
      if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevRootTheme);
      lightHost.remove();
      styleEl.remove();
    }
  }
});

it("keeps bookmark-popover on single outer .5px ring matching upstream bRpw default popover across light, root-dark, and nested-dark", () => {
  const bookmarksCss = readFileSync(resolve(__dirname, "../overlays/BrowserBookmarksSettings.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = bookmarksCss;
  document.head.appendChild(styleEl);

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const norm = (v: string) => v.trim().replace(/\s*,\s*/g, ", ");
  const expectedPopoverShadow = "0 0 0 .5px var(--bookmark-border), 0 4px 8px -2px #0000001a";

  const lightHost = document.createElement("div");
  lightHost.setAttribute("data-theme", "light");
  const lightPopover = document.createElement("div");
  lightPopover.className = "bookmark-popover";
  const darkWrap = document.createElement("div");
  darkWrap.setAttribute("data-theme", "dark");
  const nestedPopover = document.createElement("div");
  nestedPopover.className = "bookmark-popover";
  darkWrap.appendChild(nestedPopover);
  lightHost.append(lightPopover, darkWrap);
  document.body.appendChild(lightHost);

  try {
    document.documentElement.setAttribute("data-theme", "light");
    for (const el of [lightPopover, nestedPopover]) {
      const shadow = norm(getComputedStyle(el).boxShadow);
      expect(shadow).toBe(expectedPopoverShadow);
      expect(shadow).not.toContain("inset");
      expect(shadow.match(/0 0 0 \.5px/g)).toHaveLength(1);
    }

    document.documentElement.setAttribute("data-theme", "dark");
    const rootPopover = document.createElement("div");
    rootPopover.className = "bookmark-popover";
    document.body.appendChild(rootPopover);
    try {
      const shadow = norm(getComputedStyle(rootPopover).boxShadow);
      expect(shadow).toBe(expectedPopoverShadow);
      expect(shadow).not.toContain("inset");
      expect(shadow.match(/0 0 0 \.5px/g)).toHaveLength(1);
    } finally {
      rootPopover.remove();
    }
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    lightHost.remove();
    styleEl.remove();
  }
});

it("applies :where([data-theme=\"dark\"]) overrides for ConnectionsTab color menu and NativeGitMultiDiff menus across light, root-dark, and nested-dark", () => {
  const connectionsCss = readFileSync(resolve(__dirname, "../overlays/ConnectionsTab.css"), "utf8");
  const multiDiffCss = readFileSync(resolve(__dirname, "../panels/NativeGitMultiDiff.css"), "utf8");

  expect(connectionsCss).toContain(':where([data-theme="dark"]) .remote-connection-color-menu');
  expect(connectionsCss).not.toMatch(/^\s*\[data-theme="dark"\]\s+\.remote-connection-color-menu\b/m);
  expect(multiDiffCss).toContain(':where([data-theme="dark"]) .mc-native-multidiff-title-actions');
  expect(multiDiffCss).toContain(':where([data-theme="dark"]) .context-view.mc-native-code-context-menu');

  const styleEl = document.createElement("style");
  styleEl.textContent = `${connectionsCss}\n${multiDiffCss}`;
  document.head.appendChild(styleEl);

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const makeFixture = (parent: HTMLElement) => {
    const colorMenu = document.createElement("div");
    colorMenu.className = "remote-connection-color-menu";
    const titleActions = document.createElement("div");
    titleActions.className = "mc-native-multidiff-title-actions";
    const contextMenu = document.createElement("div");
    contextMenu.className = "context-view mc-native-code-context-menu";
    parent.append(colorMenu, titleActions, contextMenu);
    return { colorMenu, titleActions, contextMenu };
  };

  const lightHost = document.createElement("div");
  lightHost.setAttribute("data-theme", "light");
  const light = makeFixture(lightHost);
  const darkWrap = document.createElement("div");
  darkWrap.setAttribute("data-theme", "dark");
  const nested = makeFixture(darkWrap);
  lightHost.appendChild(darkWrap);
  document.body.appendChild(lightHost);

  try {
    document.documentElement.setAttribute("data-theme", "light");
    expect(getComputedStyle(light.colorMenu).getPropertyValue("--connection-swatch-brightness").trim()).toBe("");
    for (const el of [light.titleActions, light.contextMenu]) {
      const cs = getComputedStyle(el);
      expect(cs.getPropertyValue("--vscode-menu-background").trim()).toBe("#ffffff");
      expect(cs.getPropertyValue("--vscode-menu-border").trim()).toBe("#cecece");
      expect(cs.getPropertyValue("--vscode-menu-foreground").trim()).toBe("#3b3b3b");
      expect(cs.getPropertyValue("--vscode-list-hoverBackground").trim()).toBe("#f2f2f2");
      expect(cs.getPropertyValue("--vscode-menu-separatorBackground").trim()).toBe("#3b3b3b33");
    }

    expect(getComputedStyle(nested.colorMenu).getPropertyValue("--connection-swatch-brightness").trim()).toBe("1");
    for (const el of [nested.titleActions, nested.contextMenu]) {
      const cs = getComputedStyle(el);
      expect(cs.getPropertyValue("--vscode-menu-background").trim()).toBe("#1f1f1f");
      expect(cs.getPropertyValue("--vscode-menu-border").trim()).toBe("#cccccc33");
      expect(cs.getPropertyValue("--vscode-menu-foreground").trim()).toBe("#cccccc");
      expect(cs.getPropertyValue("--vscode-list-hoverBackground").trim()).toBe("#2a2d2e");
      expect(cs.getPropertyValue("--vscode-menu-separatorBackground").trim()).toBe("#cccccc33");
    }

    document.documentElement.setAttribute("data-theme", "dark");
    const rootWrap = document.createElement("div");
    const root = makeFixture(rootWrap);
    document.body.appendChild(rootWrap);
    try {
      expect(getComputedStyle(root.colorMenu).getPropertyValue("--connection-swatch-brightness").trim()).toBe("1");
      for (const el of [root.titleActions, root.contextMenu]) {
        const cs = getComputedStyle(el);
        expect(cs.getPropertyValue("--vscode-menu-background").trim()).toBe("#1f1f1f");
        expect(cs.getPropertyValue("--vscode-menu-border").trim()).toBe("#cccccc33");
        expect(cs.getPropertyValue("--vscode-menu-foreground").trim()).toBe("#cccccc");
        expect(cs.getPropertyValue("--vscode-list-hoverBackground").trim()).toBe("#2a2d2e");
        expect(cs.getPropertyValue("--vscode-menu-separatorBackground").trim()).toBe("#cccccc33");
      }
    } finally {
      rootWrap.remove();
    }
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    lightHost.remove();
    styleEl.remove();
  }
});

it("aligns .mc-image-preview-menu to borderless single .5px ring (inset in root-dark, nested-dark, and self-dark) while preserving .mc-image-preview-resize-menu", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const imgCss = readFileSync(resolve(__dirname, "../components/image-preview/image-preview.css"), "utf8");

  const styleEl = document.createElement("style");
  styleEl.textContent = `${tokensCss}\n${imgCss}`;
  document.head.appendChild(styleEl);

  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const norm = (v: string) => v.trim().replace(/\s*,\s*/g, ", ");
  const expectedLight = "0 0 0 .5px var(--codex-border-default), var(--codex-shadow-xl)";
  const expectedDark = "inset 0 0 0 .5px var(--codex-border-default), var(--codex-shadow-xl)";

  const lightHost = document.createElement("div");
  lightHost.setAttribute("data-theme", "light");
  const lightMenu = document.createElement("div");
  lightMenu.className = "mc-image-preview-menu";
  const selfDarkMenu = document.createElement("div");
  selfDarkMenu.className = "mc-image-preview-menu";
  selfDarkMenu.setAttribute("data-theme", "dark");
  const lightResize = document.createElement("div");
  lightResize.className = "mc-image-preview-menu mc-image-preview-resize-menu";

  const darkWrap = document.createElement("div");
  darkWrap.setAttribute("data-theme", "dark");
  const nestedMenu = document.createElement("div");
  nestedMenu.className = "mc-image-preview-menu";
  const nestedResize = document.createElement("div");
  nestedResize.className = "mc-image-preview-menu mc-image-preview-resize-menu";
  const selfDarkResize = document.createElement("div");
  selfDarkResize.className = "mc-image-preview-menu mc-image-preview-resize-menu";
  selfDarkResize.setAttribute("data-theme", "dark");
  const nestedLightInDark = document.createElement("div");
  nestedLightInDark.setAttribute("data-theme", "light");
  const lightInDarkMenu = document.createElement("div");
  lightInDarkMenu.className = "mc-image-preview-menu";
  const lightInDarkResize = document.createElement("div");
  lightInDarkResize.className = "mc-image-preview-menu mc-image-preview-resize-menu";
  const darkInLightInDark = document.createElement("div");
  darkInLightInDark.setAttribute("data-theme", "dark");
  const deepDarkMenu = document.createElement("div");
  deepDarkMenu.className = "mc-image-preview-menu";
  const deepDarkResize = document.createElement("div");
  deepDarkResize.className = "mc-image-preview-menu mc-image-preview-resize-menu";
  darkInLightInDark.append(deepDarkMenu, deepDarkResize);
  nestedLightInDark.append(lightInDarkMenu, lightInDarkResize, darkInLightInDark);
  darkWrap.append(nestedMenu, nestedResize, nestedLightInDark);

  lightHost.append(lightMenu, selfDarkMenu, lightResize, selfDarkResize, darkWrap);
  document.body.appendChild(lightHost);

  try {
    document.documentElement.setAttribute("data-theme", "light");
    expect(getComputedStyle(lightMenu).borderTopWidth).toBe("0px");
    expect(norm(getComputedStyle(lightMenu).boxShadow)).toBe(expectedLight);
    expect(norm(getComputedStyle(lightResize).boxShadow)).toBe(expectedLight);
    expect(getComputedStyle(lightResize).minWidth).toBe("160px");
    expect(norm(getComputedStyle(selfDarkResize).boxShadow)).toBe(expectedDark);

    for (const el of [selfDarkMenu, nestedMenu, deepDarkMenu]) {
      const cs = getComputedStyle(el);
      expect(cs.borderTopWidth).toBe("0px");
      expect(norm(cs.boxShadow)).toBe(expectedDark);
      expect(cs.backgroundColor).toBe("rgba(34, 36, 40, 0.96)");
    }
    expect(norm(getComputedStyle(lightInDarkMenu).boxShadow)).toBe(expectedLight);
    expect(getComputedStyle(lightInDarkMenu).backgroundColor).not.toBe("rgba(34, 36, 40, 0.96)");
    expect(norm(getComputedStyle(lightInDarkResize).boxShadow)).toBe(expectedLight);
    expect(norm(getComputedStyle(deepDarkResize).boxShadow)).toBe(expectedDark);
    expect(norm(getComputedStyle(nestedResize).boxShadow)).toBe(expectedDark);
    expect(getComputedStyle(nestedResize).minWidth).toBe("160px");
    expect(getComputedStyle(nestedResize).backgroundColor).not.toBe("rgba(34, 36, 40, 0.96)");

    document.documentElement.setAttribute("data-theme", "dark");
    const rootMenu = document.createElement("div");
    rootMenu.className = "mc-image-preview-menu";
    const rootResize = document.createElement("div");
    rootResize.className = "mc-image-preview-menu mc-image-preview-resize-menu";
    document.body.append(rootMenu, rootResize);
    try {
      expect(getComputedStyle(rootMenu).borderTopWidth).toBe("0px");
      expect(norm(getComputedStyle(rootMenu).boxShadow)).toBe(expectedDark);
      expect(getComputedStyle(rootMenu).backgroundColor).toBe("rgba(34, 36, 40, 0.96)");
      expect(norm(getComputedStyle(rootResize).boxShadow)).toBe(expectedDark);
      expect(getComputedStyle(rootResize).minWidth).toBe("160px");
      expect(getComputedStyle(rootResize).backgroundColor).not.toBe("rgba(34, 36, 40, 0.96)");
    } finally {
      rootMenu.remove();
      rootResize.remove();
    }
  } finally {
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    lightHost.remove();
    styleEl.remove();
  }
});
