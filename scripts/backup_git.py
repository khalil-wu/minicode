"""Incremental MiniCode backup to an existing private GitHub repository on macOS."""

from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

VOLUME = Path("/Volumes/D")
SOURCE = VOLUME / "MiniCode/.git"
RUNTIME = VOLUME / "MiniCode-worktrees/.minicode-runtime"
INTEGRATION = "refs/heads/desktop-updates"
ARCHIVE = "refs/archive/merged/codex/"
VERSION = re.compile(r"refs/tags/v[0-9][.0-9a-zA-Z-]*")
# Stop for review without printing the matching content.
REVIEW = re.compile(
    rb"-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|github_pat_[a-zA-Z0-9_]{32,}"
    rb"|gh[opsru]_[a-zA-Z0-9]{32,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}"
    rb"|(?<![a-zA-Z0-9])sk-(?:proj-|svcacct-|ant-)?[\w-]{32,}|xox[baprs]-[\w-]{25,}"
    rb"|https?://[^/\s:@]{1,80}:[^@\s/]{10,100}@[^/\s]+/|\Aversion https://git-lfs.github.com/spec/v1"
)


# Only the two quoted synthetic samples in test_secret_redaction.py were reviewed.
# Match the complete value so a new key in the same file still stops the backup.
REVIEWED_SAMPLES = {
    b"sk-" + b"proj-SYNTHETIC_OPENAI_PROJECT_KEY_123456789",
    b"sk-" + b"SYNTHETIC_STANDARD_KEY_123456789",
}


def needs_review(kind, data):
    for match in REVIEW.finditer(data):
        start, end = match.span()
        if (
            kind == b"blob"
            and match.group() in REVIEWED_SAMPLES
            and data[start - 1 : start] == data[end : end + 1] == b'"'
        ):
            continue
        return True
    return False


def select(refs):
    selected = {}
    for name, oid in refs.items():
        if name.startswith("refs/heads/") or VERSION.fullmatch(name):
            selected[name] = oid
        elif name.startswith(ARCHIVE):
            selected[name.replace("refs/archive/", "refs/tags/archive/", 1)] = oid
        elif name.startswith("refs/tags/rescue/stash-"):
            continue
        elif name.startswith(("refs/tags/", "refs/archive/")):
            raise ValueError(f"Review unrecognized reference {name}")
    if INTEGRATION not in selected:
        raise ValueError("Missing local desktop-updates")
    return selected


def changes(selected, remote, git):
    if INTEGRATION not in remote:
        raise ValueError("Expected an existing desktop-updates backup")
    updates = {}
    for name, oid in selected.items():
        old = remote.get(name)
        if old == oid:
            continue
        if old is not None:
            if not name.startswith("refs/heads/"):
                raise ValueError(f"Refusing to replace {name}")
            # Missing or divergent remote history must fail before any push.
            if git("merge-base", old, oid).strip().decode() != old:
                raise ValueError(f"Not a fast-forward for {name}")
        updates[name] = oid
    return updates


def check_delta(git, refs, selected, remote, updates):
    # Remote-only tips may no longer exist locally. Exclude only verified bases.
    bases = {remote[name] for name in selected.keys() & remote.keys()}
    revisions = sorted(set(updates.values())) + ["^" + oid for oid in sorted(bases)]
    objects = git(
        "rev-list", "--objects", "--no-object-names", "--stdin", data=("\n".join(revisions) + "\n").encode()
    )
    blocked = {
        oid.encode()
        for ref, oid in refs.items()
        if ref == "refs/stash" or ref.startswith("refs/tags/rescue/stash-")
    }
    if blocked.intersection(objects.splitlines()):
        raise ValueError("Backup would include a stash or a recovery tip")
    batch = []
    total = 0

    def inspect():
        stream = git("cat-file", "--batch", data=b"".join(oid + b"\n" for oid in batch))
        offset = 0
        for expected in batch:
            end = stream.index(b"\n", offset)
            oid, kind, size = stream[offset:end].split()
            offset = end + 1 + int(size)
            if oid != expected or stream[offset : offset + 1] != b"\n":
                raise ValueError("Unexpected git cat-file response")
            if needs_review(kind, stream[end + 1 : offset]):
                raise ValueError(f"Review object {oid.decode()} before backup")
            offset += 1

    for row in git("cat-file", "--batch-check", data=objects).splitlines():
        oid, kind, size = row.split()
        if kind == b"tree":
            continue
        if int(size) >= 100 * 1024**2:
            raise ValueError(f"Oversized object {oid.decode()}")
        if batch and total + int(size) > 8 * 1024**2:
            inspect()
            batch.clear()
            total = 0
        batch.append(oid)
        total += int(size)
    if batch:
        inspect()
    return len(objects.splitlines())


def check_target(api, owner, repo_id):
    name = f"{owner}/minicode-backup"
    info = api("")
    url = f"https://github.com/{name}.git"
    if not (
        info["id"] == repo_id
        and info["full_name"] == name
        and info["clone_url"] == url
        and info["private"] is True
        and info["visibility"] == "private"
        and not info["archived"]
        and info["permissions"]["admin"]
        and info["permissions"]["push"]
        and info["default_branch"] == "desktop-updates"
    ):
        raise ValueError("Unexpected repository identity, visibility or permissions")
    if api("/actions/permissions")["enabled"] is not False:
        raise ValueError("GitHub Actions must be disabled on the backup")
    if [user["login"] for user in api("/collaborators?per_page=100")] != [owner]:
        raise ValueError("Expected owner-only access")
    return url


def sync(local, transfer, target, apply):
    def snapshot():
        lines = local("for-each-ref", "--format=%(refname) %(objectname)").decode().splitlines()
        return dict(line.split() for line in lines)

    def read_remote():
        lines = transfer("ls-remote", "--refs", url).decode().splitlines()
        return {name: oid for oid, name in (line.split() for line in lines)}

    url = target()
    refs = snapshot()
    selected = select(refs)
    remote = read_remote()
    updates = changes(selected, remote, local)
    count = check_delta(local, refs, selected, remote, updates) if updates else 0
    if apply and updates:
        if target() != url or snapshot() != refs or read_remote() != remote:
            raise ValueError("Backup inputs changed during review. Recheck before retrying.")
        # Exact object IDs prevent a concurrent commit from entering this snapshot.
        specs = [f"{oid}:{name}" for name, oid in sorted(updates.items())]
        transfer("push", "--atomic", "--no-follow-tags", "--recurse-submodules=no", url, *specs)
        if read_remote() != {**remote, **updates} or target() != url:
            raise ValueError("Remote verification failed after push")
    return {
        "mode": "apply" if apply else "preview",
        "desktop-updates": selected[INTEGRATION],
        "selected": len(selected),
        "remote_only": sorted(remote.keys() - selected.keys()),
        "updates": sorted(updates),
        "new_objects": count,
        "changed_during_run": select(snapshot()) != selected,
    }


def backup(run, owner, repo_id, apply):
    import pwd

    # gh reads the existing macOS login. Child processes can only write in this run.
    home = pwd.getpwuid(os.getuid()).pw_dir
    policy = (
        f"(version 1) (allow default) (deny file-write*) "
        f'(allow file-write* (subpath "{run}") (literal "/dev/null") (literal "/dev/tty"))'
    )
    env = {
        name: str(run)
        for name in (
            "HOME",
            "CFFIXED_USER_HOME",
            "TMPDIR",
            "TMP",
            "TEMP",
            "XDG_CACHE_HOME",
            "XDG_CONFIG_HOME",
            "XDG_STATE_HOME",
            "XDG_RUNTIME_DIR",
            "XDG_DATA_HOME",
        )
    }
    env.update(
        PATH="/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin",
        LANG="en_US.UTF-8",
        GIT_NO_REPLACE_OBJECTS="1",
        GIT_TERMINAL_PROMPT="0",
        GIT_OPTIONAL_LOCKS="0",
        GIT_NO_LAZY_FETCH="1",
        GIT_ALLOW_PROTOCOL="https",
        GIT_CONFIG_NOSYSTEM="1",
        GIT_CONFIG_GLOBAL="/dev/null",
        GH_CONFIG_DIR=f"{home}/.config/gh",
        GH_PROMPT_DISABLED="1",
        GH_NO_UPDATE_NOTIFIER="1",
        GH_TELEMETRY="false",
    )
    proxies = {"https_proxy", "http_proxy", "all_proxy", "no_proxy"}
    env.update({key: value for key, value in os.environ.items() if key.lower() in proxies})
    gh = ["/usr/bin/env", "-u", "CFFIXED_USER_HOME", f"HOME={home}", "gh"]

    def execute(*args, data=b"", extra=None):
        cmd = ["/usr/bin/sandbox-exec", "-p", policy, *args]
        with subprocess.Popen(
            cmd,
            cwd=run,
            env={**env, **(extra or {})},
            start_new_session=True,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        ) as process:
            try:
                output, _ = process.communicate(data, timeout=300)
            except BaseException:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
                raise
            if process.returncode:
                raise RuntimeError(f"{args[0]} exited with status {process.returncode}")
            return output

    def api(suffix):
        return json.loads(
            execute(
                *gh,
                "api",
                "--hostname",
                "github.com",
                "--method",
                "GET",
                f"repos/{owner}/minicode-backup{suffix}",
            )
        )

    def local(*args, data=b""):
        return execute("git", f"--git-dir={SOURCE}", *args, data=data)

    # Keep local remotes, hooks, URL rewrites and push configuration out of the transfer.
    isolated = run / "transfer.git"
    execute("git", "init", "-q", "--bare", "--template=", str(isolated))

    def transfer(*args):
        helper = "!" + shlex.join([*gh, "auth", "git-credential"])
        return execute(
            "git",
            f"--git-dir={isolated}",
            "-c",
            "http.followRedirects=false",
            "-c",
            "http.version=HTTP/1.1",
            "-c",
            "http.lowSpeedTime=60",
            "-c",
            "http.lowSpeedLimit=100",
            "-c",
            f"credential.https://github.com.helper={helper}",
            *args,
            extra={"GIT_ALTERNATE_OBJECT_DIRECTORIES": str(SOURCE / "objects")},
        )

    return sync(local, transfer, lambda: check_target(api, owner, repo_id), apply)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--owner", required=True, help="GitHub owner of minicode-backup")
    parser.add_argument("--repository-id", type=int, required=True, help="Previously verified numeric ID")
    parser.add_argument("--apply", action="store_true", help="Push reviewed changes (default is preview)")
    args = parser.parse_args()
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]*", args.owner) or args.repository_id < 1:
        parser.error("Invalid GitHub owner or repository ID")
    if sys.platform != "darwin" or not VOLUME.is_mount() or shutil.disk_usage(VOLUME).free < 1024**3:
        parser.error("Requires a mounted D volume on macOS with at least 1 GiB free")
    for path in (SOURCE, SOURCE / "objects", SOURCE / "refs", RUNTIME):
        if not path.is_dir() or path.resolve() != path or path.stat().st_dev != VOLUME.stat().st_dev:
            parser.error(f"Expected a directory on D at {path}")

    def interrupt(signum, frame):
        raise KeyboardInterrupt

    for sig in (signal.SIGHUP, signal.SIGTERM):
        signal.signal(sig, interrupt)
    with tempfile.TemporaryDirectory(dir=RUNTIME, prefix="backup-") as task:
        run = Path(task) / "1"
        run.mkdir(mode=0o700)
        result = backup(run, args.owner, args.repository_id, args.apply)
        result["temporary_kib"] = int(subprocess.check_output(["/usr/bin/du", "-sk", task]).split()[0])
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return int(result["changed_during_run"])


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Backup stopped: {error}")
