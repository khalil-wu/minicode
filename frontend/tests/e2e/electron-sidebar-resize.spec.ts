import { _electron, expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createRequire } from "node:module";
import { createServer as createPortServer } from "node:net";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isolatedElectronArgs, electronFrontendEnv, pythonExecutable } from "./fixtures/electron";

const root = path.resolve(import.meta.dirname, "../../..");
const desktop = path.join(root, "desktop");
const electron = createRequire(path.join(desktop, "package.json"))("electron") as string;

type NativeSidebarBounds = {
  x: number; y: number; width: number; height: number; zoom: number;
  content: { width: number; height: number };
  webContentsId: number; url: string;
};

async function sidebarLayoutSample(page: Page) {
  return page.evaluate(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const rect = (element: Element) => {
      const box = element.getBoundingClientRect();
      return { x: box.x, y: box.y, width: box.width, height: box.height };
    };
    const sidebar = document.querySelector<HTMLElement>(".mc-sidebar-right")!;
    const handle = sidebar.querySelector<HTMLElement>(".mc-sidebar-right-resize-handle")!;
    const root = rect(handle);
    const overlay = Array.from(document.querySelectorAll<HTMLElement>(".mc-sidebar-right-resize-overlay"))
      .find(owner => owner.style.getPropertyValue("position-anchor") === handle.style.getPropertyValue("anchor-name"))!;
    const hitOwner = overlay.querySelector<HTMLElement>(".mc-sidebar-right-resize-target")!;
    const hitAnchor = rect(hitOwner);
    const target = getComputedStyle(hitOwner, "::after");
    const targetBox = { x: hitAnchor.x + parseFloat(target.left) + parseFloat(target.marginLeft),
      y: hitAnchor.y, width: hitAnchor.width, height: hitAnchor.height };
    const indicatorElement = overlay.querySelector<HTMLElement>(".mc-sidebar-right-resize-line")!;
    const indicator = getComputedStyle(indicatorElement);
    const indicatorBox = rect(indicatorElement);
    const lineBox = { ...indicatorBox, centerX: indicatorBox.x + indicatorBox.width / 2 };
    const contentElement = sidebar.querySelector<HTMLElement>(".mc-sidebar-right-content")!;
    const contentStyle = getComputedStyle(contentElement);
    const paneElement = contentElement.querySelector<HTMLElement>(".mc-sidebar-right-inner")!;
    const paneStyle = getComputedStyle(paneElement);
    const surfaceElement = sidebar.querySelector<HTMLElement>(".mc-browser-surface")!;
    const surface = rect(surfaceElement);
    const nativeStage = rect(surfaceElement.querySelector<HTMLElement>(".mc-browser-native-stage")!);
    const composerElement = document.querySelector<HTMLElement>('.workbench-primary[data-floating="true"] .chat-pane-composer-region');
    const composer = composerElement ? rect(composerElement) : null;
    const bottom = composer && composer.width > 0 && composer.x < surface.x + surface.width
      && composer.x + composer.width > surface.x ? Math.min(surface.y + surface.height, composer.y - 8)
      : surface.y + surface.height;
    const nativeFrame = { ...nativeStage, height: Math.max(0, bottom - nativeStage.y) };
    const owners = Array.from(document.querySelectorAll(".mc-sidebar-left, .mc-sidebar-right"));
    const animations = owners.flatMap(owner => owner.getAnimations().filter(animation =>
      animation.effect!.getComputedTiming().iterations !== Infinity
      && (animation.pending || !["finished", "idle"].includes(animation.playState))).map(animation => ({
        owner: owner.className, property: (animation as CSSTransition).transitionProperty,
        playState: animation.playState, pending: animation.pending, currentTime: animation.currentTime,
      })));
    const state = (window as any).__zustandStore.getState();
    return {
      time: performance.now(), devicePixelRatio: window.devicePixelRatio, root, target: targetBox,
      hitAnchor, overlay: rect(overlay), anchorName: handle.style.getPropertyValue("anchor-name"), positionAnchor: overlay.style.getPropertyValue("position-anchor"),
      targetCss: { left: target.left, top: target.top, right: target.right, bottom: target.bottom, width: target.width, height: target.height,
        insetInlineStart: target.insetInlineStart, marginInlineStart: target.marginInlineStart, pointerEvents: target.pointerEvents,
        ownerPointerEvents: getComputedStyle(hitOwner).pointerEvents,
        separatorPointerEvents: getComputedStyle(handle).pointerEvents,
        overlayPointerEvents: getComputedStyle(overlay).pointerEvents,
        direction: getComputedStyle(hitOwner).direction },
      line: lineBox,
      indicatorCss: { width: indicator.width, height: indicator.height,
        transform: indicator.transform, transformOrigin: indicator.transformOrigin, opacity: indicator.opacity,
        backgroundImage: indicator.backgroundImage, pointerEvents: indicator.pointerEvents },
      contentBorder: { leftWidth: contentStyle.borderLeftWidth, leftStyle: contentStyle.borderLeftStyle,
        leftColor: contentStyle.borderLeftColor },
      paneBorder: { leftWidth: paneStyle.borderLeftWidth, leftStyle: paneStyle.borderLeftStyle,
        leftColor: paneStyle.borderLeftColor },
      hovered: overlay.matches(":hover"), focusVisible: handle.matches(":focus-visible"),
      left: owners.filter(owner => owner.matches(".mc-sidebar-left")).map(rect),
      stage: rect(document.querySelector(".workbench-stage")!), sidebar: rect(sidebar),
      content: rect(contentElement), pane: rect(paneElement), surface, nativeStage, nativeFrame, composer,
      desired: { width: sidebar.style.width, leftWidth: state.leftSidebarWidth,
        rightWidth: state.rightSidebarWidth, rightRatio: state.rightSidebarWidthRatio },
      dragging: document.body.classList.contains("layout-dragging"),
      resizing: handle.dataset.resizing === "true", hitResizing: hitOwner.dataset.resizing === "true", animations,
    };
  });
}

async function finishLayout(page: Page, readNative: () => Promise<NativeSidebarBounds | null>, samples: unknown[], reason: string) {
  let previous: string | null = null;
  for (;;) {
    const renderer = await sidebarLayoutSample(page);
    const native = (await readNative())!;
    // Match BrowserPanel's actual native-stage frame and composer strip, then normalizeViewBounds.
    const x = Math.max(0, Math.floor(renderer.nativeFrame.x * native.zoom));
    const y = Math.max(0, Math.floor(renderer.nativeFrame.y * native.zoom));
    const expectedNative = { x, y,
      width: Math.max(0, Math.min(Math.floor(renderer.nativeFrame.width * native.zoom), native.content.width - x)),
      height: Math.max(0, Math.min(Math.floor(renderer.nativeFrame.height * native.zoom), native.content.height - y)),
    };
    const synchronized = native.x === expectedNative.x && native.y === expectedNative.y
      && native.width === expectedNative.width && native.height === expectedNative.height;
    const idle = !renderer.dragging && !renderer.resizing && !renderer.hitResizing && renderer.animations.length === 0;
    const signature = JSON.stringify({ left: renderer.left, stage: renderer.stage, sidebar: renderer.sidebar,
      content: renderer.content, pane: renderer.pane, surface: renderer.surface, nativeStage: renderer.nativeStage,
      nativeFrame: renderer.nativeFrame, composer: renderer.composer, root: renderer.root, target: renderer.target,
      hitAnchor: renderer.hitAnchor, overlay: renderer.overlay, anchorName: renderer.anchorName,
      positionAnchor: renderer.positionAnchor, desired: renderer.desired, native });
    const stable = idle && synchronized && signature === previous;
    samples.push({ reason, renderer, native, expectedNative, idle, synchronized, stable });
    if (stable) return;
    previous = idle && synchronized ? signature : null;
  }
}

test("native browser leaves the entire sidebar separator draggable and restores the panel", async ({}, testInfo) => {
  test.setTimeout(120_000);
  const profile = await mkdtemp(path.join(tmpdir(), "minicode-sidebar-resize-"));
  const workspace = path.join(profile, "workspace");
  await mkdir(workspace);
  await writeFile(path.join(profile, "desktop-preferences.json"), JSON.stringify({
    localeOverride: "zh-CN", defaultTaskDirectory: workspace, confirmBeforeClose: "never",
  }));
  // Exercise the native view with a workspace document. An unapproved
  // loopback server is blocked when the native network proxy is installed.
  const documentPath = path.join(workspace, "sidebar-resize.html");
  await writeFile(documentPath, "<!doctype html><title>Sidebar resize fixture</title><h1>Native browser content</h1>");
  const url = pathToFileURL(documentPath).href;
  const portServer = createPortServer();
  await new Promise<void>(resolve => portServer.listen(0, "127.0.0.1", resolve));
  const port = (portServer.address() as { port: number }).port;
  await new Promise<void>(resolve => portServer.close(() => resolve()));
  const { ELECTRON_RUN_AS_NODE: _nodeMode, ...environment } = process.env;
  let app: ElectronApplication | undefined;
  let observedPage: Page | undefined;
  const layoutSamples: unknown[] = [];
  try {
    const entry = environment.MINICODE_E2E_ISOLATION_ROOT
      ? path.join(import.meta.dirname, "fixtures/offscreen-desktop.cjs") : path.join(desktop, "main.js");
    app = await _electron.launch({ executablePath: electron, args: isolatedElectronArgs(entry, profile), cwd: desktop,
      env: { ...environment, MINICODE_PYTHON: pythonExecutable(),
        MINICODE_USER_DATA_DIR: profile, MINICODE_BACKEND_PORT: String(port), ...electronFrontendEnv(),
        MINICODE_CONFIG_DIR: path.join(profile, "config"), MINICODE_SYSTEM_CONFIG_FILE: path.join(profile, "absent.toml"),
        MINICODE_REQUIREMENTS_FILE: path.join(profile, "absent-requirements.toml"), MINICODE_MANAGED_SETTINGS_DIR: path.join(profile, "managed"),
        LLM_PROVIDER: "custom", CUSTOM_API_KEY: "", CUSTOM_BASE_URL: "", CUSTOM_MODEL: "", OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "",
      } });
    app.context().on("dialog", dialog => { expect(dialog.type()).toBe("beforeunload"); });
    const page = await app.firstWindow();
    observedPage = page;
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const owner = await app.browserWindow(page);
    await owner.evaluate(window => {
      window.webContents.setBackgroundThrottling(false);
      window.setContentSize(1920, 1080);
      window.show();
      window.focus();
      window.webContents.focus();
    });
    await page.waitForFunction(() => (window as any).__zustandStore?.getState().isConnected);
    await page.evaluate(() => {
      const state = (window as any).__zustandStore.getState();
      state.setThemeMode("dark");
      state.setReducedMotionPreference("off");
    });
    if (process.env.MINICODE_FRONTEND_DIST_FILE) {
      expect(await realpath(fileURLToPath(page.url()))).toBe(await realpath(process.env.MINICODE_FRONTEND_DIST_FILE));
    }
    const composer = page.locator(".composer-input-region").getByRole("textbox", { name: "消息输入", exact: true });
    await composer.fill("Unsent draft must survive every sidebar resize");
    if (process.platform === "darwin") {
      const header = page.locator(".mc-header");
      const workspace = page.locator(".mc-desktop-workspace .workbench-stage");
      // Measure live CSS boxes before collapsing the panel. The titlebar and
      // unified sidebar share a width, including a restored preference.
      const home = page.locator('.mc-main-surface[data-home="true"]');
      await expect(home.locator('.composer-send-btn')).toBeVisible();
      const layout = await page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
        const nav = box(".mc-sidebar-nav");
        const sidebar = box(".mc-sidebar-left");
        const heading = box(".mc-sidebar-heading");
        const first = box(".mc-sidebar-primary-actions button");
        const second = box(".mc-sidebar-nav > .mc-sidebar-action");
        const card = box(".mc-main-surface[data-home=true] .composer-surface-card");
        const send = box(".mc-main-surface[data-home=true] .composer-send-btn");
        const attach = box(".mc-main-surface[data-home=true] .composer-attach-btn");
        return {
          toolbar: box(".mc-header").height,
          nav: [sidebar.width - nav.width, nav.width - first.width, first.height, second.top - first.bottom],
          alignment: [box(".mc-header-start").right - sidebar.right, heading.top - box(".mc-header").bottom],
          composer: [card.width, card.bottom - send.bottom, send.width, attach.width, send.top - attach.top],
        };
      });
      expect(layout.toolbar).toBeCloseTo(46, 1);
      // Codex 26.1218.102019 uses full-width rows with 8px insets and a 1px gap.
      expect(layout.nav.map(Math.round)).toEqual([16, 0, 30, 1]);
      for (const delta of layout.alignment) expect(Math.abs(delta)).toBeLessThan(0.1);
      expect(layout.composer.map(Math.round)).toEqual([736, 8, 28, 28, 0]);
      const leftToggle = header.getByRole("button", { name: "收起左侧栏", exact: true });
      expect(await owner.evaluate(window => window.getWindowButtonPosition()))
        .toEqual({ x: 16, y: 16 });
      await expect(workspace).toHaveCSS("border-top-left-radius", "12px");
      await leftToggle.click();
      await expect(header.getByRole("button", { name: "新聊天", exact: true })).toBeVisible();
      await expect(workspace).toHaveCSS("border-top-left-radius", "12px");
      await header.getByRole("button", { name: "打开左侧栏", exact: true }).click();
      await header.getByRole("button", { name: "显示标签页", exact: true }).click();
    }
    if (process.platform !== "darwin") await page.getByRole("button", { name: "新标签页", exact: true }).click();
    const browserAddress = page.getByRole("textbox", { name: "搜索或输入网址", exact: true });
    const address = process.platform === "darwin"
      ? page.getByRole("combobox", { name: "搜索文件或输入 URL", exact: true })
      : browserAddress;
    await expect(address).toBeVisible();
    if (process.platform === "darwin") {
      await expect(address).toBeFocused();
      await expect(browserAddress).toHaveCount(0);
      const tabs = page.locator(".mc-header-right-tabs").getByRole("tab");
      await expect(tabs).toHaveCount(1);
      await expect(tabs).toHaveAccessibleName("打开 新标签页");
      await expect(tabs).toHaveText("新标签页");
      await expect(tabs).toHaveAttribute("aria-selected", "true");
      await expect(page.locator(".mc-sidebar-right .mc-sidebar-right-header")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("browser-split.png"), animations: "disabled" });

      // Codex 49173, e6h3.Y: at 31/60 the spring reaches 0.96871528.
      // Rounding that to .96872 moves a 1007-device-pixel split by one pixel.
      const spring = await page.evaluate(async () => {
        const right = document.querySelector<HTMLElement>(".mc-sidebar-right")!;
        const tabs = document.querySelector<HTMLElement>(".mc-header-right-tabs .mc-sidebar-right-header")!;
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const mainContentWidth = document.querySelector(".workbench-stage")!.getBoundingClientRect().width;
        (window as any).__zustandStore.getState().setRightSidebarWidth(1007 / devicePixelRatio,
          { mainContentWidth, persist: false });
        await frame();
        const width = right.getBoundingClientRect().width;
        const addressPaint = () => {
          const field = right.querySelector(".mc-new-tab-search-field")!;
          const style = getComputedStyle(field);
          return { image: style.backgroundImage, color: style.backgroundColor, blur: style.backdropFilter, shadow: style.boxShadow };
        };
        const openPaint = addressPaint();
        const samples = [];
        for (const label of ["隐藏标签页", "显示标签页"]) {
          document.querySelector<HTMLButtonElement>(`.mc-header button[aria-label="${label}"]`)!.click();
          await frame();
          const transitions = [right, tabs].flatMap(node => node.getAnimations()).filter(animation =>
            animation instanceof CSSTransition && animation.transitionProperty === "--right-panel-progress");
          if (transitions.length !== 2) throw new Error(`Missing sidebar or titlebar transition for ${label}`);
          for (const transition of transitions) {
            transition.pause();
            transition.currentTime = 500 * 31 / 60;
          }
          samples.push({ duration: transitions[0].effect!.getComputedTiming().duration,
            progress: Number(getComputedStyle(right).getPropertyValue("--right-panel-progress")),
            tabsProgress: Number(getComputedStyle(tabs).getPropertyValue("--right-panel-progress")),
            width: right.getBoundingClientRect().width, paint: addressPaint() });
          for (const transition of transitions) transition.finish();
          await frame();
        }
        return { width, samples, scale: devicePixelRatio, openPaint, reopenedPaint: addressPaint() };
      });
      layoutSamples.push({ reason: "right-spring", spring });
      expect(spring.reopenedPaint).toEqual(spring.openPaint);
      expect(spring.openPaint.blur).toBe("blur(24px)");
      for (const [index, sample] of spring.samples.entries()) {
        const { image, color, blur, shadow } = sample.paint;
        expect(image).toBe("none");
        expect(spring.openPaint.image).toBe(`linear-gradient(${color}, ${color})`);
        expect(blur).toBe(spring.openPaint.blur);
        expect(shadow).toBe(spring.openPaint.shadow);
        const progress = index === 0 ? 1 - 0.96871528 : 0.96871528;
        expect(sample.duration).toBe(500);
        expect(sample.progress).toBeCloseTo(progress, 6);
        expect(sample.tabsProgress).toBe(sample.progress);
        const expected = Math.round(spring.width * progress * spring.scale) / spring.scale;
        expect(Math.abs(sample.width - expected)).toBeLessThan(0.05);
      }

      // An already open split follows the available width. Only toggling
      // the right panel itself should start another opening transition.
      const split = await page.evaluate(async () => {
        const state = (window as any).__zustandStore.getState();
        const right = document.querySelector<HTMLElement>(".mc-sidebar-right")!;
        const tabs = document.querySelector<HTMLElement>(".mc-header-right-tabs .mc-sidebar-right-header")!;
        const left = document.querySelector<HTMLElement>(".mc-sidebar-left")!;
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const stage = document.querySelector(".workbench-stage")!;
        const initial = stage.getBoundingClientRect().width;
        state.setRightSidebarWidth(initial / 2, { mainContentWidth: initial, persist: false });
        await frame();
        await Promise.allSettled(right.getAnimations().map(animation => animation.finished));
        // rAF runs before layout. Check the half split after the stage's
        // own observer has run and before the frame reaches the compositor.
        const samples: { width: number; target: number; alignment: number }[] = [];
        const observer = new ResizeObserver(([entry]) => {
          const box = right.getBoundingClientRect();
          const target = Math.round(entry.borderBoxSize[0].inlineSize / 2 * devicePixelRatio) / devicePixelRatio;
          samples.push({ width: box.width, target, alignment: tabs.getBoundingClientRect().left - box.left });
        });
        observer.observe(stage, { box: "border-box" });
        await frame();
        for (const label of ["收起左侧栏", "打开左侧栏"]) {
          document.querySelector<HTMLButtonElement>(`.mc-header button[aria-label="${label}"]`)!.click();
          await frame();
          await Promise.allSettled(left.getAnimations().map(animation => animation.finished));
          await frame();
        }
        observer.disconnect();
        return samples;
      });
      layoutSamples.push({ reason: "both-sidebars", split });
      const targets = split.map(sample => sample.target);
      expect(Math.max(...targets) - Math.min(...targets)).toBeGreaterThan(64);
      expect(Math.max(...split.map(sample => Math.abs(sample.width - sample.target)))).toBeLessThan(0.05);
      expect(Math.max(...split.map(sample => Math.abs(sample.alignment)))).toBeLessThan(0.05);
    }
    await address.fill(url);
    await address.press("Enter");
    const nativeBounds = async () => owner.evaluate(window => {
      const child = window.contentView.children.find((view: Electron.View): view is Electron.WebContentsView => "webContents" in view
        && (view as Electron.WebContentsView).webContents.getTitle() === "Sidebar resize fixture");
      const content = window.getContentBounds();
      return child ? { ...child.getBounds(), zoom: window.webContents.getZoomFactor(),
        content: { width: content.width, height: content.height },
        webContentsId: child.webContents.id, url: child.webContents.getURL() } : null;
    });
    await expect.poll(nativeBounds).not.toBeNull();
    await expect(browserAddress).toBeVisible();
    const handle = page.getByRole("separator", { name: "调整右侧栏宽度", exact: true });
    if (process.platform === "darwin") {
      await finishLayout(page, nativeBounds, layoutSamples, "before-hide");
      const beforeHide = (await nativeBounds())!;
      expect(beforeHide.width).toBeGreaterThan(0);
      expect(beforeHide.height).toBeGreaterThan(0);
      expect(beforeHide.url).toBe(url);

      const header = page.locator(".mc-header");
      await header.getByRole("button", { name: "隐藏标签页", exact: true }).click();
      await expect(handle).toHaveCount(0);
      await expect.poll(nativeBounds).toMatchObject({
        webContentsId: beforeHide.webContentsId, url, width: 0, height: 0,
      });
      layoutSamples.push({ reason: "hidden-native-browser", native: await nativeBounds() });
      await expect(composer).toHaveText("Unsent draft must survive every sidebar resize");

      await header.getByRole("button", { name: "显示标签页", exact: true }).click();
      await expect(handle).toBeVisible();
      await finishLayout(page, nativeBounds, layoutSamples, "reopened-native-browser");
      expect(await nativeBounds()).toEqual(beforeHide);
      await expect(composer).toHaveText("Unsent draft must survive every sidebar resize");
    }
    await page.evaluate(() => {
      (window as any).__sidebarResizeEvents = [];
      for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "gotpointercapture", "lostpointercapture"]) {
        window.addEventListener(type, event => {
          const pointer = event as PointerEvent;
          const handle = document.querySelector('[role="separator"][aria-label="调整右侧栏宽度"]');
          (window as any).__sidebarResizeEvents.push({ type, x: pointer.clientX, y: pointer.clientY,
            buttons: pointer.buttons, target: (event.target as Element).className,
            width: handle?.getAttribute("aria-valuenow"), left: handle?.getBoundingClientRect().left,
            dragging: document.body.classList.contains("layout-dragging"), time: performance.now() });
        }, true);
      }
    });
    const measurements: unknown[] = [];
    const measureBoundary = async () => {
      const geometry = await sidebarLayoutSample(page);
      return { panelLeft: geometry.sidebar.x, panelWidth: geometry.sidebar.width,
        handleX: geometry.root.x, handleY: geometry.root.y, handleWidth: geometry.root.width, handleHeight: geometry.root.height,
        lineCenter: geometry.line.centerX, lineErrorCss: Math.abs(geometry.line.centerX - geometry.sidebar.x),
        lineOpacity: geometry.indicatorCss.opacity, hitX: geometry.target.x + geometry.target.width / 2 };
    };
    for (const zoom of [1, 1.1]) {
      await owner.evaluate((window, value) => window.webContents.setZoomFactor(value), zoom);
      if (zoom === 1.1) await page.locator(".mc-header").getByRole("button", { name: "收起左侧栏", exact: true }).click();
      await handle.press("End");
      await finishLayout(page, nativeBounds, layoutSamples, `zoom-${zoom}-End`);
      expect(Number(await handle.getAttribute("aria-valuemax")) - Number(await handle.getAttribute("aria-valuemin")))
        .toBeGreaterThan(64);
      for (const [fraction, delta] of [[0.1, 64], [0.5, -64], [0.9, 64]]) {
        const geometry = await sidebarLayoutSample(page);
        const box = geometry.target;
        const native = (await nativeBounds())!;
        const initial = await measureBoundary();
        expect(initial.lineErrorCss).toBeLessThan(0.05);
        // Native WebContentsView is above renderer CSS layers; preserve the whole real hit-region occlusion regression.
        expect((box.x + box.width) * native.zoom).toBeLessThanOrEqual(native.x + 1);
        // Probe both edges in the titlebar, where the resizer shares space with the first tab.
        const titlebarHits = await page.evaluate(({ x, width }) =>
          [x - 0.5, x + 0.5, x + width - 0.5, x + width + 0.5].map(left =>
            document.elementFromPoint(left, 20)?.matches(".mc-sidebar-right-resize-target") ?? false),
        box);
        expect(titlebarHits).toEqual([false, true, true, false]);
        const point = { x: initial.hitX, y: box.y + box.height * fraction };
        const hit = await page.evaluate(({ x, y }) => {
          const separator = document.querySelector('.mc-sidebar-right-resize-handle')!;
          const box = separator.getBoundingClientRect();
          const overlay = Array.from(document.querySelectorAll<HTMLElement>(".mc-sidebar-right-resize-overlay"))
            .find(owner => owner.style.getPropertyValue("position-anchor") === (separator as HTMLElement).style.getPropertyValue("anchor-name"))!;
          const hitOwner = overlay.querySelector<HTMLElement>(".mc-sidebar-right-resize-target")!;
          const hitElement = document.elementFromPoint(x, y)!;
          const describe = (element: Element) => ({ tag: element.tagName, class: element.className,
            role: element.getAttribute('role'), cursor: getComputedStyle(element).cursor,
            pointerEvents: getComputedStyle(element).pointerEvents,
            zIndex: getComputedStyle(element).zIndex, transform: getComputedStyle(element).transform,
            isolation: getComputedStyle(element).isolation,
            rect: element.getBoundingClientRect().toJSON() });
          const ancestry = (element: Element | null) => {
            const parents = [];
            for (let parent = element; parent && parents.length < 12; parent = parent.parentElement) parents.push(describe(parent));
            return parents;
          };
          return { viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio,
              visualWidth: visualViewport?.width, visualHeight: visualViewport?.height },
            rect: { x: box.x, y: box.y, width: box.width, height: box.height },
            anchorName: (separator as HTMLElement).style.getPropertyValue("anchor-name"), positionAnchor: overlay.style.getPropertyValue("position-anchor"),
            isTarget: hitElement === hitOwner, ariaHidden: hitElement.getAttribute("aria-hidden"),
            documentBoundary: overlay.parentElement!.matches(".mc-sidebar-right-resize-boundary")
              && overlay.parentElement!.parentElement === document.body,
            elements: document.elementsFromPoint(x, y).slice(0, 5).map(describe),
            hitAncestors: ancestry(hitElement), separatorAncestors: ancestry(separator),
            innerAncestors: ancestry(hitOwner), overlayAncestors: ancestry(overlay) };
        }, point);
        measurements.push({ phase: "before-drag", zoom, fraction, box, native, targetCss: geometry.targetCss, initial, point, hit });
        await writeFile(testInfo.outputPath("native-sidebar-boundary-measurements.json"), JSON.stringify({ measurements }, null, 2));
        await page.screenshot({ path: testInfo.outputPath(`native-sidebar-before-drag-${zoom}-height-${fraction}.png`) });
        expect(point.x * native.zoom).toBeLessThan(native.x);
        expect(hit.isTarget).toBe(true);
        expect(hit.ariaHidden).toBe("true");
        expect(hit.positionAnchor).toBe(hit.anchorName);
        expect(hit.documentBoundary).toBe(true);
        expect(geometry.positionAnchor).toBe(geometry.anchorName);
        expect(geometry.targetCss.separatorPointerEvents).toBe("none");
        expect(geometry.targetCss.overlayPointerEvents).toBe("none");
        expect(geometry.targetCss.ownerPointerEvents).toBe("none");
        expect(geometry.targetCss.pointerEvents).toBe("auto");
        expect(parseFloat(geometry.targetCss.insetInlineStart)).toBeCloseTo(geometry.hitAnchor.width / 2, 1);
        expect(parseFloat(geometry.targetCss.marginInlineStart)).toBeCloseTo(-1, 1);
        expect(parseFloat(geometry.targetCss.width)).toBeCloseTo(geometry.hitAnchor.width, 1);
        const rtl = geometry.targetCss.direction === "rtl";
        expect(parseFloat(geometry.targetCss.left)).toBeCloseTo(rtl ? 1 - geometry.hitAnchor.width / 2 : geometry.hitAnchor.width / 2, 1);
        expect(parseFloat(geometry.targetCss.top)).toBe(0);
        expect(parseFloat(geometry.targetCss.right)).toBeCloseTo(rtl ? geometry.hitAnchor.width / 2 : 1 - geometry.hitAnchor.width / 2, 1);
        expect(parseFloat(geometry.targetCss.bottom)).toBe(0);
        const width = Number(await handle.getAttribute("aria-valuenow"));
        const minimum = Number(await handle.getAttribute("aria-valuemin"));
        const maximum = Number(await handle.getAttribute("aria-valuemax"));
        const expectedWidth = Math.min(maximum, Math.max(minimum, width - delta));
        await page.mouse.move(point.x, point.y);
        const hovered = await sidebarLayoutSample(page);
        layoutSamples.push({ reason: `zoom-${zoom}-height-${fraction}-hover`, point,
          renderer: hovered, native: await nativeBounds() });
        expect(hovered.hovered).toBe(true);
        expect(hovered.indicatorCss.opacity).toBe("1");
        // Blink lengths use 1/64 layout units; borders snap to zoomed pixels.
        expect(hovered.line.width).toBeCloseTo(Math.floor(64 * native.zoom) / (64 * native.zoom), 6);
        expect(parseFloat(hovered.paneBorder.leftWidth)).toBeCloseTo(Math.max(1, Math.floor(native.zoom)) / native.zoom, 6);
        expect(hovered.contentBorder.leftWidth).toBe("0px");
        expect(hovered.line.centerX).toBeCloseTo(hovered.content.x, 2);
        expect(hovered.line.centerX).toBeCloseTo(hovered.pane.x, 2);
        expect(Math.abs(hovered.line.centerX - hovered.sidebar.x)).toBeLessThan(0.05);
        expect(hovered.line.centerX).toBeCloseTo(rtl
          ? hovered.target.x + hovered.target.width - 1 : hovered.target.x + 1, 2);
        await page.screenshot({ path: testInfo.outputPath(`native-sidebar-line-hover-${zoom}-height-${fraction}.png`) });
        await page.mouse.down();
        for (let step = 1; step <= 5; step++) {
          await page.mouse.move(point.x + delta * step / 5, point.y);
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          const measurement = await measureBoundary();
          expect(measurement.lineErrorCss).toBeLessThan(0.05);
          measurements.push({ zoom, fraction, step, pointerX: point.x + delta * step / 5, ...measurement });
          await writeFile(testInfo.outputPath("native-sidebar-boundary-measurements.json"), JSON.stringify({ measurements }, null, 2));
        }
        await page.mouse.up();
        // Electron rounds the CSS/native split to device pixels while the
        // pointer move is reported in CSS pixels. Codex's native split has
        // the same bounded rounding at the edge; keep the assertion on the
        // resulting width instead of requiring a fractional-pixel identity.
        await expect.poll(async () => Number(await handle.getAttribute("aria-valuenow")))
          .toBeGreaterThanOrEqual(expectedWidth - 2);
        await expect.poll(async () => Number(await handle.getAttribute("aria-valuenow")))
          .toBeLessThanOrEqual(expectedWidth + 2);
        await finishLayout(page, nativeBounds, layoutSamples, `zoom-${zoom}-height-${fraction}-pointerup`);
        const renderedWidth = (await page.locator(".mc-sidebar-right:visible").boundingBox())!.width;
        expect(renderedWidth).toBeGreaterThanOrEqual(expectedWidth - 2);
        expect(renderedWidth).toBeLessThanOrEqual(expectedWidth + 2);
        await expect.poll(async () => (await nativeBounds())!.width).toBeGreaterThan(0);
        await expect.poll(() => page.evaluate(() => document.body.classList.contains("layout-dragging"))).toBe(false);
      }
    }
    await page.getByRole("button", { name: "进入完整视图", exact: true }).click();
    await expect(handle).toHaveCount(0);
    await page.getByRole("button", { name: "退出全屏视图", exact: true }).click();
    await expect(handle).toBeVisible();
    await finishLayout(page, nativeBounds, layoutSamples, "restored");
    const box = (await sidebarLayoutSample(page)).target;
    const native = (await nativeBounds())!;
    expect((box.x + box.width) * native.zoom).toBeLessThanOrEqual(native.x + 1);
    const restored = await measureBoundary();
    expect(restored.lineErrorCss).toBeLessThan(0.05);
    expect(restored.hitX * native.zoom).toBeLessThan(native.x);
    await expect(composer).toHaveText("Unsent draft must survive every sidebar resize");
    await page.screenshot({ path: testInfo.outputPath("native-sidebar-restored.png") });
    await writeFile(testInfo.outputPath("native-sidebar-boundary-measurements.json"), JSON.stringify({ measurements, restored }, null, 2));
    expect(errors).toEqual([]);
  } finally {
    await writeFile(testInfo.outputPath("layout-samples.json"), JSON.stringify(layoutSamples, null, 2));
    if (observedPage && !observedPage.isClosed()) await writeFile(testInfo.outputPath("pointer-events.json"),
      JSON.stringify(await observedPage.evaluate(() => (window as any).__sidebarResizeEvents ?? []), null, 2));
    if (app) await app.close();
    await rm(profile, { recursive: true, force: true });
  }
});
