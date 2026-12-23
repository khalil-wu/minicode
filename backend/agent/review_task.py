"""Codex review task inputs and result projection; execution uses SDKSession.query.

Ported from OpenAI Codex, commit 37103d7f01e82162472c6fba7b4088d5a1303321:
prompts/src/review_request.rs, core/src/tasks/review.rs and
protocol/src/review_format.rs. See NOTICE.source-review-task.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, replace
import json
from pathlib import Path
from typing import Any


_RESOURCES = Path(__file__).with_name("codex_prompt_resources")
REVIEW_PROMPT = (_RESOURCES / "review-rubric.md").read_text()
REVIEW_FALLBACK_MESSAGE = "Reviewer failed to output a response."
_REVIEW_EXIT_SUCCESS = (_RESOURCES / "review-exit-success.xml").read_text()
_REVIEW_EXIT_INTERRUPTED = (_RESOURCES / "review-exit-interrupted.xml").read_text()
REVIEW_INTERRUPTED_MESSAGE = "Review was interrupted. Please re-run /review and wait for it to complete."


@dataclass(frozen=True)
class ReviewRequest:
    target: dict[str, Any]
    hint: str
    prompt: str = ""


def review_request_from_target(raw: Any) -> ReviewRequest:
    if not isinstance(raw, Mapping):
        raise ValueError("target is required")
    kind = raw.get("type")
    if kind == "uncommittedChanges":
        return ReviewRequest({"type": kind}, "current changes")
    if kind == "baseBranch":
        branch = raw.get("branch")
        if not isinstance(branch, str) or not branch.strip():
            raise ValueError("branch must not be empty")
        branch = branch.strip()
        return ReviewRequest({"type": kind, "branch": branch}, f"changes against '{branch}'")
    if kind == "commit":
        sha = raw.get("sha")
        if not isinstance(sha, str) or not sha.strip():
            raise ValueError("sha must not be empty")
        sha = sha.strip()
        title = raw.get("title")
        if title is not None and not isinstance(title, str):
            raise ValueError("title must be a string or null")
        title = title.strip() or None if title is not None else None
        hint = f"commit {sha[:7]}" + (f": {title}" if title else "")
        return ReviewRequest({"type": kind, "sha": sha, "title": title}, hint)
    if kind == "custom":
        instructions = raw.get("instructions")
        if not isinstance(instructions, str) or not instructions.strip():
            raise ValueError("instructions must not be empty")
        instructions = instructions.strip()
        return ReviewRequest({"type": kind, "instructions": instructions}, instructions)
    raise ValueError(f"Unsupported review target type: {kind!r}")


async def _merge_base_with_head(cwd: Path, branch: str) -> str | None:
    """git-utils/src/branch.rs, using the existing asynchronous Git executor."""
    from backend.diff.git_integration import GitCommandError, _run_git_result

    async def git(*args: str, optional: bool = False) -> str | None:
        result = await _run_git_result(str(cwd), *args)
        if result.returncode:
            if optional:
                return None
            raise GitCommandError(args, result.returncode, result.stderr.decode("utf-8", "replace"))
        return result.stdout.decode("utf-8", "replace").strip()

    await git("rev-parse", "--show-toplevel")
    head = await git("rev-parse", "--verify", "HEAD", optional=True)
    if not head:
        return None
    branch_ref = await git("rev-parse", "--verify", branch, optional=True)
    if not branch_ref:
        return None
    upstream = await git("rev-parse", "--abbrev-ref", "--symbolic-full-name", f"{branch}@{{upstream}}", optional=True)
    if upstream:
        counts = await git("rev-list", "--left-right", "--count", f"{branch}...{upstream}", optional=True)
        if counts and len(counts.split()) == 2 and int(counts.split()[1]) > 0:
            branch_ref = await git("rev-parse", "--verify", upstream, optional=True) or branch_ref
    return await git("merge-base", head, branch_ref)


async def resolve_review_request(request: ReviewRequest, cwd: Path) -> ReviewRequest:
    target = request.target
    kind = target["type"]
    if kind == "uncommittedChanges":
        prompt = "Review the current code changes (staged, unstaged, and untracked files) and provide prioritized findings."
    elif kind == "commit":
        sha, title = target["sha"], target["title"]
        prompt = (f'Review the code changes introduced by commit {sha} ("{title}"). Provide prioritized, actionable findings.'
                  if title else f"Review the code changes introduced by commit {sha}. Provide prioritized, actionable findings.")
    elif kind == "baseBranch":
        branch = target["branch"]
        merge_base = await _merge_base_with_head(cwd, branch)
        prompt = (f"Review the code changes against the base branch '{branch}'. The merge base commit for this comparison is {merge_base}. Run `git diff {merge_base}` to inspect the changes relative to {branch}. Provide prioritized, actionable findings."
                  if merge_base else f'Review the code changes against the base branch \'{branch}\'. Start by finding the merge diff between the current branch and {branch}\'s upstream e.g. (`git merge-base HEAD "$(git rev-parse --abbrev-ref "{branch}@{{upstream}}")"`), then run `git diff` against that SHA to see what changes we would merge into the {branch} branch. Provide prioritized, actionable findings.')
    else:
        prompt = target["instructions"]
    return replace(request, prompt=prompt)


def review_config(parent: Any, *, cwd: Path) -> Any:
    from backend.agents.source_roles import project_role_config
    from backend.permissions.approval_policy import ApprovalPolicy

    if parent.config_layer_stack is None:
        # Match the SDK's existing fallback before applying child-only flags.
        from backend.config import load_config_layer_stack
        parent = replace(parent, config_layer_stack=load_config_layer_stack(cwd=cwd))
    config = project_role_config(parent, {
        "web_search": "disabled",
        "features": {"web_search_request": False, "web_search_cached": False,
                     "standalone_web_search": False, "goals": False,
                     "multi_agent": False, "multi_agent_v2": False},
    })
    model = parent.review_model or parent.llm.model
    llm = replace(config.llm, model=model, input_modalities=() if model != parent.llm.model else parent.llm.input_modalities)
    policy = config.model_request_policy
    if policy is not None:
        policy = replace(policy, model=model, final_output_json_schema=None)
    return replace(config, llm=llm, base_instructions=REVIEW_PROMPT,
                   permissions=replace(config.permissions, approval_policy=ApprovalPolicy.parse("never")),
                   model_request_policy=policy, include_collaboration_mode_instructions=False)


def build_review_context(parent: Any, *, config: Any, llm: Any, workspace_root: Path,
                         skill_manager: Any, memory_manager: Any) -> Any:
    from backend.agent.context import ContextBuilder

    return ContextBuilder(
        token_budget=config.token_budget, agent_settings=config.agent, llm=llm,
        memory_manager=memory_manager, conversation_id=parent._conversation_id,
        workspace_root=workspace_root, developer_instructions=parent._developer_instructions,
        base_instructions=REVIEW_PROMPT, skill_manager=skill_manager,
        skill_config_stack=config.config_layer_stack,
        inherited_user_instructions=parent.export_inherited_user_instructions(),
        client_supplies_worktree_preference=parent._client_supplies_worktree_preference,
    )


def _structured_output(raw: Any) -> dict[str, Any] | None:
    def number(value: Any) -> bool:
        return type(value) in {int, float}

    if not isinstance(raw, dict) or not isinstance(raw.get("findings"), list):
        return None
    if any(not isinstance(raw.get(key), str) for key in ("overall_correctness", "overall_explanation")) or not number(raw.get("overall_confidence_score")):
        return None
    findings = []
    for finding in raw["findings"]:
        if not isinstance(finding, dict) or any(not isinstance(finding.get(key), str) for key in ("title", "body")):
            return None
        if not number(finding.get("confidence_score")) or type(finding.get("priority")) is not int or not -(2**31) <= finding["priority"] < 2**31:
            return None
        location = finding.get("code_location")
        if not isinstance(location, dict) or not isinstance(location.get("absolute_file_path"), str):
            return None
        line_range = location.get("line_range")
        if not isinstance(line_range, dict) or any(type(line_range.get(key)) is not int or not 0 <= line_range[key] < 2**32 for key in ("start", "end")):
            return None
        findings.append({key: finding[key] for key in ("title", "body", "confidence_score", "priority", "code_location")})
    return {"findings": findings, **{key: raw[key] for key in ("overall_correctness", "overall_explanation", "overall_confidence_score")}}


def parse_review_output(text: str) -> dict[str, Any]:
    candidates = [text]
    start, end = text.find("{"), text.rfind("}")
    if 0 <= start < end:
        candidates.append(text[start:end + 1])
    for candidate in candidates:
        try:
            result = _structured_output(json.loads(candidate))
        except (ValueError, TypeError):
            result = None
        if result is not None:
            return result
    return {"findings": [], "overall_correctness": "", "overall_explanation": text, "overall_confidence_score": 0.0}


def format_review_findings(findings: list[dict[str, Any]]) -> str:
    lines = ["", "Full review comments:" if len(findings) > 1 else "Review comment:"]
    for finding in findings:
        location = finding["code_location"]
        span = location["line_range"]
        lines.extend(["", f'- {finding["title"]} — {location["absolute_file_path"]}:{span["start"]}-{span["end"]}'])
        lines.extend(f"  {line}" for line in finding["body"].splitlines())
    return "\n".join(lines)


def render_review_output(output: dict[str, Any]) -> str:
    sections = [output["overall_explanation"].strip()]
    if output["findings"]:
        sections.append(format_review_findings(output["findings"]).strip())
    return "\n\n".join(section for section in sections if section) or REVIEW_FALLBACK_MESSAGE


def review_exit_messages(output: dict[str, Any] | None) -> tuple[str, str]:
    if output is None:
        return (_REVIEW_EXIT_INTERRUPTED, REVIEW_INTERRUPTED_MESSAGE)
    results = output["overall_explanation"].strip()
    if output["findings"]:
        results += "\n" + format_review_findings(output["findings"])
    return (_REVIEW_EXIT_SUCCESS.replace("{{results}}", results), render_review_output(output))


def parent_history_transcript(transcript: Any) -> list[dict[str, Any]]:
    """Rebuild parent history when the private provider snapshot is missing.

    Identify only turns admitted by review/start. Legacy turn/start markers
    and unrelated assistant/tool messages retain their original behavior.
    """
    result = []
    for row in transcript or ():
        if not isinstance(row, dict):
            continue
        turn_id = row.get("turn_id")
        if row.get("role") == "user" and row.get("root_turn_id") and row.get("excludeFromContext") is True:
            # A review delegate's public input is not a parent model input.
            continue
        if not turn_id or row.get("role") != "assistant":
            result.append(row)
            continue
        items = {
            item["id"]: item for block in (row.get("blocks") or ())
            if isinstance(block, Mapping) and block.get("type") == "thread_item"
            and isinstance(item := block.get("item"), Mapping) and isinstance(item.get("id"), str)
        }
        if items.get(f"review_task_enter_{turn_id}", {}).get("type") != "enteredReviewMode":
            result.append(row)
            continue
        exit_item = items.get(f"review_exit_{turn_id}", {})
        if exit_item.get("type") != "exitedReviewMode":
            # An unfinished delegate's tool output is never parent history.
            continue
        text = str(exit_item.get("review") or "")
        if text == REVIEW_FALLBACK_MESSAGE and row.get("content") == REVIEW_INTERRUPTED_MESSAGE:
            user_text, text = review_exit_messages(None)
        else:
            results = "" if text == REVIEW_FALLBACK_MESSAGE else text
            if results.startswith(("Review comment:\n\n- ", "Full review comments:\n\n- ")):
                results = "\n\n" + results
            user_text = _REVIEW_EXIT_SUCCESS.replace("{{results}}", results)
        result.extend([{"role": "user", "content": user_text}, {"role": "assistant", "content": text}])
    return result


@dataclass
class ReviewEventBuffer:
    """Hide final JSON/deltas while forwarding earlier completed assistant messages."""
    pending: dict[str, Any] | None = None
    last_text: str | None = None

    def consume(self, event_type: str, data: Mapping[str, Any]) -> tuple[bool, dict[str, Any] | None]:
        if event_type in {"agent_message.delta", "text_chunk"}:
            return True, None
        if event_type != "item.completed":
            return False, None
        item = data.get("item")
        if not isinstance(item, Mapping) or item.get("type") not in {"agent_message", "agentMessage"}:
            return False, None
        previous = self.pending
        self.pending = dict(item)
        self.last_text = str(item.get("text") or "")
        return True, previous
