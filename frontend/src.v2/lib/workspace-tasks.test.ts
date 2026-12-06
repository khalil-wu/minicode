/* @vitest-environment jsdom */

import { describe, expect, it, vi } from "vitest";
import {
  buildTaskExecutionCommand,
  discoverWorkspaceTasksDetailed,
  parsePackageJsonTasks,
  parseVsCodeTasksJsonc,
  shellQuoteArg,
  substituteTaskVariables,
} from "./workspace-tasks";

describe("workspace-tasks parity (E06, E07, E09)", () => {
  it("quotes empty args and special npm script names safely (E06)", () => {
    expect(shellQuoteArg("")).toBe("''");
    expect(shellQuoteArg("a'b")).toBe("'a'\\''b'");

    const npmTasks = parsePackageJsonTasks(
      JSON.stringify({
        scripts: {
          "build:prod; echo pwn": "vite build",
          "test unit": "vitest run",
        },
      }),
    );
    expect(npmTasks.find((t) => t.label === "npm: build:prod; echo pwn")?.command).toBe(
      "npm run 'build:prod; echo pwn'",
    );
    expect(npmTasks.find((t) => t.label === "npm: test unit")?.command).toBe(
      "npm run 'test unit'",
    );
  });

  it("parses JSONC comments, trailing commas, empty args, ShellQuotedString, platform overrides, and variables (E06 + E07)", () => {
    const root = "/tmp/my app";
    const jsonc = `
    {
      // top-level comment
      "version": "2.0.0",
      "tasks": [
        {
          "label": "build-process",
          "type": "process",
          "command": "\${workspaceFolder}/bin/my tool",
          "args": [
            "",
            { "value": "hello world", "quoting": "strong" },
            { "value": "--dir=\${workspaceFolderBasename}", "quoting": "escape" }
          ],
          "options": {
            "cwd": "\${workspaceFolder}/sub dir",
            "env": { "NODE_ENV": "production", "APP_NAME": "\${workspaceFolderBasename}" }
          },
          "presentation": { "panel": "new", "clear": true },
          "isBackground": true,
          "problemMatcher": "$tsc",
        },
        {
          "label": "check-all",
          "dependsOn": ["build-process"],
          "dependsOrder": "sequence",
        }
      ],
    }`;

    const tasks = parseVsCodeTasksJsonc(jsonc, { workspaceRoot: root, platform: "darwin" });
    expect(tasks).toHaveLength(2);

    const buildTask = tasks[0];
    expect(buildTask.cwd).toBe("/tmp/my app/sub dir");
    expect(buildTask.env).toEqual({ NODE_ENV: "production", APP_NAME: "my app" });
    expect(buildTask.presentation).toEqual({ panel: "new", clear: true });
    expect(buildTask.isBackground).toBe(true);
    expect(buildTask.command).toContain("'/tmp/my app/bin/my tool'");
    expect(buildTask.command).toContain("''");
    expect(buildTask.command).toContain("'hello world'");

    const builtSingle = buildTaskExecutionCommand(buildTask, tasks, root);
    expect(builtSingle.error).toBeUndefined();
    expect(builtSingle.command).toContain("cd '/tmp/my app/sub dir'");
    expect(builtSingle.command).toContain("NODE_ENV=production");
    expect(builtSingle.command).toContain("APP_NAME='my app'");
    expect(builtSingle.command).toContain("clear && ");
    expect(builtSingle.warnings.some((w) => w.includes("problemMatcher"))).toBe(true);

    // Composite task with no command compiles its dependsOn chain cleanly.
    const composite = tasks[1];
    const builtComposite = buildTaskExecutionCommand(composite, tasks, root);
    expect(builtComposite.error).toBeUndefined();
    expect(builtComposite.command).toContain("'/tmp/my app/bin/my tool'");
  });

  it("detects dependsOn cycles instead of hanging or dropping dependencies (E07)", () => {
    const tasks = parseVsCodeTasksJsonc(
      JSON.stringify({
        version: "2.0.0",
        tasks: [
          { label: "a", command: "echo a", dependsOn: ["b"] },
          { label: "b", command: "echo b", dependsOn: ["a"] },
        ],
      }),
      { workspaceRoot: "/tmp/ws" },
    );
    const result = buildTaskExecutionCommand(tasks[0], tasks, "/tmp/ws");
    expect(result.error).toContain("Circular task dependency");
  });

  it("substitutes workspace variables accurately (E07)", () => {
    expect(
      substituteTaskVariables("${workspaceFolder}${/}dist/${workspaceFolderBasename}", "/Users/dev/demo-repo"),
    ).toBe("/Users/dev/demo-repo/dist/demo-repo");
  });

  it("surfaces non-404 read and parse errors instead of swallowing them silently (E09)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes(".vscode%2Ftasks.json")) {
        return new Response(JSON.stringify({ detail: "Forbidden by workspace policy" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("package.json")) {
        return new Response(JSON.stringify({ content: "{ broken json" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("", { status: 404 });
    });

    try {
      const result = await discoverWorkspaceTasksDetailed("/tmp/ws");
      expect(result.tasks).toEqual([]);
      expect(result.errors.some((e) => e.file === ".vscode/tasks.json" && e.message.includes("Forbidden"))).toBe(true);
      expect(result.errors.some((e) => e.file === "package.json")).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
