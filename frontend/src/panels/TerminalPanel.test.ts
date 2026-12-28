/* @vitest-environment jsdom */
import { describe, expect, it } from "vitest";
import {
  mergeTerminalOutputByCursor,
  terminalExitCodeLabel,
} from "./TerminalPanel";
import { terminalSessionLabel, terminalShellTitle } from "../lib/terminal-session-title";
import { translate } from "../i18n";
const tr = (key: Parameters<typeof translate>[1], values?: Parameters<typeof translate>[2]) => translate("zh-CN", key, values);

describe("terminal scrollback hydration", () => {
  it("appends only live output beyond the snapshot cursor", () => {
    const snapshot = "0123456789";
    const live = "6789abc";

    expect(mergeTerminalOutputByCursor(snapshot, 0, 10, live, 13)).toEqual({
      output: "0123456789abc",
      endCursor: 13,
    });
  });

  it("uses the snapshot when it already covers the observed live output", () => {
    expect(mergeTerminalOutputByCursor("complete", 12, 20, "plete", 20)).toEqual({
      output: "complete",
      endCursor: 20,
    });
  });

  it("handles overlap larger than the legacy string fallback window when cursors are present", () => {
    const overlap = "x".repeat(5_000);
    const snapshot = `before-${overlap}`;
    const live = `${overlap}-after`;

    expect(mergeTerminalOutputByCursor(snapshot, 0, snapshot.length, live, snapshot.length + 6).output)
      .toBe(`${snapshot}-after`);
  });

  it("uses the authoritative snapshot when a runtime supplies no cursor", () => {
    expect(mergeTerminalOutputByCursor("hello ", undefined, undefined, "world", undefined))
      .toEqual({ output: "hello " });
  });

  it("uses an authoritative empty snapshot after the terminal was cleared", () => {
    expect(mergeTerminalOutputByCursor("", 42, 42, "old restored scrollback", undefined)).toEqual({
      output: "", endCursor: 42,
    });
  });
});

describe("terminal session labels", () => {
  it("distinguishes parallel sessions without adding noise to a single terminal", () => {
    const session = {
      id: "term-1",
      conversationId: "conv-1",
      shell: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      cwd: "C:\\workspace",
      status: "running" as const,
      terminalMode: "pty" as const,
    };

    expect(terminalSessionLabel(tr, session, 0, 1)).toBe("workspace");
    expect(terminalSessionLabel(tr, session, 1, 2)).toBe("workspace 2");
    expect(terminalSessionLabel(tr, { ...session, terminalMode: "pipe" }, 0, 2)).toBe("workspace 1");
    expect(terminalSessionLabel(tr, { ...session, cwd: "" }, 1, 2)).toBe("终端 2");
    expect(terminalSessionLabel(tr, { ...session, rawShellTitle: "pnpm dev" }, 1, 2)).toBe("pnpm dev");
  });

  it("derives the parsed shell title against the current directory without storing a stale display title", () => {
    expect(terminalShellTitle("\u0000  pnpm dev\u007f \n", "C:/workspace")).toBe("pnpm dev");
    expect(terminalShellTitle("C:/workspace", "C:/workspace")).toBeNull();
    expect(terminalShellTitle("workspace", "C:/workspace")).toBeNull();
    for (const separator of [": ", " — ", " - ", " | "]) {
      expect(terminalShellTitle(`C:/workspace${separator}pnpm dev`, "C:/workspace")).toBe("pnpm dev");
      expect(terminalShellTitle(`workspace${separator}pnpm dev`, "C:/workspace")).toBe("pnpm dev");
    }
    expect(terminalShellTitle("C:/workspace | pnpm dev", "C:/other")).toBe("C:/workspace | pnpm dev");
    expect(terminalShellTitle("\n\u007f", "C:/workspace")).toBeNull();
  });

  it("does not misreport an unknown process status as a successful zero exit", () => {
    expect(terminalExitCodeLabel(0)).toBe("0");
    expect(terminalExitCodeLabel(-1)).toBe("-1");
    expect(terminalExitCodeLabel(null)).toBe("unknown");
    expect(terminalExitCodeLabel(undefined)).toBe("unknown");
    expect(terminalExitCodeLabel("0")).toBe("unknown");
  });
});
