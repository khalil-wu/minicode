/* @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SidebarSortableList } from "./SidebarSortableList";
import { ActivitySection } from "./SidebarShared";

const identifiers = Array.from({ length: 120 }, (_, index) => `thread-${index}`);
const reorder = vi.fn(async () => true);
const navigate = vi.fn();
function Harness({ retainedIds = [], renamingId = null }: { retainedIds?: string[]; renamingId?: string | null }) {
  return <div data-sidebar-scroll data-testid="viewport" style={{ height: 300, overflow: "auto" }}>
    <div style={{ height: 120 }}>Project header</div>
    <SidebarSortableList identifiers={identifiers} scope="recent" ariaLabel="Threads" virtualize
      retainedIds={retainedIds} renamingId={renamingId} onDragStart={() => {}} onReorder={reorder}
      renderOverlay={id => id}
      renderRow={(id, binding) => <button ref={binding.dragActivatorRef} onClick={() => navigate(id)}>{id}</button>} />
  </div>;
}

beforeEach(() => {
  reorder.mockClear(); navigate.mockClear();
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function () {
    // Each sidebar slot is a 30px row plus the 1px nav-row gap.
    return this.dataset.testid === "viewport" ? 300 : this.dataset.index !== undefined ? 31 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(280);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    const viewport = document.querySelector<HTMLElement>('[data-testid="viewport"]');
    const top = this.dataset.sidebarSortList ? 120 - (viewport?.scrollTop ?? 0) : 0;
    return new DOMRect(0, top, 280, this.offsetHeight);
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("renders the viewport, keeps the full scroll extent, and navigates to later rows", () => {
  render(<Harness />);
  const viewport = screen.getByTestId("viewport");
  const list = screen.getByRole("list", { name: "Threads" });
  expect(list.style.height).toBe("3720px");
  expect(screen.getAllByRole("listitem").length).toBeLessThan(25);
  expect(screen.queryByRole("button", { name: "thread-80", exact: true })).toBeNull();
  fireEvent.scroll(viewport, { target: { scrollTop: 2400 } });
  fireEvent.click(screen.getByRole("button", { name: "thread-80", exact: true }));
  expect(navigate).toHaveBeenCalledExactlyOnceWith("thread-80");
  const row = screen.getByRole("button", { name: "thread-80", exact: true }).closest('[role="listitem"]')!;
  expect(row.getAttribute("aria-posinset")).toBe("81");
  expect(row.getAttribute("aria-setsize")).toBe("120");
  expect(screen.getAllByRole("listitem").length).toBeLessThan(25);
});

it("keeps layout stable when scrolling introduces fractional coordinate jitter", () => {
  let measurement = 0;
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function () {
    const viewport = document.querySelector<HTMLElement>('[data-testid="viewport"]');
    // Chromium at 125% display scaling reports these offsets for the same
    // stationary list as viewport coordinates are combined with scrollTop.
    const margins = [120, 119.9998779296875, 120.00003051757812];
    const top = this.dataset.sidebarSortList ? margins[measurement++ % margins.length] - (viewport?.scrollTop ?? 0) : 0;
    return new DOMRect(0, top, 280, this.offsetHeight);
  });
  render(<Harness />);
  fireEvent.scroll(screen.getByTestId("viewport"), { target: { scrollTop: 2400.8 } });
  fireEvent.click(screen.getByRole("button", { name: "thread-80", exact: true }));
  expect(navigate).toHaveBeenCalledExactlyOnceWith("thread-80");
  expect(screen.getByRole("list", { name: "Threads" }).style.height).toBe("3720px");
});

it("retains menu, rename and focused rows while scrolling and reorders using the complete list", async () => {
  render(<Harness retainedIds={["thread-4"]} renamingId="thread-5" />);
  const focused = screen.getByRole("button", { name: "thread-2", exact: true });
  act(() => focused.focus());
  fireEvent.scroll(screen.getByTestId("viewport"), { target: { scrollTop: 2400 } });
  expect(document.activeElement).toBe(focused);
  for (const index of [1, 3, 4, 5]) expect(screen.getByRole("button", { name: `thread-${index}`, exact: true })).toBeTruthy();
  const later = screen.getByRole("button", { name: "thread-80", exact: true });
  act(() => later.focus());
  await act(async () => fireEvent.keyDown(later, { key: "ArrowUp", altKey: true }));
  expect(reorder).toHaveBeenCalledExactlyOnceWith("thread-80", "thread-79", identifiers);
  expect(document.activeElement).toBe(later);
  expect(screen.queryByRole("button", { name: "thread-2", exact: true })).toBeNull();
});

it("W5FE2-07: ActivitySection collapses properly when items stream past previewCount after mount", () => {
  const { rerender } = render(
    <ActivitySection title="工具输出" previewCount={3}>
      <div key="1">item-1</div>
    </ActivitySection>,
  );
  expect(screen.getByText("item-1")).toBeTruthy();
  expect(screen.queryByText(/再显示/)).toBeNull();

  rerender(
    <ActivitySection title="工具输出" previewCount={3}>
      {[1, 2, 3, 4, 5, 6].map((n) => <div key={n}>{`item-${n}`}</div>)}
    </ActivitySection>,
  );
  expect(screen.getByText("item-3")).toBeTruthy();
  expect(screen.queryByText("item-4")).toBeNull();
  const moreBtn = screen.getByRole("button", { name: "再显示 3 项" });
  fireEvent.click(moreBtn);
  expect(screen.getByText("item-6")).toBeTruthy();
});

it("W6FE2-17: SidebarSortableList tolerates missing scroll container and refreshes scrollMargin via ResizeObserver", () => {
  const callbacks: Array<() => void> = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(cb: ResizeObserverCallback) {
      callbacks.push(() => cb([], this as unknown as ResizeObserver));
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // Renders safely outside [data-sidebar-scroll] without throwing
  const detached = render(
    <SidebarSortableList identifiers={identifiers} scope="recent" ariaLabel="Detached Threads" virtualize
      retainedIds={[]} renamingId={null} onDragStart={() => {}} onReorder={reorder}
      renderOverlay={id => id}
      renderRow={(id, binding) => <button ref={binding.dragActivatorRef}>{id}</button>} />,
  );
  expect(screen.getByRole("list", { name: "Detached Threads" })).toBeTruthy();
  detached.unmount();

  let topOffset = 120;
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function () {
    const viewport = document.querySelector<HTMLElement>('[data-testid="viewport"]');
    const top = this.dataset.sidebarSortList ? topOffset - (viewport?.scrollTop ?? 0) : 0;
    return new DOMRect(0, top, 280, this.offsetHeight);
  });
  render(<Harness />);
  const callsBefore = vi.mocked(HTMLElement.prototype.getBoundingClientRect).mock.calls.length;
  topOffset = 240;
  act(() => { callbacks.forEach(cb => cb()); });
  expect(vi.mocked(HTMLElement.prototype.getBoundingClientRect).mock.calls.length).toBeGreaterThan(callsBefore);
});
