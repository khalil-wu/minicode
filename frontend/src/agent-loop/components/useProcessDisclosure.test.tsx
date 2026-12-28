/* @vitest-environment jsdom */
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useAppStore } from "../../stores";
import { useProcessDisclosure } from "./useProcessDisclosure";

function Disclosure({ expanded }: { expanded: boolean }) {
  const { mounted, element } = useProcessDisclosure(expanded);
  return mounted ? <div ref={element}>Process</div> : null;
}

function RetainedDisclosure({ expanded }: { expanded: boolean }) {
  const { mounted, element } = useProcessDisclosure(expanded, true);
  return <div ref={element}>{mounted && <textarea defaultValue="Unsaved reading draft" />}</div>;
}

const previousReducedMotion = useAppStore.getState().reducedMotion;
const previousAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
beforeEach(() => {
  document.documentElement.style.setProperty("--duration-base", "200ms");
  document.documentElement.style.setProperty("--easing-enter", "cubic-bezier(0.19, 1, 0.22, 1)");
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks();
  if (previousAnimate) Object.defineProperty(HTMLElement.prototype, "animate", previousAnimate);
  else delete (HTMLElement.prototype as Partial<HTMLElement>).animate;
  useAppStore.setState({ reducedMotion: previousReducedMotion });
  document.documentElement.style.removeProperty("--duration-base");
  document.documentElement.style.removeProperty("--easing-enter");
});

it("reverses an unfinished disclosure from the visible frame and retires its old completion callback", () => {
  useAppStore.setState({ reducedMotion: false });
  let renderedHeight = 100;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({ height: renderedHeight }) as DOMRect);
  const motions: Array<{ playState: string; pending: boolean; cancel: ReturnType<typeof vi.fn>; onfinish: (() => void) | null }> = [];
  const animate = vi.fn((..._args: unknown[]) => {
    const animation = { playState: "running", pending: false,
      cancel: vi.fn(() => { renderedHeight = 100; animation.playState = "idle"; }), onfinish: null as (() => void) | null };
    motions.push(animation);
    return animation;
  });
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
  const view = render(<Disclosure expanded />);
  view.rerender(<Disclosure expanded={false} />);
  renderedHeight = 35;
  view.rerender(<Disclosure expanded />);
  expect(motions[0].onfinish).toBeNull();
  expect(motions[0].cancel).toHaveBeenCalledOnce();
  expect(animate.mock.calls[1][0]).toEqual([
    expect.objectContaining({ height: "35px" }), expect.objectContaining({ height: "100px" }),
  ]);
  expect(view.container.textContent).toBe("Process");
});

it.each([false, true])("retains edited content when a disclosure closes and reopens (reduced=%s)", (reduced) => {
  useAppStore.setState({ reducedMotion: reduced });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { height: this.style.height === "0px" ? 0 : 100 } as DOMRect;
  });
  const motions: Array<{ playState: string; pending: boolean; cancel: ReturnType<typeof vi.fn>; onfinish: (() => void) | null }> = [];
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: vi.fn(() => {
    const motion = { playState: "running", pending: false, cancel: vi.fn(), onfinish: null as (() => void) | null };
    motions.push(motion); return motion;
  }) });
  const view = render(<RetainedDisclosure expanded />);
  const input = view.container.querySelector("textarea")!;
  input.value = "User edited draft";
  view.rerender(<RetainedDisclosure expanded={false} />);
  motions.at(-1)?.onfinish?.();
  expect(view.container.querySelector("textarea")).toBe(input);
  expect(input.value).toBe("User edited draft");
  expect(input.parentElement!.style.height).toBe("0px");
  expect(input.parentElement!.inert).toBe(true);
  view.rerender(<RetainedDisclosure expanded />);
  expect(view.container.querySelector("textarea")).toBe(input);
  expect(input.value).toBe("User edited draft");
  expect(input.parentElement!.style.height).toBe("");
  expect(input.parentElement!.inert).toBe(false);
});

it.each([{ reduced: true, system: false }, { reduced: false, system: true }])(
  "uses the resolved app preference when system reduced motion is $system",
  ({ reduced, system }) => {
    vi.stubGlobal("matchMedia", () => ({ matches: system, addEventListener() {}, removeEventListener() {} }));
    const animate = vi.fn(() => ({ cancel: vi.fn(), onfinish: null }));
    Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
    useAppStore.setState({ reducedMotion: reduced });
    const view = render(<Disclosure expanded={false} />);
    view.rerender(<Disclosure expanded />);
    expect(animate).toHaveBeenCalledTimes(reduced ? 0 : 1);
  },
);
