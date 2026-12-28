/* @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RollingNumber } from "./RollingNumber";

describe("RollingNumber", () => {
  afterEach(cleanup);

  it("retains the units and tens while a live count crosses into hundreds", () => {
    const { container, rerender } = render(<RollingNumber value={98} prefix="+" />);
    const [tens, units] = container.querySelectorAll(".rolling-number-column");
    expect(screen.getByLabelText("+98")).toBeTruthy();
    rerender(<RollingNumber value={103} prefix="+" />);
    const columns = container.querySelectorAll(".rolling-number-column");
    expect(columns).toHaveLength(3);
    expect(columns[1]).toBe(tens);
    expect(columns[2]).toBe(units);
    expect(screen.getByLabelText("+103")).toBeTruthy();
    expect(screen.queryByLabelText("+98")).toBeNull();
    expect((units.querySelector(".rolling-number-stack") as HTMLElement).style.transform).toBe("translateY(-3lh)");
  });

  it("shows restored and rapid inline updates immediately without retaining an old value", () => {
    const { container, rerender } = render(<RollingNumber value={1234} prefix="-" variant="inline" />);
    const units = container.querySelectorAll(".rolling-number-column")[3];
    expect(screen.getByLabelText("-1,234")).toBeTruthy();
    rerender(<RollingNumber value={8} prefix="-" variant="inline" />);
    expect(container.querySelectorAll(".rolling-number-column")).toHaveLength(1);
    expect(container.querySelector(".rolling-number-column")).toBe(units);
    expect(screen.getByLabelText("-8")).toBeTruthy();
    rerender(<RollingNumber value={2} prefix="-" variant="inline" />);
    expect(screen.queryByLabelText("-8")).toBeNull();
    expect(screen.getByLabelText("-2")).toBeTruthy();
    expect(units.getAttribute("data-variant")).toBe("inline");
    expect((units.querySelector(".rolling-number-stack") as HTMLElement).style.transform).toBe("translateY(-2lh)");
  });
});
