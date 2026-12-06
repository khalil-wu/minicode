---
name: plugin-creator
title: 插件创建器
description: Scaffold, structure, validate, and package a MiniCode or Codex-compatible plugin with a compliant manifest (.minicode-plugin/plugin.json or .codex-plugin/plugin.json), optional marketplace.json, skills, hooks, and MCP server configuration.
metadata:
  short-description: Scaffold, validate, and package a MiniCode plugin
---

# Plugin Creator

Design, scaffold, validate, and package reviewable local plugins for MiniCode (and Codex-compatible plugin directories).

## Core Principles

- **Local-first and reviewable.** Create self-contained plugin directories whose files, manifests, skills, hooks, and MCP configs can be inspected cleanly before import. Never auto-install remote marketplace packages or silently mutate other tools' global directories.
- **Fail-closed path safety.** Every manifest, asset, skill directory, hook config, and MCP config must live inside the plugin root. Reject `..` parent traversal, absolute paths, and symbolic links that escape the plugin root.
- **Include only what the plugin needs.** Do not scaffold empty `hooks/`, unused `.mcp.json`, or placeholder skills unless the user's workflow actually uses them.

## Supported Plugin Layouts

MiniCode discovers plugin manifests fail-closed without following symlinks in this order:

1. **Standard manifest directory (recommended for MiniCode)**:
   - `.minicode-plugin/plugin.json` (canonical MiniCode layout)
   - `.codex-plugin/plugin.json` (Codex-compatible layout; also supported `.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`)
2. **Root Agent Plugin manifest**:
   - `plugin.json` at the plugin root declaring an Agent Plugins `$schema` prefix.

Typical directory layout:

```text
my-plugin/
|-- .minicode-plugin/
|   `-- plugin.json          # Required plugin manifest (or .codex-plugin/plugin.json)
|-- skills/                  # Optional bundled Agent Skills
|   `-- my-skill/
|       |-- SKILL.md
|       `-- agents/openai.yaml
|-- hooks/                   # Optional lifecycle hooks
|   `-- hooks.json
|-- .mcp.json                # Optional MCP server definitions
`-- assets/                  # Optional plugin icons / logos
    |-- logo.svg
    `-- composer-icon.svg
```

## `plugin.json` Manifest Schema

Required and commonly used fields:

```json
{
  "name": "my-plugin",
  "version": "0.1.0",
  "description": "Concise description of what this plugin provides.",
  "author": {
    "name": "Author or Team"
  },
  "license": "MIT",
  "skills": "./skills/",
  "hooks": "./hooks/hooks.json",
  "mcpServers": "./.mcp.json",
  "interface": {
    "displayName": "My Plugin",
    "shortDescription": "Short summary shown in MiniCode's Plugins UI",
    "category": "Developer Tools",
    "logo": "./assets/logo.svg",
    "composerIcon": "./assets/composer-icon.svg"
  }
}
```

### Field Rules

- `name` (required): lowercase identifier matching `^[a-z0-9][a-z0-9._-]*$` (1-64 chars, no `..`, no path separators).
- `version` (recommended, SemVer string): e.g. `"0.1.0"`.
- `description` (required): concise non-empty string describing capabilities and scope.
- `skills` (optional): relative path (or list of relative paths) to a directory containing skill folders with `SKILL.md`. Defaults to `./skills/` when present.
- `hooks` (optional): relative path to a JSON file (such as `./hooks/hooks.json`) or inline hooks object. Hook commands must be explicit and auditable; avoid hidden network calls or destructive shell commands.
- `mcpServers` / `mcp_servers` (optional): relative path to `.mcp.json` or inline server map `{ "<server-name>": { "transport" | "command" | "url", ... } }`. Never hardcode secrets or API tokens in manifests; reference environment variables instead.
- `interface` (optional): UI metadata (`displayName`, `shortDescription`, `developerName`, `category`, `logo`, `logoDark`, `composerIcon`, `defaultPrompt`). All icon paths must be relative paths inside the plugin root.

## Local Marketplace Packaging (`marketplace.json`)

When packaging one or more plugins into a local marketplace directory (for example `.agents/plugins/marketplace.json` or `.minicode-plugin/marketplace.json`):

```json
{
  "name": "my-local-marketplace",
  "owner": {
    "name": "Team Name"
  },
  "plugins": [
    {
      "name": "my-plugin",
      "source": {
        "source": "local",
        "path": "./plugins/my-plugin"
      },
      "policy": {
        "installation": "AVAILABLE",
        "authentication": "ON_INSTALL"
      },
      "category": "Developer Tools"
    }
  ]
}
```

Ensure every local `source.path` stays inside the marketplace root and resolves to a directory containing a valid plugin manifest.

## Bundled Skills Inside a Plugin

- Place each skill under `skills/<skill-name>/SKILL.md` with valid YAML frontmatter (`name` and `description`).
- Add `agents/openai.yaml` when custom UI metadata, icons, `default_prompt`, MCP dependencies, or `policy.allow_implicit_invocation: false` are needed.
- Plugin skills may reference icons under their own skill directory (`./assets/...`) or the plugin's shared `assets/` directory.

## Validation Workflow

Always validate a plugin before importing or handing it off:

```bash
python3 scripts/validate_plugin.py <path/to/plugin-dir>
```

If the plugin is part of a marketplace repository, also validate its marketplace manifest:

```bash
python3 scripts/validate_plugin.py <path/to/plugin-dir> --marketplace <path/to/marketplace.json>
```

The validator checks:

1. Fail-closed manifest discovery (`.minicode-plugin/plugin.json`, `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`, or root Agent Plugin `plugin.json`) with symlink rejection.
2. Required manifest fields (`name`, `description`), identifier syntax, SemVer format, and relative path containment.
3. All declared or bundled `skills/` (`SKILL.md` YAML frontmatter, optional `agents/openai.yaml`, icon path safety).
4. Optional `hooks` JSON schema and entry structure.
5. Optional `.mcp.json` / `mcpServers` schema (transport/command/url validation).
6. Optional `marketplace.json` structure and local `source.path` resolution.

A valid plugin prints:

```text
Plugin validation passed: <resolved-plugin-path>
```

Fix every reported `[ERROR]` and re-run `scripts/validate_plugin.py` until validation exits with status `0`.
