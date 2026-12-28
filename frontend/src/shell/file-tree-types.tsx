import React from "react";

// ── Types ──────────────────────────────────────────────────────────────

export type GitStatus = "modified" | "added" | "untracked" | "deleted" | "staged" | "renamed";

export type ExplorerDensity = "compact" | "comfortable";

export type FileSearchResult = {
  path: string;
  name: string;
  score?: number;
  kind?: "file" | "folder";
};

export interface ContextMenuState {
  x: number;
  y: number;
  path: string;
  isDir: boolean;
  selectedPaths?: string[];
}

// ── Constants ──────────────────────────────────────────────────────────

export const ROW_HEIGHT: Record<ExplorerDensity, number> = {
  compact: 22,
  comfortable: 26,
};

export const HIDDEN_TREE_NAMES = new Set([
  ".git",
  ".playwright-mcp",
  ".pytest_cache",
  ".tmp",
  "test-results",
  "node_modules",
  "__pycache__",
  "dist",
  "build",
]);

export const GIT_STATUS_COLOR: Record<GitStatus, string> = {
  modified: "var(--state-warning)",
  added: "var(--state-success)",
  untracked: "var(--text-muted)",
  deleted: "var(--state-danger)",
  staged: "var(--state-info)",
  renamed: "var(--state-info)",
};

export const GIT_STATUS_LABEL: Record<GitStatus, string> = {
  modified: "M",
  added: "A",
  untracked: "U",
  deleted: "D",
  staged: "S",
  renamed: "R",
};

export const GIT_STATUS_PRIORITY: Record<GitStatus, number> = {
  deleted: 5,
  modified: 4,
  renamed: 3,
  staged: 3,
  added: 2,
  untracked: 1,
};

// ── Styles ─────────────────────────────────────────────────────────────

export const refreshBtn: React.CSSProperties = {
  background: "var(--surface-soft)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 6px)",
  padding: "4px 10px",
  fontSize: "var(--text-xs)",
  color: "var(--text-secondary)",
  cursor: "pointer",
};

export const fileTreeRootStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  display: "flex",
  flexDirection: "column",
  fontSize: "var(--text-sm)",
  background: "var(--mc-code-sidebar-bg, var(--surface-sidebar))",
  position: "relative",
};

export const fileTreeListStyle: React.CSSProperties = {
  flex: 1,
  minHeight: 0,
  overflowY: "auto",
  padding: "4px 0",
};

export const toolbarMenuWrapStyle: React.CSSProperties = {
  position: "relative",
  flexShrink: 0,
};

export const treeChevronStyle: React.CSSProperties = {
  width: 14,
  display: "inline-flex",
  justifyContent: "center",
  color: "var(--text-muted)",
  flexShrink: 0,
};

export const treeIconStyle: React.CSSProperties = {
  width: 16,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  flexShrink: 0,
};

export const gitBadgeStyle: React.CSSProperties = {
  minWidth: 14,
  height: 14,
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  fontSize: "11px",
  fontWeight: 600,
  letterSpacing: "0.01em",
  flexShrink: 0,
};

export const folderCountStyle: React.CSSProperties = {
  color: "var(--text-tertiary)",
  fontSize: "var(--text-3xs)",
  flexShrink: 0,
};

export const fileMetaStyle: React.CSSProperties = {
  color: "var(--text-tertiary)",
  fontSize: "var(--text-3xs)",
  flexShrink: 0,
};

export const fileTreeEmptyStyle: React.CSSProperties = {
  margin: 8,
  padding: "12px 10px",
  display: "grid",
  gap: 10,
  color: "var(--text-muted)",
  fontSize: "var(--text-xs)",
  lineHeight: 1.45,
  background: "var(--surface-page)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 6px)",
};

export const openWorkspaceButtonStyle: React.CSSProperties = {
  justifySelf: "start",
  height: 28,
  padding: "0 10px",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm, 6px)",
  background: "var(--surface-soft)",
  color: "var(--text-secondary)",
  cursor: "pointer",
  fontSize: "var(--text-xs)",
  fontWeight: "var(--fw-semibold)",
};

export const searchResultPathStyle: React.CSSProperties = {
  display: "block",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  color: "var(--text-muted)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-2xs)",
  lineHeight: "14px",
};
