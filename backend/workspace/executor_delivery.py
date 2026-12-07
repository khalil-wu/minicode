"""Git delivery with target tools, auth and temporary messages on one executor."""
from __future__ import annotations

import asyncio
import json
from urllib.parse import urlsplit

from fastapi import HTTPException

from backend.workspace.executor_commands import require_workspace_registration, run_workbench_command, target_programs
from backend.workspace.executor_git import executor_git_environment, executor_git_write_scope, run_executor_git
from backend.workspace.executor_service import executor_registration_id
from backend.sandbox.policy import SandboxEnforcement
from backend.services.git_settings_service import get_git_preferences
from backend.workspace.delivery import (
    delivery_sync_target,
    git_graph_checkout_command,
    parse_delivery_worktree_status,
    parse_stash_list_output,
    validate_git_commit_ref,
    validate_git_rebase_target,
    validate_git_switch_target,
    validate_git_tag_name,
    validate_stash_ref,
)


async def _git(service, *args, allow_failure=False):
    result = await run_executor_git(service, ["git", *args])
    if result.returncode and not allow_failure:
        raise HTTPException(409, result.stderr.decode("utf-8", errors="replace").strip())
    return result.stdout.decode("utf-8", errors="replace").strip(), result.returncode, result.stderr.decode("utf-8", errors="replace").strip()


async def _executor_git_marker_exists(service, marker: str) -> bool:
    raw_path, code, _ = await _git(service, "rev-parse", "--git-path", marker, allow_failure=True)
    if code != 0 or not raw_path.strip():
        return False
    try:
        resolved = service.resolve(raw_path.strip())
        return (await service.metadata(resolved)) is not None
    except Exception:
        return False


async def _executor_rebase_in_progress(service) -> bool:
    # Git-native check works identically in normal repos, linked worktrees, and subdirectories
    # without needing sandbox filesystem metadata read access to external .git/worktrees dirs.
    _, head_code, _ = await _git(service, "rev-parse", "--verify", "-q", "REBASE_HEAD", allow_failure=True)
    if head_code == 0:
        return True
    merge_exists, apply_exists = await asyncio.gather(
        _executor_git_marker_exists(service, "rebase-merge"),
        _executor_git_marker_exists(service, "rebase-apply"),
    )
    return merge_exists or apply_exists


async def _executor_cherry_pick_in_progress(service) -> bool:
    _, code, _ = await _git(service, "rev-parse", "--verify", "-q", "CHERRY_PICK_HEAD", allow_failure=True)
    if code == 0:
        return True
    return await _executor_git_marker_exists(service, "CHERRY_PICK_HEAD")


async def executor_delivery_status(service, *, include_github=True, programs=None):
    root, code, error = await _git(service, "rev-parse", "--show-toplevel", allow_failure=True)
    if code:
        return {"is_git_repo": False, "error": error, "registration_id": executor_registration_id(service.context),
            "preferences": get_git_preferences().model_dump(), **service.identity()}
    branch, remotes, upstream, log, stashes, rebase_in_progress, cherry_pick_in_progress, worktree, merge = await asyncio.gather(
        _git(service, "branch", "--show-current"),
        _git(service, "remote"),
        _git(service, "rev-parse", "--abbrev-ref", "@{upstream}", allow_failure=True),
        _git(service, "log", "-8", "--format=%h%x09%s", allow_failure=True),
        _git(service, "stash", "list", "--format=%gd%x09%gs", allow_failure=True),
        _executor_rebase_in_progress(service),
        _executor_cherry_pick_in_progress(service),
        _git(service, "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"),
        _git(service, "rev-parse", "--verify", "-q", "MERGE_HEAD", allow_failure=True),
    )
    tracking_remote, tracking_branch = await asyncio.gather(
        _git(service, "config", "--get", f"branch.{branch[0]}.remote", allow_failure=True),
        _git(service, "config", "--get", f"branch.{branch[0]}.merge", allow_failure=True),
    ) if branch[0] else (("", 1, ""), ("", 1, ""))
    result = {"is_git_repo": True, "repo_root": root, "branch": branch[0], "remotes": remotes[0].splitlines(),
        "upstream": upstream[0] if upstream[1] == 0 else "", "detached": not branch[0],
        "upstream_remote": tracking_remote[0] if tracking_remote[1] == 0 else "",
        "upstream_branch": tracking_branch[0].removeprefix("refs/heads/") if tracking_branch[1] == 0 else "",
        **parse_delivery_worktree_status(worktree[0]),
        "rebase_in_progress": rebase_in_progress,
        "cherry_pick_in_progress": cherry_pick_in_progress,
        "merge_in_progress": merge[1] == 0,
        "commits": [{"hash": row.split("\t", 1)[0], "subject": row.split("\t", 1)[1]} for row in log[0].splitlines()],
        "stashes": parse_stash_list_output(stashes[0]) if stashes[1] == 0 else [],
        "registration_id": executor_registration_id(service.context), "preferences": get_git_preferences().model_dump(), **service.identity()}
    if include_github:
        programs = await target_programs(service) if programs is None else programs
        host = programs["__github_host__"] or "github.com"
        remote_urls, _, _ = await _git(service, "remote", "-v")
        eligible = False
        for row in remote_urls.splitlines():
            remote = row.split()[1]
            candidate = urlsplit(remote).hostname if "://" in remote else remote.split(":", 1)[0].rsplit("@", 1)[-1]
            if candidate in {"github.com", host}:
                host, eligible = candidate, True
                break
        github = {"eligible": eligible, "host": host, "available": "gh" in programs,
            "authenticated": False, "remote": True, "message": "当前仓库未关联 GitHub。"}
        if eligible and "gh" in programs:
            argv = [programs["gh"], "auth", "status", "--hostname", host, "--json", "hosts", "--active"]
            auth = await run_workbench_command(service, argv, timeout=15,
                env={"GH_PROMPT_DISABLED": "1", "NO_COLOR": "1", "CLICOLOR": "0"}, allow_failure=True)
            if auth.stdout.strip():
                accounts = json.loads(auth.stdout)["hosts"].get(host, [])
                github["authenticated"] = any(item.get("state") == "success" and item.get("active") for item in accounts)
                github["message"] = "" if github["authenticated"] else "请在所选设备连接 GitHub 后刷新。"
            elif auth.exit_code:
                raise HTTPException(502, auth.stderr.strip())
            else:
                raise HTTPException(502, "The selected device did not return GitHub connection status.")
        elif eligible:
            github["message"] = "所选设备尚未安装 GitHub CLI。"
        result["github"] = github
    return result


async def executor_delivery_action(service, request):
    require_workspace_registration(service, request.expected_registration_id)
    programs = await target_programs(service)
    policy, overrides = executor_git_environment(service)
    environment = {**overrides, "GIT_TERMINAL_PROMPT": "0", "GIT_EDITOR": "true", "GH_PROMPT_DISABLED": "1"}
    if request.action == "init":
        scope = await executor_git_write_scope(service, initialize=True)
        result = await run_workbench_command(service, [programs["git"], "init", "-b", "main"],
            env=environment, shell_policy=policy, permission_scope=scope)
        return {"message": result.stdout.strip(), **service.identity()}
    status = await executor_delivery_status(service, include_github=request.action in {"draft_pr", "create_pr"}, programs=programs)
    if not status["is_git_repo"]:
        raise HTTPException(409, "当前文件夹没有 Git 仓库。")
    if request.expected_branch != status["branch"]:
        raise HTTPException(409, "当前分支已经变化，请刷新后再操作。")
    worktree_mutating_actions = {
        "branch",
        "switch",
        "checkout_detached",
        "checkout_ref",
        "commit",
        "stash_push",
        "stash_apply",
        "stash_pop",
        "cherry_pick",
        "cherry_pick_continue",
        "cherry_pick_abort",
        "rebase_start",
        "rebase_continue",
        "rebase_abort",
        "rebase_skip",
        "reset",
        "pull",
        "sync",
        "merge_continue",
    }
    scope = await executor_git_write_scope(
        service,
        write_paths=(service.cwd,) if request.action in worktree_mutating_actions else (),
    )
    if scope.permission_profile.enforcement is SandboxEnforcement.MANAGED:
        programs = {**programs, "__temp__": service.resolve(scope.cwd_uri).native}
    input_text = None
    if request.action == "branch":
        target = validate_git_switch_target(request.branch)
        await _git(service, "check-ref-format", "--branch", target)
        commit = validate_git_commit_ref(request.commit_hash) if request.commit_hash.strip() else ""
        argv = [programs["git"], "checkout", "-q", "-b", target, "--no-track", commit] if commit else [programs["git"], "switch", "-c", target]
    elif request.action == "checkout_detached":
        commit = validate_git_commit_ref(request.commit_hash)
        argv = [programs["git"], "checkout", "-q", "--detach", commit]
    elif request.action == "checkout_ref":
        async def run(command, *, allow_failure=False):
            return await _git(service, *command[1:], allow_failure=allow_failure)
        argv = await git_graph_checkout_command(request.branch, run, program=programs["git"])
    elif request.action == "branch_delete":
        target = validate_git_switch_target(request.branch)
        await _git(service, "check-ref-format", "--branch", target)
        if request.remote:
            if request.remote not in status["remotes"]:
                raise HTTPException(422, "所选远程已经变化，请刷新后再操作。")
            if request.remote == status["upstream_remote"] and target == status["upstream_branch"]:
                raise HTTPException(409, "The remote branch of the active branch cannot be deleted.")
            argv = [programs["git"], "push", request.remote, "--delete", target]
        else:
            if target == status["branch"]:
                raise HTTPException(409, "The active branch cannot be deleted.")
            argv = [programs["git"], "branch", "-D" if request.force_branch else "-d", target]
    elif request.action == "switch":
        target = validate_git_switch_target(request.branch)
        await _git(service, "check-ref-format", "--branch", target)
        _, local_code, _ = await _git(service, "show-ref", "--verify", "--quiet", f"refs/heads/{target}", allow_failure=True)
        argv = [programs["git"], "switch", "--", target]
        if local_code != 0:
            known_remotes = sorted(
                (r for r in status.get("remotes", []) if isinstance(r, str) and r),
                key=len,
                reverse=True,
            )
            for remote_name in known_remotes:
                prefix = f"{remote_name}/"
                if not target.startswith(prefix):
                    continue
                local_branch = target[len(prefix):]
                if not local_branch:
                    continue
                _, remote_code, _ = await _git(service, "show-ref", "--verify", "--quiet", f"refs/remotes/{target}", allow_failure=True)
                if remote_code == 0:
                    _, tracked_local_code, _ = await _git(service, "show-ref", "--verify", "--quiet", f"refs/heads/{local_branch}", allow_failure=True)
                    if tracked_local_code == 0:
                        argv = [programs["git"], "switch", "--", local_branch]
                    else:
                        argv = [programs["git"], "switch", "--track", "--", target]
                    break
    elif request.action == "commit":
        if request.stage_all:
            if not request.message.strip() and not request.amend:
                raise HTTPException(422, "请填写提交说明。")
            if status.get("conflicts"):
                raise HTTPException(409, "请先解决冲突再暂存并提交。")
            await run_workbench_command(service, [programs["git"], "add", "--all"],
                env=environment, shell_policy=policy, permission_scope=scope, programs=programs)
        if request.amend:
            if request.message.strip():
                argv, input_text = [programs["git"], "commit", "--amend", "--file"], request.message
            else:
                argv = [programs["git"], "commit", "--amend", "--no-edit"]
        else:
            if not request.message.strip():
                raise HTTPException(422, "请填写提交说明。")
            argv, input_text = [programs["git"], "commit", "--file"], request.message
    elif request.action == "stash_push":
        msg = request.message.strip()
        argv = [
            programs["git"],
            "stash",
            "push",
            *(["-u"] if request.include_untracked else []),
            *(["-m", msg] if msg else []),
        ]
    elif request.action == "stash_apply":
        ref = validate_stash_ref(request.stash_ref)
        argv = [programs["git"], "stash", "apply", ref]
    elif request.action == "stash_pop":
        ref = validate_stash_ref(request.stash_ref)
        argv = [programs["git"], "stash", "pop", ref]
    elif request.action == "stash_drop":
        ref = validate_stash_ref(request.stash_ref)
        argv = [programs["git"], "stash", "drop", ref]
    elif request.action == "tag_create":
        tag_name = validate_git_tag_name(request.tag_name)
        await _git(service, "check-ref-format", f"refs/tags/{tag_name}")
        target_commit = validate_git_commit_ref(request.commit_hash) if request.commit_hash.strip() else ""
        msg = request.message.strip()
        argv = [programs["git"], "tag", *(["-a", "-m", msg] if msg else []), "--", tag_name]
        if target_commit:
            argv.append(target_commit)
    elif request.action == "cherry_pick":
        commit_hash = validate_git_commit_ref(request.commit_hash)
        argv = [programs["git"], "cherry-pick", commit_hash]
    elif request.action == "tag_delete":
        tag_name = validate_git_tag_name(request.tag_name)
        argv = [programs["git"], "tag", "-d", tag_name]
    elif request.action in {"cherry_pick_continue", "cherry_pick_abort"}:
        if not status.get("cherry_pick_in_progress"):
            raise HTTPException(409, "当前没有正在进行的 Cherry-pick 操作。")
        flag = "--continue" if request.action == "cherry_pick_continue" else "--abort"
        argv = [programs["git"], "-c", "core.editor=true", "cherry-pick", flag]
    elif request.action == "reset":
        commit_hash = validate_git_commit_ref(request.commit_hash)
        mode = "mixed" if request.reset_mode == "mixed" else "soft"
        argv = [programs["git"], "reset", f"--{mode}", commit_hash]
    elif request.action == "rebase_start":
        if status.get("rebase_in_progress"):
            raise HTTPException(409, "当前已有正在进行的变基操作。")
        target = validate_git_rebase_target(request.rebase_onto or request.base)
        argv = [programs["git"], "-c", "core.editor=true", "rebase", "--", target]
    elif request.action in {"rebase_continue", "rebase_abort", "rebase_skip"}:
        if not status.get("rebase_in_progress"):
            raise HTTPException(409, "当前没有正在进行的变基操作。")
        flag = {
            "rebase_continue": "--continue",
            "rebase_abort": "--abort",
            "rebase_skip": "--skip",
        }[request.action]
        argv = [programs["git"], "-c", "core.editor=true", "rebase", flag]
    elif request.action in {"pull", "sync"}:
        remote, branch = delivery_sync_target(status)
        pulled = await run_workbench_command(service,
            [programs["git"], "pull", "--no-edit", "--", remote, branch],
            env=environment, shell_policy=policy, permission_scope=scope, programs=programs)
        output = pulled.stdout.strip()
        if request.action == "sync":
            require_workspace_registration(service, request.expected_registration_id)
            current = await executor_delivery_status(service, include_github=False, programs=programs)
            if current.get("branch") != request.expected_branch or delivery_sync_target(current) != (remote, branch):
                raise HTTPException(409, "同步期间当前分支或上游已变化，请刷新后再操作。")
            pushed = await run_workbench_command(service,
                [programs["git"], "push", "--", remote, f"HEAD:refs/heads/{branch}"],
                env=environment, shell_policy=policy, permission_scope=scope, programs=programs)
            output = "\n".join(value for value in (output, pushed.stdout.strip()) if value)
        return {"message": output, "url": "", **service.identity()}
    elif request.action == "merge_continue":
        if not status.get("merge_in_progress") or status.get("conflicts"):
            raise HTTPException(409, "当前没有可继续的合并，请先解决冲突。")
        argv = [programs["git"], "-c", "core.editor=true", "merge", "--continue"]
    elif request.action in {"push", "publish"}:
        if not status["branch"] or request.remote not in status["remotes"]:
            raise HTTPException(422, "请选择当前仓库的远端，并切换到一个分支。")
        argv = [programs["git"], "push", *(["--force-with-lease"] if request.force_with_lease else []),
            "--set-upstream", "--", request.remote, "HEAD"]
    elif request.action in {"draft_pr", "create_pr"}:
        github = status["github"]
        if not github["eligible"]:
            raise HTTPException(409, "当前仓库未关联 GitHub，暂不能创建 PR。")
        if not github["available"]:
            raise HTTPException(503, "所选设备尚未安装 GitHub CLI。")
        if not github["authenticated"]:
            raise HTTPException(401, "请在所选设备连接 GitHub 后刷新。")
        if not request.title.strip() or not request.base.strip() or not status["branch"]:
            raise HTTPException(422, "请填写 PR 标题、目标分支，并切换到一个分支。")
        argv = [programs["gh"], "pr", "create", *(["--draft"] if request.action == "draft_pr" else []), "--head", status["branch"], "--base", request.base,
            "--title", request.title, "--body-file"]
        input_text = request.body
    else:
        raise HTTPException(422, f"Unsupported Git delivery action: {request.action}")
    result = await run_workbench_command(service, argv, env=environment, shell_policy=policy,
        permission_scope=scope, input_text=input_text, programs=programs,
        allow_failure=request.action == "branch_delete")
    if request.action == "branch_delete" and result.exit_code:
        if request.action == "branch_delete" and not request.remote and not request.force_branch and "not fully merged" in result.stderr:
            raise HTTPException(409, {"code": "branch_not_fully_merged", "message": result.stderr.strip()})
        raise HTTPException(409, result.stderr.strip() or result.stdout.strip())
    return {"message": result.stdout.strip(), "url": result.stdout.strip() if request.action in {"draft_pr", "create_pr"} else "", **service.identity()}
