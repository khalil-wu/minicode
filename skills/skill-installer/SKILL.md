---
name: skill-installer
title: 技能安装器
description: Install MiniCode/Codex skills into ${MINICODE_HOME:-~/.minicode}/skills from a curated list or a GitHub repo path. Use when a user asks to list installable skills, install a curated skill, or install a skill from another repo (including private repos).
metadata:
  short-description: Install curated skills from openai/skills or other repos
---

# Skill Installer

Helps install skills into `${MINICODE_HOME:-$HOME/.minicode}/skills`. By default curated skills come from `https://github.com/openai/skills/tree/main/skills/.curated`, and users can also provide other locations. Experimental skills live in `https://github.com/openai/skills/tree/main/skills/.experimental` and can be installed the same way.

Use the helper scripts based on the task:
- List skills when the user asks what is available, or if the user uses this skill without specifying what to do. Default listing is `.curated`, and you can pass `--path skills/.experimental` when they ask about experimental skills.
- Install from the curated list when the user provides a skill name.
- Install from another repo when the user provides a GitHub repo/path (including private repos).

Install skills with the helper scripts.

## Communication

When listing skills, output approximately as follows, depending on the context of the user's request. If they ask about experimental skills, list from `.experimental` instead of `.curated` and label the source accordingly:

```text
Skills from {repo}:
1. skill-1
2. skill-2 (already installed)
3. ...
Which ones would you like installed?
```

After installing a skill, tell the user it will be available on their next turn.

## Scripts

All of these scripts use network access, so when running in a sandbox request escalation when running them.

- `python3 scripts/list-skills.py` (prints skills list with installed annotations)
- `python3 scripts/list-skills.py --format json`
- Example (experimental list): `python3 scripts/list-skills.py --path skills/.experimental`
- `python3 scripts/install-skill-from-github.py --repo <owner>/<repo> --path <path/to/skill> [<path/to/skill> ...]`
- `python3 scripts/install-skill-from-github.py --url https://github.com/<owner>/<repo>/tree/<ref>/<path>`
- Example (experimental skill): `python3 scripts/install-skill-from-github.py --repo openai/skills --path skills/.experimental/<skill-name>`

## Behavior and Options

- Defaults to direct archive download for public GitHub repos.
- If download fails with auth/permission errors (`HTTP 401`/`403`/`404`), falls back to `git` sparse checkout.
- Aborts if the destination skill directory already exists.
- Installs into `${MINICODE_HOME:-$HOME/.minicode}/skills/<skill-name>` (also honors `MINICODE_CONFIG_DIR` when `MINICODE_HOME` is unset, or explicit `--dest <path>`).
- Multiple `--path` values install multiple skills in one run, each named from the path basename unless `--name` is supplied.
- Options: `--ref <ref>` (default `main`), `--dest <path>`, `--name <skill-name>`, `--method auto|download|git`.

## Notes

- Curated listing is fetched from `https://github.com/openai/skills/tree/main/skills/.curated` via the GitHub API. If it is unavailable, explain the error and exit.
- Private GitHub repos can be accessed via existing git credentials or optional `GITHUB_TOKEN`/`GH_TOKEN` for download.
- Git fallback tries HTTPS first, then SSH.
- Built-in system skills (`skill-creator`, `plugin-creator`, `code-review`, `verify`, `imagegen`, `browser`, `skill-installer`) and the bundled `hatch-pet` skill are already preinstalled in MiniCode; explain this rather than overwriting them with conflicting external copies.
- Installed annotations come from `${MINICODE_HOME:-$HOME/.minicode}/skills` (or `--dest`).
