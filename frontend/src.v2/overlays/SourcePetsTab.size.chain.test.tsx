// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesktopPetState } from "../desktop/runtime";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { SourcePetsTab } from "./SourcePetsTab";

// Only the desktop I/O leaf is supplied; the tab, dialog, focus trap, sprite
// and state subscription remain the production components.
const holder = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("../desktop/runtime", async load => ({ ...await load<Record<string, unknown>>(), desktop: () => holder.runtime }));
type PendingWrite = { patch: Partial<DesktopPetState>; resolve(next?: DesktopPetState): void; reject(): void };
let persisted: DesktopPetState;
let writes: PendingWrite[];
let listeners: Set<(next: DesktopPetState) => void>;
let api: { getState: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; onStateChanged: ReturnType<typeof vi.fn> };
beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  persisted = { pets: [
    { id: "codex", displayName: "Codex", description: "Original", assetRef: "codex", spriteVersionNumber: 2, updatedAt: 0 },
    { id: "dewey", displayName: "Dewey", description: "Companion", assetRef: "dewey", spriteVersionNumber: 2, updatedAt: 0 },
  ], selectedPetId: "codex", size: 112, miniOpen: false, petVisible: true, petDirectory: "/owned/pets", reducedMotion: true,
    mutedConversationIds: [], activity: { running: false, waiting: false, failed: false, review: false, tasks: [] }, issues: [] };
  writes = []; listeners = new Set();
  api = {
    getState: vi.fn(async () => persisted),
    update: vi.fn((patch: Partial<DesktopPetState>) => new Promise<DesktopPetState>((resolve, reject) => {
      writes.push({ patch, resolve: next => { persisted = next ?? { ...persisted, ...patch }; resolve(persisted); }, reject: () => reject(new Error("owned size write failed")) });
    })),
    onStateChanged: vi.fn(listener => { listeners.add(listener); return vi.fn(() => listeners.delete(listener)); }),
  };
  holder.runtime = { pets: api };
  useAppStore.setState({ draft: "KEEP_PETS_DRAFT", workingDirectory: "/owned/workspace" });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const create = () => {};
async function open(locale: "zh-CN" | "en-US" = "zh-CN") {
  const view = render(<LanguageProvider locale={locale}><SourcePetsTab onCreatePet={create} /></LanguageProvider>);
  await screen.findByRole("button", { name: "Codex Original" });
  fireEvent.click(screen.getByRole("button", { name: locale === "zh-CN" ? "自定义" : "Customize", exact: true }));
  const dialog = screen.getByRole("dialog");
  const slider = within(dialog).getByRole("slider") as HTMLInputElement;
  const reset = within(dialog).getByRole("button", { name: locale === "zh-CN" ? "重置" : "Reset" }) as HTMLButtonElement;
  return { view, dialog, slider, reset };
}
function change(slider: HTMLInputElement, size: number) { fireEvent.change(slider, { target: { value: String(size) } }); }
async function settle(index: number, fail = false, next?: DesktopPetState) {
  await waitFor(() => expect(writes[index]).toBeTruthy());
  await act(async () => { if (fail) writes[index].reject(); else writes[index].resolve(next); });
}
function broadcast(next: DesktopPetState) { act(() => { persisted = next; listeners.forEach(listener => listener(next)); }); }
function spriteWidth(view: ReturnType<typeof render>) { return (view.container.querySelector(".settings-pet-preview .mc-pet-sprite") as HTMLElement).style.width; }

it("keeps continuous sizes and pending Reset available, serializes writes and preserves the latest preview", async () => {
  const { view, dialog, slider, reset } = await open();
  change(slider, 160);
  await waitFor(() => expect(api.update).toHaveBeenCalledExactlyOnceWith({ size: 160 }));
  expect(slider.disabled).toBe(false); expect(reset.disabled).toBe(false);
  expect(slider.value).toBe("160"); expect(spriteWidth(view)).toBe("160px");
  change(slider, 180);
  expect(slider.value).toBe("180"); expect(spriteWidth(view)).toBe("180px");
  fireEvent.click(reset);
  expect(slider.value).toBe("112"); expect(spriteWidth(view)).toBe("112px");
  expect(reset.disabled).toBe(true); expect(slider.disabled).toBe(false);
  // Later native requests cannot overlap or finish out of order.
  expect(api.update).toHaveBeenCalledTimes(1);
  await settle(0); await waitFor(() => expect(api.update).toHaveBeenNthCalledWith(2, { size: 180 }));
  expect(slider.value).toBe("112"); expect(spriteWidth(view)).toBe("112px");
  await settle(1); await waitFor(() => expect(api.update).toHaveBeenNthCalledWith(3, { size: 112 }));
  expect(slider.value).toBe("112");
  await settle(2);
  expect(persisted.size).toBe(112); expect(within(dialog).queryByRole("alert")).toBeNull();
  expect(useAppStore.getState()).toMatchObject({ draft: "KEEP_PETS_DRAFT", workingDirectory: "/owned/workspace" });
});

it("does not surface superseded failures after a later size and Reset have been accepted", async () => {
  const { dialog, slider, reset } = await open();
  change(slider, 160); await waitFor(() => expect(writes).toHaveLength(1));
  change(slider, 180); fireEvent.click(reset);
  await settle(0, true); expect(within(dialog).queryByRole("alert")).toBeNull(); expect(slider.value).toBe("112");
  await settle(1, true); expect(within(dialog).queryByRole("alert")).toBeNull(); expect(slider.value).toBe("112");
  await settle(2); expect(persisted.size).toBe(112); expect(slider.disabled).toBe(false);
});

it.each(["zh-CN", "en-US"] as const)("reports slider failure inside the %s dialog, immediately rolls back slider and preview to saved size, and clears error on retry", async locale => {
  const { view, dialog, slider } = await open(locale);
  slider.focus(); change(slider, 160);
  expect(slider.value).toBe("160"); expect(spriteWidth(view)).toBe("160px");
  await settle(0, true);
  const alert = within(dialog).getByRole("alert");
  expect(alert.textContent).toBe(locale === "zh-CN" ? "未能保存智能伙伴的大小。请重试。" : "Could not save pet size. Try again.");
  expect(alert.className).toBe("settings-pet-size-error");
  expect(screen.getAllByRole("alert")).toEqual([alert]);
  expect(slider.disabled).toBe(false); expect(slider.value).toBe("112"); expect(spriteWidth(view)).toBe("112px"); expect(document.activeElement).toBe(slider);
  change(slider, 180); expect(within(dialog).queryByRole("alert")).toBeNull();
  await settle(1); expect(persisted.size).toBe(180); expect(slider.value).toBe("180"); expect(spriteWidth(view)).toBe("180px");
  fireEvent.keyDown(dialog, { key: "Escape" }); expect(screen.queryByRole("dialog")).toBeNull();
});

it.each(["zh-CN", "en-US"] as const)("reports Reset failure inside the %s dialog, immediately rolls back to saved size, and allows a later size", async locale => {
  persisted = { ...persisted, size: 180 };
  const { view, dialog, slider, reset } = await open(locale);
  fireEvent.click(reset); await settle(0, true);
  expect(within(dialog).getByRole("alert").textContent).toBe(locale === "zh-CN" ? "未能保存智能伙伴的大小。请重试。" : "Could not save pet size. Try again.");
  expect(slider.disabled).toBe(false); expect(slider.value).toBe("180"); expect(spriteWidth(view)).toBe("180px"); expect(reset.disabled).toBe(false);
  change(slider, 144); await settle(1); expect(persisted.size).toBe(144);
  expect(within(dialog).queryByRole("alert")).toBeNull(); expect(reset.disabled).toBe(false);
});

it.each([80, 224])("retains the real range, accent and default Reset at %i", async size => {
  const { slider, reset } = await open();
  expect([slider.min, slider.max, slider.step]).toEqual(["80", "224", "1"]);
  change(slider, size); await settle(0);
  expect(slider.style.background).toContain(`var(--accent-primary) ${size === 80 ? 0 : 100}%`);
  fireEvent.click(reset); await settle(1); expect(slider.value).toBe("112"); expect(persisted.size).toBe(112);
});

it("keeps newer selection and visibility broadcasts after a stale size reply", async () => {
  const { view, slider } = await open();
  const stale = { ...persisted, size: 160 };
  change(slider, 160); await waitFor(() => expect(writes).toHaveLength(1));
  broadcast({ ...persisted, selectedPetId: "dewey", miniOpen: true, size: 200 });
  expect(slider.value).toBe("160");
  await settle(0, false, stale);
  expect(screen.getByRole("button", { name: "Dewey Companion" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "隐藏迷你界面" })).toBeTruthy();
  expect(slider.value).toBe("200"); expect(spriteWidth(view)).toBe("200px");
});

it("finishes accepted writes while inactive and isolates their replies and errors after reactivation", async () => {
  const { view, slider } = await open();
  change(slider, 160); await waitFor(() => expect(writes).toHaveLength(1)); change(slider, 180);
  view.rerender(<LanguageProvider locale="zh-CN"><SourcePetsTab active={false} onCreatePet={create} /></LanguageProvider>);
  expect(screen.queryByRole("dialog")).toBeNull(); expect(listeners.size).toBe(0);
  broadcast({ ...persisted, selectedPetId: "dewey", size: 200, miniOpen: true });
  view.rerender(<LanguageProvider locale="zh-CN"><SourcePetsTab onCreatePet={create} /></LanguageProvider>);
  await screen.findByRole("button", { name: "Dewey Companion" });
  await settle(0, true); await settle(1);
  expect(api.update.mock.calls).toEqual([[{ size: 160 }], [{ size: 180 }]]);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  expect(screen.getByRole("slider")).toHaveProperty("value", "200");
  broadcast(persisted); expect(screen.getByRole("slider")).toHaveProperty("value", "180");
});

it("completes queued accepted sizes on unmount and lets the next mount read their persisted value", async () => {
  const { view, slider } = await open();
  change(slider, 160); await waitFor(() => expect(writes).toHaveLength(1)); change(slider, 180);
  view.unmount(); expect(listeners.size).toBe(0);
  await settle(0); await settle(1);
  expect(screen.queryByRole("dialog")).toBeNull(); expect(screen.queryByRole("alert")).toBeNull();
  const next = await open(); expect(next.slider.value).toBe("180"); expect(persisted.size).toBe(180);
});

it("immediately rolls back failed size draft to the last saved size, keeps alert until close, and never lets an older failure overwrite a newer saved size", async () => {
  const { view, dialog, slider, reset } = await open();
  // Rapid sequence: 168 succeeds while 196 is already queued, then 196 fails -> rolls back to 168 (not 112).
  change(slider, 168);
  await waitFor(() => expect(writes).toHaveLength(1));
  change(slider, 196);
  expect(slider.value).toBe("196");
  expect(spriteWidth(view)).toBe("196px");
  await settle(0);
  await settle(1, true);
  expect(within(dialog).getByRole("alert")).toBeTruthy();
  expect(slider.value).toBe("168");
  expect(spriteWidth(view)).toBe("168px");
  expect(reset.disabled).toBe(false);

  // Closing the dialog clears the alert and preserves saved 168 on reopen.
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(spriteWidth(view)).toBe("168px");
  fireEvent.click(screen.getByRole("button", { name: "自定义", exact: true }));
  const reopened = screen.getByRole("dialog");
  expect((within(reopened).getByRole("slider") as HTMLInputElement).value).toBe("168");
  expect(within(reopened).queryByRole("alert")).toBeNull();
});
