/* @vitest-environment jsdom */
import { isValidElement } from "react";
import reactIcon from "@iconify-icons/material-icon-theme/react";
import cssIcon from "@iconify-icons/material-icon-theme/css";
import viteIcon from "@iconify-icons/material-icon-theme/vite";
import tableIcon from "@iconify-icons/material-icon-theme/table";
import settingsIcon from "@iconify-icons/material-icon-theme/settings";
import consoleIcon from "@iconify-icons/material-icon-theme/console";
import { describe, expect, it } from "vitest";

import {
  fileGlyphKind,
  fileIcon,
  folderIcon,
  hasLoadedDirectoryNode,
  isMissingWorkspaceError,
  isPathInsideTreeRoot,
  normalizeDesktopExpandedPaths,
} from "./file-tree-helpers";

describe("isMissingWorkspaceError", () => {
  it("recognizes explicit missing workspace errors", () => {
    expect(isMissingWorkspaceError(new Error("Workspace folder is missing: C:\\missing"))).toBe(true);
    expect(isMissingWorkspaceError(new Error("Path not found: src"))).toBe(true);
  });

  it("does not treat generic file tree loading failures as missing workspaces", () => {
    expect(isMissingWorkspaceError(new Error("Could not load file tree: API request failed."))).toBe(false);
  });
});

describe("fileIcon", () => {
  it("uses semantic vector glyphs for known file types", () => {
    const icon = fileIcon("notice-events.ts");

    expect(isValidElement(icon)).toBe(true);
    expect(isValidElement<{ className?: string; "data-file-kind"?: string }>(icon) ? icon.props.className : "").toContain("file-tree-file-icon");
    expect(isValidElement<{ className?: string; "data-file-kind"?: string }>(icon) ? icon.props["data-file-kind"] : "").toBe("code");
  });

  it("distinguishes documents from unknown files", () => {
    const document = fileIcon("LICENSE");
    const unknown = fileIcon("unknown.binary");

    expect(isValidElement<{ "data-file-kind"?: string }>(document) ? document.props["data-file-kind"] : undefined).toBe("document");
    expect(isValidElement<{ "data-file-kind"?: string }>(unknown) ? unknown.props["data-file-kind"] : undefined).toBe("generic");
  });
  it("classifies package/config/pdf/path basenames", () => {
    expect(fileGlyphKind("package.json")).toBe("package");
    expect(fileGlyphKind("tsconfig.json")).toBe("config");
    expect(fileGlyphKind("docs/manual.pdf")).toBe("pdf");
    expect(fileGlyphKind("src/components/Button.tsx")).toBe("code");
    expect(fileGlyphKind(".gitignore")).toBe("git");
  });

  it("honors custom size and className options", () => {
    const icon = fileIcon("styles.css", { size: 12, className: "custom-file-icon" });
    expect(isValidElement<{ width?: number; className?: string; "data-file-kind"?: string }>(icon) ? icon.props.width : undefined).toBe(12);
    expect(isValidElement<{ size?: number; className?: string; "data-file-kind"?: string }>(icon) ? icon.props.className : undefined).toContain("custom-file-icon");
    expect(isValidElement<{ size?: number; className?: string; "data-file-kind"?: string }>(icon) ? icon.props["data-file-kind"] : undefined).toBe("style");
  });

  it("uses the same official React, CSS and Vite glyphs for paths in every surface", () => {
    const iconData = (path: string) => {
      const icon = fileIcon(path);
      return isValidElement<{ icon?: unknown }>(icon) ? icon.props.icon : undefined;
    };
    expect(iconData("src/App.tsx")).toBe(reactIcon);
    expect(iconData("src/styles.css")).toBe(cssIcon);
    expect(iconData("vite.config.ts")).toBe(viteIcon);
    expect(iconData("data.csv")).toBe(tableIcon);
    expect(iconData(".env.local")).toBe(settingsIcon);
    expect(iconData("run.sh")).toBe(consoleIcon);
    const closed = folderIcon(false);
    const open = folderIcon(true);
    const folderPath = (node: unknown) => {
      if (!isValidElement<{ children?: unknown }>(node)) return "";
      const child = node.props.children;
      return isValidElement<{ d?: string }>(child) ? child.props.d ?? "" : "";
    };
    expect(isValidElement<{ "data-folder-state"?: string }>(closed) && closed.type === "svg").toBe(true);
    expect(isValidElement<{ "data-folder-state"?: string }>(open) && open.type === "svg").toBe(true);
    expect(isValidElement<{ "data-folder-state"?: string }>(closed) ? closed.props["data-folder-state"] : "").toBe("closed");
    expect(isValidElement<{ "data-folder-state"?: string }>(open) ? open.props["data-folder-state"] : "").toBe("open");
    expect(folderPath(closed)).toBeTruthy();
    expect(folderPath(open)).toBeTruthy();
    expect(folderPath(open)).not.toBe(folderPath(closed));
    const sizedFolder = folderIcon(false, 18, "styles/css");
    expect(isValidElement<{ width?: number; height?: number }>(sizedFolder) ? sizedFolder.props.width : 0).toBe(18);
    expect(isValidElement<{ width?: number; height?: number }>(sizedFolder) ? sizedFolder.props.height : 0).toBe(18);
  });
});

describe("normalizeDesktopExpandedPaths", () => {
  it("resolves persisted relative expanded folders against the active workspace", () => {
    const paths = normalizeDesktopExpandedPaths("C:\\Desktop\\MiniCode", new Set([
      "backend",
      "backend/tools",
      "C:\\Desktop\\MiniCode\\frontend",
    ]));

    expect(Array.from(paths).sort()).toEqual([
      "C:\\Desktop\\MiniCode\\frontend",
      "C:\\Desktop\\MiniCode/backend",
      "C:\\Desktop\\MiniCode/backend/tools",
    ].sort());
  });

  it("drops persisted expanded folders outside the active workspace", () => {
    const paths = normalizeDesktopExpandedPaths("C:\\Desktop\\temp", new Set([
      "apple-site",
      "..\\MiniCode",
      "C:\\Desktop\\MiniCode\\frontend",
      "C:\\Desktop\\temp\\valid",
    ]));

    expect(Array.from(paths).sort()).toEqual([
      "C:\\Desktop\\temp/apple-site",
      "C:\\Desktop\\temp\\valid",
    ].sort());
  });
});

describe("file tree path guards", () => {
  it("treats normalized traversal as outside the current root", () => {
    expect(isPathInsideTreeRoot("C:\\Desktop\\temp", "C:\\Desktop\\temp\\apple-site")).toBe(true);
    expect(isPathInsideTreeRoot("C:\\Desktop\\temp", "C:\\Desktop\\MiniCode")).toBe(false);
  });

  it("keeps POSIX workspace paths case-sensitive", () => {
    expect(isPathInsideTreeRoot("/tmp/Project", "/tmp/Project/src")).toBe(true);
    expect(isPathInsideTreeRoot("/tmp/Project", "/tmp/project/src")).toBe(false);
  });

  it("only considers directories already present in the loaded tree", () => {
    const tree = {
      name: "temp",
      path: "C:\\Desktop\\temp",
      is_dir: true,
      children: [
        { name: "existing", path: "C:\\Desktop\\temp\\existing", is_dir: true, children: [] },
        { name: "readme.md", path: "C:\\Desktop\\temp\\readme.md", is_dir: false },
      ],
    };

    expect(hasLoadedDirectoryNode(tree, "C:\\Desktop\\temp\\existing")).toBe(true);
    expect(hasLoadedDirectoryNode(tree, "C:\\Desktop\\temp\\missing")).toBe(false);
    expect(hasLoadedDirectoryNode(tree, "C:\\Desktop\\temp\\readme.md")).toBe(false);
  });
});
