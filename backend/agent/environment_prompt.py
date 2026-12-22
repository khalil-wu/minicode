"""Model context prepared through the captured Source execution attachments."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import logging
from typing import NamedTuple
from xml.sax.saxutils import escape, quoteattr

from backend.agent.environment_selection import FailedTurnEnvironment, StartingTurnEnvironment, TurnEnvironment
from backend.environments.errors import ExecutorError, ExecutorRpcError
from backend.permissions.environment_scope import executor_permission_profile
from backend.workspace.executor_paths import ExecutorPath
from backend.workspace.executor_service import not_found


logger = logging.getLogger(__name__)
MAX_CONCURRENT_ANCESTOR_PROBES = 256
PROJECT_DOC_BUDGET_GUIDANCE = (
    "Trim your project instructions to fit the budget. "
    "If you need to keep them all, increase `project_doc_max_bytes`."
)


@dataclass(frozen=True)
class EnvironmentProjectInstructions:
    text: str
    directory: str | None = None
    warnings: tuple[str, ...] = ()
    sources: tuple[str, ...] = ()


class ProjectInstructionSettings(NamedTuple):
    markers: tuple[str, ...] | None
    fallbacks: tuple[str, ...]
    max_bytes: int | None
    trusted: bool


def project_instruction_settings(config: dict | None) -> ProjectInstructionSettings:
    snapshot = config if isinstance(config, dict) else {}
    raw_markers = snapshot.get("project_root_markers")
    next_markers = (
        tuple(str(value) for value in raw_markers if isinstance(value, str))
        if isinstance(raw_markers, list)
        else None
    )
    raw_fallbacks = snapshot.get("project_doc_fallback_filenames")
    next_fallbacks = (
        tuple(str(value) for value in raw_fallbacks if isinstance(value, str))
        if isinstance(raw_fallbacks, list)
        else ()
    )
    raw_max_bytes = snapshot.get("project_doc_max_bytes")
    try:
        next_max_bytes = (
            max(0, int(raw_max_bytes)) if raw_max_bytes is not None else None
        )
    except (TypeError, ValueError):
        next_max_bytes = None
    raw_trusted = snapshot.get("project_trusted")
    next_trusted = True if raw_trusted is None else bool(raw_trusted)

    return ProjectInstructionSettings(next_markers, next_fallbacks, next_max_bytes, next_trusted)


class ThreadInstructionCache:
    """Codex 37103d7f agents_md_manager.rs. Retain applied instructions, never executor leases."""

    def __init__(self):
        self._refresh_lock = asyncio.Lock()
        self._project_key = None
        self._project = EnvironmentProjectInstructions("")
        self.sources: tuple[str, ...] = ()

    async def refresh(self, snapshot, settings: ProjectInstructionSettings, *, hook_manager=None,
                      load_reason="session_start") -> tuple[str, EnvironmentProjectInstructions]:
        from backend.agent.instruction_discovery import load_project_guideline_bundle
        from backend.async_cleanup import to_thread_cancel_safe

        async with self._refresh_lock:
            markers, fallbacks, budget, trusted = settings
            ready = snapshot.turn_environments() if snapshot is not None else ()
            key = (tuple(item.selection for item in ready), settings)
            reload_project = self._project_key != key
            if reload_project:
                # A cancelled or failed refresh must not retain files after a
                # change of environment, trust, permissions or byte budget.
                self.sources = ()
                self._project_key = None
                self._project = EnvironmentProjectInstructions("")
            user = await to_thread_cancel_safe(
                load_project_guideline_bundle, None, hook_manager=hook_manager, load_reason=load_reason,
            )
            if reload_project and ready and trusted:
                self._project = await load_environment_project_instructions(
                    snapshot, project_root_markers=markers, fallback_filenames=fallbacks,
                    max_bytes=budget if budget is not None else 32 * 1024, project_trusted=True,
                )
            self._project_key = key
            self.sources = tuple(str(block.path) for block in user.blocks) + self._project.sources
            return user.rendered_markdown, self._project


ENVIRONMENTS_INSTRUCTIONS = """<environments_instructions>
## Execution environments
Execution environments are separate machines or workspaces with their own files, shell, and installed capabilities. `<environment_context>` lists the environments selected for this task.

An environment marked `starting` is not yet usable. Its files, commands, AGENTS.md instructions, skills, plugins, and MCP tools may become available when startup completes.

Wait only when the current task needs that environment. Continue using tools that are already available for unrelated work.
</environments_instructions>"""


def _xml_text(value: str) -> str:
    """environment_context.rs::push_xml_escaped_text, including quotes in text."""
    return escape(value, {'"': "&quot;", "'": "&apos;"})


def _xml_attribute(value: str) -> str:
    return '"' + _xml_text(value) + '"'


def _filesystem(environment) -> str:
    scope = environment.permission_scope
    profile = executor_permission_profile(scope.permission_profile)
    roots = "".join(f"<root>{_xml_text(ExecutorPath.parse(root).native)}</root>" for root in scope.workspace_root_uris)
    filesystem = profile.get("file_system")
    kind = profile["type"]
    if filesystem is None:
        body = '<file_system type="unrestricted" />' if kind == "disabled" else '<file_system type="external" />'
    elif filesystem["type"] == "unrestricted":
        body = '<file_system type="unrestricted" />'
    else:
        entries = []
        special_names = {"root": ":root", "minimal": ":minimal", "project_roots": ":workspace_roots",
            "tmpdir": ":tmpdir", "slash_tmp": ":slash_tmp"}
        for entry in filesystem["entries"]:
            selector = entry["path"]
            access = entry["access"]
            deny = ' escalatable="false"' if access == "deny" else ""
            if selector["type"] == "special" and selector["value"]["kind"] == "project_roots":
                for root_uri in scope.workspace_root_uris:
                    root = ExecutorPath.parse(root_uri)
                    subpath = selector["value"].get("subpath")
                    if subpath is not None:
                        root = root.joinpath(subpath)
                    entries.append(f'<entry access={_xml_attribute(access)}{deny}><path>{_xml_text(root.native)}</path></entry>')
                continue
            if selector["type"] == "path":
                path = f"<path>{_xml_text(ExecutorPath.parse(selector['path']).native)}</path>"
            elif selector["type"] == "glob_pattern":
                path = f"<glob>{_xml_text(selector['pattern'])}</glob>"
            else:
                special = selector["value"]
                value = special["path"] if special["kind"] == "unknown" else special_names[special["kind"]]
                if special.get("subpath"):
                    value += "/" + special["subpath"]
                path = f"<special>{_xml_text(value)}</special>"
            entries.append(f'<entry access={_xml_attribute(access)}{deny}>{path}</entry>')
        depth = filesystem.get("glob_scan_max_depth")
        scan = f' glob_scan_max_depth="{depth}"' if depth is not None else ""
        body = (f'<file_system type="restricted"{scan}>' + "".join(dict.fromkeys(entries)) + "</file_system>"
            if entries or depth is not None else '<file_system type="restricted" />')
    return ("  <filesystem>" + (f"<workspace_roots>{roots}</workspace_roots>" if roots else "")
        + f'<permission_profile type={_xml_attribute(kind)}>{body}</permission_profile></filesystem>')


def extract_network_domains(policy: dict | None) -> tuple[list[str], list[str]] | None:
    """Extract sorted (allowed, denied) domains from effectivePolicy or config constraints."""
    if not isinstance(policy, dict):
        return None
    if policy.get("enabled") is False:
        return None
    allowed: list[str] = []
    denied: list[str] = []
    raw_domains = policy.get("domains")
    if isinstance(raw_domains, dict):
        for domain, decision in sorted(raw_domains.items()):
            clean = str(domain or "").strip()
            if not clean:
                continue
            verdict = str(decision or "").strip().lower()
            if verdict == "allow":
                allowed.append(clean)
            elif verdict == "deny":
                denied.append(clean)
    for key, target in (
        ("allowed_domains", allowed),
        ("allowedDomains", allowed),
        ("denied_domains", denied),
        ("deniedDomains", denied),
    ):
        values = policy.get(key)
        if isinstance(values, (list, tuple)):
            for item in values:
                clean = str(item or "").strip()
                if clean and clean not in target:
                    target.append(clean)
    if not allowed and not denied and not policy.get("enabled") and not policy.get("requiresProxy"):
        return None
    return allowed, denied


def render_network_context(
    allowed_domains: list[str] | tuple[str, ...] = (),
    denied_domains: list[str] | tuple[str, ...] = (),
) -> str:
    """Render Codex NetworkContext XML (environment_context.rs:226-242)."""
    parts = ['<network enabled="true">']
    if allowed_domains:
        parts.append(f"<allowed>{','.join(allowed_domains)}</allowed>")
    if denied_domains:
        parts.append(f"<denied>{','.join(denied_domains)}</denied>")
    parts.append("</network>")
    return "".join(parts)


def format_environment_subagents(entries: list | tuple, *, v2: bool = False) -> str:
    """Format active child subagents matching Codex world_state/environment.rs:573-590."""
    max_agents = 8
    max_bytes = 1024
    lines: list[str] = []
    rendered_bytes = len("  <subagents>\n  </subagents>\n".encode("utf-8"))
    for entry in entries:
        if len(lines) >= max_agents:
            break
        if isinstance(entry, str):
            line = entry.strip()
        elif isinstance(entry, dict):
            path = str(entry.get("agent_path") or entry.get("path") or "").strip()
            ref = str(entry.get("name") or entry.get("id") or path).strip()
            nickname = str(entry.get("nickname") or "").strip()
            if v2 and path:
                line = f'<agent name={quoteattr(path)} />'
            elif ref:
                line = f"- {ref}: {nickname}" if nickname else f"- {ref}"
            else:
                line = ""
        else:
            line = str(entry or "").strip()
        if not line:
            continue
        line_bytes = len(f"    {line}\n".encode("utf-8"))
        if rendered_bytes + line_bytes <= max_bytes:
            rendered_bytes += line_bytes
            lines.append(line)
    return "\n".join(lines)


def _snapshot_environment_entry(item, *, is_primary: bool, error_budget_ref: list[int]) -> dict:
    entry: dict = {
        "cwd": ExecutorPath.parse(item.selection.cwd).native,
        "status": "available",
        "shell": None,
        "error": None,
        "is_primary": is_primary,
    }
    if isinstance(item, StartingTurnEnvironment):
        entry["status"] = "starting"
    elif isinstance(item, FailedTurnEnvironment):
        entry["status"] = "failed"
        detail = item.error.encode("utf-8")[:min(256, error_budget_ref[0])].decode("utf-8", errors="ignore")
        error_budget_ref[0] -= len(detail.encode("utf-8"))
        entry["error"] = detail or None
    elif isinstance(item, TurnEnvironment):
        shell = item.shell
        if shell is not None:
            entry["shell"] = shell["name"]
    return entry


def build_turn_environment_state(
    snapshot,
    *,
    current_date: str | None = None,
    timezone: str | None = None,
    shell_version: str | None = None,
    include_time: bool = True,
    network: dict | None = None,
    subagents: str | None = None,
) -> dict:
    """Build comparable EnvironmentsSnapshot matching Codex world_state/environment.rs:122-145."""
    primary = snapshot.primary()
    entries = sorted(snapshot.environments, key=lambda item: item.selection.environment_id)
    error_budget_ref = [512]
    env_map = {}
    multi = len(entries) > 1
    for item in entries:
        env_map[item.selection.environment_id] = _snapshot_environment_entry(
            item,
            is_primary=(multi and item is primary),
            error_budget_ref=error_budget_ref,
        )
    domains = extract_network_domains(network)
    network_rendered = render_network_context(domains[0], domains[1]) if domains is not None else None
    filesystem_rendered = _filesystem(primary) if primary is not None else None
    clean_subagents = str(subagents or "").strip() or None
    return {
        "mode": "turn_environments",
        "environments": env_map,
        "shell_version": shell_version,
        "current_date": current_date if include_time else None,
        "timezone": timezone if include_time else None,
        "network": network_rendered,
        "filesystem": filesystem_rendered,
        "subagents": clean_subagents,
    }


def render_environment_context(
    snapshot,
    *,
    current_date: str | None,
    timezone: str | None,
    shell_version: str | None = None,
    include_time: bool = True,
    network: dict | None = None,
    subagents: str | None = None,
    previous_state: dict | None = None,
) -> str:
    """Render full or incremental <environment_context> matching Codex world_state/environment.rs."""
    current = build_turn_environment_state(
        snapshot,
        current_date=current_date,
        timezone=timezone,
        shell_version=shell_version,
        include_time=include_time,
        network=network,
        subagents=subagents,
    )
    prev = previous_state if isinstance(previous_state, dict) and previous_state.get("mode") == "turn_environments" else None
    prev_envs = (prev.get("environments") or {}) if prev is not None else {}
    cur_envs = current["environments"]
    shell_version_added = current["shell_version"] is not None and (prev is None or prev.get("shell_version") is None)
    shell_version_removed = prev is not None and current["shell_version"] is None and prev.get("shell_version") is not None
    current_date_removed = prev is not None and current["current_date"] is None and prev.get("current_date") is not None
    turn_values_changed = prev is None or (
        current["shell_version"] != prev.get("shell_version")
        or current["current_date"] != prev.get("current_date")
        or current["timezone"] != prev.get("timezone")
        or current["network"] != prev.get("network")
        or current["filesystem"] != prev.get("filesystem")
        or current["subagents"] != prev.get("subagents")
    )
    multiple_envs = len(cur_envs) > 1
    prev_multiple_envs = len(prev_envs) > 1
    updates: dict[str, dict | None] = {}
    for env_id, env_data in cur_envs.items():
        if prev is None or env_id not in prev_envs:
            updates[env_id] = env_data
            continue
        old_data = prev_envs[env_id]
        same_shell = (
            env_data.get("shell") is None
            or old_data.get("shell") is None
            or env_data.get("shell") == old_data.get("shell")
        )
        same_value = (
            env_data.get("cwd") == old_data.get("cwd")
            and env_data.get("status") == old_data.get("status")
            and env_data.get("error") == old_data.get("error")
            and env_data.get("is_primary") == old_data.get("is_primary")
            and same_shell
        )
        if (
            multiple_envs != prev_multiple_envs
            or (shell_version_added and old_data.get("shell") is None)
            or not same_value
        ):
            updates[env_id] = env_data
    for old_id in sorted(prev_envs):
        if old_id not in cur_envs:
            updates[old_id] = None
    if prev is not None and not updates and not turn_values_changed:
        return ""
    legacy = (
        len(cur_envs) == 1
        and all(v.get("status") == "available" for v in cur_envs.values())
        and all(v is not None for v in updates.values())
    )
    include_primary = multiple_envs or prev_multiple_envs
    lines = ["<environment_context>"]
    if not legacy and updates:
        lines.append("  <environments>")
    for env_id in sorted(updates):
        env_data = updates[env_id]
        if env_data is None:
            lines.append(f'    <environment id={_xml_attribute(env_id)} status="unavailable" />')
            continue
        indent = "  " if legacy else "      "
        if not legacy:
            selected = f' primary="{str(bool(env_data.get("is_primary"))).lower()}"' if include_primary else ""
            lines.append(f'    <environment id={_xml_attribute(env_id)}{selected}>')
        lines.append(f"{indent}<cwd>{_xml_text(str(env_data.get('cwd') or ''))}</cwd>")
        status = env_data.get("status")
        if status == "starting":
            lines.append(f"{indent}<status>starting</status>")
        elif status == "failed":
            lines.append(f"{indent}<status>failed</status>")
            if env_data.get("error"):
                lines.append(f"{indent}<error>{_xml_text(str(env_data['error']))}</error>")
        else:
            if env_data.get("shell"):
                lines.append(f"{indent}<shell>{_xml_text(str(env_data['shell']))}</shell>")
        if not legacy:
            lines.append("    </environment>")
    if not legacy and updates:
        lines.append("  </environments>")
    if shell_version_removed:
        lines.append('  <shell_version status="unavailable" />')
    elif current["shell_version"] is not None:
        lines.append(f"  <shell_version>{_xml_text(str(current['shell_version']))}</shell_version>")
    if current_date_removed:
        lines.append('  <current_date status="unavailable" />')
    elif current["current_date"] is not None:
        lines.append(f"  <current_date>{_xml_text(str(current['current_date']))}</current_date>")
    if current["timezone"] is not None:
        lines.append(f"  <timezone>{_xml_text(str(current['timezone']))}</timezone>")
    if current["network"] is not None:
        lines.append(f"  {current['network']}")
    if current["filesystem"] is not None:
        lines.append(current["filesystem"])
    if current["subagents"]:
        lines.append("  <subagents>")
        for sub_line in str(current["subagents"]).splitlines():
            lines.append(f"    {sub_line}")
        lines.append("  </subagents>")
    lines.append("</environment_context>")
    return "\n".join(lines)


async def load_environment_project_instructions(snapshot, *, project_root_markers=None,
        fallback_filenames=(), max_bytes=32 * 1024, project_trusted: bool = True) -> EnvironmentProjectInstructions:
    """agents_md.rs: ready environments, override-first discovery, shared budget."""
    if not project_trusted or max_bytes <= 0:
        return EnvironmentProjectInstructions("")
    remaining = max_bytes
    documents = []
    sources: list[str] = []
    warnings: list[str] = []
    markers = (".git",) if project_root_markers is None else project_root_markers
    for environment in snapshot.turn_environments():
        if remaining == 0:
            warnings.append(
                f"The {max_bytes}-byte project instruction budget was exhausted before checking "
                f"environment `{environment.selection.environment_id}` or any later environments. "
                f"{PROJECT_DOC_BUDGET_GUIDANCE}"
            )
            break
        environment_remaining = remaining
        scope = environment.permission_scope
        filesystem = environment.environment.filesystem
        sandbox = None if scope.has_full_disk_read_access() else scope.sandbox_context()
        cwd = ExecutorPath.parse(environment.selection.cwd, platform_os=scope.platform_os)
        names = ["AGENTS.override.md", "AGENTS.md"]
        for name in fallback_filenames:
            if (not name or name in {".", ".."} or any(char in name for char in ("/", "\0"))
                    or cwd.convention == "windows" and any(char in name for char in ("\\", ":"))):
                continue
            if name not in names:
                names.append(name)
        try:
            directories, cursor, root = [cwd], cwd, None
            while markers:
                for marker in markers:
                    try:
                        await filesystem.get_metadata(cursor.joinpath(marker).uri, sandbox=sandbox)
                        root = cursor
                        break
                    except (OSError, ExecutorRpcError):
                        continue  # Source FindUpErrorPolicy::Ignore only governs root-marker probes.
                if root is not None or cursor.parent == cursor:
                    break
                cursor = cursor.parent
                directories.append(cursor)
            directories = list(reversed(directories)) if root is not None else [cwd]
            semaphore = asyncio.Semaphore(MAX_CONCURRENT_ANCESTOR_PROBES)

            async def probe_directory(directory: ExecutorPath) -> ExecutorPath | None:
                async with semaphore:
                    for name in names:
                        candidate = directory.joinpath(name)
                        try:
                            metadata = await filesystem.get_metadata(candidate.uri, sandbox=sandbox)
                        except (OSError, ExecutorRpcError) as error:
                            if not_found(error):
                                continue
                            raise
                        if metadata["isFile"]:
                            return candidate
                    return None

            probe_tasks = [asyncio.create_task(probe_directory(directory)) for directory in directories]
            try:
                probed = await asyncio.gather(*probe_tasks)
            except BaseException:
                for task in probe_tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*probe_tasks, return_exceptions=True)
                raise
            paths = [candidate for candidate in probed if candidate is not None]
            entries = []
            paths_read: list[str] = []
            for path in paths:
                if environment_remaining == 0:
                    warnings.append(
                        f"Skipped project instructions in environment `{environment.selection.environment_id}` "
                        f"starting at `{path.native}` because the {max_bytes}-byte budget was exhausted. "
                        f"{PROJECT_DOC_BUDGET_GUIDANCE}"
                    )
                    break
                try:
                    data = await filesystem.read_file(path.uri, sandbox=sandbox)
                except (OSError, ExecutorRpcError) as error:
                    if not_found(error):
                        continue
                    raise
                size = len(data)
                if size > environment_remaining:
                    data = data[:environment_remaining]
                    warnings.append(
                        f"Loaded only {environment_remaining} of {size} bytes from `{path.native}` "
                        f"in environment `{environment.selection.environment_id}` under the "
                        f"{max_bytes}-byte project instruction budget. {PROJECT_DOC_BUDGET_GUIDANCE}"
                    )
                    logger.warning(
                        "project doc exceeds remaining budget; truncating %s to %d of %d bytes",
                        path.native,
                        environment_remaining,
                        size,
                    )
                text = data.decode("utf-8", errors="replace")
                if text.strip():
                    entries.append(text)
                    paths_read.append(path.native)
                    environment_remaining -= len(data)
            if entries:
                sources.extend(paths_read)
                documents.append((environment.selection.environment_id, cwd.native, "\n\n".join(entries)))
                remaining = max(0, remaining - sum(len(entry.encode("utf-8")) for entry in entries))
        except (OSError, ExecutorRpcError) as error:
            if sandbox is not None:
                raise
            logger.error("error trying to find AGENTS.md docs in environment `%s`: %s", environment.selection.environment_id, error)
    warning_tuple = tuple(warnings)
    if len(documents) < 2:
        return (
            EnvironmentProjectInstructions(documents[0][2], documents[0][1], warnings=warning_tuple, sources=tuple(sources))
            if documents
            else EnvironmentProjectInstructions("", warnings=warning_tuple)
        )
    return EnvironmentProjectInstructions(
        "\n\n".join(f"for `{identity}` with root {cwd}\n\n{text}" for identity, cwd, text in documents),
        warnings=warning_tuple, sources=tuple(sources),
    )


async def build_environment_git_status(context) -> str:
    from backend.agent.prompting import _format_git_status_context
    from backend.workspace.executor_git import run_executor_git_metadata
    from backend.workspace.executor_service import ExecutorWorkspaceService

    async with ExecutorWorkspaceService(context) as service:
        async def git(*args):
            from backend.async_cleanup import retain_cleanup_task

            operation = asyncio.create_task(run_executor_git_metadata(service, args))
            retain_cleanup_task(operation, context.pending_cleanup_tasks)
            if context.run_context.retain_model is not None:
                context.run_context.retain_model(context.llm, operation)
            result = await operation
            return result.stdout.decode("utf-8", errors="replace").strip() if result.returncode == 0 else None

        try:
            if await git("rev-parse", "--is-inside-work-tree") != "true":
                return ""
            branch, head, user, status, log = await asyncio.gather(git("branch", "--show-current"),
                git("symbolic-ref", "refs/remotes/origin/HEAD"), git("config", "user.name"),
                git("status", "--short"), git("log", "--oneline", "-n", "5"))
        except (OSError, TimeoutError, ExecutorError) as error:
            logger.warning("Git prompt snapshot unavailable in environment `%s`: %s", context.environment_id, error)
            return f"The Git status snapshot is unavailable for execution environment `{context.environment_id}`: {error}"
        if status is None:
            return ""
        return _format_git_status_context(branch=branch or "", main_branch=head.rsplit("/", 1)[-1] if head else "main",
            user_name=user or "", status=status, log=log or "")
