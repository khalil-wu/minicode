/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("aligns --codex-shadow-xl to upstream a22ebfba2edf.css (#0000001f) across root, dark, and light themes", () => {
  const tokensCss = readFileSync(resolve(__dirname, "./tokens.css"), "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = tokensCss;
  document.head.appendChild(styleEl);
  try {
    document.documentElement.removeAttribute("data-theme");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--codex-shadow-xl").trim()).toBe(
      "0px 8px 16px -4px #0000001f",
    );

    document.documentElement.setAttribute("data-theme", "dark");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--codex-shadow-xl").trim()).toBe(
      "0px 8px 16px -4px #0000001f",
    );

    document.documentElement.setAttribute("data-theme", "light");
    expect(getComputedStyle(document.documentElement).getPropertyValue("--codex-shadow-xl").trim()).toBe(
      "0px 8px 16px -4px #0000001f",
    );
  } finally {
    document.documentElement.removeAttribute("data-theme");
    styleEl.remove();
  }
});
