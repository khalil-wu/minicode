/* @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ChunkErrorBoundary, isChunkLoadError } from "./ChunkErrorBoundary";

afterEach(cleanup);

it("recognizes chunk load failures separately from ordinary render failures", () => {
  expect(isChunkLoadError(new Error("Failed to fetch dynamically imported module: /assets/ChatTurn.js"))).toBe(true);
  expect(isChunkLoadError(new Error("Loading chunk 42 failed"))).toBe(true);
  expect(isChunkLoadError(new Error("render exploded"))).toBe(false);
  expect(isChunkLoadError(null)).toBe(false);
});

it("passes resetError to fallback elements and resets only the boundary", () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  let shouldFail = true;
  function Child() {
    if (shouldFail) throw new Error("turn exploded");
    return <div>recovered turn</div>;
  }
  const Fallback = ({ error, resetError }: { error?: Error; resetError?: () => void }) => (
    <button type="button" onClick={() => { shouldFail = false; resetError?.(); }}>{error?.message}</button>
  );
  try {
    render(
      <ChunkErrorBoundary fallback={<Fallback />}>
        <Child />
      </ChunkErrorBoundary>,
    );
    fireEvent.click(screen.getByRole("button", { name: "turn exploded" }));
    expect(screen.getByText("recovered turn")).toBeTruthy();
  } finally {
    consoleError.mockRestore();
  }
});

it("supports render-prop fallbacks with resetError", () => {
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  let shouldFail = true;
  function Child() {
    if (shouldFail) throw new Error("panel exploded");
    return <div>panel recovered</div>;
  }
  try {
    render(
      <ChunkErrorBoundary fallback={(error, resetError) => (
        <div role="alert">{error.message}<button type="button" onClick={() => { shouldFail = false; resetError(); }}>retry panel</button></div>
      )}>
        <Child />
      </ChunkErrorBoundary>,
    );
    fireEvent.click(screen.getByRole("button", { name: "retry panel" }));
    expect(screen.getByText("panel recovered")).toBeTruthy();
  } finally {
    consoleError.mockRestore();
  }
});
