/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("aligns --codex-shadow-md, --codex-shadow-card, --codex-shadow-xl, and --codex-shadow-viewer-surface to upstream a22ebfba2edf.css / c1686baad7bb.css across root, dark, and light themes", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = tokensCss;
  document.head.appendChild(styleEl);
  try {
    const assertShadows = () => {
      const style = getComputedStyle(document.documentElement);
      expect(style.getPropertyValue("--codex-shadow-md").trim()).toBe("0px 2px 4px -1px #00000014");
      expect(style.getPropertyValue("--codex-shadow-card").trim()).toBe("0px 4px 16px 0px #0000000d");
      expect(style.getPropertyValue("--codex-shadow-xl").trim()).toBe("0px 8px 16px -4px #0000001f");
      expect(style.getPropertyValue("--codex-shadow-viewer-surface").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "0 0 0 var(--hairline-width) var(--codex-border-default), var(--codex-shadow-card)",
      );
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
