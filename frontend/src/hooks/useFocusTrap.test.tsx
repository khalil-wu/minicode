/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { createPortal } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FocusTrapParentContext, hasActiveFocusTrap, hasOtherActiveFocusTrap, useEscapeKey, useFocusTrap } from "./useFocusTrap";
import { createRef, useRef, type ReactNode, type RefObject } from "react";

const Harness = ({ active }: { active: boolean }) => {
  const ref = useFocusTrap(active);
  return (
    <div ref={ref} tabIndex={-1}>
      <button type="button">First</button>
      <button type="button">Last</button>
    </div>
  );
};

describe("useFocusTrap", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("focuses the first control, wraps Tab, and restores the trigger", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callback(0);
      return 0;
    });
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();

    const view = render(<Harness active />);

    const [first, last] = within(view.container).getAllByRole("button");
    expect(document.activeElement).toBe(first);

    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(first);

    view.rerender(<Harness active={false} />);
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("excludes hidden controls and negative tab indexes from the tab order", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const Controls = () => {
      const ref = useFocusTrap(true);
      return <div ref={ref} tabIndex={-1}>
        <select aria-hidden="true" tabIndex={-1}><option>Hidden proxy</option></select>
        <div hidden><button>Hidden ancestor</button></div>
        <button tabIndex={-1}>Roving item</button>
        <button>Visible first</button><button>Visible last</button>
      </div>;
    };
    const view = render(<Controls />);
    const first = within(view.container).getByText("Visible first");
    const last = within(view.container).getByText("Visible last");
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("keeps scroll locked until the last overlapping dialog closes", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const Trap = ({ children }: { children: ReactNode }) => {
      const ref = useFocusTrap(true);
      return <div ref={ref} tabIndex={-1}>{children}</div>;
    };
    const outer = render(<Trap><button>Outer</button></Trap>);
    const inner = render(<Trap><button>Inner first</button><button>Inner last</button></Trap>);
    const buttons = within(inner.container).getAllByRole("button");
    buttons[1].focus();
    fireEvent.keyDown(buttons[1], { key: "Tab" });
    expect(document.activeElement).toBe(buttons[0]);
    outer.unmount();
    expect(document.body.style.overflow).toBe("hidden");
    expect(document.activeElement).toBe(buttons[0]);
    inner.unmount();
    expect(document.body.style.overflow).toBe("");
  });

  it("preserves a new navigation focus when its old dialog deactivates", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const view = render(<><button>Next settings page</button><Harness active /></>);
    const destination = within(view.container).getByText("Next settings page");
    destination.focus();
    view.rerender(<><button>Next settings page</button><Harness active={false} /></>);
    expect(document.activeElement).toBe(destination);
    expect(document.body.style.overflow).toBe("");
  });

  it("restores the remaining dialog when a nested trigger was removed", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const Trap = ({ children }: { children: ReactNode }) => {
      const ref = useFocusTrap(true);
      return <div ref={ref} tabIndex={-1}>{children}</div>;
    };
    const outer = render(<Trap><button>Remaining control</button><button>Nested trigger</button></Trap>);
    const trigger = within(outer.container).getByText("Nested trigger");
    trigger.focus();
    const inner = render(<Trap><button>Inner control</button></Trap>);
    outer.rerender(<Trap><button>Remaining control</button></Trap>);
    inner.unmount();
    expect(document.activeElement).toBe(within(outer.container).getByText("Remaining control"));
    expect(document.body.style.overflow).toBe("hidden");
    outer.unmount();
  });

  it("returns to the trigger when the trap's own content autofocused during commit", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const AutofocusTrap = () => {
      const ref = useFocusTrap(true);
      return <div ref={ref} tabIndex={-1}><button>Cancel</button><button autoFocus>Confirm</button></div>;
    };
    const dialog = render(<AutofocusTrap />);
    expect(document.activeElement).toBe(within(dialog.container).getByText("Confirm"));
    dialog.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it("restores the explicit parent trigger after a nested autofocus input captured previous focus", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const trigger = createRef<HTMLButtonElement>();
    const ParentTrap = () => {
      const ref = useFocusTrap(true);
      return <div ref={ref} tabIndex={-1}><button>Return to app</button><button ref={trigger}>Import theme</button></div>;
    };
    const ChildTrap = ({ returnTo }: { returnTo: RefObject<HTMLButtonElement> }) => {
      const ref = useFocusTrap(true, returnTo);
      return <div ref={ref} tabIndex={-1}><input aria-label="Theme share string" autoFocus /><button>Import</button></div>;
    };
    const parent = render(<ParentTrap />);
    const firstParentControl = within(parent.container).getByText("Return to app");
    expect(document.activeElement).toBe(firstParentControl);
    trigger.current!.focus();
    const child = render(<ChildTrap returnTo={trigger} />);
    expect(document.activeElement).toBe(within(child.container).getByRole("textbox"));
    child.unmount();
    expect(document.activeElement).toBe(trigger.current);
    expect(document.body.style.overflow).toBe("hidden");
    parent.unmount();
    expect(document.body.style.overflow).toBe("");
  });

  it("keeps focus inside the active trap when the focused button becomes disabled without stealing explicit external focus", async () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const BusyTrap = ({ busy }: { busy: boolean }) => {
      const ref = useFocusTrap(true);
      return (
        <div ref={ref} tabIndex={-1} data-testid="trap-dialog">
          <button type="button" disabled={busy}>Save</button>
        </div>
      );
    };
    const outside = document.createElement("button");
    outside.textContent = "Outside control";
    document.body.appendChild(outside);
    try {
      const view = render(<BusyTrap busy={false} />);
      const saveButton = within(view.container).getByRole("button", { name: "Save" });
      saveButton.focus();
      expect(document.activeElement).toBe(saveButton);

      // Emulate browser dropping focus to body when the focused control becomes disabled.
      saveButton.blur();
      view.rerender(<BusyTrap busy />);
      fireEvent.focusOut(view.getByTestId("trap-dialog"), { relatedTarget: null });
      await Promise.resolve();
      expect(document.activeElement).toBe(view.getByTestId("trap-dialog"));

      // Explicit focus transitions to an external element must not be stolen back.
      outside.focus();
      fireEvent.focusOut(view.getByTestId("trap-dialog"), { relatedTarget: outside });
      await Promise.resolve();
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("ignores Escape events while IME composition is active (isComposing or keyCode 229)", () => {
    const onEscape = vi.fn();
    const ScopedEscape = () => {
      const ref = useRef<HTMLDivElement>(null);
      useEscapeKey(onEscape, true, ref);
      return (
        <div ref={ref} tabIndex={-1}>
          <input aria-label="Search" />
        </div>
      );
    };
    const view = render(<ScopedEscape />);
    const input = within(view.container).getByRole("textbox", { name: "Search" });
    input.focus();

    const composingEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true });
    input.dispatchEvent(composingEvent);
    expect(onEscape).not.toHaveBeenCalled();

    const ime229Event = new KeyboardEvent("keydown", { key: "Escape", keyCode: 229, bubbles: true, cancelable: true });
    input.dispatchEvent(ime229Event);
    expect(onEscape).not.toHaveBeenCalled();

    const normalEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    input.dispatchEvent(normalEvent);
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(normalEvent.defaultPrevented).toBe(true);
  });

  it("A11Y-03: stops immediate propagation and prevents unscoped useEscapeKey from closing behind an active focus trap", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const closeUnscoped = vi.fn();
    const closeInner = vi.fn();
    const Layered = () => {
      useEscapeKey(closeUnscoped, true);
      const innerRef = useFocusTrap(true);
      useEscapeKey(closeInner, true, innerRef);
      return (
        <div ref={innerRef} tabIndex={-1}>
          <button type="button">Inner action</button>
        </div>
      );
    };
    const view = render(<Layered />);
    const btn = within(view.container).getByRole("button", { name: "Inner action" });
    btn.focus();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    btn.dispatchEvent(escape);
    expect(closeInner).toHaveBeenCalledTimes(1);
    expect(closeUnscoped).not.toHaveBeenCalled();
  });

  it("tracks hasOtherActiveFocusTrap from the real active trap stack without aria-modal heuristics", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const otherEl = document.createElement("div");
    expect(hasActiveFocusTrap()).toBe(false);
    expect(hasOtherActiveFocusTrap(null)).toBe(false);
    expect(hasOtherActiveFocusTrap(otherEl)).toBe(false);

    const Trap = ({ testId }: { testId: string }) => {
      const ref = useFocusTrap(true);
      return (
        <div ref={ref} tabIndex={-1} data-testid={testId}>
          <button type="button">{testId}</button>
        </div>
      );
    };

    const first = render(<Trap testId="first-trap" />);
    const firstEl = first.getByTestId("first-trap");
    expect(hasActiveFocusTrap()).toBe(true);
    expect(hasOtherActiveFocusTrap(firstEl)).toBe(false);
    expect(hasOtherActiveFocusTrap(otherEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(null)).toBe(true);

    // Second trap has no role="dialog" or aria-modal attribute, yet must register as another trap.
    const second = render(<Trap testId="second-trap" />);
    const secondEl = second.getByTestId("second-trap");
    expect(hasOtherActiveFocusTrap(firstEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(secondEl)).toBe(true);

    second.unmount();
    expect(hasOtherActiveFocusTrap(firstEl)).toBe(false);
    expect(hasOtherActiveFocusTrap(otherEl)).toBe(true);

    first.unmount();
    expect(hasActiveFocusTrap()).toBe(false);
    expect(hasOtherActiveFocusTrap(firstEl)).toBe(false);
    expect(hasOtherActiveFocusTrap(null)).toBe(false);
  });

  it("excludes dormant enclosing ancestor traps below container in hasOtherActiveFocusTrap while keeping child, sibling, and untrapped checks true", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });

    const NestedTrap = ({ showInner }: { showInner: boolean }) => {
      const outerRef = useFocusTrap(true);
      return (
        <div ref={outerRef} tabIndex={-1} data-testid="outer-trap">
          <button type="button">Outer button</button>
          <div data-testid="untrapped-child">Untrapped</div>
          {showInner && <InnerTrap />}
        </div>
      );
    };
    const InnerTrap = () => {
      const innerRef = useFocusTrap(true);
      return (
        <div ref={innerRef} tabIndex={-1} data-testid="inner-trap">
          <button type="button">Inner button</button>
        </div>
      );
    };
    const SiblingTrap = () => {
      const ref = useFocusTrap(true);
      return (
        <div ref={ref} tabIndex={-1} data-testid="sibling-trap">
          <button type="button">Sibling button</button>
        </div>
      );
    };

    // 1. Mount outer first, then inner inside outer -> stack is [outer, inner].
    const view = render(<NestedTrap showInner={false} />);
    const outerEl = view.getByTestId("outer-trap");
    const untrappedChild = view.getByTestId("untrapped-child");
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(false);
    expect(hasOtherActiveFocusTrap(untrappedChild)).toBe(true);

    view.rerender(<NestedTrap showInner />);
    const innerEl = view.getByTestId("inner-trap");
    expect(outerEl.contains(innerEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(innerEl)).toBe(false);
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(untrappedChild)).toBe(true);

    // 2. Sibling trap opened on top -> blocks both outer and inner.
    const sibling = render(<SiblingTrap />);
    const siblingEl = sibling.getByTestId("sibling-trap");
    expect(hasOtherActiveFocusTrap(innerEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(siblingEl)).toBe(true);

    // 3. Closing sibling restores inner as unblocked; closing inner restores outer.
    sibling.unmount();
    expect(hasOtherActiveFocusTrap(innerEl)).toBe(false);
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);

    view.rerender(<NestedTrap showInner={false} />);
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(false);
    view.unmount();

    // 4. Same-commit nested mount: even though React runs child effects before
    // parent effects, DOM ancestors stay below active descendants in the stack.
    const sameCommit = render(<NestedTrap showInner />);
    const scOuter = sameCommit.getByTestId("outer-trap");
    const scInner = sameCommit.getByTestId("inner-trap");
    expect(hasOtherActiveFocusTrap(scInner)).toBe(false);
    expect(hasOtherActiveFocusTrap(scOuter)).toBe(true);
    sameCommit.unmount();
    expect(hasActiveFocusTrap()).toBe(false);
  });

  it("keeps DOM-descendant traps topmost on same-commit nested mounts for focus, Tab, Escape, and unmount restoration", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const trigger = document.createElement("button");
    trigger.textContent = "Original trigger";
    document.body.appendChild(trigger);
    trigger.focus();

    const onOuterEscape = vi.fn();
    const onInnerEscape = vi.fn();

    const InnerTrap = () => {
      const innerRef = useFocusTrap(true);
      useEscapeKey(onInnerEscape, true, innerRef);
      return (
        <div ref={innerRef} tabIndex={-1} data-testid="inner-trap">
          <button type="button">Inner first</button>
          <button type="button">Inner last</button>
        </div>
      );
    };
    const MiddleTrap = ({ showInner }: { showInner: boolean }) => {
      const middleRef = useFocusTrap(true);
      return (
        <div ref={middleRef} tabIndex={-1} data-testid="middle-trap">
          <button type="button">Middle button</button>
          {showInner && <InnerTrap />}
        </div>
      );
    };
    const OuterTrap = ({ showMiddle, showInner }: { showMiddle: boolean; showInner: boolean }) => {
      const outerRef = useFocusTrap(true);
      useEscapeKey(onOuterEscape, true, outerRef);
      return (
        <div ref={outerRef} tabIndex={-1} data-testid="outer-trap">
          <button type="button">Outer button</button>
          {showMiddle && <MiddleTrap showInner={showInner} />}
        </div>
      );
    };

    try {
      const view = render(<OuterTrap showMiddle showInner />);
      const outerEl = view.getByTestId("outer-trap");
      const middleEl = view.getByTestId("middle-trap");
      const innerEl = view.getByTestId("inner-trap");
      const innerFirst = within(innerEl).getByRole("button", { name: "Inner first" });
      const innerLast = within(innerEl).getByRole("button", { name: "Inner last" });
      const middleBtn = within(middleEl).getByRole("button", { name: "Middle button" });
      const outerBtn = within(outerEl).getByRole("button", { name: "Outer button" });

      // Active stack order must be [outer, middle, inner].
      expect(hasOtherActiveFocusTrap(innerEl)).toBe(false);
      expect(hasOtherActiveFocusTrap(middleEl)).toBe(true);
      expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);

      // Initial rAF focus lands inside the innermost descendant trap.
      expect(document.activeElement).toBe(innerFirst);

      // Tab wrapping belongs to inner, not outer.
      innerLast.focus();
      fireEvent.keyDown(innerLast, { key: "Tab" });
      expect(document.activeElement).toBe(innerFirst);
      fireEvent.keyDown(innerFirst, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(innerLast);

      // Escape belongs to inner only.
      fireEvent.keyDown(innerLast, { key: "Escape" });
      expect(onInnerEscape).toHaveBeenCalledTimes(1);
      expect(onOuterEscape).not.toHaveBeenCalled();

      // Closing inner promotes middle (still keeping outer below it) and restores focus into middle.
      view.rerender(<OuterTrap showMiddle showInner={false} />);
      expect(hasOtherActiveFocusTrap(middleEl)).toBe(false);
      expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);
      expect(document.body.style.overflow).toBe("hidden");
      expect(document.activeElement).toBe(middleBtn);

      // Closing middle promotes outer and restores focus into outer.
      view.rerender(<OuterTrap showMiddle={false} showInner={false} />);
      expect(hasOtherActiveFocusTrap(outerEl)).toBe(false);
      expect(document.body.style.overflow).toBe("hidden");
      expect(document.activeElement).toBe(outerBtn);

      // Unmounting outer restores original trigger and unlocks scroll.
      view.unmount();
      expect(hasActiveFocusTrap()).toBe(false);
      expect(document.body.style.overflow).toBe("");
      expect(document.activeElement).toBe(trigger);

      // Same-commit unmount restores original trigger and unlocks scroll.
      const second = render(<OuterTrap showMiddle showInner />);
      expect(document.activeElement).toBe(within(second.getByTestId("inner-trap")).getByRole("button", { name: "Inner first" }));
      second.unmount();
      expect(hasActiveFocusTrap()).toBe(false);
      expect(document.body.style.overflow).toBe("");
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("preserves nested order across createPortal traps linked via FocusTrapParentContext (including autoFocus and 3-level nesting)", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const trigger = document.createElement("button");
    trigger.textContent = "Page trigger";
    document.body.appendChild(trigger);
    trigger.focus();

    const onOuterEscape = vi.fn();
    const onMiddleEscape = vi.fn();
    const onInnerEscape = vi.fn();

    const InnerPortalTrap = ({ autoFocusInput = false }: { autoFocusInput?: boolean }) => {
      const innerRef = useFocusTrap(true);
      useEscapeKey(onInnerEscape, true, innerRef);
      return createPortal(
        <div ref={innerRef} tabIndex={-1} data-testid="portal-inner">
          {autoFocusInput
            ? <input aria-label="Portal inner input" autoFocus />
            : <button type="button">Inner first</button>}
          <button type="button">Inner last</button>
        </div>,
        document.body,
      );
    };

    const MiddlePortalTrap = ({ showInner, autoFocusInner }: { showInner: boolean; autoFocusInner?: boolean }) => {
      const middleRef = useFocusTrap(true);
      useEscapeKey(onMiddleEscape, true, middleRef);
      return createPortal(
        <FocusTrapParentContext.Provider value={middleRef}>
          <div ref={middleRef} tabIndex={-1} data-testid="portal-middle">
            <button type="button">Middle action</button>
            {showInner && <InnerPortalTrap autoFocusInput={autoFocusInner} />}
          </div>
        </FocusTrapParentContext.Provider>,
        document.body,
      );
    };

    const OuterTrap = ({ showMiddle, showInner, autoFocusInner }: { showMiddle: boolean; showInner: boolean; autoFocusInner?: boolean }) => {
      const outerRef = useFocusTrap(true);
      useEscapeKey(onOuterEscape, true, outerRef);
      return (
        <FocusTrapParentContext.Provider value={outerRef}>
          <div ref={outerRef} tabIndex={-1} data-testid="portal-outer">
            <button type="button">Outer action</button>
            {showMiddle && <MiddlePortalTrap showInner={showInner} autoFocusInner={autoFocusInner} />}
          </div>
        </FocusTrapParentContext.Provider>
      );
    };

    const SiblingTrap = () => {
      const ref = useFocusTrap(true);
      return createPortal(
        <div ref={ref} tabIndex={-1} data-testid="portal-sibling">
          <button type="button">Sibling action</button>
        </div>,
        document.body,
      );
    };

    try {
      // Same-commit 3-level portal mount with autoFocus inside innermost portal.
      const view = render(<OuterTrap showMiddle showInner autoFocusInner />);
      const outerEl = view.getByTestId("portal-outer");
      const middleEl = view.getByTestId("portal-middle");
      const innerEl = view.getByTestId("portal-inner");

      // Portals live directly under document.body, NOT inside outerEl in the DOM.
      expect(outerEl.contains(middleEl)).toBe(false);
      expect(outerEl.contains(innerEl)).toBe(false);
      expect(middleEl.contains(innerEl)).toBe(false);

      // Context linkage keeps logical stack ordered [outer, middle, inner].
      expect(hasOtherActiveFocusTrap(innerEl)).toBe(false);
      expect(hasOtherActiveFocusTrap(middleEl)).toBe(true);
      expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);

      const innerInput = within(innerEl).getByRole("textbox", { name: "Portal inner input" });
      const innerLast = within(innerEl).getByRole("button", { name: "Inner last" });
      const middleBtn = within(middleEl).getByRole("button", { name: "Middle action" });
      const outerBtn = within(outerEl).getByRole("button", { name: "Outer action" });

      // Focus stays in the innermost portal (not stolen by outer/middle rAF).
      expect(document.activeElement).toBe(innerInput);

      // Tab wraps within inner portal.
      innerLast.focus();
      fireEvent.keyDown(innerLast, { key: "Tab" });
      expect(document.activeElement).toBe(innerInput);
      fireEvent.keyDown(innerInput, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(innerLast);

      // Escape hits inner portal only.
      fireEvent.keyDown(innerLast, { key: "Escape" });
      expect(onInnerEscape).toHaveBeenCalledTimes(1);
      expect(onMiddleEscape).not.toHaveBeenCalled();
      expect(onOuterEscape).not.toHaveBeenCalled();

      // Sibling portal mounted on top blocks outer, middle, and inner.
      const sibling = render(<SiblingTrap />);
      const siblingEl = sibling.getByTestId("portal-sibling");
      expect(hasOtherActiveFocusTrap(innerEl)).toBe(true);
      expect(hasOtherActiveFocusTrap(middleEl)).toBe(true);
      expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);
      expect(hasOtherActiveFocusTrap(siblingEl)).toBe(true);

      sibling.unmount();
      expect(hasOtherActiveFocusTrap(innerEl)).toBe(false);
      expect(hasOtherActiveFocusTrap(middleEl)).toBe(true);
      expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);

      // Closing inner restores focus into middle; closing middle restores into outer.
      view.rerender(<OuterTrap showMiddle showInner={false} />);
      expect(hasOtherActiveFocusTrap(middleEl)).toBe(false);
      expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);
      expect(document.body.style.overflow).toBe("hidden");
      expect(document.activeElement).toBe(middleBtn);

      view.rerender(<OuterTrap showMiddle={false} showInner={false} />);
      expect(hasOtherActiveFocusTrap(outerEl)).toBe(false);
      expect(document.body.style.overflow).toBe("hidden");
      expect(document.activeElement).toBe(outerBtn);

      // Closing outer restores the ORIGINAL page trigger (not the unmounted autoFocus portal input!).
      view.unmount();
      expect(hasActiveFocusTrap()).toBe(false);
      expect(document.body.style.overflow).toBe("");
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  it("handles dynamic DOM reparenting and detaching of active focus traps", () => {
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    const onOuterEscape = vi.fn();
    const onInnerEscape = vi.fn();

    const Trap = ({ testId, onEscape }: { testId: string; onEscape: () => void }) => {
      const ref = useFocusTrap(true);
      useEscapeKey(onEscape, true, ref);
      return (
        <div ref={ref} tabIndex={-1} data-testid={testId}>
          <button type="button">{testId} first</button>
          <button type="button">{testId} last</button>
        </div>
      );
    };

    // Mount inner BEFORE outer as unrelated siblings -> stack is [inner, outer].
    const inner = render(<Trap testId="reparent-inner" onEscape={onInnerEscape} />);
    const outer = render(<Trap testId="reparent-outer" onEscape={onOuterEscape} />);
    const innerEl = inner.getByTestId("reparent-inner");
    const outerEl = outer.getByTestId("reparent-outer");

    expect(hasOtherActiveFocusTrap(innerEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);

    // Dynamically reparent inner's mount container inside outer without remounting either trap.
    outerEl.appendChild(inner.container);
    expect(outerEl.contains(innerEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(innerEl)).toBe(false);
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);

    const innerFirst = within(innerEl).getByRole("button", { name: "reparent-inner first" });
    const innerLast = within(innerEl).getByRole("button", { name: "reparent-inner last" });
    innerLast.focus();
    fireEvent.keyDown(innerLast, { key: "Tab" });
    expect(document.activeElement).toBe(innerFirst);

    fireEvent.keyDown(innerFirst, { key: "Escape" });
    expect(onInnerEscape).toHaveBeenCalledTimes(1);
    expect(onOuterEscape).not.toHaveBeenCalled();

    // Unmounting inner's Trap while still physically inside outer promotes outer and restores focus into outer.
    inner.rerender(<></>);
    expect(outerEl.contains(document.activeElement)).toBe(true);
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(false);
    document.body.appendChild(inner.container);
    inner.unmount();

    // Mount a second nested child inside outer, then dynamically detach it to another host.
    const detachedParent = render(
      <div data-testid="detached-host" />,
    );
    const secondInner = render(<Trap testId="reparent-second" onEscape={onInnerEscape} />);
    const secondEl = secondInner.getByTestId("reparent-second");
    outerEl.appendChild(secondInner.container);
    expect(hasOtherActiveFocusTrap(secondEl)).toBe(false);

    detachedParent.getByTestId("detached-host").appendChild(secondInner.container);
    expect(outerEl.contains(secondEl)).toBe(false);
    expect(hasOtherActiveFocusTrap(secondEl)).toBe(true);
    expect(hasOtherActiveFocusTrap(outerEl)).toBe(true);

    secondInner.rerender(<></>);
    document.body.appendChild(secondInner.container);
    secondInner.unmount();
    detachedParent.unmount();
    outer.unmount();
    expect(hasActiveFocusTrap()).toBe(false);
  });
});
