/* @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanguageProvider } from "../i18n";
import { useAppStore } from "../stores";
import { TaskRunnerModal } from "./TaskRunnerModal";
import { consumeTerminalTask, peekTerminalTask, type WorkspaceTaskDiscoveryResult } from "../lib/workspace-tasks";

const mocks = vi.hoisted(() => ({
  discoverDetailed: vi.fn<(root: string) => Promise<WorkspaceTaskDiscoveryResult>>(),
}));

vi.mock("../lib/workspace-tasks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/workspace-tasks")>()),
  discoverWorkspaceTasksDetailed: (root: string) => mocks.discoverDetailed(root),
}));

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

describe("TaskRunnerModal parity (E04, E09)", () => {
  beforeEach(() => {
    mocks.discoverDetailed.mockReset();
    consumeTerminalTask();
    useAppStore.setState({
      workingDirectory: "/tmp/workspace-a",
      conversationId: "conv-a",
      terminalOpen: false,
    });
  });

  afterEach(() => {
    cleanup();
    consumeTerminalTask();
  });

  it("clears stale tasks and blocks Enter while rescanning after workspace switch (E04)", async () => {
    const scanB = deferred<WorkspaceTaskDiscoveryResult>();
    mocks.discoverDetailed.mockImplementation((root) => {
      if (root === "/tmp/workspace-a") {
        return Promise.resolve({
          tasks: [
            {
              id: "npm:deploy-a",
              label: "npm: deploy-a",
              command: "npm run deploy-a",
              source: "npm",
            },
          ],
          errors: [],
        });
      }
      return scanB.promise;
    });

    const onClose = vi.fn();
    render(
      <LanguageProvider locale="zh-CN">
        <TaskRunnerModal open onClose={onClose} />
      </LanguageProvider>,
    );

    await screen.findByText("npm: deploy-a");

    // Switch to Workspace B while modal stays open.
    act(() => {
      useAppStore.setState({
        workingDirectory: "/tmp/workspace-b",
        conversationId: "conv-b",
      });
    });

    // Old Workspace A task must disappear immediately and Enter must NOT run it.
    await waitFor(() => {
      expect(screen.queryByText("npm: deploy-a")).toBeNull();
    });
    const input = screen.getByRole("textbox");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(peekTerminalTask()).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Once Workspace B scan completes, pressing Enter dispatches owner-bound request for Workspace B.
    await act(async () => {
      scanB.resolve({
        tasks: [
          {
            id: "npm:test-b",
            label: "npm: test-b",
            command: "npm run test-b",
            source: "npm",
          },
        ],
        errors: [],
      });
    });
    await screen.findByText("npm: test-b");

    fireEvent.keyDown(input, { key: "Enter" });
    const req = consumeTerminalTask();
    expect(req).not.toBeNull();
    expect(req?.label).toBe("npm: test-b");
    expect(req?.workspaceRoot).toBe("/tmp/workspace-b");
    expect(req?.conversationId).toBe("conv-b");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("surfaces task configuration discovery errors visibly instead of pretending no tasks exist (E09)", async () => {
    mocks.discoverDetailed.mockResolvedValue({
      tasks: [],
      errors: [{ file: ".vscode/tasks.json", message: "Invalid JSON syntax" }],
    });

    render(
      <LanguageProvider locale="zh-CN">
        <TaskRunnerModal open onClose={vi.fn()} />
      </LanguageProvider>,
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(".vscode/tasks.json");
    expect(alert.textContent).toContain("Invalid JSON syntax");
  });
});
