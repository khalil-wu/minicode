/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { BrowserTab } from "./BrowserTab";

afterEach(cleanup);

const tab = { id: "first", title: "Guide", url: "https://private.example/work", active: true, loading: false };

describe("browser tab face", () => {
  it.each([true, false])("uses an inline fallback without disclosing page hosts (shared %s)", shared => {
    const view = render(<BrowserTab tab={tab} selected shared={shared} onActivate={vi.fn()} onClose={vi.fn()} />);
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector(".mc-browser-tab-icon svg")?.getAttribute("viewBox")).toBe("0 0 20 20");
  });

  it("uses only the declared favicon, keeps it mounted during loading and falls back locally after an error", () => {
    const faviconUrl = "https://icons.example/guide.ico";
    const item = (loading: boolean) => <BrowserTab tab={{ ...tab, loading, faviconUrl }} selected shared onActivate={vi.fn()} onClose={vi.fn()} />;
    const view = render(item(false));
    const icon = view.container.querySelector("img")!;
    expect(icon.getAttribute("src")).toBe(faviconUrl);
    expect(icon.getAttribute("referrerpolicy")).toBe("no-referrer");
    fireEvent.load(icon);
    view.rerender(item(true));
    expect(view.container.querySelector("img")).toBe(icon);
    expect(view.container.querySelector("[data-loading-indicator]")).toBeTruthy();
    view.rerender(item(false));
    expect(view.container.querySelector("[data-loading-indicator]")).toBeNull();
    fireEvent.error(icon);
    expect(view.container.querySelector("img")).toBeNull();
    expect(view.container.querySelector(".mc-browser-tab-icon svg")).toBeTruthy();
  });

  it.each([["zh-CN", "关闭Custom标签页"], ["en-US", "Close Custom tab"]] as const)("names a renamed tab and its close control in %s", (locale, label) => {
    const close = vi.fn();
    const activate = vi.fn();
    render(<LanguageProvider locale={locale}>
      <BrowserTab tab={tab} selected shared titleOverride="Custom" onActivate={activate} onClose={close} />
    </LanguageProvider>);
    expect(screen.getByRole("tab", { name: "Custom" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: label }));
    expect(close).toHaveBeenCalledOnce();
    expect(activate).not.toHaveBeenCalled();
  });
});
