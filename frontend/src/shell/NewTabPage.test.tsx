/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { LanguageProvider, translate } from "../i18n";
import { NewTabPage, newTabShortcuts, type NewTabAction } from "./NewTabPage";

const actions = (changes: boolean): NewTabAction[] => [
  { id: "sidechat", title: "聊天", icon: null },
  { id: "diff", title: "变更", isDefaultShortcut: changes, icon: null },
  { id: "terminal", title: "终端", icon: null },
  { id: "files", title: "文件", icon: null },
  { id: "browser", title: "浏览器", icon: null },
];
afterEach(() => { vi.useRealTimers(); cleanup(); localStorage.removeItem("minicode.newTab.clicks"); localStorage.removeItem("minicode.newTab.pins"); });

it("uses the full panel height to position shortcuts and leaves overlay space inside the content column", () => {
  const style = document.createElement("style");
  style.textContent = fs.readFileSync(path.join(process.cwd(), "src/shell/NewTabPage.css"), "utf8");
  document.head.appendChild(style);
  try {
    render(<div id="root"><NewTabPage actions={actions(false)} onSelect={vi.fn()} /></div>);
    const css = (selector: string) => getComputedStyle(document.querySelector<HTMLElement>(selector)!);
    expect(parseFloat(css("[data-new-tab-scroll-root]").paddingBottom || "0")).toBe(0);
    const column = css(".mc-new-tab-content");
    expect(column.paddingTop).toContain("25cqh");
    expect(column.paddingTop).toContain("--right-panel-composer-overlay-top-reserve");
    expect(column.paddingBottom).toContain("--right-panel-composer-overlay-reserve");
    expect(column.gap).toBe("32px");
    expect(css(".mc-new-tab-section").gap).toBe("12px");
    expect(css(".mc-new-tab-grid").gap).toBe("8px");
    expect(css(".mc-new-tab-card").minHeight).toBe("88px");
    expect(css(".mc-new-tab-section-header > button").borderRadius).toBe("10px");
  } finally {
    style.remove();
  }
});

it("keeps the full 1px subtle viewer outline in light mode even on a high-density display", () => {
  const style = document.createElement("style");
  const tokensCss = fs.readFileSync(path.join(process.cwd(), "src/styles/tokens.css"), "utf8");
  const newTabCss = fs.readFileSync(path.join(process.cwd(), "src/shell/NewTabPage.css"), "utf8");
  style.textContent = `${tokensCss}\n${newTabCss}`;
  document.head.appendChild(style);
  const prevRootTheme = document.documentElement.getAttribute("data-theme");
  const prevHairline = document.documentElement.style.getPropertyValue("--hairline-width");
  try {
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.style.setProperty("--hairline-width", "0.5px");
    const { container } = render(<div data-theme="light">
      <NewTabPage actions={actions(true)} onSelect={vi.fn()} onOpenFile={vi.fn()} onOpenUrl={vi.fn()} />
    </div>);
    const capsule = container.querySelector(".mc-new-tab-search-field")!;
    expect(getComputedStyle(capsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
    expect(getComputedStyle(capsule).getPropertyValue("--codex-shadow-viewer-surface").trim().replace(/\s*,\s*/g, ", ")).toBe("0 0 0 1px var(--codex-border-subtle), var(--codex-shadow-card)");
    // Self-matching controlSurface: ancestor data-theme="dark" must not trigger the dark override directly in jsdom.
    container.firstElementChild!.setAttribute("data-theme", "dark");
    expect(getComputedStyle(capsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
    capsule.setAttribute("data-theme", "dark");
    expect(getComputedStyle(capsule).boxShadow).toBe("0 0 0 var(--hairline-width) var(--codex-border-default), var(--codex-shadow-xl-spread)");
    capsule.removeAttribute("data-theme");
    container.firstElementChild!.removeAttribute("data-theme");
    expect(getComputedStyle(capsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
    const nestedDark = document.createElement("div");
    nestedDark.setAttribute("data-theme", "dark");
    const nestedLight = document.createElement("div");
    nestedLight.setAttribute("data-theme", "light");
    const nestedCapsule = document.createElement("div");
    nestedCapsule.className = "mc-new-tab-search-field";
    nestedLight.appendChild(nestedCapsule);
    nestedDark.appendChild(nestedLight);
    document.body.appendChild(nestedDark);
    try {
      expect(getComputedStyle(nestedCapsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
      nestedCapsule.setAttribute("data-theme", "light");
      expect(getComputedStyle(nestedCapsule).boxShadow).toBe("var(--codex-shadow-viewer-surface)");
    } finally {
      nestedDark.remove();
    }
  } finally {
    if (prevHairline) document.documentElement.style.setProperty("--hairline-width", prevHairline);
    else document.documentElement.style.removeProperty("--hairline-width");
    if (prevRootTheme === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", prevRootTheme);
    style.remove();
  }
});

it("shows the Codex default four shortcuts and drops review without changes", () => {
  expect(newTabShortcuts(actions(true), Date.now()).map(action => action.id)).toEqual(["sidechat", "diff", "terminal", "files"]);
  expect(newTabShortcuts(actions(false), Date.now()).map(action => action.id)).toEqual(["sidechat", "terminal", "files", "browser"]);
});

it("ranks shortcuts by clicks from the last week and reports the choice", () => {
  const now = Date.now();
  localStorage.setItem("minicode.newTab.clicks", JSON.stringify([
    { id: "browser", at: now - 1000 }, { id: "browser", at: now - 2000 }, { id: "terminal", at: now - 8 * 24 * 60 * 60 * 1000 },
  ]));
  const onSelect = vi.fn();
  render(<NewTabPage actions={actions(false)} onSelect={onSelect} />);
  expect(Array.from(document.querySelectorAll(".mc-new-tab-grid > button")).map(button => button.textContent)).toEqual(["浏览器", "聊天", "终端", "文件"]);
  fireEvent.click(screen.getByRole("button", { name: "终端" }));
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("terminal");
  expect(JSON.parse(localStorage.getItem("minicode.newTab.clicks")!).filter((click: { id: string }) => click.id === "terminal")).toHaveLength(1);
});

it("pins shortcuts from the Codex options menu and the customize mode, then resets", () => {
  localStorage.removeItem("minicode.newTab.pins");
  render(<NewTabPage actions={actions(false)} onSelect={vi.fn()} />);
  const tiles = () => Array.from(document.querySelectorAll(".mc-new-tab-grid > button")).map(button => button.textContent);
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  fireEvent.click(screen.getByRole("button", { name: "取消置顶 浏览器" }));
  expect(tiles()).toEqual(["聊天", "终端", "文件"]);
  const stored = JSON.parse(localStorage.getItem("minicode.newTab.pins")!);
  expect(stored.pins).toEqual(["sidechat", "terminal", "files"]);
  expect(stored.order).toEqual(["sidechat", "terminal", "files", "browser", "diff"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "自定义" }));
  expect(screen.getByRole("heading", { name: "自定义" })).toBeTruthy();
  fireEvent.click(screen.getByRole("checkbox", { name: "变更" }));
  expect(screen.getByRole("checkbox", { name: "变更" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "完成" }));
  expect(tiles()).toEqual(["聊天", "终端", "文件", "变更"]);
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "重置为默认设置" }));
  expect(tiles()).toEqual(["聊天", "终端", "文件", "浏览器"]);
  expect(localStorage.getItem("minicode.newTab.pins")).toBeNull();
});

it("localizes Open and menu headings in both zh-CN and en-US", () => {
  const { rerender } = render(<LanguageProvider locale="zh-CN"><NewTabPage actions={actions(false)} onSelect={vi.fn()} /></LanguageProvider>);
  expect(screen.getByRole("heading", { name: "打开" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  expect(screen.getByRole("menuitem", { name: "自定义" })).toBeTruthy();
  expect(screen.getByRole("menuitem", { name: "重置为默认设置" })).toBeTruthy();

  rerender(<LanguageProvider locale="en-US"><NewTabPage actions={actions(false)} onSelect={vi.fn()} /></LanguageProvider>);
  expect(screen.getByRole("heading", { name: "Open" })).toBeTruthy();
});

it("lists files and images created in this chat and opens the chosen one", () => {
  const onOpenArtifact = vi.fn();
  render(<NewTabPage actions={actions(false)} onSelect={vi.fn()} onOpenArtifact={onOpenArtifact} artifacts={[
    { artifactId: "image-1", title: "pelican.png", kind: "image", generated: true },
    { artifactId: "file-1", title: "report.md", kind: "file" },
  ]} />);
  const section = screen.getByRole("heading", { name: "推荐" }).closest("section")!;
  expect(section.textContent).toContain("生成的图像");
  fireEvent.click(screen.getByRole("button", { name: /report\.md/ }));
  expect(onOpenArtifact).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ artifactId: "file-1" }));
});

it("lets keyboard users reach every tool and pin button via Tab/Shift+Tab/Arrows without Space hijacking, and restores trigger focus on Escape", () => {
  const onSelect = vi.fn();
  render(<NewTabPage actions={actions(false)} onSelect={onSelect} />);
  const trigger = screen.getByRole("button", { name: "更多工具和快捷方式选项" });
  trigger.focus();
  fireEvent.click(trigger);

  const menu = screen.getByRole("menu", { name: "更多工具和快捷方式选项" });
  const visited: Array<{ label: string; className: string }> = [];
  for (let step = 0; step < 12; step++) {
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    const focused = document.activeElement as HTMLElement;
    expect(menu.contains(focused)).toBe(true);
    visited.push({
      label: focused.getAttribute("aria-label") || focused.textContent?.trim() || "",
      className: focused.className,
    });
  }
  expect(visited.map(item => item.label)).toEqual([
    "聊天", "取消置顶 聊天",
    "变更", "置顶 变更",
    "终端", "取消置顶 终端",
    "文件", "取消置顶 文件",
    "浏览器", "取消置顶 浏览器",
    "自定义",
    "聊天",
  ]);
  expect(visited.some(item => item.className === "mc-new-tab-menu-pin")).toBe(true);

  fireEvent.keyDown(document.activeElement!, { key: "Shift" });
  fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey: true });
  expect((document.activeElement as HTMLElement).textContent?.trim()).toBe("自定义");

  fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
  const lastPin = document.activeElement as HTMLButtonElement;
  expect(lastPin.getAttribute("aria-label")).toBe("取消置顶 浏览器");
  expect(fireEvent.keyDown(lastPin, { key: " " })).toBe(true);
  fireEvent.click(lastPin);
  expect(onSelect).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "置顶 浏览器" }).getAttribute("aria-pressed")).toBe("false");
  expect(screen.getByRole("menu")).toBeTruthy();

  fireEvent.keyDown(menu, { key: "End" });
  expect((document.activeElement as HTMLElement).textContent?.trim()).toBe("重置为默认设置");
  expect((document.activeElement as HTMLButtonElement).disabled).toBe(false);

  const terminalBtn = within(menu).getByRole("button", { name: "终端" });
  terminalBtn.focus();
  expect(fireEvent.keyDown(terminalBtn, { key: "Enter" })).toBe(true);
  fireEvent.click(terminalBtn);
  expect(onSelect).toHaveBeenCalledExactlyOnceWith("terminal");
  expect(screen.queryByRole("menu")).toBeNull();

  trigger.focus();
  fireEvent.click(trigger);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("FE-NEWTAB-ARTIFACT-CAPTION-LAYOUT: groups artifact title and type in a centered caption with distinct gaps, ellipsis truncation, and tertiary type color", () => {
  const css = fs.readFileSync(path.join(process.cwd(), "src/shell/NewTabPage.css"), "utf8");
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
  try {
    render(
      <NewTabPage
        actions={actions(false)}
        onSelect={vi.fn()}
        artifacts={[
          { artifactId: "img-1", title: "生成的图像", kind: "image", generated: true, url: "data:image/png;base64,iVBORw0KGgo=" },
          { artifactId: "file-1", title: "very-long-artifact-file-name-that-should-truncate-without-expanding-grid.md", kind: "file" },
        ]}
      />,
    );

    const cards = Array.from(document.querySelectorAll<HTMLButtonElement>(".mc-new-tab-artifact"));
    expect(cards).toHaveLength(2);
    for (const card of cards) {
      expect(card.children).toHaveLength(2);
      const preview = card.children[0] as HTMLElement;
      const caption = card.children[1] as HTMLElement;
      expect(preview.classList.contains("mc-new-tab-artifact-preview")).toBe(true);
      expect(caption.classList.contains("mc-new-tab-artifact-caption")).toBe(true);
      expect(caption.children).toHaveLength(2);
      const titleEl = caption.children[0] as HTMLElement;
      const typeEl = caption.children[1] as HTMLElement;
      expect(titleEl.classList.contains("mc-new-tab-artifact-title")).toBe(true);
      expect(typeEl.classList.contains("mc-new-tab-artifact-type")).toBe(true);

      const cardStyle = getComputedStyle(card);
      const captionStyle = getComputedStyle(caption);
      const titleStyle = getComputedStyle(titleEl);
      const typeStyle = getComputedStyle(typeEl);
      expect(cardStyle.flexDirection).toBe("column");
      expect(cardStyle.alignItems).toBe("center");
      expect(cardStyle.textAlign).toBe("center");
      expect(cardStyle.gap).toBe("0.75rem");
      expect(captionStyle.flexDirection).toBe("column");
      expect(captionStyle.gap).toBe("0.125rem");
      expect(captionStyle.minWidth).toBe("0px");
      expect(titleStyle.textOverflow).toBe("ellipsis");
      expect(titleStyle.whiteSpace).toBe("nowrap");
      expect(typeStyle.textOverflow).toBe("ellipsis");
      expect(typeStyle.whiteSpace).toBe("nowrap");
      expect(typeStyle.color).toBe("var(--codex-text-foreground-tertiary)");
      expect(typeStyle.lineHeight).toBe("16px");
    }
    expect(cards[0].querySelector("img")).toBeTruthy();
    expect(cards[0].querySelector(".mc-new-tab-artifact-type")?.textContent).toBe("生成的图像");
    expect(cards[1].querySelector("img")).toBeNull();
    expect(cards[1].querySelector(".mc-new-tab-artifact-type")?.textContent).toBe("文件");
  } finally {
    style.remove();
  }
});

it("B8-W5: uses --codex-text-foreground-tertiary for all four upstream text-tertiary roles in NewTabPage.css", async () => {
  const postcss = (await import("postcss")).default;
  const css = fs.readFileSync(path.join(process.cwd(), "src/shell/NewTabPage.css"), "utf8");
  const root = postcss.parse(css);
  const colorOf = (selector: string) => {
    let color: string | undefined;
    root.walkRules((rule) => {
      if (rule.selector.trim() === selector) {
        rule.walkDecls("color", (decl) => { color = decl.value; });
      }
    });
    return color;
  };
  for (const selector of [
    ".mc-new-tab-card-check",
    ".mc-new-tab-move",
    ".mc-new-tab-search-input-wrap > input::placeholder",
    ".mc-new-tab-artifact-type",
  ]) {
    expect(colorOf(selector)).toBe("var(--codex-text-foreground-tertiary)");
  }
});

it("FE-NEWTAB-CUSTOMIZE-ESCAPE-NO-EXIT: exits customize mode and restores options trigger focus on ordinary Escape while preserving active drag cancel", async () => {
  const windowEscapes = vi.fn();
  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !event.defaultPrevented) windowEscapes();
  };
  window.addEventListener("keydown", onWindowKeyDown);
  try {
    for (const locale of ["zh-CN", "en-US"] as const) {
      localStorage.removeItem("minicode.newTab.pins");
      const optionsName = locale === "zh-CN" ? "更多工具和快捷方式选项" : "More tools and shortcut options";
      const customMenuName = locale === "zh-CN" ? "自定义" : "Customize";
      const doneName = locale === "zh-CN" ? "完成" : "Done";
      const pinCardName = locale === "zh-CN" ? "变更" : "变更";
      const moveName = locale === "zh-CN" ? "移动 聊天" : "Move 聊天";

      const view = render(
        <LanguageProvider locale={locale}>
          <NewTabPage actions={actions(false)} onSelect={vi.fn()} />
        </LanguageProvider>,
      );
      const enterCustomize = () => {
        const trigger = screen.getByRole("button", { name: optionsName });
        trigger.focus();
        fireEvent.click(trigger);
        fireEvent.click(screen.getByRole("menuitem", { name: customMenuName }));
        expect(screen.getByRole("dialog")).toBeTruthy();
      };

      // 1. Escape while focused on Done button exits customize, keeps pin changes, avoids window interrupt, and focuses options trigger
      enterCustomize();
      const diffCheck = screen.getByRole("checkbox", { name: pinCardName });
      fireEvent.click(diffCheck);
      expect(diffCheck.getAttribute("aria-checked")).toBe("true");
      const doneButton = screen.getByRole("button", { name: doneName });
      doneButton.focus();
      windowEscapes.mockClear();
      fireEvent.keyDown(doneButton, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: optionsName }));
      expect(windowEscapes).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem("minicode.newTab.pins")!).pins).toContain("diff");

      // 2. Escape while focused on a checkbox card exits customize and focuses options trigger
      enterCustomize();
      const cardCheckbox = screen.getByRole("checkbox", { name: pinCardName });
      cardCheckbox.focus();
      windowEscapes.mockClear();
      fireEvent.keyDown(cardCheckbox, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: optionsName }));
      expect(windowEscapes).not.toHaveBeenCalled();

      // 3. Escape while focused on an idle move handle exits customize and focuses options trigger
      enterCustomize();
      const moveHandle = screen.getByRole("button", { name: moveName });
      moveHandle.focus();
      windowEscapes.mockClear();
      fireEvent.keyDown(moveHandle, { key: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: optionsName }));
      expect(windowEscapes).not.toHaveBeenCalled();

      // 4. Active keyboard drag: first Escape cancels drag only (remains in customize dialog); second Escape exits
      enterCustomize();
      const activeHandle = screen.getByRole("button", { name: moveName });
      activeHandle.focus();
      fireEvent.keyDown(activeHandle, { key: " ", code: "Space" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(activeHandle.getAttribute("aria-pressed")).toBe("true");
      fireEvent.keyDown(activeHandle, { key: "Escape", code: "Escape" });
      expect(screen.getByRole("dialog")).toBeTruthy();
      expect(activeHandle.getAttribute("aria-pressed")).toBeNull();
      fireEvent.keyDown(activeHandle, { key: "Escape", code: "Escape" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: optionsName }));

      // 5. Explicit Done button control and menu Escape control keep working
      enterCustomize();
      fireEvent.click(screen.getByRole("button", { name: doneName }));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: optionsName }));
      fireEvent.click(screen.getByRole("button", { name: optionsName }));
      fireEvent.keyDown(screen.getByRole("menu", { name: optionsName }), { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: optionsName }));

      view.unmount();
      cleanup();
    }
  } finally {
    window.removeEventListener("keydown", onWindowKeyDown);
  }
});

it("FE-NEWTAB-CUSTOMIZE-CARD-WIDTH-COLLAPSES: keeps customize checkbox cards block/full-width with handle inside wrapper", () => {
  const css = fs.readFileSync(path.join(process.cwd(), "src/shell/NewTabPage.css"), "utf8");
  const style = document.createElement("style");
  style.textContent = css;
  document.head.appendChild(style);
  try {
    render(<NewTabPage actions={actions(false)} onSelect={vi.fn()} />);

    const normalCards = Array.from(document.querySelectorAll<HTMLButtonElement>(".mc-new-tab-grid > button.mc-new-tab-shortcut"));
    expect(normalCards.length).toBeGreaterThan(0);
    for (const btn of normalCards) {
      expect(getComputedStyle(btn).display).toBe("block");
      expect(getComputedStyle(btn).width).toBe("100%");
    }

    fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "自定义" }));

    const wrappers = Array.from(document.querySelectorAll<HTMLElement>(".mc-new-tab-sortable"));
    expect(wrappers).toHaveLength(actions(false).length);
    for (const wrapper of wrappers) {
      expect(getComputedStyle(wrapper).position).toBe("relative");
      const checkbox = wrapper.querySelector<HTMLButtonElement>('button[role="checkbox"].mc-new-tab-shortcut')!;
      const handle = wrapper.querySelector<HTMLButtonElement>("button.mc-new-tab-move")!;
      expect(checkbox).toBeTruthy();
      expect(handle).toBeTruthy();
      const checkboxStyle = getComputedStyle(checkbox);
      expect(checkboxStyle.display).toBe("block");
      expect(checkboxStyle.width).toBe("100%");
      expect(checkboxStyle.touchAction).toBe("manipulation");
      expect(getComputedStyle(handle).position).toBe("absolute");
    }

    // Clicking the card still toggles pin cleanly
    const diffCard = screen.getByRole("checkbox", { name: "变更" });
    expect(diffCard.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(diffCard);
    expect(diffCard.getAttribute("aria-checked")).toBe("true");
  } finally {
    style.remove();
  }
});

it("FE-NEWTAB-CUSTOMIZE-CARD-BODY-NOT-DRAGGABLE: starts pointer drag from shortcut card body without mis-toggling pin on release", async () => {
  localStorage.removeItem("minicode.newTab.pins");
  render(<NewTabPage actions={actions(false)} onSelect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "自定义" }));

  const chatCard = screen.getByRole("checkbox", { name: "聊天" });
  const chatWrapper = chatCard.closest(".mc-new-tab-sortable") as HTMLElement;
  expect(chatCard.getAttribute("aria-checked")).toBe("true");

  // Drag from card body past 6px activation constraint
  fireEvent.pointerDown(chatCard, { button: 0, isPrimary: true, pointerId: 1, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(document, { pointerId: 1, clientX: 60, clientY: 10 });
  expect(chatWrapper.getAttribute("data-dragging")).toBe("true");

  // Releasing drag + trailing click must NOT toggle pin
  fireEvent.pointerUp(document, { pointerId: 1, clientX: 60, clientY: 10 });
  fireEvent.click(chatCard);
  expect(chatWrapper.getAttribute("data-dragging")).toBeNull();
  expect(chatCard.getAttribute("aria-checked")).toBe("true");

  // Wait past @dnd-kit PointerSensor 50ms document click-capture cleanup and NewTabPage suppression reset
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 70));
  });

  // After click suppression clears, an ordinary short click toggles pin cleanly
  fireEvent.click(chatCard);
  expect(chatCard.getAttribute("aria-checked")).toBe("false");
  expect(JSON.parse(localStorage.getItem("minicode.newTab.pins")!).pins).not.toContain("sidechat");

  // Dragging from the dedicated move handle also continues working
  const termHandle = screen.getByRole("button", { name: "移动 终端" });
  const termWrapper = termHandle.closest(".mc-new-tab-sortable") as HTMLElement;
  fireEvent.pointerDown(termHandle, { button: 0, isPrimary: true, pointerId: 2, clientX: 10, clientY: 10 });
  fireEvent.pointerMove(document, { pointerId: 2, clientX: 60, clientY: 10 });
  expect(termWrapper.getAttribute("data-dragging")).toBe("true");
  fireEvent.pointerUp(document, { pointerId: 2, clientX: 60, clientY: 10 });
  expect(termWrapper.getAttribute("data-dragging")).toBeNull();

  // Wait for @dnd-kit PointerSensor 50ms document capture click-blocker cleanup before next test
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 60));
  });
});

it("FE-NEWTAB-RECENT-CLICK-EXPIRY-NOT-REFRESHED: schedules expiration refresh at 7-day click boundaries while preserving manual prefs", () => {
  vi.useFakeTimers();
  const base = new Date("2026-11-28T00:00:00.000Z").getTime();
  vi.setSystemTime(base);

  const tiles = () => Array.from(document.querySelectorAll(".mc-new-tab-grid > button")).map((btn) => btn.textContent);

  // Record a click on "浏览器" at t = 0 and a second click on "文件" at t = +5000ms
  const seed = render(<NewTabPage actions={actions(false)} onSelect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  fireEvent.click(within(screen.getByRole("menu")).getByRole("button", { name: "浏览器" }));
  vi.setSystemTime(base + 5000);
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  fireEvent.click(within(screen.getByRole("menu")).getByRole("button", { name: "文件" }));
  expect(JSON.parse(localStorage.getItem("minicode.newTab.clicks")!)).toEqual([
    { id: "browser", at: base },
    { id: "files", at: base + 5000 },
  ]);
  seed.unmount();

  // Advance to 1000ms before the first 7-day expiry and mount NewTabPage
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  vi.setSystemTime(base + weekMs - 1000);
  const view = render(<NewTabPage actions={actions(false)} onSelect={vi.fn()} />);
  expect(tiles()[0]).toBe("文件");
  expect(tiles()[1]).toBe("浏览器");

  // Cross first expiry while remaining mounted: "浏览器" drops back behind defaults; "文件" still ahead until base + weekMs + 5000
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(tiles()).toEqual(["文件", "聊天", "终端", "浏览器"]);

  // Cross second expiry (+5000ms) while remaining mounted: default order fully restored
  act(() => {
    vi.advanceTimersByTime(5000);
  });
  expect(tiles()).toEqual(["聊天", "终端", "文件", "浏览器"]);

  // Manual prefs must not be overridden when clicks expire
  vi.setSystemTime(base);
  localStorage.setItem("minicode.newTab.clicks", JSON.stringify([{ id: "browser", at: base }]));
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  fireEvent.click(screen.getByRole("button", { name: "取消置顶 浏览器" }));
  expect(tiles()).toEqual(["聊天", "终端", "文件"]);
  act(() => {
    vi.advanceTimersByTime(weekMs + 1000);
  });
  expect(tiles()).toEqual(["聊天", "终端", "文件"]);

  // Cleanup clears active expiry timers
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("shows newPluginBadge for recently installed plugin actions and expires it after 14 days", () => {
  vi.useFakeTimers();
  const base = new Date("2026-12-29T10:00:00.000Z").getTime();
  vi.setSystemTime(base);
  const badgeMs = 12096e5;
  const freshActions: NewTabAction[] = [
    ...actions(false),
    { id: "plugin-fresh", title: "Fresh Plugin", icon: <span />, pluginInstalledAtMs: base - badgeMs + 2000 },
    { id: "plugin-old", title: "Old Plugin", icon: <span />, pluginInstalledAtMs: base - badgeMs - 1000 },
  ];

  const view = render(
    <LanguageProvider locale="en-US">
      <NewTabPage actions={freshActions} onSelect={vi.fn()} />
    </LanguageProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "More tools and shortcut options" }));
  const menu = screen.getByRole("menu", { name: "More tools and shortcut options" });
  const freshBtn = within(menu).getByRole("button", { name: /^Fresh Plugin/ });
  const oldBtn = within(menu).getByRole("button", { name: /^Old Plugin/ });
  expect(freshBtn.querySelector("[data-new-plugin-badge]")?.textContent).toBe("New");
  expect(oldBtn.querySelector("[data-new-plugin-badge]")).toBeNull();

  act(() => {
    vi.advanceTimersByTime(2000);
  });
  expect(freshBtn.querySelector("[data-new-plugin-badge]")).toBeNull();
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("FE-NEWTAB-CUSTOMIZE-ENGLISH-LABEL: uses Customize for NewTabPage menu action and heading in en-US while keeping zh-CN and global Custom intact", () => {
  const view = render(
    <LanguageProvider locale="en-US">
      <NewTabPage actions={actions(false)} onSelect={vi.fn()} />
    </LanguageProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "More tools and shortcut options" }));
  const customizeItem = screen.getByRole("menuitem", { name: "Customize" });
  expect(customizeItem).toBeTruthy();
  expect(screen.queryByRole("menuitem", { name: "Custom" })).toBeNull();

  fireEvent.click(customizeItem);
  expect(screen.getByRole("heading", { name: "Customize" })).toBeTruthy();

  // Switching locale preserves active customize mode and renders localized heading and menu action
  view.rerender(
    <LanguageProvider locale="zh-CN">
      <NewTabPage actions={actions(false)} onSelect={vi.fn()} />
    </LanguageProvider>,
  );
  expect(screen.getByRole("heading", { name: "自定义" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "完成" }));
  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  expect(screen.getByRole("menuitem", { name: "自定义" })).toBeTruthy();

  // Global Custom copy for other controls remains unchanged in en-US
  expect(translate("en-US", "自定义")).toBe("Custom");
});

it("stops composing Escape propagation and respects defaultPrevented while customizing", () => {
  const parentKeyDown = vi.fn();
  render(
    <div onKeyDown={parentKeyDown}>
      <NewTabPage actions={actions(false)} onSelect={vi.fn()} />
    </div>,
  );

  fireEvent.click(screen.getByRole("button", { name: "更多工具和快捷方式选项" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "自定义" }));
  const dialog = screen.getByRole("dialog");

  fireEvent.keyDown(dialog, { key: "Escape", isComposing: true });
  fireEvent.keyDown(dialog, { key: "Escape", keyCode: 229 });
  expect(parentKeyDown).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog")).toBeTruthy();

  const prevented = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  prevented.preventDefault();
  dialog.dispatchEvent(prevented);
  expect(screen.getByRole("dialog")).toBeTruthy();

  parentKeyDown.mockClear();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(parentKeyDown).not.toHaveBeenCalled();
});
