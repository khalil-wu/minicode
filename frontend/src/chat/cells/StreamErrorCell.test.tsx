// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LanguageProvider } from "../../i18n";
import { hydrateMessages } from "../transcript-hydration";
import { projectMessagesToTurns } from "../chat-surface-state";
import type { ActivityCellState } from "./cell-types";
import { StreamErrorCell } from "./StreamErrorCell";

beforeEach(() => vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} })));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const retry = (attempt: number, evidence: Record<string, unknown> = {}) => ({
  type: "progress", id: `provider:connection:turn:iteration:error:request-${attempt}:reconnecting`,
  stage: "status", phase: "recover", status: "info", visibility: "timeline", provider_state: "reconnecting",
  message: `Reconnecting ${attempt}/5`, retry_attempt: attempt, max_retries: 5,
  error_message: "Original provider failure", detail: "Original HTTP 429 detail https://example.com/request",
  timestamp: attempt * 1000, ...evidence,
});
const projected = (blocks: ReturnType<typeof retry>[]) => {
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1000, blocks }]);
  const turn = projectMessagesToTurns(messages, true)[0];
  const cell = [...turn.committedCells, turn.activeCell].find((value): value is ActivityCellState => value?.kind === "activity");
  expect(cell).toBeTruthy();
  return cell!;
};
const view = (cell: ActivityCellState) => <LanguageProvider locale="en-US"><StreamErrorCell cell={cell} /></LanguageProvider>;

it("restores and coalesces 429, ordinary 503 and absent HTTP evidence without retaining a busy label", () => {
  const busy = retry(1, { status_code: 429, provider_error_code: "controlled_busy" });
  const rendered = render(view(projected([busy])));
  const summary = screen.getByRole("button", { name: /Server is busy, reconnecting/ });
  fireEvent.click(summary);
  expect(screen.getByText("Original provider failure")).toBeTruthy();
  expect(screen.queryByText("Original HTTP 429 detail https://example.com/request")).toBeNull();
  expect(rendered.container.querySelector("a")).toBeNull();
  expect(rendered.container.querySelector('[data-source-icon="Hc2f"]')?.getAttribute("width")).toBe("14");
  const ordinary = retry(2, { status_code: 503, provider_error_code: "controlled_retry" });
  rendered.rerender(view(projected([busy, ordinary])));
  expect(screen.getByRole("button", { name: /Reconnecting 2\/5/ })).toBe(summary);
  expect(summary.getAttribute("aria-expanded")).toBe("true");
  const noHttp = retry(3);
  const latest = projected([busy, ordinary, noHttp]);
  expect(latest.progress?.statusCode).toBeUndefined();
  expect(latest.progress?.providerErrorCode).toBeUndefined();
  rendered.rerender(view(latest));
  expect(screen.getByRole("button", { name: /Reconnecting 3\/5/ })).toBe(summary);
  expect(summary.textContent).not.toContain("Server is busy");
});

it("shows only the latest reason after history hydration without retry scheduling text", () => {
  const first = retry(1, { detail: "First gateway failure", error_message: "First gateway failure" });
  const second = retry(2, { detail: "Second gateway failure · 0.2 秒后重试", error_message: "Second gateway failure" });
  const cell = projected([first, second]);
  const result = render(view(cell));
  fireEvent.click(screen.getByRole("button", { name: /Reconnecting 2\/5/ }));
  expect(result.container.querySelectorAll(".stream-error-details")).toHaveLength(1);
  expect(result.container.textContent).not.toContain("First gateway failure");
  expect(result.container.textContent).toContain("Second gateway failure");
  expect(result.container.textContent).not.toContain("秒后重试");
});

it("keeps failures from different provider operations in separate rows", () => {
  const first = retry(1, { operation_id: "request-first", detail: "First operation failed" });
  const second = retry(1, { operation_id: "request-second", detail: "Second operation failed" });
  const messages = hydrateMessages([{ id: "answer", role: "assistant", content: "", timestamp: 1000, blocks: [first, second] }]);
  const activities = projectMessagesToTurns(messages, true)[0].committedCells.filter(cell => cell.kind === "activity");
  expect(activities).toHaveLength(2);
});

it("keeps unbounded connection waits in one row without inventing retry numbers", () => {
  const blocks = Array.from({ length: 4 }, (_, index) => retry(index + 1, {
    operation_id: "unreachable-provider", retry_attempt: undefined, max_retries: undefined,
    message: "Reconnecting... waiting for network", error_message: `Connection unavailable ${index + 1}`,
  }));
  const messages = hydrateMessages([{ id: "unbounded", role: "assistant", content: "", timestamp: 1000, blocks }]);
  const cells = projectMessagesToTurns(messages, true)[0].committedCells;
  expect(cells).toHaveLength(1);
  const rendered = render(view(cells[0] as ActivityCellState));
  fireEvent.click(screen.getByRole("button", { name: "Reconnecting... waiting for network" }));
  expect(rendered.container.querySelectorAll(".stream-error-details")).toHaveLength(1);
  expect(screen.getByText("Connection unavailable 4")).toBeTruthy();
  expect(rendered.container.querySelector(".stream-error-counter")).toBeNull();
  expect(messages[0].blocks).toHaveLength(4);
});

it.each([
  [{ status_code: 503, provider_error_code: "server_is_overloaded" }, "Server is busy, reconnecting"],
  [{ provider_error_code: "rate_limit", message: "server overloaded HTTP 429" }, "Reconnecting"],
])("uses structured overload evidence rather than provider prose (%j)", (evidence, expected) => {
  render(view(projected([retry(1, evidence as Record<string, unknown>)])));
  const summary = screen.getByRole("button");
  expect(summary.textContent).toContain(expected);
  if (expected === "Reconnecting") expect(summary.textContent).not.toContain("Server is busy");
});

it("W11UI-02: renders countdown progress bar when retry_after_ms is provided on overload recovery", () => {
  const cell = projected([retry(1, { status_code: 429, provider_error_code: "server_is_overloaded", retry_after_ms: 4000 })]);
  const rendered = render(view(cell));
  const countdown = rendered.container.querySelector('[data-stream-retry-countdown="true"]');
  expect(countdown).toBeTruthy();
  expect(countdown?.textContent).toContain("Retrying in 4s");
  expect(screen.getByRole("progressbar")).toBeTruthy();
});

it("W7FE2-08: treats policy_capacity_unavailable as busy and renders non-interactive row when errorMessage is empty", () => {
  const busyCell = projected([retry(1, { provider_error_code: "policy_capacity_unavailable" })]);
  const first = render(view(busyCell));
  expect(first.container.textContent).toContain("Server is busy");
  first.unmount();

  const emptyDetailCell = { ...busyCell, progress: { ...busyCell.progress, errorMessage: "" } };
  const second = render(view(emptyDetailCell));
  expect(second.queryByRole("button")).toBeNull();
  expect(second.container.querySelector(".stream-error-summary")).toBeTruthy();
});
