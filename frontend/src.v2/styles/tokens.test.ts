/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("aligns --codex-shadow-md, --codex-shadow-card, and --codex-shadow-xl to upstream a22ebfba2edf.css across root, dark, and light themes", () => {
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
