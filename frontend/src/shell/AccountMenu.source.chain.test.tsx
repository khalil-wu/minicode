/* @vitest-environment jsdom */
import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { DEFAULT_SHORTCUT_BINDINGS } from "../lib/keyboard-shortcuts";
import { resolveWebLinkClickDisposition } from "../lib/shortcut-navigation";
import { AccountRailAvatar, ProfileAccountMenu } from "./AccountMenu";

const source = vi.hoisted(() => ({ openLink: vi.fn(), browser: false, browserTarget: "external-browser" }));
vi.mock("../desktop/runtime", async load => ({ ...await load<typeof import("../desktop/runtime")>(), desktop: () => source.browser ? { embeddedBrowser: {} } : null }));
vi.mock("../hooks/useDesktopPreferences", () => ({ useDesktopPreferences: () => ({ preferences: { urlOpenTarget: source.browserTarget }, error: "", update: vi.fn() }) }));
vi.mock("../lib/open-preferred-target", () => ({ openPreferredWebLink: source.openLink }));

beforeEach(() => {
  vi.clearAllMocks();
  source.browser = false;
  source.browserTarget = "external-browser";
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  useAppStore.setState({
    isConnected: true, conversationId: "source-menu-owner", draft: "Unsent rich owner draft",
    workingDirectory: "/source-menu/workspace", pendingConversationSwitchId: null,
    shortcutBindings: { ...DEFAULT_SHORTCUT_BINDINGS }, shortcutsHelpOpen: false,
    editorTabs: [{ id: "unsaved", path: "draft.ts", content: "unsaved source", original: "saved source", loading: false }],
    messages: [{ id: "message-owner", role: "user", content: "Original message", timestamp: 1 }],
  });
  source.openLink.mockResolvedValue(true);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mount(locale: "zh-CN" | "en-US" = "en-US") {
  const order: string[] = [];
  const settings = vi.fn(() => order.push("settings"));
  const close = vi.fn(() => order.push("close"));
  function Harness() {
    const trigger = useRef<HTMLButtonElement>(null);
    const [open, setOpen] = useState(false);
    return <>
      <button ref={trigger} type="button" onClick={() => setOpen(true)}>Source profile trigger</button>
      {open && <ProfileAccountMenu position={{ x: 20, y: 20 }} anchor={trigger.current!} returnFocusTo={trigger.current!}
        alignOffset={-4} onOpenSettings={settings} onClose={() => { close(); setOpen(false); }} />}
    </>;
  }
  render(<LanguageProvider locale={locale}><Harness /></LanguageProvider>);
  const trigger = screen.getByRole("button", { name: "Source profile trigger" });
  fireEvent.click(trigger);
  return { trigger, settings, close, order };
}

it.each([
  ["en-US", ["Personalization", "Settings", "Help"], ["What's new", "Keyboard shortcuts", "User guide"]],
  ["zh-CN", ["个性化", "设置", "帮助"], ["新功能", "键盘快捷键", "用户指南"]],
] as const)("uses the PehK footer fallback and original descriptors in %s", (locale, rootLabels, helpLabels) => {
  mount(locale);
  const root = screen.getByRole("menu");
  expect(within(root).getAllByRole("menuitem").map(item => item.querySelector(".flex-fill.truncate")?.textContent)).toEqual(rootLabels);
  const help = within(root).getByRole("menuitem", { name: rootLabels[2] });
  expect(help.getAttribute("aria-haspopup")).toBe("menu");
  help.focus(); fireEvent.keyDown(help, { key: "ArrowRight" });
  const flyout = screen.getByRole("menu", { name: rootLabels[2] });
  expect(within(flyout).getAllByRole("menuitem").map(item => item.querySelector(".flex-fill.truncate")?.textContent)).toEqual(helpLabels);
  expect(document.activeElement).toBe(within(flyout).getAllByRole("menuitem")[0]);
  expect(screen.queryByTestId("whats-new-timeline")).toBeNull();
  expect(screen.getAllByRole("menu")).toHaveLength(2);
});

it.each([
  ["What's new", "https://developers.openai.com/codex/changelog"],
  ["User guide", "https://learn.chatgpt.com/docs/quickstart"],
])("opens %s through the existing browser owner after closing the menu", (label, href) => {
  const before = useAppStore.getState();
  const { close, trigger } = mount();
  fireEvent.click(screen.getByRole("menuitem", { name: "Help" }));
  fireEvent.click(screen.getByRole("menuitem", { name: label }));
  expect(close).toHaveBeenCalledOnce();
  expect(source.openLink).toHaveBeenCalledExactlyOnceWith(href, undefined, { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  expect(close.mock.invocationCallOrder[0]).toBeLessThan(source.openLink.mock.invocationCallOrder[0]);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
  const after = useAppStore.getState();
  expect(after.conversationId).toBe(before.conversationId);
  expect(after.draft).toBe(before.draft);
  expect(after.workingDirectory).toBe(before.workingDirectory);
  expect(after.messages).toBe(before.messages);
  expect(after.editorTabs).toBe(before.editorTabs);
});

it.each([
  [false, "in-app-browser", "open-link-light-16"],
  [true, "external-browser", "open-link-light-16"],
  [true, "in-app-browser", "globe-light-16"],
])("uses the registered native destination artwork for browser capability %s and preference %s", (browser, target, artwork) => {
  source.browser = browser;
  source.browserTarget = target;
  mount();
  fireEvent.click(screen.getByRole("menuitem", { name: "Help" }));
  // PehK tP's non-feed item has no destination glyph; tU's guide does.
  expect(screen.getByRole("menuitem", { name: "What's new" }).querySelector(".mc-profile-link-icon")).toBeNull();
  for (const label of ["User guide"]) {
    const icon = screen.getByRole("menuitem", { name: label }).querySelector(`svg[data-source-icon="${artwork}"]`);
    expect(icon?.getAttribute("viewBox")).toBe("0 0 16 16");
    expect(icon?.getAttribute("width")).toBe("16");
    expect(icon?.getAttribute("data-no-autosize")).toBe("true");
  }
});

it.each([
  { ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
  { ctrlKey: false, metaKey: true, altKey: false, shiftKey: true },
  { ctrlKey: false, metaKey: false, altKey: true, shiftKey: false },
])("forwards native Help click modifiers unchanged to the existing browser owner (%j)", modifiers => {
  const { trigger, close } = mount();
  const before = useAppStore.getState();
  for (const [label, href] of [
    ["What's new", "https://developers.openai.com/codex/changelog"],
    ["User guide", "https://learn.chatgpt.com/docs/quickstart"],
  ]) {
    fireEvent.click(screen.getByRole("menuitem", { name: "Help" }));
    fireEvent.click(screen.getByRole("menuitem", { name: label }), modifiers);
    const disposition = resolveWebLinkClickDisposition(modifiers);
    if (disposition) expect(source.openLink).toHaveBeenLastCalledWith(href, undefined, modifiers, { disposition });
    else expect(source.openLink).toHaveBeenLastCalledWith(href, undefined, modifiers);
    expect(close.mock.invocationCallOrder.at(-1)!).toBeLessThan(source.openLink.mock.invocationCallOrder.at(-1)!);
    expect(document.activeElement).toBe(trigger);
    expect(useAppStore.getState().conversationId).toBe(before.conversationId);
    expect(useAppStore.getState().draft).toBe(before.draft);
    fireEvent.click(trigger);
  }
});

it.each([
  [false, "new-background-tab"],
  [true, "new-tab"],
] as const)("copies Ot7V primary click disposition %s to %s", (shiftKey, disposition) => {
  mount();
  const mac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform);
  const modifiers = { ctrlKey: !mac, metaKey: mac, altKey: false, shiftKey };
  fireEvent.click(screen.getByRole("menuitem", { name: "Help" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "User guide" }), modifiers);
  expect(source.openLink).toHaveBeenCalledExactlyOnceWith("https://learn.chatgpt.com/docs/quickstart", undefined, modifiers, { disposition });
});

it.each(["Enter", " "])("keeps the keyboard Help opener on the current draft owner (%s)", key => {
  const before = useAppStore.getState();
  const { trigger, close } = mount();
  const help = screen.getByRole("menuitem", { name: "Help" });
  help.focus();
  fireEvent.keyDown(help, { key: "ArrowRight" });
  const guide = screen.getByRole("menuitem", { name: "User guide" });
  guide.focus();
  fireEvent.keyDown(guide, { key });
  fireEvent.click(guide, { detail: 0 });
  expect(source.openLink).toHaveBeenCalledExactlyOnceWith("https://learn.chatgpt.com/docs/quickstart", undefined,
    { ctrlKey: false, metaKey: false, altKey: false, shiftKey: false });
  expect(close).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(trigger);
  expect(useAppStore.getState().conversationId).toBe(before.conversationId);
  expect(useAppStore.getState().richDraft).toBe(before.richDraft);
  expect(useAppStore.getState().editorTabs).toBe(before.editorTabs);
});

it("keeps the parent and returns focus from the opaque Help flyout with Left", () => {
  const { close } = mount();
  const root = screen.getByRole("menu");
  const help = within(root).getByRole("menuitem", { name: "Help" });
  help.focus(); fireEvent.keyDown(help, { key: "ArrowRight" });
  const flyout = screen.getByRole("menu", { name: "Help" });
  fireEvent.keyDown(within(flyout).getByRole("menuitem", { name: "What's new" }), { key: "ArrowLeft" });
  expect(screen.getAllByRole("menu")).toEqual([root]);
  expect(document.activeElement).toBe(help);
  expect(close).not.toHaveBeenCalled();
  expect(source.openLink).not.toHaveBeenCalled();
});

it("routes shortcuts to the shared action and Settings to its supplied opener once", () => {
  const { trigger, settings, order } = mount();
  fireEvent.click(screen.getByRole("menuitem", { name: "Help" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "Keyboard shortcuts" }));
  expect(useAppStore.getState().shortcutsHelpOpen).toBe(true);
  expect(source.openLink).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("menuitem", { name: "Settings" }));
  expect(settings).toHaveBeenCalledOnce();
  expect(order).toEqual(["close", "close", "settings"]);
});

it.each([{ isComposing: true }, { keyCode: 229, isComposing: false }])("preserves composing Escape and the original draft until ordinary dismissal (%j)", flags => {
  const { trigger, close } = mount();
  const root = screen.getByRole("menu");
  fireEvent.keyDown(root, { key: "Escape", ...flags });
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole("menu")).toBe(root);
  expect(useAppStore.getState().draft).toBe("Unsent rich owner draft");
  fireEvent.keyDown(root, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("never admits CLI connection, selected draft or provider quota data as desktop profile identity", async () => {
  const fetch = vi.fn(async () => Response.json({ providers: [{ id: "codex", name: "Codex" }],
    connections: [{ id: "selected-cli", provider: "codex", name: "CLI only", state: "ready", can_run: true, enabled: true,
      auth: { status: "signed_in", label: "not-a-user-id@example.com", plan: "pro" },
      quota: { windows: [{ label: "Weekly", remaining_percent: 3, resets_at: 1970000000 }] }, models: [] }] }));
  vi.stubGlobal("fetch", fetch);
  useAppStore.setState({ currentProvider: "codex", activeConversationDraftId: "draft-cli",
    conversationDrafts: { "draft-cli": { id: "draft-cli", officialAccount: { provider: "codex", connectionId: "selected-cli" } } } as never });
  mount();
  await act(async () => { await Promise.resolve(); });
  expect(fetch.mock.calls.filter(([url]) => String(url).includes("official-agents"))).toHaveLength(0);
  expect(screen.queryByText("not-a-user-id@example.com")).toBeNull();
  expect(screen.queryByText("3%")).toBeNull();
  expect(screen.queryByRole("menuitem", { name: /Subscription|Models|Log out|Refresh limits|Add credits|Reset|Workspace/ })).toBeNull();
  expect(document.querySelector('input[type="password"]')).toBeNull();
  expect(useAppStore.getState().conversationId).toBe("source-menu-owner");
});

it("uses the native Settings avatar fallback without querying the CLI owner", () => {
  const fetch = vi.fn(); vi.stubGlobal("fetch", fetch);
  const { container } = render(<AccountRailAvatar size={18} />);
  expect(container.querySelector('[data-menu-source-icon="settings"]')).toBeTruthy();
  expect(container.querySelector("[data-official-account-brand]")).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
