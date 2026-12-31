import type { Tab } from "../overlays/settings-shared";

// Codex 26.1218.102019 settings section registry (182679.3d3ec8027c.js)
// mapped onto MiniCode's Settings tabs. Codex routes /settings/<slug> and
// minicode://settings/<slug> deep links both resolve through this table.
export const CODEX_SETTINGS_SLUG_TABS: Readonly<Record<string, Tab>> = {
  "general-settings": "general",
  general: "general",
  notifications: "notifications",
  appearance: "appearance",
  accessibility: "appearance",
  voice: "voice",
  agent: "config",
  config: "config",
  personalization: "personalization",
  "keyboard-shortcuts": "shortcuts",
  shortcuts: "shortcuts",
  "hooks-settings": "hooks",
  hooks: "hooks",
  "git-settings": "workspaceGit",
  "local-environments": "advanced",
  environments: "advanced",
  worktrees: "worktrees",
  "plugins-settings": "plugins",
  plugins: "plugins",
  "mcp-settings": "connectors",
  "mcp-servers": "connectors",
  mcp: "connectors",
  connectors: "connectors",
  "skills-settings": "skills",
  skills: "skills",
  "archived-chats": "archived",
  "data-controls": "archived",
  archived: "archived",
  "file-type-handlers": "fileTypeHandlers",
  "browser-use": "browser",
  browser: "browser",
  "computer-use": "computerUse",
  "code-review": "codeReview",
  connections: "connections",
  appshots: "appshots",
  pets: "pets",
  import: "import",
  storage: "storage",
  marketplace: "marketplace",
  provider: "provider",
  models: "provider",
  account: "provider",
  "open-source-licenses": "general",
};

export function settingsTabForCodexSlug(raw: string | null | undefined): Tab | undefined {
  const key = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return key ? CODEX_SETTINGS_SLUG_TABS[key] : undefined;
}
