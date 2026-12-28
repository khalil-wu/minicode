// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { synchronizeVisibleSpin } from "./loading-animation";

class RunningCSSAnimation {
  animationName = "spin";
  playState = "running";
  pending = false;
  startTime = 37;
  ready: Promise<RunningCSSAnimation> = Promise.resolve(this);
}

let observers: VisibilityObserver[] = [];
class VisibilityObserver {
  constructor(private callback: IntersectionObserverCallback) { observers.push(this); }
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
  update(target: Element, visible: boolean) {
    this.callback([{ target, isIntersecting: visible } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

const disposers = new Set<() => void>();
function watch(element: HTMLElement) {
  const dispose = synchronizeVisibleSpin(element);
  disposers.add(dispose);
  return () => { disposers.delete(dispose); dispose(); };
}
function indicator(animations: RunningCSSAnimation[]) {
  const element = document.createElement("span");
  const getAnimations = vi.fn(() => animations as unknown as Animation[]);
  Object.defineProperty(element, "getAnimations", { value: getAnimations });
  document.body.append(element);
  return { element, getAnimations };
}
const flushAnimations = () => new Promise<void>(resolve => queueMicrotask(resolve));
function animationStart(element: Element, name = "spin") {
  const event = new Event("animationstart", { bubbles: true });
  Object.defineProperty(event, "animationName", { value: name });
  element.dispatchEvent(event);
}

beforeEach(() => {
  observers = [];
  vi.stubGlobal("IntersectionObserver", VisibilityObserver);
  vi.stubGlobal("CSSAnimation", RunningCSSAnimation);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});
afterEach(() => {
  for (const dispose of disposers) dispose();
  disposers.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shares one visibility observer and timeline while releasing each indicator on unmount", async () => {
  const first = new RunningCSSAnimation();
  const second = new RunningCSSAnimation();
  const a = indicator([first]);
  const b = indicator([second]);
  const stopA = watch(a.element);
  const stopB = watch(b.element);
  expect(observers).toHaveLength(1);
  expect(a.element.style.getPropertyValue("--decorative-animation-play-state")).toBe("paused");
  expect(b.element.style.getPropertyValue("--decorative-animation-play-state")).toBe("paused");
  expect(a.getAnimations).not.toHaveBeenCalled();
  observers[0].update(a.element, true);
  await flushAnimations();
  expect(first.startTime).toBe(0);
  expect(second.startTime).toBe(37);
  expect(a.element.style.getPropertyValue("--decorative-animation-play-state")).toBe("");
  observers[0].update(b.element, true);
  await flushAnimations();
  expect(second.startTime).toBe(0);
  stopA();
  expect(observers[0].unobserve).toHaveBeenCalledWith(a.element);
  expect(observers[0].disconnect).not.toHaveBeenCalled();
  stopB();
  expect(observers[0].disconnect).toHaveBeenCalledOnce();
  expect(b.element.style.getPropertyValue("--decorative-animation-play-state")).toBe("");
  watch(indicator([new RunningCSSAnimation()]).element);
  expect(observers).toHaveLength(2);
});

it("waits for animation readiness and keeps late receipts from rewinding hidden or detached indicators", async () => {
  const animation = new RunningCSSAnimation();
  let ready!: () => void;
  animation.ready = new Promise(resolve => { ready = () => resolve(animation); });
  const { element } = indicator([animation]);
  const stop = watch(element);
  observers[0].update(element, true);
  await flushAnimations();
  expect(animation.startTime).toBe(37);
  observers[0].update(element, false);
  ready();
  await flushAnimations();
  expect(animation.startTime).toBe(37);
  expect(element.style.getPropertyValue("--decorative-animation-play-state")).toBe("paused");
  observers[0].update(element, true);
  await flushAnimations();
  expect(animation.startTime).toBe(0);
  animation.startTime = 51;
  animation.ready = new Promise(resolve => { ready = () => resolve(animation); });
  animationStart(element);
  await flushAnimations();
  element.remove();
  ready();
  await flushAnimations();
  expect(animation.startTime).toBe(51);
  stop();
});

it("resynchronizes restored document visibility and its own spin without responding to child animations", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const animation = new RunningCSSAnimation();
  const { element, getAnimations } = indicator([animation]);
  const stop = watch(element);
  observers[0].update(element, true);
  await flushAnimations();
  expect(getAnimations).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  document.dispatchEvent(new Event("visibilitychange"));
  await flushAnimations();
  expect(animation.startTime).toBe(0);
  animation.startTime = 51;
  const child = document.createElement("span");
  element.append(child);
  animationStart(child);
  animationStart(element, "pulse");
  await flushAnimations();
  expect(animation.startTime).toBe(51);
  animationStart(element);
  await flushAnimations();
  expect(animation.startTime).toBe(0);
  stop();
  animation.startTime = 51;
  animationStart(element);
  document.dispatchEvent(new Event("visibilitychange"));
  await flushAnimations();
  expect(animation.startTime).toBe(51);
});

it("leaves a cancelled pending animation stopped and synchronizes the replacement that actually starts", async () => {
  const cancelled = new RunningCSSAnimation();
  let cancel!: (reason: unknown) => void;
  cancelled.ready = new Promise((_resolve, reject) => { cancel = reject; });
  const animations = [cancelled];
  const { element } = indicator(animations);
  watch(element);
  observers[0].update(element, true);
  await flushAnimations();
  cancelled.playState = "idle";
  cancel(new DOMException("Animation cancelled", "AbortError"));
  await flushAnimations();
  expect(cancelled.startTime).toBe(37);
  const replacement = new RunningCSSAnimation();
  animations.splice(0, 1, replacement);
  animationStart(element);
  await flushAnimations();
  expect(replacement.startTime).toBe(0);
  expect(cancelled.startTime).toBe(37);
});

it("uses native observer availability while leaving absent or stopped CSS animations alone", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const animation = new RunningCSSAnimation();
  animation.playState = "paused";
  const animations: RunningCSSAnimation[] = [];
  const { element } = indicator(animations);
  watch(element);
  await flushAnimations();
  expect(observers).toHaveLength(0);
  expect(element.style.getPropertyValue("--decorative-animation-play-state")).toBe("");
  animations.push(animation);
  animationStart(element);
  await flushAnimations();
  expect(animation.startTime).toBe(37);
  animation.playState = "running";
  animationStart(element);
  await flushAnimations();
  expect(animation.startTime).toBe(0);
});
