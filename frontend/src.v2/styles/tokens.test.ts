/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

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
  const fileViewerCss = readFileSync(resolve(__dirname, "../panels/FileViewerPanel.css"), "utf8");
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
