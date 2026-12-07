/* @vitest-environment jsdom */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { nativeCodeFileIconDefinition } from "./native-code-file-icons";
import { fileIcon } from "./file-icons";
import { useAppStore } from "../stores";

afterEach(cleanup);
describe("installed VS Code Seti file associations", () => {
  it("uses the language association and exact light/dark TypeScript glyph colors", () => {
    expect(nativeCodeFileIconDefinition("src/main.ts", true)).toEqual({ id: "_typescript_light", color: "#498ba7", character: "\ue099" });
    expect(nativeCodeFileIconDefinition("src/main.ts", false)).toEqual({ id: "_typescript", color: "#519aba", character: "\ue099" });
  });
  it("keeps filename precedence and resolves compound extensions before their suffix", () => {
    const exact = nativeCodeFileIconDefinition("BOWER.JSON", true);
    expect(exact.id).not.toEqual(nativeCodeFileIconDefinition("data.json", true).id);
    expect(nativeCodeFileIconDefinition("view.spec.ts", true).id).not.toEqual(nativeCodeFileIconDefinition("view.ts", true).id);
    expect(nativeCodeFileIconDefinition("unknown.unknown", true).id).toBe("_default_light");
  });
  it("renders native glyphs as decoration without changing file label text or Cowork icons", () => {
    useAppStore.setState({ resolvedTheme: "light" });
    const native = render(<button>{fileIcon("a.ts", { code: true })}a.ts</button>);
    expect(native.container.textContent).toBe("a.ts");
    expect(native.container.querySelector("[data-code-icon='_typescript_light']")).toBeTruthy();
    native.unmount();
    const cowork = render(<button>{fileIcon("a.ts")}a.ts</button>);
    expect(cowork.container.querySelector("svg.mc-file-icon")).toBeTruthy();
    expect(cowork.container.querySelector(".mc-code-file-icon")).toBeNull();
  });
});
