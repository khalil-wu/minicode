import { describe, expect, it } from "vitest";
import {
  normalizeWorkspacePath,
  normalizeWorkspaceRoot,
  workspacePathComparisonKey,
  workspacePathWithin,
  workspaceFilePathComparisonKey,
  workspaceFilePathsEqual,
  workspacePathsEqual,
  workspaceRootsEqual,
} from "./workspace-path";

describe("normalizeWorkspaceRoot", () => {
  it("normalizes Windows roots case-insensitively", () => {
    expect(normalizeWorkspaceRoot("C:\\Projects\\Demo\\")).toBe("c:/projects/demo");
    expect(normalizeWorkspaceRoot("C:/Projects/Demo")).toBe("c:/projects/demo");
  });

  it("preserves POSIX root case", () => {
    expect(normalizeWorkspaceRoot("/tmp/Project/")).toBe("/tmp/Project");
    expect(normalizeWorkspaceRoot("/tmp/project")).not.toBe(normalizeWorkspaceRoot("/tmp/Project"));
  });

  it("preserves UNC roots while normalizing separators", () => {
    expect(normalizeWorkspacePath("\\\\Server\\Share\\\\Project\\")).toBe("//Server/Share/Project");
    expect(normalizeWorkspaceRoot("\\\\Server\\Share\\Project")).toBe("//server/share/project");
  });
});

describe("workspace path comparisons", () => {
  it("uses Windows case-insensitive semantics for drive paths", () => {
    expect(workspacePathsEqual("C:\\Projects\\Demo", "c:/projects/demo")).toBe(true);
    expect(workspaceRootsEqual("C:\\Projects\\Demo", "c:/projects/demo/")).toBe(true);
    expect(workspacePathWithin("C:\\Projects\\Demo\\src\\app.ts", "c:/projects/demo")).toBe(true);
  });

  it("keeps POSIX comparisons case-sensitive", () => {
    expect(workspacePathsEqual("/tmp/Project", "/tmp/project")).toBe(false);
    expect(workspaceRootsEqual("/tmp/Project", "/tmp/project")).toBe(false);
    expect(workspacePathWithin("/tmp/project/file.txt", "/tmp/Project")).toBe(false);
    expect(workspacePathComparisonKey("/tmp/Project/file.txt")).toBe("/tmp/Project/file.txt");
  });

  it("does not confuse a sibling with a child", () => {
    expect(workspacePathWithin("/tmp/project-secret/file.txt", "/tmp/project")).toBe(false);
  });

  it("treats two missing workspace roots as the same identity", () => {
    expect(workspaceRootsEqual("", undefined)).toBe(true);
  });

  it("uses the owning Windows workspace for relative and absolute file identities", () => {
    const root = "C:/Projects/Demo";
    expect(workspaceFilePathComparisonKey("src\\App.ts", root)).toBe("c:/projects/demo/src/app.ts");
    expect(workspaceFilePathsEqual("src/App.ts", "c:/projects/demo/SRC/app.ts", root)).toBe(true);
  });

  it("keeps POSIX file identities case-sensitive even with a workspace root", () => {
    expect(workspaceFilePathsEqual("src/App.ts", "src/app.ts", "/tmp/project")).toBe(false);
  });

  it("preserves valid leading and trailing spaces in POSIX/Unicode paths and Windows-like filenames while rejecting blank paths", () => {
    expect(normalizeWorkspacePath("/tmp/ws/invoice.ts ")).toBe("/tmp/ws/invoice.ts ");
    expect(normalizeWorkspacePath(" invoice.ts")).toBe(" invoice.ts");
    expect(normalizeWorkspacePath("/tmp/ws/目录 /发票 .ts ")).toBe("/tmp/ws/目录 /发票 .ts ");
    expect(normalizeWorkspacePath("C:\\Projects\\Demo\\invoice.ts ")).toBe("C:/Projects/Demo/invoice.ts ");
    expect(normalizeWorkspacePath("")).toBe("");
    expect(normalizeWorkspacePath("   ")).toBe("");
    expect(normalizeWorkspacePath("\t\n")).toBe("");

    expect(workspacePathComparisonKey("/tmp/ws/invoice.ts")).toBe("/tmp/ws/invoice.ts");
    expect(workspacePathComparisonKey("/tmp/ws/invoice.ts ")).toBe("/tmp/ws/invoice.ts ");
    expect(workspacePathComparisonKey("/tmp/ws/ invoice.ts")).toBe("/tmp/ws/ invoice.ts");
    expect(workspacePathsEqual("/tmp/ws/invoice.ts", "/tmp/ws/invoice.ts ")).toBe(false);
    expect(workspaceFilePathsEqual("invoice.ts", "invoice.ts ", "/tmp/ws")).toBe(false);
    expect(workspaceFilePathsEqual(" invoice.ts", "/tmp/ws/ invoice.ts", "/tmp/ws")).toBe(true);
    expect(workspaceFilePathsEqual("invoice.ts ", "/tmp/ws/invoice.ts ", "/tmp/ws")).toBe(true);
    expect(workspaceFilePathsEqual("SRC/App.ts ", "C:\\Projects\\Demo\\src\\app.ts ", "C:/Projects/Demo")).toBe(true);
    expect(workspacePathWithin("/tmp/ws/目录 /发票 .ts ", "/tmp/ws")).toBe(true);
  });

  it("W7FE4-04: normalizes file:// URIs and keeps 3+ leading slashes as case-sensitive POSIX paths", () => {
    expect(normalizeWorkspacePath("file:///workspace/app")).toBe("/workspace/app");
    expect(normalizeWorkspacePath("file:///C:/Repo/My%20File.ts")).toBe("C:/Repo/My File.ts");
    expect(workspaceFilePathsEqual("file:///workspace/app/src/a.ts", "src/a.ts", "file:///workspace/app")).toBe(true);
    expect(normalizeWorkspacePath("///Users/Dev/repo")).toBe("/Users/Dev/repo");
    expect(workspacePathsEqual("///Users/Dev/repo", "/users/dev/repo")).toBe(false);
  });
});
