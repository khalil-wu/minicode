// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browserUseSettings } from "../../tests/support/browser-settings";
import { useAppStore } from "../stores";
import type { BrowserUseSettings, BrowserUseSettingsMutation } from "../desktop/runtime";
import { BrowserUsePermissions } from "./BrowserUsePermissions";

const validateOrigin = vi.hoisted(() => vi.fn<(origin: string) => Promise<string | null> | undefined>());
const openExternal = vi.hoisted(() => vi.fn());
vi.mock("../desktop/runtime", () => ({ embeddedBrowserValidateUseOrigin: validateOrigin, desktop: () => null, openExternal }));

let resize: (width: number) => void;
beforeEach(() => {
  validateOrigin.mockReset().mockImplementation(async origin => origin);
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) {
      resize = width => callback([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} })));
});
afterEach(() => { cleanup(); useAppStore.getState().setReducedMotionPreference("system"); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const values = { origin: "default", download: "default", upload: "default", webMcp: "default", fullCdp: "default" } as const;
const extension = { history: true, autoApproveHistory: true, autoApprove: true, tools: true };
const show = (settings: BrowserUseSettings = browserUseSettings(), onChange = vi.fn(async (_mutation: BrowserUseSettingsMutation) => {})) => {
  const onManageSites = vi.fn();
  const view = render(<BrowserUsePermissions settings={settings} active saving={false} onChange={onChange} onManageSites={onManageSites} />);
  return { ...view, onChange, onManageSites };
};
const trigger = (label: string) => screen.getByRole("button", { name: name => name.startsWith(`${label}，当前：`) });
const choose = (label: string, choice: string, role: "menuitem" | "option" = "menuitem") => {
  fireEvent.click(trigger(label));
  fireEvent.click(screen.getByRole(role, { name: choice, exact: true }));
};
const addDialog = () => {
  fireEvent.click(screen.getByRole("button", { name: "添加", exact: true }));
  return screen.getByRole("dialog", { name: "添加网站权限" });
};

describe("Browser Use permission preferences and exceptions", () => {
  it("reads and writes Chrome history through its actual preference while hiding IAB device settings", async () => {
    const onChange = vi.fn(async (_mutation: BrowserUseSettingsMutation) => {});
    const settings = { ...browserUseSettings({ iabHistoryApprovalMode: "disabled", chromeHistoryApprovalMode: "neverAsk" }), extension };
    render(<BrowserUsePermissions backend="chrome" settings={settings} active saving={false} onChange={onChange} />);
    expect(trigger("浏览器历史记录权限").textContent).toBe("自动批准");
    expect(screen.queryByRole("button", { name: "管理网站设置" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Chrome 历史记录权限/ })).toBeNull();
    choose("浏览器历史记录权限", "永不允许", "option");
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ operation: "preferences", chromeHistoryApprovalMode: "disabled" }));
    fireEvent.click(screen.getByRole("link", { name: "了解更多" }));
    expect(openExternal).toHaveBeenCalledWith("https://help.openai.com/articles/20001423");
    expect(screen.queryByRole("button", { name: /完整 CDP 审批模式/ })).toBeNull();
  });

  it("keeps Chrome domain rules, menus, full CDP and automatic approval independent of the embedded browser", async () => {
    const onChange = vi.fn(async (_mutation: BrowserUseSettingsMutation) => {});
    const permissions = { ...extension, autoApprove: false };
    const settings = { ...browserUseSettings({ fullCdpAccessEnabled: true }), extension: permissions };
    render(<BrowserUsePermissions backend="chrome" settings={settings} active saving={false} onChange={onChange} />);
    expect(screen.getByRole("switch", { name: "启用完整的 CDP 访问权限" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByRole("columnheader", { name: /调试/ })).toBeNull();
    fireEvent.click(trigger("默认浏览权限"));
    expect(screen.getByRole("menuitem", { name: "始终允许" })).toHaveProperty("disabled", true);
    expect(screen.queryByRole("menuitem", { name: "阻止" })).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    const dialog = addDialog();
    const field = within(dialog).getByRole("textbox", { name: "网站" });
    fireEvent.change(field, { target: { value: "invalid host" } });
    await within(dialog).findByRole("alert");
    fireEvent.change(field, { target: { value: "*.example.test" } });
    await within(dialog).findByRole("status");
    fireEvent.click(trigger("网站的浏览权限"));
    expect(screen.queryByRole("menuitem", { name: "需要批准" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "阻止" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "更多选项" }));
    expect(within(dialog).queryByRole("button", { name: /CDP/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "添加", exact: true }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ operation: "site", origin: "*.example.test", values: { origin: "block" } }));
    expect(validateOrigin).not.toHaveBeenCalled();
  });

  it("distinguishes unavailable site tools from an enterprise lock and explains the disabled trigger to keyboard users", () => {
    const settings = {
      ...browserUseSettings({ webMcpEnabled: false, blockingRules: [{ resource: "webMcp", managed: true }] }),
      extension: { ...extension, tools: false },
    };
    const { rerender } = render(<BrowserUsePermissions backend="chrome" settings={settings} active saving={false} onChange={vi.fn()} />);
    expect(screen.queryByTestId("browser-use-managed-legend")).toBeNull();
    const unavailable = screen.getByRole("button", { name: "此账户无法使用网站工具" });
    expect(unavailable.tabIndex).toBe(0);
    expect(unavailable.querySelector('svg[data-source-icon="lock-light-12"]')).toBeTruthy();
    expect(trigger("默认网站工具权限")).toHaveProperty("disabled", true);
    rerender(<BrowserUsePermissions backend="chrome" settings={{ ...settings, managedByPolicy: true }} active saving={false} onChange={vi.fn()} />);
    expect(screen.getByTestId("browser-use-managed-legend")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "由企业管理员管理" })).toHaveLength(3);
  });

  it("saves history, website tools and full CDP as independent preferences", async () => {
    const { onChange, onManageSites } = show();
    choose("浏览器历史记录权限", "禁用", "option");
    fireEvent.click(screen.getByRole("switch", { name: "默认使用网站工具" }));
    fireEvent.click(screen.getByRole("switch", { name: "启用完整 CDP 访问权限" }));
    fireEvent.click(screen.getByRole("button", { name: "管理网站设置" }));
    await waitFor(() => expect(onChange.mock.calls).toEqual([
      [{ operation: "preferences", iabHistoryApprovalMode: "disabled" }],
      [{ operation: "preferences", webMcpEnabled: false }],
      [{ operation: "preferences", fullCdpAccessEnabled: true }],
    ]));
    expect(onManageSites).toHaveBeenCalledOnce();
    expect(screen.getByText("风险升高")).toBeTruthy();
  });

  it("shows inherited defaults and prevents per-site approval beneath a global allow", () => {
    const settings = browserUseSettings({ defaults: { origin: "allow", download: "ask", upload: "ask", webMcp: "allow", fullCdp: "block" },
      sites: [{ origin: "https://example.com", values }] });
    const { onChange } = show(settings);
    const inherited = trigger("https://example.com 的浏览权限");
    expect(inherited.textContent).toContain("始终允许");
    expect(inherited.title).toBe("使用默认权限");
    fireEvent.click(inherited);
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items.map(item => item.querySelector("[data-permission]")?.getAttribute("data-permission")))
      .toEqual(["default", "ask", "allow", "block"]);
    expect(items.filter(item => item.querySelector('.mc-select-check[data-visible="true"]'))).toEqual([items[0]]);
    expect(screen.getByRole("menuitem", { name: "需要批准" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("menuitem", { name: "需要批准" }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitem", { name: "阻止" }));
    expect(onChange).toHaveBeenCalledWith({ operation: "site", origin: "https://example.com", values: { origin: "block" } });
    choose("默认下载权限", "始终允许");
    expect(onChange).toHaveBeenLastCalledWith({ operation: "default", resource: "download", value: "allow" });
  });

  it("keeps blocked site decisions intact without exposing descendant permission controls", async () => {
    const origin = "https://blocked.example";
    const siteValues = { ...values, origin: "block", download: "allow", upload: "block" } as const;
    const settings = browserUseSettings({ fullCdpAccessEnabled: true, sites: [{ origin, values: siteValues }] });
    const { onChange, rerender } = show(settings);
    const row = screen.getByText(origin).closest("tr")!;
    expect(within(row).getAllByText("—")).toHaveLength(4);
    expect(within(row).getAllByRole("button")).toHaveLength(2);
    expect(within(row).getByRole("button", { name: `移除 ${origin} 的自定义权限` })).toBeTruthy();
    choose(`${origin} 的浏览权限`, "需要批准");
    await waitFor(() => expect(onChange.mock.calls).toEqual([
      [{ operation: "site", origin, values: { origin: "ask" } }],
    ]));
    const updated = { ...settings, sites: [{ origin, values: { ...siteValues, origin: "ask" as const } }] };
    rerender(<BrowserUsePermissions active saving={false} settings={updated} onChange={onChange} />);
    expect(within(row).queryByText("—")).toBeNull();
    expect(trigger(`${origin} 的下载权限`).textContent).toBe("始终允许");
    expect(trigger(`${origin} 的上传权限`).textContent).toBe("阻止");
    expect(trigger(`${origin} 的网站工具权限`).textContent).toBe("已启用");
    choose(`${origin} 的下载权限`, "使用默认设置");
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith({ operation: "site", origin, values: { download: "default" } }));
  });

  it("uses privileged origin canonicalization, disables a no-op add and retains a real save failure", async () => {
    validateOrigin.mockResolvedValue("https://*.example.com");
    const onChange = vi.fn(async (_mutation: BrowserUseSettingsMutation) => {}).mockRejectedValueOnce(new Error("Native permission write failed"));
    show(browserUseSettings(), onChange);
    const dialog = addDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "网站" }), { target: { value: "HTTPS://*.EXAMPLE.COM/" } });
    await screen.findByRole("status");
    expect(validateOrigin).toHaveBeenCalledWith("HTTPS://*.EXAMPLE.COM/");
    expect(within(dialog).getByRole("button", { name: "添加", exact: true })).toHaveProperty("disabled", true);
    choose("网站的浏览权限", "阻止");
    fireEvent.click(within(dialog).getByRole("button", { name: "更多选项" }));
    choose("网站的上传权限", "始终允许");
    fireEvent.click(within(dialog).getByRole("button", { name: "添加", exact: true }));
    expect((await screen.findByRole("alert")).textContent).toContain("Native permission write failed");
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(onChange).toHaveBeenLastCalledWith({ operation: "site", origin: "https://*.example.com", values: { origin: "block", upload: "allow" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "添加", exact: true }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("ignores an old validation reply after the user changes the origin", async () => {
    let oldReply!: (value: string | null) => void;
    validateOrigin.mockReturnValueOnce(new Promise(resolve => { oldReply = resolve; })).mockResolvedValueOnce("https://new.example");
    const { onChange } = show();
    const dialog = addDialog();
    const origin = within(dialog).getByRole("textbox", { name: "网站" });
    fireEvent.change(origin, { target: { value: "https://old.example" } });
    fireEvent.change(origin, { target: { value: "https://new.example/" } });
    await screen.findByRole("status");
    choose("网站的浏览权限", "阻止");
    await act(async () => oldReply(null));
    expect(origin.getAttribute("aria-invalid")).toBe("false");
    fireEvent.click(within(dialog).getByRole("button", { name: "添加", exact: true }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ operation: "site", origin: "https://new.example", values: { origin: "block" } }));
  });

  it("keeps untouched permissions when adding a second in-app rule and rejects an all-default submission", async () => {
    const { onChange } = show(browserUseSettings({ sites: [{ origin: "https://existing.example", values: { ...values, download: "block" } }] }));
    const dialog = addDialog();
    validateOrigin.mockResolvedValueOnce(null).mockResolvedValueOnce("https://existing.example");
    const origin = within(dialog).getByRole("textbox", { name: "网站" });
    fireEvent.change(origin, { target: { value: "invalid origin" } });
    await screen.findByRole("alert");
    expect(origin.getAttribute("aria-invalid")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "添加", exact: true })).toHaveProperty("disabled", true);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(origin, { target: { value: "https://existing.example/" } });
    await within(dialog).findByRole("status");
    expect(within(dialog).getByRole("button", { name: "添加", exact: true })).toHaveProperty("disabled", true);
    fireEvent.submit(origin.closest("form")!);
    expect(onChange).not.toHaveBeenCalled();
    choose("网站的浏览权限", "需要批准");
    fireEvent.click(within(dialog).getByRole("button", { name: "添加", exact: true }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ operation: "site", origin: "https://existing.example", values: { origin: "ask" } }));
  });

  it("allows the Chrome form to clear visible custom decisions using all-default values", async () => {
    const onChange = vi.fn(async (_mutation: BrowserUseSettingsMutation) => {});
    const origin = "https://existing.example";
    const settings = browserUseSettings({ sites: [{ origin, values: { ...values, download: "block", fullCdp: "block" } }] });
    render(<BrowserUsePermissions backend="chrome" settings={{ ...settings, extension }} active saving={false} onChange={onChange} />);
    const dialog = addDialog();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "网站" }), { target: { value: origin } });
    const add = within(dialog).getByRole("button", { name: "添加", exact: true });
    await waitFor(() => expect(add).toHaveProperty("disabled", false));
    fireEvent.click(add);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith({ operation: "site", origin, values: { download: "default" } }));
  });

  it("requires a current privileged validation even if the same address was validated before", async () => {
    const { onChange } = show();
    const dialog = addDialog();
    const origin = within(dialog).getByRole("textbox", { name: "网站" });
    const commit = () => fireEvent.submit(origin.closest("form")!);
    const address = "https://known.example";
    fireEvent.change(origin, { target: { value: address } });
    await within(dialog).findByRole("status");
    choose("网站的浏览权限", "阻止");
    fireEvent.change(origin, { target: { value: "" } });
    commit();
    let reject!: (error: Error) => void;
    validateOrigin.mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
    fireEvent.change(origin, { target: { value: address } });
    commit();
    expect(onChange).not.toHaveBeenCalled();
    await act(async () => reject(new Error("validation unavailable")));
    expect(within(dialog).getByRole("alert").textContent).toBe("无法加载网站权限");
    commit();
    expect(onChange).not.toHaveBeenCalled();
    validateOrigin.mockReturnValueOnce(undefined);
    fireEvent.change(origin, { target: { value: "https://other.example" } });
    await within(dialog).findByRole("alert");
    commit();
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(origin, { target: { value: address } });
    const add = within(dialog).getByRole("button", { name: "添加", exact: true });
    await waitFor(() => expect(add).toHaveProperty("disabled", false));
    commit();
    await waitFor(() => expect(onChange.mock.calls).toEqual([[{ operation: "site", origin: address, values: { origin: "block" } }]]));
  });

  it("preserves the draft through a drag out of the compact sheet and dismisses an outside click", async () => {
    const { onChange } = show();
    const add = screen.getByRole("button", { name: "添加", exact: true });
    add.focus();
    const dialog = addDialog();
    const input = within(dialog).getByRole("textbox");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "https://example.test" } });
    await within(dialog).findByRole("status");
    const backdrop = dialog.parentElement!;
    const pointer = (target: HTMLElement, type: string) => fireEvent(target, new MouseEvent(type, { bubbles: true, button: 0 }));
    pointer(input, "pointerdown");
    pointer(backdrop, "pointerup");
    fireEvent.click(backdrop);
    expect(input).toHaveProperty("value", "https://example.test");
    expect(screen.getByRole("dialog")).toBe(dialog);
    fireEvent.click(within(dialog).getByRole("button", { name: "更多选项" }));
    expect(document.activeElement).toBe(dialog);
    pointer(backdrop, "pointerdown");
    pointer(backdrop, "pointerup");
    fireEvent.click(backdrop);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(add);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("ignores duplicate submits and a late completion after the dialog owner unmounts", async () => {
    let done!: () => void;
    const onChange = vi.fn(() => new Promise<void>(resolve => { done = resolve; }));
    const settings = browserUseSettings();
    const view = (active: boolean) => <BrowserUsePermissions active={active} settings={settings} saving={false} onChange={onChange} />;
    const { rerender } = render(view(true));
    const dialog = addDialog();
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "https://a.example" } });
    await within(dialog).findByRole("status");
    choose("网站的浏览权限", "阻止");
    fireEvent.submit(input.closest("form")!);
    fireEvent.submit(input.closest("form")!);
    expect(within(dialog).getByRole("button", { name: "添加" }).getAttribute("aria-busy")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "添加" }).querySelector('[data-loading-indicator]')).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "取消" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(onChange).toHaveBeenCalledTimes(1);
    rerender(view(false));
    rerender(view(true));
    const next = addDialog();
    await act(async () => done());
    expect(screen.getByRole("dialog")).toBe(next);
  });

  it("dismisses the pending confirmation without allowing a late save to close the next dialog", async () => {
    let done!: () => void;
    const onChange = vi.fn(() => new Promise<void>(resolve => { done = resolve; }));
    const site = { origin: "https://a.example", values: { ...values, origin: "block" as const } };
    show(browserUseSettings({ sites: [site] }), onChange);
    fireEvent.click(screen.getByRole("button", { name: "移除 https://a.example 的自定义权限" }));
    const dialog = screen.getByRole("dialog");
    const remove = within(dialog).getByRole("button", { name: "移除", exact: true });
    fireEvent.click(remove);
    expect(remove.querySelector("[data-loading-indicator]")).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "取消" })).toHaveProperty("disabled", true);
    expect(onChange).toHaveBeenCalledExactlyOnceWith({ operation: "remove", origin: site.origin });
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    const next = addDialog();
    await act(async () => done());
    expect(screen.getByRole("dialog")).toBe(next);
  });

  it("rechecks management when an open confirmation is submitted", () => {
    const site = { origin: "https://a.example", values: { ...values, origin: "block" as const } };
    const { rerender, onChange } = show(browserUseSettings({ sites: [site] }));
    fireEvent.click(screen.getByRole("button", { name: "移除 https://a.example 的自定义权限" }));
    const dialog = screen.getByRole("dialog");
    rerender(<BrowserUsePermissions active settings={browserUseSettings({ sites: [{ ...site, managed: true }] })} saving={false} onChange={onChange} />);
    const remove = within(dialog).getByRole("button", { name: "移除", exact: true });
    expect(remove).toHaveProperty("disabled", true);
    fireEvent.submit(remove.closest("form")!);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("removes only the selected exception and retains the confirmation when the write fails", async () => {
    const onChange = vi.fn(async (_mutation: BrowserUseSettingsMutation) => {}).mockRejectedValueOnce(new Error("Original host unavailable"));
    show(browserUseSettings({ sites: [{ origin: "https://example.com", values: { ...values, origin: "block" } }] }), onChange);
    fireEvent.click(screen.getByRole("button", { name: "移除 https://example.com 的自定义权限" }));
    const dialog = screen.getByRole("dialog", { name: "移除 https://example.com 的自定义权限？" });
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "取消" }));
    expect(within(dialog).getByText("这会将此网站的自定义权限恢复为默认设置")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "移除", exact: true }));
    expect((await screen.findByRole("alert")).textContent).toContain("Original host unavailable");
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(onChange).toHaveBeenCalledWith({ operation: "remove", origin: "https://example.com" });
  });

  it("keeps the Add Site dialog, draft origin, expanded options, and focus on composing Escape", async () => {
    const { onChange } = show();
    const dialog = addDialog();
    const origin = within(dialog).getByRole("textbox", { name: "网站" }) as HTMLInputElement;
    const candidate = "https://正在输入的中文候选.example";
    fireEvent.change(origin, { target: { value: candidate } });
    await screen.findByRole("status");
    fireEvent.click(within(dialog).getByRole("button", { name: "更多选项" }));
    choose("网站的浏览权限", "阻止");
    origin.focus();

    for (const composition of [{ isComposing: true }, { isComposing: false, keyCode: 229 }] as const) {
      expect(fireEvent.keyDown(origin, { key: "Escape", ...composition })).toBe(true);
      expect(screen.getByRole("dialog", { name: "添加网站权限" })).toBe(dialog);
      expect(within(dialog).queryByRole("button", { name: "更多选项" })).toBeNull();
      expect(within(dialog).getByRole("button", { name: /^网站的浏览权限，当前：阻止/ })).toBeTruthy();
      expect(within(dialog).getByRole("button", { name: /^网站的上传权限，当前：/ })).toBeTruthy();
      expect(origin.value).toBe(candidate);
      expect(document.activeElement).toBe(origin);
      expect(onChange).not.toHaveBeenCalled();
    }

    expect(fireEvent.keyDown(origin, { key: "Escape", isComposing: false })).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("Browser Use permission matrix paging", () => {
  it.each([["ltr", false, 400, "smooth"], ["rtl", true, -400, "instant"]] as const)("uses actual scroll position and %s direction with reduced motion %s", (direction, reduced, left, behavior) => {
    show(browserUseSettings({ fullCdpAccessEnabled: true }));
    act(() => resize(584));
    const table = screen.getByRole("table", { name: "网站权限" });
    Object.defineProperties(table, { scrollWidth: { configurable: true, value: 1184 }, clientWidth: { configurable: true, value: 584 } });
    table.style.direction = direction;
    table.scrollTo = vi.fn();
    vi.mocked(matchMedia).mockReturnValue({ matches: reduced } as MediaQueryList);
    expect(screen.getByRole("button", { name: "上一组权限" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "下一组权限" }));
    expect(table.scrollTo).toHaveBeenLastCalledWith({ left, behavior });
    table.scrollLeft = direction === "rtl" ? -600 : 600;
    fireEvent.scroll(table);
    expect(screen.getByRole("button", { name: "下一组权限" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "上一组权限" })).toHaveProperty("disabled", false);
    act(() => resize(400));
    expect(table.getAttribute("data-page-size")).toBe("1");
  });

  it("uses app-resolved reducedMotion across on/OS-false, off/OS-true, and system while updating page offsets", () => {
    show(browserUseSettings({ fullCdpAccessEnabled: true }));
    act(() => resize(584));
    const table = screen.getByRole("table", { name: "网站权限" });
    Object.defineProperties(table, { scrollWidth: { configurable: true, value: 1184 }, clientWidth: { configurable: true, value: 584 } });
    const scrolling = vi.fn();
    table.scrollTo = scrolling;

    // App "on" with OS false -> instant
    vi.mocked(matchMedia).mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList);
    act(() => useAppStore.getState().setReducedMotionPreference("on"));
    fireEvent.click(screen.getByRole("button", { name: "下一组权限" }));
    expect(scrolling).toHaveBeenLastCalledWith({ left: 400, behavior: "instant" });

    // App "off" with OS true -> smooth
    vi.mocked(matchMedia).mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList);
    act(() => useAppStore.getState().setReducedMotionPreference("off"));
    table.scrollLeft = 600;
    fireEvent.scroll(table);
    fireEvent.click(screen.getByRole("button", { name: "上一组权限" }));
    expect(scrolling).toHaveBeenLastCalledWith({ left: 400, behavior: "smooth" });

    // App "system" follows OS true -> instant
    act(() => useAppStore.getState().setReducedMotionPreference("system"));
    table.scrollLeft = 0;
    fireEvent.scroll(table);
    fireEvent.click(screen.getByRole("button", { name: "下一组权限" }));
    expect(scrolling).toHaveBeenLastCalledWith({ left: 400, behavior: "instant" });
  });

  it("W6FE2-03: hides fullCdp when disabled, matches Codex column order when enabled, and resets dialogs when inactive", () => {
    const disabled = browserUseSettings({ fullCdpAccessEnabled: false, exceptions: [] });
    const { rerender, onChange } = show(disabled);
    const disabledHeaders = Array.from(screen.getByRole("table", { name: "网站权限" }).querySelectorAll("thead tr:first-child th"))
      .map((cell) => cell.textContent?.trim());
    expect(disabledHeaders).toEqual(["网站或模式", "浏览", "下载", "上传", "网站工具", "操作"]);

    const dialog = addDialog();
    fireEvent.click(within(dialog).getByRole("button", { name: "更多选项" }));
    expect(within(dialog).queryByRole("button", { name: /完整 CDP 权限/ })).toBeNull();
    expect(screen.getByRole("dialog", { name: "添加网站权限" })).toBeTruthy();

    // Switching tab inactive closes open modal state so returning does not leak stale dialog
    rerender(<BrowserUsePermissions active={false} settings={disabled} onChange={onChange} />);
    rerender(<BrowserUsePermissions active settings={browserUseSettings({ fullCdpAccessEnabled: true, exceptions: [] })} onChange={onChange} />);
    expect(screen.queryByRole("dialog")).toBeNull();

    const enabledHeaders = Array.from(screen.getByRole("table", { name: "网站权限" }).querySelectorAll("thead tr:first-child th"))
      .map((cell) => cell.textContent?.trim());
    expect(enabledHeaders).toEqual(["网站或模式", "浏览", "下载", "上传", "调试 / CDP", "网站工具", "操作"]);
  });

  it("W10SF2-05: exposes chromeHistoryApprovalMode and fullCdpApprovalMode controls aligned with Desktop policy", async () => {
    const settings = browserUseSettings({
      chromeHistoryApprovalMode: "alwaysAsk",
      fullCdpAccessEnabled: true,
      defaults: { origin: "ask", download: "ask", upload: "ask", webMcp: "allow", fullCdp: "ask" },
    });
    const { onChange } = show(settings);
    choose("Chrome 历史记录权限", "始终允许", "option");
    choose("完整 CDP 审批模式", "允许", "option");
    await waitFor(() => expect(onChange.mock.calls).toEqual([
      [{ operation: "preferences", chromeHistoryApprovalMode: "neverAsk" }],
      [{ operation: "default", resource: "fullCdp", value: "allow" }],
    ]));
  });

  it("W11SET-06: displays managed policy legend, network block notice, and locks policy-blocked Full CDP toggle", () => {
    const settings = browserUseSettings({
      managedByPolicy: true,
      networkBlocked: true,
      networkBlockedReason: "Blocked by corporate proxy policy",
      fullCdpBlockedByPolicy: true,
      fullCdpBlockedReason: "Disabled by enterprise policy",
      sites: [{ origin: "https://locked.example", values, managed: true }],
    });
    show(settings);
    expect(screen.getByTestId("browser-use-managed-legend")).toBeTruthy();
    expect(screen.getByTestId("browser-use-network-blocked").textContent).toContain("Blocked by corporate proxy policy");
    expect(screen.getByTestId("browser-use-cdp-policy-blocked").textContent).toContain("Disabled by enterprise policy");
    expect((screen.getByRole("switch", { name: "启用完整 CDP 访问权限" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "移除 https://locked.example 的自定义权限" }) as HTMLButtonElement).disabled).toBe(true);
  });
});
