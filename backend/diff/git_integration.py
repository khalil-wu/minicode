"""Git diff integration — structured diff from working tree and staging area."""

from __future__ import annotations

import asyncio
import re
import sys
from collections import Counter, defaultdict
from contextlib import asynccontextmanager
from dataclasses import replace
from dataclasses import dataclass, field
from uuid import uuid4

from backend.runtime_env import detect_fsmonitor_override_async, sanitized_git_env
from backend.subprocesses import communicate, spawn_exec


class GitCommandError(RuntimeError):
    """A git command did not produce a trustworthy result."""

    def __init__(self, args: tuple[str, ...], exit_code: int | None, stderr: str):
        self.args_list = args
        self.exit_code = exit_code
        self.stderr = stderr.strip()
        command = "git " + " ".join(args)
        detail = self.stderr or "git exited without diagnostic output"
        super().__init__(f"{command} failed (exit={exit_code}): {detail}")


@dataclass
class FileDiff:
    path: str
    patch: str
    additions: int = 0
    deletions: int = 0
    is_binary: bool = False
    old_path: str | None = None
    status: str = "M"
    old_mode: str = "000000"
    new_mode: str = "000000"
    old_oid: str | None = None
    new_oid: str | None = None
    revision: str = ""


@dataclass
class StructuredDiff:
    files: list[FileDiff] = field(default_factory=list)
    total_additions: int = 0
    total_deletions: int = 0
    raw: str = ""


_DIFF_HEADER_RE = re.compile(r"^diff --(?:git|cc|combined) .+$", re.MULTILINE)
_BINARY_RE = re.compile(r"^Binary files", re.MULTILINE)
_INDEX_RE = re.compile(r"^index ([0-9a-f]+)\.\.([0-9a-f]+)(?: [0-9]{6})?$", re.MULTILINE)


def _parse_diff_output(output: str, *, hide_whitespace: bool = False, summary_only: bool = False) -> StructuredDiff:
    # With --patch -z, Git emits a lone separator when whitespace filtering
    # removes every change. It contains neither metadata nor patch records.
    if output in ("", "\0"):
        return StructuredDiff()

    # --raw -z and --patch describe the same Git snapshot. Take filenames
    # from the NUL-delimited records, not quoted, human-readable diff headers.
    metadata, _, raw = output.partition("\0\0")
    records = iter(metadata.rstrip("\0").split("\0"))
    changes: dict[str, dict] = {}
    stats: dict[tuple[str, str | None], tuple[int, int, bool]] = {}
    unmerged: set[str] = set()
    for record in records:
        if record.startswith(":"):
            old_mode, new_mode, old_oid, new_oid, code = record[1:].split()
            status = code[0]
            path = next(records)
            old_path = path if status in {"R", "C"} else None
            if old_path is not None:
                path = next(records)
            if status == "U":
                unmerged.add(path)
            changes[path] = {"status": status, "old_path": old_path, "old_mode": old_mode,
                "new_mode": new_mode, "old_oid": None if set(old_oid) == {"0"} else old_oid,
                "new_oid": None if set(new_oid) == {"0"} else new_oid}
        else:
            added, deleted, path = record.split("\t", 2)
            old_path = next(records) if not path else None
            if not path:
                path = next(records)
            binary = added == "-" or deleted == "-"
            stats[(path, None if old_path == "/dev/null" else old_path)] = (0 if binary else int(added), 0 if binary else int(deleted), binary)

    if hide_whitespace:
        # Source worker $4 keeps A/U records and otherwise uses the filtered
        # numstat set. Raw alone still lists whitespace-only modifications.
        changes = {path: info for path, info in changes.items() if path in unmerged
            or info["status"] == "A" or (path, info["old_path"]) in stats}

    # An unmerged record has no patch of its own. --ours may follow it with
    # a normal modification record; type changes have two patches (old/new).
    patch_text = raw
    patches = {} if summary_only else {path: f"* Unmerged path {path}\n" for path in unmerged}
    for marker in patches.values():
        patch_text = patch_text.replace(marker, "")
    patch_paths = [] if summary_only else [
        path
        for path, info in changes.items()
        for _ in range(2 if info["status"] == "T" else int(info["status"] != "U"))
    ]
    headers = list(_DIFF_HEADER_RE.finditer(patch_text))
    for i, (path, match) in enumerate(zip(patch_paths, headers, strict=True)):
        end = headers[i + 1].start() if i + 1 < len(headers) else len(patch_text)
        patches[path] = patches.get(path, "") + patch_text[match.start():end]

    files: list[FileDiff] = []
    for path in changes:
        info = changes[path]
        chunk = "" if summary_only else patches[path]
        is_binary = bool(_BINARY_RE.search(chunk))
        additions = 0
        deletions = 0

        if not is_binary:
            in_hunk = False
            for line in chunk.split("\n"):
                # A type change joins a deletion patch and an addition patch.
                # The next file header ends the previous hunk, so its ---/+++
                # metadata must not be counted as changed content.
                if _DIFF_HEADER_RE.fullmatch(line):
                    in_hunk = False
                elif line.startswith("@@"):
                    in_hunk = True
                elif in_hunk and line.startswith("+"):
                    additions += 1
                elif in_hunk and line.startswith("-"):
                    deletions += 1

        numbers = stats.get((path, info["old_path"]))
        if numbers is not None:
            additions, deletions, is_binary = numbers
        indexes = _INDEX_RE.findall(chunk)
        if not summary_only and info["new_mode"] != "000000" and info["new_oid"] is None:
            info["new_oid"] = indexes[-1][1] if indexes else info["old_oid"]
        if path in unmerged:
            info["status"] = "U"
        files.append(FileDiff(
            path=path,
            patch=chunk,
            additions=additions,
            deletions=deletions,
            is_binary=is_binary,
            **info,
        ))

    total_add = sum(f.additions for f in files)
    total_del = sum(f.deletions for f in files)
    return StructuredDiff(files=files, total_additions=total_add, total_deletions=total_del, raw=raw)


async def _run_git_result(workspace_root: str, *args: str, env_overrides=None, timeout=15):
    hooks = "NUL" if sys.platform == "win32" else "/dev/null"
    env = {
        **sanitized_git_env(workspace_root),
        "LC_MESSAGES": "C",
        "LANGUAGE": "C",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_OPTIONAL_LOCKS": "0",
        **(env_overrides or {}),
    }
    fsmonitor_cfg = await detect_fsmonitor_override_async(workspace_root, env=env)
    proc = await spawn_exec(
        "git", "--no-optional-locks", "-c", "safe.bareRepository=explicit",
        "-c", f"core.hooksPath={hooks}", "-c", fsmonitor_cfg, "--literal-pathspecs", *args,
        cwd=workspace_root,
        env=env,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    stdout, stderr = await communicate(proc, timeout=timeout)
    import subprocess
    return subprocess.CompletedProcess(args, proc.returncode, stdout, stderr)


async def _run_git(workspace_root: str, *args: str) -> str:
    result = await _run_git_result(workspace_root, *args)
    if result.returncode != 0:
        raise GitCommandError(
            args,
            result.returncode,
            result.stderr.decode("utf-8", errors="replace"),
        )
    return result.stdout.decode("utf-8", errors="replace")


async def _run_git_ok(workspace_root: str, *args: str, input_data: bytes | None = None) -> bool:
    hooks = "NUL" if sys.platform == "win32" else "/dev/null"
    env = {
        **sanitized_git_env(workspace_root),
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_OPTIONAL_LOCKS": "0",
    }
    fsmonitor_cfg = await detect_fsmonitor_override_async(workspace_root, env=env)
    proc = await spawn_exec(
        "git",
        "--no-optional-locks",
        "-c",
        "safe.bareRepository=explicit",
        "-c",
        f"core.hooksPath={hooks}",
        "-c",
        fsmonitor_cfg,
        "--literal-pathspecs",
        *args,
        cwd=workspace_root,
        env=env,
        stdin=asyncio.subprocess.PIPE if input_data is not None else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _stdout, stderr = await communicate(proc, input_data=input_data, timeout=15)
    if proc.returncode != 0:
        raise GitCommandError(
            args,
            proc.returncode,
            stderr.decode("utf-8", errors="replace"),
        )
    return True


# MiniCode gitDiff.ts / get_git_diff.rs disable external diff drivers and
# textconv filters: a repo-configured diff driver is arbitrary code execution
# triggered by reading a diff.
_GIT_DIFF_SAFETY_FLAGS = ("--no-textconv", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/")
_GIT_DIFF_CONFIG_FLAGS = ("-c", "diff.mnemonicPrefix=false", "-c", "diff.noprefix=false", "-c", "core.quotePath=false")


async def _read_git(workspace_root: str, *args: str, service=None, allowed_exit_codes=(0,)) -> str:
    if service is None and allowed_exit_codes == (0,):
        return await _run_git(workspace_root, *args)
    result = await (_run_ui_git(service, args) if service is not None else _run_git_result(workspace_root, *args))
    if result.returncode not in allowed_exit_codes:
        raise GitCommandError(args, result.returncode, result.stderr.decode("utf-8", errors="replace"))
    return result.stdout.decode("utf-8", errors="replace")


async def _run_ui_git(service, args, *, env=None, output_limit=20 * 1024 * 1024, timeout=15):
    """Source UI Git uses the captured host's standalone process capability.

    Desktop worker v8/v7 reads through its captured host. Full disk reads use
    host metadata; actual filesystem read restrictions keep their enforcing
    scope. This path never retries under another scope, host or environment.
    """
    from backend.runtime_env import detect_fsmonitor_override_async
    from backend.sandbox.policy import PermissionProfile
    from backend.workspace.executor_git import executor_git_environment

    policy, overrides = executor_git_environment(service)
    overrides.update({"LC_MESSAGES": "C", "LANGUAGE": "C", "GIT_TERMINAL_PROMPT": "0", "GIT_OPTIONAL_LOCKS": "0", **(env or {})})
    env_policy = {"inherit": policy.inherit, "ignoreDefaultExcludes": policy.ignore_default_excludes,
        "exclude": list(policy.exclude), "set": dict(policy.set_values), "includeOnly": list(policy.include_only)}
    host_scope = (replace(service.scope, permission_profile=PermissionProfile.disabled())
        if service.scope.has_full_disk_read_access() else service.scope)
    hooks = "NUL" if service.cwd.convention == "windows" else "/dev/null"
    local_cwd = None if getattr(getattr(service.context, "turn_environment", None), "is_remote", False) else service.cwd.to_local_path()
    fsmonitor_cfg = (
        await detect_fsmonitor_override_async(
            local_cwd,
            env={**sanitized_git_env(local_cwd), **overrides},
        )
        if local_cwd is not None
        else "core.fsmonitor=false"
    )
    return await service.run(["git", "--no-optional-locks", "-c", "safe.bareRepository=explicit",
        "-c", f"core.hooksPath={hooks}", "-c", fsmonitor_cfg, "--literal-pathspecs", *args],
        timeout=timeout, output_limit=output_limit, env_policy=env_policy, env=overrides, permission_scope=host_scope)


async def _diff_filter_flags(workspace_root: str, *, service=None) -> list[str]:
    # Source tui/get_git_diff.rs disables configured clean/process drivers as
    # well as external diff/textconv: simply reading a diff must not run them.
    try:
        keys = await _read_git(workspace_root, "config", "--null", "--name-only", "--get-regexp",
            r"^filter\..*\.(clean|process)$", service=service)
    except GitCommandError as error:
        if error.exit_code != 1:
            raise
        keys = ""
    drivers = sorted({key.rsplit(".", 1)[0] for key in keys.split("\0") if key})
    return [value for driver in drivers for option in ("clean=", "process=", "required=false")
            for value in ("-c", f"{driver}.{option}")]


async def _write_git(workspace_root: str, *args: str, service=None) -> bool:
    if service is None:
        return await _run_git_ok(workspace_root, *args)
    result = await _run_ui_git(service, args)
    if result.returncode != 0:
        raise GitCommandError(args, result.returncode, result.stderr.decode("utf-8", errors="replace"))
    return True


def is_not_git_repository(exit_code: int | None, stderr: str) -> bool:
    return exit_code == 128 and stderr.startswith("fatal: not a git repository (or any")


async def is_git_worktree(workspace_root: str, *, service=None) -> bool:
    try:
        result = await _read_git(workspace_root, "rev-parse", "--is-inside-work-tree", service=service)
    except GitCommandError as exc:
        if is_not_git_repository(exc.exit_code, exc.stderr):
            return False
        raise
    return result.strip() == "true"


def _patch_flags(binary: bool, summary_only: bool) -> tuple[str, ...]:
    if summary_only:
        return ()
    return ("--patch", "--full-index", "--binary") if binary else ("--patch", "--full-index")


async def get_working_tree_diff(workspace_root: str, *, service=None, hide_whitespace=False, binary=False, relative=True, summary_only=False) -> StructuredDiff:
    # Combined conflict diffs suppress patches when --raw is present. Compare
    # unresolved files with the index's stage 2 to retain their working content.
    flags = await _diff_filter_flags(workspace_root, service=service)
    raw = await _read_git(
        workspace_root, *_GIT_DIFF_CONFIG_FLAGS, *flags, "diff", "--ours", *(["--relative"] if relative else []), "--raw", "--no-abbrev", "--numstat", "-z",
        *_patch_flags(binary, summary_only), "--find-renames", *(["--ignore-all-space"] if hide_whitespace else []), "--no-color",
        "--submodule=short", *_GIT_DIFF_SAFETY_FLAGS, "--", ".", service=service,
    )
    return _parse_diff_output(raw, hide_whitespace=hide_whitespace, summary_only=summary_only)


async def get_staged_diff(workspace_root: str, *, service=None, hide_whitespace=False, binary=False, relative=True, summary_only=False) -> StructuredDiff:
    flags = await _diff_filter_flags(workspace_root, service=service)
    raw = await _read_git(
        workspace_root, *_GIT_DIFF_CONFIG_FLAGS, *flags, "diff", "--cached", *(["--relative"] if relative else []), "--raw", "--no-abbrev", "--numstat", "-z",
        *_patch_flags(binary, summary_only), "--find-renames", *(["--ignore-all-space"] if hide_whitespace else []), "--no-color",
        "--submodule=short", *_GIT_DIFF_SAFETY_FLAGS, "--", ".", service=service,
    )
    return _parse_diff_output(raw, hide_whitespace=hide_whitespace, summary_only=summary_only)


async def get_uncommitted_diff(workspace_root: str, *, service=None, hide_whitespace=False, binary=False, relative=True, summary_only=False) -> StructuredDiff:
    # Source L4/I4 compares this source with HEAD (or its empty tree before
    # the first commit), independently from the index->disk unstaged source.
    head = await _read_git(workspace_root, "rev-parse", "--verify", "--quiet", "HEAD",
        service=service, allowed_exit_codes=(0, 1))
    baseline = "HEAD" if head.strip() else "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
    return await get_comparison_diff(workspace_root, [baseline], service=service,
        hide_whitespace=hide_whitespace, worktree=True, include_unmerged=True, binary=binary, relative=relative, summary_only=summary_only)


async def get_comparison_diff(workspace_root: str, comparison: list[str], *, service=None,
                              hide_whitespace=False, worktree=False, include_unmerged=False, binary=False, relative=True,
                              summary_only=False) -> StructuredDiff:
    flags = await _diff_filter_flags(workspace_root, service=service)
    common = [*_GIT_DIFF_CONFIG_FLAGS, *flags, "diff"]
    options = [*(["--relative"] if relative else []), "--raw", "--no-abbrev", "--numstat", "-z", *_patch_flags(binary, summary_only),
        "--find-renames", *(["--ignore-all-space"] if hide_whitespace else []), "--no-color",
        "--submodule=short", *_GIT_DIFF_SAFETY_FLAGS]
    raw = await _read_git(workspace_root, *common, *comparison, *options, "--", ".", service=service)
    result = _parse_diff_output(raw, hide_whitespace=hide_whitespace, summary_only=summary_only)

    # Source fOe/Z4 retains an actual staged rename even when a complete
    # rewrite falls below Git's automatic HEAD->disk rename threshold. It
    # recomputes the original blob against the new worktree path, rather than
    # adding a staged patch to an unstaged patch.
    changed = {file.path: file for file in result.files if file.old_path is None}
    if worktree and changed:
        staged = await _read_git(workspace_root, *common, "--cached", *(["--relative"] if relative else []), "--find-renames",
            "--name-status", "-z", "--no-color", *_GIT_DIFF_SAFETY_FLAGS, "--", ".", service=service)
        records = iter(staged.rstrip("\0").split("\0") if staged else ())
        renames = []
        for code in records:
            old_path = next(records)
            if code[0] in {"R", "C"}:
                new_path = next(records)
                if code[0] == "R" and old_path in changed and new_path in changed:
                    renames.append((old_path, new_path))
        prefix = (await _read_git(workspace_root, "rev-parse", "--show-prefix", service=service)).removesuffix("\n") if renames and not relative else ""
        for old_path, new_path in renames:
            old, new = changed[old_path], changed[new_path]
            compared = _parse_diff_output(await _read_git(workspace_root, *common, *options,
                old.old_oid, "./" + new_path.removeprefix(prefix), service=service, allowed_exit_codes=(0, 1)),
                hide_whitespace=hide_whitespace, summary_only=summary_only)
            replacement = replace(new, old_path=old_path, status="R", old_mode=old.old_mode, old_oid=old.old_oid,
                patch="" if summary_only else _rename_patch(compared.raw, old_path, new_path), additions=compared.total_additions,
                deletions=compared.total_deletions, is_binary=any(file.is_binary for file in compared.files))
            result.files = [replacement if file is new else file for file in result.files if file is not old or old.status != "D"]

    # Source R4/Y4 keeps real unmerged paths even when their current content
    # happens to equal HEAD, so a net-empty patch must not hide a conflict.
    unmerged = await _read_git(workspace_root, "ls-files", "--unmerged", "-z", service=service) if include_unmerged else ""
    conflict_paths = {entry.split("\t", 1)[1] for entry in unmerged.split("\0") if entry}
    by_path = {file.path: file for file in result.files}
    for path in sorted(conflict_paths):
        if path in by_path:
            by_path[path].status = "U"
        else:
            result.files.append(FileDiff(path=path, patch="" if summary_only else f"* Unmerged path {path}\n", status="U"))
    result.total_additions = sum(file.additions for file in result.files)
    result.total_deletions = sum(file.deletions for file in result.files)
    return result


def _rename_patch(patch: str, old_path: str, new_path: str, *, old_mode: str = "", new_mode: str = "") -> str:
    old, new = _quote_patch_path(f"a/{old_path}"), _quote_patch_path(f"b/{new_path}")
    renamed = f"rename from {_quote_patch_path(old_path)}\nrename to {_quote_patch_path(new_path)}"
    header = f"diff --git {old} {new}"
    if not patch:
        modes = f"old mode {old_mode}\nnew mode {new_mode}\n" if old_mode != new_mode else ""
        return f"{header}\n{modes}similarity index 100%\n{renamed}\n"
    patch = _DIFF_HEADER_RE.sub(lambda _: f"{header}\nsimilarity index 0%\n{renamed}", patch, count=1)
    patch = re.sub(r"^--- .*$", lambda _: f"--- {old}", patch, count=1, flags=re.MULTILINE)
    return re.sub(r"^\+\+\+ .*$", lambda _: f"+++ {new}", patch, count=1, flags=re.MULTILINE)


def merge_untracked_renames(files: list[FileDiff], untracked: list[FileDiff]) -> list[FileDiff]:
    # Git's tracked diff and the untracked inventory contain opposite halves
    # of a filesystem move. Join unique exact blob matches of the same type.
    deleted_by_content = defaultdict(list)
    for file in files:
        if file.status == "D":
            deleted_by_content[file.old_oid, file.old_mode[:3]].append(file)

    untracked_content = [(file.new_oid, file.new_mode[:3]) for file in untracked]
    counts = Counter(untracked_content)
    renamed_sources = set()
    additions = []
    for file, identity in zip(untracked, untracked_content, strict=True):
        deleted = deleted_by_content.get(identity, ())
        if len(deleted) == counts[identity] == 1:
            old = deleted[0]
            renamed_sources.add(old.path)
            patch = _rename_patch("", old.path, file.path, old_mode=old.old_mode, new_mode=file.new_mode)
            file = replace(file, patch=patch, status="R", old_path=old.path, old_oid=old.old_oid,
                old_mode=old.old_mode, additions=0, deletions=0)
        additions.append(file)
    return [file for file in files if file.path not in renamed_sources] + additions


async def get_untracked_file_diffs(workspace_root: str, paths: list[str], *, service=None, binary=False, path_prefix="", summary_only=False) -> list[FileDiff]:
    flags = await _diff_filter_flags(workspace_root, service=service)
    files = []
    for path in paths:
        # ls-files --others emits a trailing slash for an embedded repository.
        # Source O4/qDe represents that repository's HEAD as one gitlink; a
        # no-index directory diff would instead expose all of its child files.
        if path.endswith("/"):
            oid = (await _read_git(workspace_root, "-C", path, "rev-parse", "--verify", "HEAD^{commit}",
                service=service)).strip()
            old_path, new_path = _quote_patch_path(f"a/{path}"), _quote_patch_path(f"b/{path}")
            patch = (f"diff --git {old_path} {new_path}\nnew file mode 160000\n"
                f"index 0000000..{oid[:7]}\n--- /dev/null\n+++ {new_path}\n"
                f"@@ -0,0 +1 @@\n+Subproject commit {oid}\n")
            files.append(FileDiff(path=path, patch="" if summary_only else patch, additions=1, status="A", new_mode="160000", new_oid=oid))
            continue
        metadata_only = summary_only and not path.endswith("/")
        raw = await _read_git(workspace_root, *_GIT_DIFF_CONFIG_FLAGS, *flags, "diff", "--no-index", "--raw", "--no-abbrev",
            "--numstat", "-z", *_patch_flags(binary, metadata_only), "--no-color", *_GIT_DIFF_SAFETY_FLAGS,
            "--", "/dev/null", path, service=service, allowed_exit_codes=(0, 1))
        files.extend(_parse_diff_output(raw, summary_only=metadata_only).files)
    if path_prefix:
        files = [_prefix_added_file(file, path_prefix) for file in files]
    return files


def _prefix_added_file(file: FileDiff, prefix: str) -> FileDiff:
    path = prefix + file.path
    old, new = _quote_patch_path(f"a/{path}"), _quote_patch_path(f"b/{path}")
    patch = _DIFF_HEADER_RE.sub(lambda _: f"diff --git {old} {new}", file.patch, count=1)
    patch = re.sub(r"^\+\+\+ .*$", lambda _: f"+++ {new}", patch, count=1, flags=re.MULTILINE)
    return replace(file, path=path, patch=patch)


def _quote_patch_path(path: str) -> str:
    # Source E4 quotes only these Git header/path characters.
    if not any(character in path for character in ('\\', '"', '\n', '\r', '\t')):
        return path
    escaped = path.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")
    return f'"{escaped}"'


async def get_untracked_files(workspace_root: str, *, service=None) -> list[str]:
    raw = await _read_git(workspace_root, "ls-files", "--others", "--exclude-standard", "-z", service=service)
    return [path for path in raw.split("\0") if path]


async def stage_file(workspace_root: str, path: str, *, service=None) -> bool:
    if service is not None:
        service.resolve_workspace_path(path)
    return await _write_git(workspace_root, "add", "--", path, service=service)


async def unstage_file(workspace_root: str, path: str, *, service=None) -> bool:
    if service is not None:
        service.resolve_workspace_path(path)
    return await _write_git(workspace_root, "reset", "--", path, service=service)


async def stage_all(workspace_root: str, *, service=None) -> bool:
    return await _write_git(workspace_root, "add", "--all", "--", ".", service=service)


async def unstage_all(workspace_root: str, *, service=None) -> bool:
    return await _write_git(workspace_root, "reset", "--", ".", service=service)


async def revert_file(workspace_root: str, path: str, *, service=None) -> bool:
    if service is not None:
        service.resolve_workspace_path(path)
    return await _write_git(workspace_root, "restore", "--worktree", "--", path,
        service=service)


def _unquote_git_path(raw: str) -> str:
    value = raw.strip()
    if len(value) >= 2 and value[0] == '"' and value[-1] == '"':
        inner = value[1:-1]
        out = bytearray()
        i = 0
        while i < len(inner):
            ch = inner[i]
            if ch == "\\" and i + 1 < len(inner):
                nxt = inner[i + 1]
                if nxt in "01234567" and i + 3 < len(inner) and all(c in "01234567" for c in inner[i + 1:i + 4]):
                    out.append(int(inner[i + 1:i + 4], 8))
                    i += 4
                    continue
                escapes = {"n": b"\n", "t": b"\t", "r": b"\r", '"': b'"', "\\": b"\\"}
                if nxt in escapes:
                    out.extend(escapes[nxt])
                    i += 2
                    continue
            out.extend(ch.encode("utf-8"))
            i += 1
        value = out.decode("utf-8", errors="replace")
    return value[2:] if value.startswith(("a/", "b/")) else value


def _parse_diff_git_header_path(line: str) -> str:
    body = line[len("diff --git "):].strip()
    if not body:
        return ""
    # Quoted git paths: diff --git "a/my file.ts" "b/my file.ts"
    if body.startswith('"'):
        tokens: list[str] = []
        i = 0
        n = len(body)
        while i < n:
            while i < n and body[i] == " ":
                i += 1
            if i >= n:
                break
            if body[i] == '"':
                j = i + 1
                while j < n:
                    if body[j] == "\\" and j + 1 < n:
                        j += 2
                        continue
                    if body[j] == '"':
                        j += 1
                        break
                    j += 1
                tokens.append(body[i:j])
                i = j
            else:
                j = body.find(" ", i)
                if j == -1:
                    j = n
                tokens.append(body[i:j])
                i = j
        if len(tokens) >= 2:
            return _unquote_git_path(tokens[-1])
    # Unquoted paths (possibly containing spaces): diff --git a/my file.ts b/my file.ts
    marker = " b/"
    idx = body.rfind(marker)
    if body.startswith("a/") and idx != -1:
        # When both sides are identical (common case), exact middle split is unambiguous.
        a_cand = body[2:idx]
        b_cand = body[idx + len(marker):]
        if a_cand == b_cand:
            return b_cand
        # Otherwise try matching any " b/" boundary where the right side is a plausible path.
        return b_cand
    parts = body.split()
    return _unquote_git_path(parts[-1]) if len(parts) >= 2 else ""


def _split_patch_by_file(patch: str) -> list[tuple[str, str]]:
    """Split a multi-file unified diff into (display_path, file_patch) chunks."""
    chunks: list[tuple[str, str]] = []
    current_lines: list[str] = []
    current_path = ""
    has_header_path = False
    for line in patch.splitlines(keepends=True):
        if line.startswith("diff --git "):
            if current_lines:
                chunks.append((current_path or "unknown", "".join(current_lines)))
                current_lines = []
            current_path = _parse_diff_git_header_path(line)
            has_header_path = False
        elif line.startswith("rename to "):
            renamed = _unquote_git_path(line[len("rename to "):].rstrip("\r\n"))
            if renamed:
                current_path = renamed
                has_header_path = True
        elif line.startswith("+++ "):
            raw = line[4:].rstrip("\r\n").split("\t", 1)[0]
            if raw != "/dev/null":
                parsed = _unquote_git_path(raw)
                if parsed:
                    current_path = parsed
                    has_header_path = True
        elif not has_header_path and line.startswith("--- "):
            raw = line[4:].rstrip("\r\n").split("\t", 1)[0]
            if raw != "/dev/null":
                parsed = _unquote_git_path(raw)
                if parsed and not current_path:
                    current_path = parsed
        current_lines.append(line)
    if current_lines:
        chunks.append((current_path or "unknown", "".join(current_lines)))
    return chunks


async def _run_turn_patch_apply(
    workspace_root: str,
    patch: str,
    *,
    reverse: bool,
    check_only: bool = False,
    service=None,
) -> bool:
    try:
        prefix = (await _read_git(workspace_root, "rev-parse", "--show-prefix", service=service)).removesuffix("\n")
    except GitCommandError as error:
        if not is_not_git_repository(error.exit_code, error.stderr):
            raise
        prefix = ""
    directory = (f"--directory={prefix}",) if prefix else ()
    async with _patch_argument(patch, service) as (argument, input_data):
        args = (
            "apply",
            *(("--check",) if check_only else ()),
            *(("--reverse",) if reverse else ()),
            "--whitespace=nowarn",
            *directory,
            argument,
        )
        if service is None:
            return await _run_git_ok(workspace_root, *args, input_data=input_data)
        if check_only:
            await _read_git(workspace_root, *args, service=service)
            return True
        return await _write_git(workspace_root, *args, service=service)


async def revert_patch(workspace_root: str, patch: str, *, service=None) -> bool:
    """Undo the displayed edit while Git checks its context and preserves other edits."""
    return await _run_turn_patch_apply(workspace_root, patch, reverse=True, service=service)


async def reapply_patch(workspace_root: str, patch: str, *, service=None) -> bool:
    """Re-apply a previously undone displayed edit while Git checks its context."""
    return await _run_turn_patch_apply(workspace_root, patch, reverse=False, service=service)


async def apply_turn_patch_with_diagnostics(
    workspace_root: str,
    patch: str,
    *,
    reverse: bool,
    allow_partial: bool = False,
    service=None,
) -> dict:
    """Apply or revert a Turn Diff patch, preserving atomicity unless allow_partial is explicitly confirmed."""
    sections = _split_patch_by_file(patch)
    all_paths = [p for p, _ in sections if p and p != "unknown"]
    try:
        await _run_turn_patch_apply(workspace_root, patch, reverse=reverse, service=service)
        return {
            "status": "success",
            "ok": True,
            "applied": all_paths,
            "skipped": [],
            "conflicts": [],
            "applicable": [],
            "partial_available": False,
        }
    except GitCommandError as atomic_error:
        if len(sections) <= 1:
            conflict_path = all_paths[0] if all_paths else ""
            return {
                "status": "conflict",
                "ok": False,
                "message": str(atomic_error),
                "exit_code": atomic_error.exit_code,
                "stderr": atomic_error.stderr,
                "applied": [],
                "skipped": [],
                "applicable": [],
                "partial_available": False,
                "conflicts": [{"path": conflict_path, "reason": (atomic_error.stderr or str(atomic_error)).strip()}],
            }
        applied: list[str] = []
        applicable: list[str] = []
        skipped: list[str] = []
        conflicts: list[dict[str, str]] = []
        for file_path, file_patch in sections:
            if not file_patch.strip():
                skipped.append(file_path)
                continue
            try:
                await _run_turn_patch_apply(
                    workspace_root,
                    file_patch,
                    reverse=reverse,
                    check_only=not allow_partial,
                    service=service,
                )
                if allow_partial:
                    applied.append(file_path)
                else:
                    applicable.append(file_path)
            except GitCommandError as file_error:
                conflicts.append({
                    "path": file_path,
                    "reason": (file_error.stderr or str(file_error)).strip(),
                })
        if allow_partial:
            status = "partial" if applied and conflicts else "conflict" if conflicts else "success"
            return {
                "status": status,
                "ok": not conflicts,
                "message": str(atomic_error),
                "exit_code": atomic_error.exit_code,
                "stderr": atomic_error.stderr,
                "applied": applied,
                "applicable": [],
                "partial_available": False,
                "skipped": skipped,
                "conflicts": conflicts,
            }
        return {
            "status": "conflict",
            "ok": False,
            "message": str(atomic_error),
            "exit_code": atomic_error.exit_code,
            "stderr": atomic_error.stderr,
            "applied": [],
            "applicable": applicable,
            "partial_available": bool(applicable and conflicts),
            "skipped": skipped,
            "conflicts": conflicts,
        }


async def apply_review_patch(workspace_root: str, patch: str, *, action: str, source: str, service=None) -> dict:
    """Source's atomic apply targets; one captured patch transport per action."""
    prefix = (await _read_git(workspace_root, "rev-parse", "--show-prefix", service=service)).removesuffix("\n")
    directory = (f"--directory={prefix}",) if prefix else ()
    steps = (("staged", False),) if action == "stage" else (("staged", True),) if action == "unstage" else (
        (("staged", True), ("unstaged", True)) if source == "staged" else (("unstaged", True),))
    applied = 0
    try:
        async with _patch_argument(patch, service) as (argument, input_data):
            for target, reverse in steps:
                args = ("apply", *(["--reverse"] if reverse else []), "--binary",
                    *(["--cached"] if target == "staged" else []), *directory, argument)
                if service is None:
                    await _run_git_ok(workspace_root, *args, input_data=input_data)
                else:
                    await _write_git(workspace_root, *args, service=service)
                applied += 1
    except GitCommandError as error:
        return {"status": "partial-success" if applied else "error", "ok": False,
            "message": str(error), "exit_code": error.exit_code, "stderr": error.stderr,
            "applied_targets": [target for target, _ in steps[:applied]],
            **({"cleanup_pending": True, "cleanup_reason": error.cleanup_reason} if getattr(error, "cleanup_pending", False) else {})}
    except BaseException as error:
        error.applied_targets = [target for target, _ in steps[:applied]]
        raise
    return {"status": "success", "ok": True, "applied_targets": [target for target, _ in steps]}


@asynccontextmanager
async def _patch_argument(patch: str, service):
    if service is None:
        yield "-", patch.encode("utf-8")
        return
    # Source process/write has no close-stdin operation. Keep this transport
    # adaptation entirely on the captured host, with one workspace path.
    temporary_directory = service.cwd.joinpath(f".minicode-undo-{uuid4().hex}")
    temporary = temporary_directory.joinpath("displayed.patch")
    async def write_patch():
        await service.filesystem.create_directory(temporary_directory.uri,
            sandbox=None, follow_symlinks=False)
        await service.filesystem.write_file(temporary.uri, patch.encode("utf-8"),
            sandbox=None, follow_symlinks=False)
    write = asyncio.create_task(write_patch())
    error = None
    try:
        await asyncio.shield(write)
        yield temporary.native, None
    except BaseException as caught:
        error = caught
        raise
    finally:
        # A cancelled RPC may still be writing. Finish that original request
        # before deleting, and never look up a replacement environment.
        await asyncio.gather(write, return_exceptions=True)
        try:
            await service.filesystem.remove(temporary.uri, sandbox=None, force=True, follow_symlinks=False)
            await service.filesystem.remove(temporary_directory.uri, sandbox=None, force=True, follow_symlinks=False)
        except Exception as cleanup:
            if error is None:
                cleanup.cleanup_pending = True
                cleanup.cleanup_reason = f"Could not remove {temporary_directory.uri}: {cleanup}"
                raise
            error.cleanup_pending = True
            error.cleanup_reason = f"Could not remove {temporary_directory.uri}: {cleanup}"
