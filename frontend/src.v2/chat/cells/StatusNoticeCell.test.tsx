/* @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { StatusNoticeCell } from "./StatusNoticeCell";

afterEach(() => cleanup());

describe("StatusNoticeCell", () => {
  it("renders tone-specific vector icons instead of character glyphs", () => {
    const { container } = render(
      <StatusNoticeCell
        cell={{
          kind: "status_notice",
          id: "notice-1",
          title: "Ready",
          message: "The operation completed.",
          tone: "success",
          createdAt: 1,
        }}
      />,
    );

    expect(container.querySelector("svg.status-notice-glyph")).toBeTruthy();
    expect(container.textContent).not.toContain("✓");
  });

  it("renders reconnect rows with Codex wifi-light-16, retry counter, and expandable error details", () => {
    const { container } = render(
      <StatusNoticeCell
        cell={{
          kind: "status_notice",
          id: "reconnect-3",
          title: "正在重新连接 3/5",
          message: "rate limit exceeded: token rate limit in eastus2",
          tone: "info",
          processing: true,
          createdAt: 2,
        }}
      />,
    );

    const trigger = screen.getByRole("button", { name: /正在重新连接\s+3\/5/ });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.querySelector('[data-source-icon="wifi-light-16"]')?.getAttribute("width")).toBe("16");
    expect(trigger.querySelector('[data-source-icon="Hc2f"]')?.getAttribute("width")).toBe("14");
    const counter = container.querySelector(".status-notice-counter");
    expect(counter?.querySelector(".rolling-number")?.getAttribute("aria-label")).toBe("3");
    expect((counter?.querySelector(".rolling-number-stack") as HTMLElement | null)?.style.transform).toBe("translateY(-3lh)");
    expect(counter?.textContent).toContain("/5");
    expect(screen.queryByText("rate limit exceeded: token rate limit in eastus2")).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("rate limit exceeded: token rate limit in eastus2")).toBeTruthy();
  });

  it("does not mount disclosure triggers on reconnect notices without error details", () => {
    const { container } = render(
      <StatusNoticeCell
        cell={{
          kind: "status_notice",
          id: "reconnect-1",
          title: "正在重新连接 1/5",
          tone: "info",
          processing: true,
          createdAt: 3,
        }}
      />,
    );

    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector('[data-source-icon="wifi-light-16"]')).toBeTruthy();
    expect(container.querySelector('[data-source-icon="Hc2f"]')).toBeNull();
    const counter = container.querySelector(".status-notice-counter");
    expect(counter?.querySelector(".rolling-number")?.getAttribute("aria-label")).toBe("1");
    expect(counter?.textContent).toContain("/5");
  });

  it("W6FE1-01: recognizes Chinese reconnect titles without reconnect id prefix and survives message toggle without hook violations", () => {
    const { container, rerender } = render(
      <StatusNoticeCell
        cell={{
          kind: "status_notice",
          id: "notice-42",
          title: "服务器繁忙，正在重连 2/5",
          tone: "info",
          processing: true,
          createdAt: 4,
        }}
      />,
    );

    expect(container.querySelector('[data-source-icon="wifi-light-16"]')).toBeTruthy();
    expect(container.querySelector(".status-notice-counter .rolling-number")?.getAttribute("aria-label")).toBe("2");
    expect(screen.queryByRole("button")).toBeNull();

    // Toggling message from empty -> non-empty -> empty must keep Hook call order identical
    rerender(
      <StatusNoticeCell
        cell={{
          kind: "status_notice",
          id: "notice-42",
          title: "服务器繁忙，正在重连 2/5",
          message: "HTTP 503 overloaded",
          tone: "info",
          processing: true,
          createdAt: 4,
        }}
      />,
    );
    const trigger = screen.getByRole("button", { name: /服务器繁忙，正在重连\s+2\/5/ });
    fireEvent.click(trigger);
    expect(screen.getByText("HTTP 503 overloaded")).toBeTruthy();

    rerender(
      <StatusNoticeCell
        cell={{
          kind: "status_notice",
          id: "notice-42",
          title: "服务器繁忙，正在重连 3/5",
          message: "",
          tone: "info",
          processing: true,
          createdAt: 4,
        }}
      />,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector(".status-notice-counter .rolling-number")?.getAttribute("aria-label")).toBe("3");
  });
});
