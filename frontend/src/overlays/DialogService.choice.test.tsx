/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { showChoice, showConfirm } from "./DialogService";

afterEach(() => {
  for (const dialog of document.querySelectorAll(".mc-service-dialog-panel")) fireEvent.keyDown(dialog, { key: "Escape" });
  cleanup();
});

describe("permission choice dialogs", () => {
  it("dismisses the Messages removal dialog without confirming a change", async () => {
    let result!: Promise<boolean>;
    act(() => { result = showConfirm({ variant: "messages-permission", title: "移除权限", message: "确认", danger: true }); });
    fireEvent.click(screen.getByRole("button", { name: "关闭对话框" }));
    expect(await result).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["保存", "放弃", "取消", "Escape"] as const)("offers three explicit save-close results through the shared choice dialog: %s", async (action) => {
    let result!: Promise<boolean | null>;
    act(() => { result = showChoice({ title: "要保存对 a.ts 的更改吗？", message: "如果不保存，更改将丢失。",
      confirmLabel: "保存", cancelLabel: "放弃", dismissLabel: "取消", initialFocus: "dismiss" }); });
    const dialog = screen.getByRole("dialog", { name: "要保存对 a.ts 的更改吗？" });
    expect(screen.getAllByRole("button").map(button => button.textContent)).toEqual(["取消", "放弃", "保存"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "取消", exact: true }));
    expect(screen.getByRole("button", { name: "保存", exact: true }).getAttribute("data-variant")).toBe("primary");
    if (action === "Escape") fireEvent.keyDown(dialog, { key: "Escape" });
    else fireEvent.click(screen.getByRole("button", { name: action, exact: true }));
    expect(await result).toBe(action === "保存" ? true : action === "放弃" ? false : null);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the save-close choice open during composing Escape and preserves the original two-button API", async () => {
    let result!: Promise<boolean | null>;
    act(() => { result = showChoice({ title: "保存选择", message: "确认", confirmLabel: "保存", cancelLabel: "放弃", dismissLabel: "取消" }); });
    const dialog = screen.getByRole("dialog", { name: "保存选择" });
    fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "保存选择" })).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "保存选择" })).toBe(dialog);
    fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    expect(await result).toBeNull();
    let legacy!: Promise<boolean>;
    act(() => { legacy = showConfirm({ title: "旧确认", message: "确认" }); });
    expect(screen.getAllByRole("button").map(button => button.textContent)).toEqual(["取消", "确认"]);
    fireEvent.click(screen.getByRole("button", { name: "取消", exact: true }));
    expect(await legacy).toBe(false);
  });

  it.each(["继续", "使用完全访问", "Escape"] as const)("distinguishes %s from closing the dialog", async (action) => {
    let result!: Promise<boolean | null>;
    act(() => { result = showChoice({ title: "Ultra 权限选择", message: "当前使用完全访问", cancelLabel: "继续", confirmLabel: "使用完全访问", danger: true }); });
    const dialog = screen.getByRole("dialog", { name: "Ultra 权限选择" });
    expect(dialog.classList.contains("mc-service-dialog-panel")).toBe(true);
    expect(screen.getByRole("button", { name: "继续" }).getAttribute("data-variant")).toBe("ghost");
    const confirm = screen.getByRole("button", { name: "使用完全访问" });
    expect(confirm.getAttribute("data-variant")).toBe("danger");
    expect(confirm.style.background).toBe("");
    if (action === "Escape") fireEvent.keyDown(dialog, { key: "Escape" });
    else fireEvent.click(screen.getByRole("button", { name: action }));
    expect(await result).toBe(action === "Escape" ? null : action === "使用完全访问");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("uses primary confirm variant for non-danger confirmations", async () => {
    let result!: Promise<boolean>;
    act(() => { result = showConfirm({ title: "确认运行", message: "继续执行？", confirmLabel: "运行", cancelLabel: "取消" }); });
    expect(screen.getByRole("button", { name: "取消" }).getAttribute("data-variant")).toBe("ghost");
    const confirm = screen.getByRole("button", { name: "运行" });
    expect(confirm.getAttribute("data-variant")).toBe("primary");
    fireEvent.click(confirm);
    expect(await result).toBe(true);
  });

  it("renders long replacement goal previews in the clamped preview slot without hiding action buttons", async () => {
    const longPreview = ["BEGIN", ...Array.from({ length: 160 }, (_, idx) => `长😀 line ${idx}`), "END"].join("\n");
    let result!: Promise<boolean>;
    act(() => {
      result = showConfirm({
        title: "替换当前目标？",
        message: "此操作会保留聊天，并用当前输入内容替换已保存的目标。",
        preview: longPreview,
        confirmLabel: "替换目标",
        cancelLabel: "取消",
      });
    });
    const preview = document.querySelector(".mc-service-dialog-preview");
    expect(preview).toBeTruthy();
    expect(preview?.textContent).toBe(longPreview);
    expect(document.querySelector(".mc-service-dialog-message")?.textContent).toBe("此操作会保留聊天，并用当前输入内容替换已保存的目标。");
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(await result).toBe(false);
  });

  it("upgrades an idle confirmation to danger when state changes and requires explicit danger confirmation", async () => {
    let running = false;
    const listeners = new Set<() => void>();
    const optionsFor = (isRunning: boolean) => (isRunning
      ? { title: "停止并归档 1 个聊天？", message: "归档会停止所有正在进行的工作。", confirmLabel: "停止并归档", danger: true }
      : { title: "要归档 1 个优先聊天吗？", message: "最近的聊天不会被归档", confirmLabel: "归档" });
    let result!: Promise<boolean>;
    act(() => {
      result = showConfirm({
        ...optionsFor(false),
        subscribe: listener => {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
        resolveOptions: () => optionsFor(running),
      });
    });

    const initialConfirm = screen.getByRole("button", { name: "归档" });
    expect(initialConfirm.getAttribute("data-variant")).toBe("primary");
    expect(document.activeElement).toBe(initialConfirm);

    // Clicking confirm when running became true synchronously before subscribe fires must upgrade instead of resolving true.
    running = true;
    fireEvent.click(initialConfirm);
    expect(screen.getByRole("dialog", { name: "停止并归档 1 个聊天？" })).toBeTruthy();
    const cancelBtn = screen.getByRole("button", { name: "取消" });
    const dangerConfirm = screen.getByRole("button", { name: "停止并归档" });
    expect(dangerConfirm.getAttribute("data-variant")).toBe("danger");
    expect(document.activeElement).toBe(cancelBtn);

    fireEvent.click(dangerConfirm);
    expect(await result).toBe(true);
    expect(listeners.size).toBe(0);
  });

  it("inherits --color-border from tokens.css and :root custom contrast while keeping nested light -> dark scoped", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
    const dialogCss = readFileSync(resolve(process.cwd(), "src/overlays/DialogService.css"), "utf8");
    const styleEl = document.createElement("style");
    styleEl.textContent = `${tokensCss}\n${dialogCss}`;
    document.head.appendChild(styleEl);

    const prevTheme = document.documentElement.getAttribute("data-theme");
    const prevColorBorder = document.documentElement.style.getPropertyValue("--color-border");
    const panel = document.createElement("div");
    panel.className = "mc-dialog-panel mc-service-dialog-panel";
    panel.setAttribute("data-confirm-variant", "priority-archive");
    document.body.appendChild(panel);
    const lightHost = document.createElement("div");
    lightHost.setAttribute("data-theme", "light");
    const nestedDark = document.createElement("div");
    nestedDark.setAttribute("data-theme", "dark");
    const nestedPanel = document.createElement("div");
    nestedPanel.className = "mc-dialog-panel mc-service-dialog-panel";
    nestedPanel.setAttribute("data-confirm-variant", "priority-archive");
    nestedDark.appendChild(nestedPanel);
    lightHost.appendChild(nestedDark);
    document.body.appendChild(lightHost);
    try {
      document.documentElement.style.removeProperty("--color-border");
      document.documentElement.setAttribute("data-theme", "dark");
      expect(getComputedStyle(panel).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(255, 255, 255, 0.084)",
      );

      document.documentElement.style.setProperty("--color-border", "rgba(208, 208, 208, 0.068)");
      expect(getComputedStyle(panel).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(208, 208, 208, 0.068)",
      );

      document.documentElement.style.removeProperty("--color-border");
      document.documentElement.setAttribute("data-theme", "light");
      expect(getComputedStyle(panel).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(26, 28, 31, 0.078)",
      );

      document.documentElement.style.setProperty("--color-border", "rgba(32, 33, 34, 0.099)");
      expect(getComputedStyle(nestedPanel).getPropertyValue("--color-border").trim().replace(/\s*,\s*/g, ", ")).toBe(
        "rgba(255, 255, 255, 0.084)",
      );
    } finally {
      if (prevColorBorder) document.documentElement.style.setProperty("--color-border", prevColorBorder);
      else document.documentElement.style.removeProperty("--color-border");
      if (prevTheme === null) document.documentElement.removeAttribute("data-theme");
      else document.documentElement.setAttribute("data-theme", prevTheme);
      panel.remove();
      lightHost.remove();
      styleEl.remove();
    }
  });
});
