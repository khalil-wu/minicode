import { readFileSync } from "node:fs";
import { vi } from "vitest";

const tokens = readFileSync("src.v2/styles/tokens.css", "utf8");

/** A real renderer has these stylesheet tokens before its first React render. */
export function installAppThemeTokens() {
  const style = document.createElement("style");
  style.textContent = tokens;
  document.head.appendChild(style);
  // JSDOM returns declared var() syntax for custom properties. Canvas APIs
  // consume the resolved values returned by Chromium's computed style.
  const original = getComputedStyle;
  const computed = vi.spyOn(globalThis, "getComputedStyle").mockImplementation((element, pseudo) => {
    const declaration = original(element, pseudo);
    const resolve = (value: string): string => value.replace(/var\(\s*(--[\w-]+)\s*\)/g,
      (_variable, name: string) => resolve(declaration.getPropertyValue(name)));
    return new Proxy(declaration, {
      get(target, key) {
        if (key === "getPropertyValue") return (name: string) => resolve(target.getPropertyValue(name));
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  });
  return () => { computed.mockRestore(); style.remove(); };
}
