/* @vitest-environment jsdom */
import { readFileSync } from "node:fs";
import postcss from "postcss";
import { afterEach, expect, it } from "vitest";
import { useAppStore } from "../stores";

afterEach(() => document.querySelectorAll("[data-motion-fixture]").forEach(element => element.remove()));

it("uses actual disclosure and session spinner rules when explicit motion preference overrides OS reduce", () => {
  const sidebar = postcss.parse(readFileSync("src.v2/shell/shell.css", "utf8"));
  const motionTokens = postcss.rule({ selector: ":root" });
  const tokenNames = ["--duration-fast", "--easing-in-out", "--duration-spin"];
  postcss.parse(readFileSync("src.v2/styles/tokens.css", "utf8")).walkDecls(declaration => {
    if (tokenNames.includes(declaration.prop)) motionTokens.append(declaration.clone());
  });
  // This fixture represents the browser having matched OS reduce=true. The
  // real reduced-motion selectors and declarations are used without edits.
  sidebar.walkAtRules("media", media => { if (media.params.includes("prefers-reduced-motion")) media.replaceWith(...media.nodes!); });
  const style = document.createElement("style"); style.dataset.motionFixture = "true"; style.textContent = motionTokens.toString() + sidebar.toString(); document.head.appendChild(style);
  const toggle = document.createElement("button");
  toggle.dataset.motionFixture = "true";
  toggle.className = "mc-sidebar-section-toggle";
  toggle.setAttribute("aria-expanded", "true");
  const disclosure = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  disclosure.setAttribute("class", "mc-sidebar-section-disclosure");
  toggle.append(disclosure);
  document.body.append(toggle);
  const spinner = document.createElement("span"); spinner.dataset.motionFixture = "true"; spinner.className = "session-status-spinner"; document.body.appendChild(spinner);
  useAppStore.getState().setReducedMotionPreference("off");
  expect(document.documentElement.dataset.reducedMotion).toBe("false");
  const rootStyle = getComputedStyle(document.documentElement);
  expect(rootStyle.getPropertyValue("--duration-fast").trim()).toBe("150ms");
  expect(rootStyle.getPropertyValue("--easing-in-out").replace(/\s+/g, "")).toBe("cubic-bezier(.4,0,.2,1)");
  expect(rootStyle.getPropertyValue("--duration-spin").trim()).toBe("1s");
  const expanded = getComputedStyle(disclosure);
  expect(expanded.transitionProperty).toBe("transform, translate, scale, rotate");
  expect(expanded.transitionDuration).toBe("var(--duration-fast)");
  expect(expanded.transitionTimingFunction).toBe("var(--easing-in-out)");
  expect(expanded.rotate).toBe("0deg");
  expect(expanded.opacity).toBe("0");
  toggle.setAttribute("aria-expanded", "false");
  expect(getComputedStyle(disclosure).rotate).toBe("-90deg");
  expect(getComputedStyle(disclosure).opacity).toBe("1");
  toggle.setAttribute("aria-expanded", "true");
  expect(getComputedStyle(disclosure).rotate).toBe("0deg");
  expect(getComputedStyle(spinner).animation).toBe("spin var(--duration-spin) linear infinite");
  useAppStore.getState().setReducedMotionPreference("on");
  expect(document.documentElement.dataset.reducedMotion).toBe("true");
  expect(getComputedStyle(disclosure).transition).toBe("none");
  expect(getComputedStyle(spinner).animation).toBe("none");
});
