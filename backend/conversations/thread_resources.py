"""Durable thread resource references, independent of uploaded message files."""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, UTC
import hashlib
import json
from urllib.parse import quote, unquote, urlparse

from backend.atomic_io import canonical_file_path_key
from backend.ids import new_uuid7


def resource_reference(attachment_type, identity_key, payload):
    return {"id": new_uuid7(), "attachment_type": attachment_type, "identity_key": identity_key,
        "payload": deepcopy(payload), "created_at": int(datetime.now(UTC).timestamp())}


def validate_resource_identity(attachment_type, identity_key, payload=None):
    for name, value in (("attachment_type", attachment_type), ("identity_key", identity_key)):
        if not isinstance(value, str) or not value.strip() or len(value.encode("utf-8")) > 256:
            raise ValueError(f"{name} must be a nonempty string of at most 256 bytes")
    if len(json.dumps(payload, ensure_ascii=False, separators=(",", ":"), allow_nan=False).encode("utf-8")) > 64 * 1024:
        raise ValueError("Resource payload must not exceed 65536 bytes")


def _is_github_public_host(host: str) -> bool:
    return host == "github.com" or host.endswith(".github.com") or host.endswith(".ghe.com")


def _has_invalid_project_parts(parts):
    return any(
        not part or part in {".", ".."} or any(char.isspace() or char in "/\\" for char in part)
        for part in parts
    )


def _bound_pull_request_identity(raw_identity: str) -> str:
    encoded = raw_identity.encode("utf-8")
    if len(encoded) <= 256:
        return raw_identity
    return "pull_request:sha256:" + hashlib.sha256(encoded).hexdigest()


def _parse_gitlab_merge_request(url, parsed, host):
    raw_path = parsed.path[1:] if parsed.path.startswith("/") else parsed.path
    parts = [unquote(part) for part in raw_path.split("/")]
    if parts and parts[-1] == "":
        parts.pop()
    merge_route = next(
        (index for index in range(2, len(parts) - 2) if parts[index] == "-" and parts[index + 1].lower() == "merge_requests"),
        None,
    )
    if merge_route is None:
        return None
    if parsed.scheme != "https" or parsed.port not in {None, 443} or parsed.username or parsed.password or "\\" in url:
        raise ValueError("A GitLab merge request requires an HTTPS project URL")
    if _has_invalid_project_parts(parts):
        raise ValueError("Invalid pull request project identity")
    owner = "/".join(parts[:merge_route - 1])
    repository = parts[merge_route - 1]
    number = parts[merge_route + 2] if len(parts) > merge_route + 2 else ""
    if not owner or not repository or not number.isascii() or not number.isdigit() or int(number) < 1:
        raise ValueError("Invalid pull request project identity")
    return "gitlab", host, owner.lower(), repository.lower(), int(number), "https", None


def _parse_github_pull_request(url, parsed, host):
    if host == "gitlab.com" or "/-/merge_requests/" in (parsed.path or "").lower():
        return None
    if parsed.username or parsed.password or "\\" in url:
        raise ValueError("Invalid pull request project identity")
    if _is_github_public_host(host) and (parsed.scheme != "https" or parsed.port not in {None, 443}):
        raise ValueError("A public GitHub pull request requires an HTTPS project URL")
    parts = [unquote(part) for part in parsed.path.strip("/").split("/")]
    if len(parts) < 4 or parts[2] != "pull":
        return None
    owner, repository, number = parts[0], parts[1], parts[3]
    if (
        not owner
        or not repository
        or not number.isascii()
        or not number.isdigit()
        or int(number) < 1
        or _has_invalid_project_parts(parts[:2])
    ):
        raise ValueError("Invalid pull request project identity")
    default_port = 443 if parsed.scheme == "https" else 80
    explicit_port = parsed.port if parsed.port not in {None, default_port} else None
    return "github", host, owner.lower(), repository.lower(), int(number), parsed.scheme, explicit_port


def parse_pull_request_url(url):
    if not isinstance(url, str):
        raise ValueError("A pull request URL must identify its original host, owner, repository and number")
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("A pull request URL must identify its original host, owner, repository and number")
    host = parsed.hostname.lower().rstrip(".")
    if not _is_github_public_host(host):
        gitlab = _parse_gitlab_merge_request(url, parsed, host)
        if gitlab is not None:
            return gitlab[:5]
    github = _parse_github_pull_request(url, parsed, host)
    if github is not None:
        return github[:5]
    raise ValueError("A pull request URL must identify its original host, owner, repository and number")


def _parse_pull_request_url_with_origin(url):
    if not isinstance(url, str):
        raise ValueError("A pull request URL must identify its original host, owner, repository and number")
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("A pull request URL must identify its original host, owner, repository and number")
    host = parsed.hostname.lower().rstrip(".")
    if not _is_github_public_host(host):
        gitlab = _parse_gitlab_merge_request(url, parsed, host)
        if gitlab is not None:
            return gitlab
    github = _parse_github_pull_request(url, parsed, host)
    if github is not None:
        return github
    raise ValueError("A pull request URL must identify its original host, owner, repository and number")


def pull_request_identity(url):
    _provider, host, owner, repository, number, scheme, port = _parse_pull_request_url_with_origin(url)
    host_token = f"{host}:{port}" if port is not None else host
    if scheme == "http":
        host_token = f"http://{host_token}"
    raw = json.dumps([host_token, owner, repository, number], separators=(",", ":"))
    return _bound_pull_request_identity(raw)


def pull_request_resource(url, *, root=None, head_branch=None):
    provider, host, owner, repository, number, scheme, port = _parse_pull_request_url_with_origin(url)
    host_token = f"{host}:{port}" if port is not None else host
    identity_host = f"http://{host_token}" if scheme == "http" else host_token
    identity = _bound_pull_request_identity(
        json.dumps([identity_host, owner, repository, number], separators=(",", ":"))
    )
    project = "/".join(quote(part, safe="") for part in [*owner.split("/"), repository])
    route = f"-/merge_requests/{number}" if provider == "gitlab" else f"pull/{number}"
    return identity, {"url": f"{scheme}://{host_token}/{project}/{route}", "root": root, "headBranch": head_branch}


def worktree_identity_keys(path):
    canonical = canonical_file_path_key(path)
    encoded = canonical.encode("utf-8")
    if len(encoded) <= 256:
        return canonical, canonical
    return canonical, "worktree:sha256:" + hashlib.sha256(encoded).hexdigest()


def worktree_identity(path):
    return worktree_identity_keys(path)[1]


def set_worktree_reference(record, path, workspace_root, *, backend="git", source_cwd=None):
    canonical, identity = worktree_identity_keys(path)
    previous_identities = {identity, canonical}
    existing = next((item for item in record.resource_references
        if item["attachment_type"] == "worktree" and item["identity_key"] in previous_identities), None)
    if existing is not None:
        existing["identity_key"] = identity
        return existing
    payload = {"root": path, "workspaceRoot": workspace_root, "backend": backend}
    if source_cwd:
        payload["sourceCwd"] = source_cwd
    validate_resource_identity("worktree", identity, payload)
    if len(record.resource_references) >= 100:
        raise ValueError("A conversation can retain at most 100 resource references")
    created = resource_reference("worktree", identity, payload)
    record.resource_references.append(created)
    return created


def merged_thread_attachments(record, thread_id: str | None = None) -> list[dict]:
    """Return a unified view of `context_snapshot["app_server_attachments"]` and `record.resource_references`.

    Deduplicates entries by `(attachmentType, identityKey)` and canonical path key for worktrees
    so `thread/attachment/list`, `thread/attachment/ownerList`, and `list_worktrees` always share
    one consistent ledger.
    """
    import time

    if record is None:
        return []
    tid = str(thread_id or getattr(record, "id", "") or "")
    snapshot = getattr(record, "context_snapshot", None)
    raw_app = snapshot.get("app_server_attachments") if isinstance(snapshot, dict) else None
    merged: list[dict] = []
    seen_exact: set[tuple[str, str]] = set()
    seen_worktree_paths: set[str] = set()

    def _worktree_key_for(attachment_type: str, identity_key: str, payload: object) -> str | None:
        if attachment_type != "worktree":
            return None
        raw_root = payload.get("root") if isinstance(payload, dict) else None
        target = raw_root if isinstance(raw_root, str) and raw_root.strip() else identity_key
        if not target:
            return None
        try:
            return canonical_file_path_key(target)
        except Exception:
            return target

    if isinstance(raw_app, list):
        for item in raw_app:
            if not isinstance(item, dict):
                continue
            entry = deepcopy(item)
            att_type = str(entry.get("attachmentType") or "").strip()
            id_key = str(entry.get("identityKey") or "").strip()
            if not att_type or not id_key:
                continue
            if not entry.get("id"):
                entry["id"] = new_uuid7()
            if not entry.get("threadId") and tid:
                entry["threadId"] = tid
            if "createdAt" not in entry:
                ms = entry.get("updatedAtMs")
                entry["createdAt"] = int(ms // 1000) if isinstance(ms, (int, float)) else int(time.time())
            merged.append(entry)
            seen_exact.add((att_type, id_key))
            wt_key = _worktree_key_for(att_type, id_key, entry.get("payload"))
            if wt_key:
                seen_worktree_paths.add(wt_key)

    raw_refs = getattr(record, "resource_references", None)
    if isinstance(raw_refs, list):
        for ref in raw_refs:
            if not isinstance(ref, dict):
                continue
            att_type = str(ref.get("attachment_type") or "").strip()
            id_key = str(ref.get("identity_key") or "").strip()
            if not att_type or not id_key:
                continue
            payload = deepcopy(ref.get("payload"))
            wt_key = _worktree_key_for(att_type, id_key, payload)
            if (att_type, id_key) in seen_exact:
                continue
            if wt_key and wt_key in seen_worktree_paths:
                continue
            created_at = ref.get("created_at")
            created_s = int(created_at) if isinstance(created_at, (int, float)) else int(time.time())
            identity_out = (
                str(payload["root"])
                if att_type == "worktree" and isinstance(payload, dict) and isinstance(payload.get("root"), str) and payload.get("root")
                else id_key
            )
            entry = {
                "id": str(ref.get("id") or new_uuid7()),
                "threadId": tid,
                "attachmentType": att_type,
                "identityKey": identity_out,
                "payload": payload,
                "createdAt": created_s,
                "updatedAtMs": created_s * 1000,
            }
            merged.append(entry)
            seen_exact.add((att_type, id_key))
            seen_exact.add((att_type, identity_out))
            if wt_key:
                seen_worktree_paths.add(wt_key)

    return merged


class ThreadResourceReferences:
    def __init__(self, repository):
        self.repository = repository

    def add(self, conversation_id, attachment_type, identity_key, payload):
        validate_resource_identity(attachment_type, identity_key, payload)
        outcome = {}
        def mutate(record):
            existing = next((item for item in record.resource_references
                if item["attachment_type"] == attachment_type and item["identity_key"] == identity_key), None)
            if existing is not None:
                if attachment_type == "pull_request":
                    existing_url = existing.get("payload", {}).get("url") if isinstance(existing.get("payload"), dict) else None
                    repaired = False
                    if isinstance(existing_url, str) and existing_url:
                        try:
                            parse_pull_request_url(existing_url)
                        except ValueError:
                            repaired = True
                    else:
                        repaired = True
                    if repaired and isinstance(payload, dict) and isinstance(payload.get("url"), str):
                        parse_pull_request_url(payload["url"])
                        if not isinstance(existing.get("payload"), dict):
                            existing["payload"] = deepcopy(payload)
                        else:
                            existing["payload"]["url"] = payload["url"]
                        outcome.update(outcome="existing", attachment=deepcopy(existing))
                        return True
                outcome.update(outcome="existing", attachment=deepcopy(existing))
                return False
            if len(record.resource_references) >= 100:
                raise ValueError("A conversation can retain at most 100 resource references")
            item = resource_reference(attachment_type, identity_key, payload)
            record.resource_references.append(item)
            outcome.update(outcome="created", attachment=deepcopy(item))
        record = self.repository._mutate_meta(conversation_id, mutate, touch_updated_at=False)
        if record is None:
            raise ValueError("Conversation not found")
        return outcome

    def list(self, conversation_id, *, cursor=None, limit=100):
        record = self.repository.get_conversation_summary(conversation_id)
        if record is None:
            raise ValueError("Conversation not found")
        items = sorted(record.resource_references, key=lambda item: (item["created_at"], item["id"]))
        after = None
        if cursor is not None:
            fields = cursor.split("|")
            if len(fields) != 3 or fields[0] != conversation_id or not fields[2]:
                raise ValueError("Invalid resource pagination cursor")
            after = [int(fields[1]), fields[2]]
        page = self._page(items, after, limit, key=lambda item: [item["created_at"], item["id"]])
        if page["next_cursor"] is not None:
            created_at, identifier = page["next_cursor"]
            page["next_cursor"] = f"{conversation_id}|{created_at}|{identifier}"
        return page

    def remove(self, conversation_id, attachment_type, identity_key):
        validate_resource_identity(attachment_type, identity_key)
        removed = None
        def mutate(record):
            nonlocal removed
            removed = next((item for item in record.resource_references
                if item["attachment_type"] == attachment_type and item["identity_key"] == identity_key), None)
            if removed is None:
                return False
            record.resource_references.remove(removed)
        if self.repository._mutate_meta(conversation_id, mutate, touch_updated_at=False) is None:
            raise ValueError("Conversation not found")
        return removed

    def owners(self, attachment_type, identity_key, *, archived=None, cursor=None, limit=100):
        validate_resource_identity(attachment_type, identity_key)
        scope = {"attachment_type": attachment_type, "identity_key": identity_key, "archived": archived}
        after = None
        if cursor is not None:
            anchor = json.loads(cursor)
            if not isinstance(anchor, dict) or any(anchor.get(key) != value for key, value in scope.items()) or anchor.get("archived") is not archived or not isinstance(anchor.get("thread_id"), str) or not anchor["thread_id"]:
                raise ValueError("Invalid resource owner pagination cursor")
            after = anchor["thread_id"]
        owners = []
        for summary in self.repository.list_conversations(include_attached=True):
            if archived is not None and summary.archived != archived:
                continue
            if any(item["attachment_type"] == attachment_type and item["identity_key"] == identity_key
                for item in summary.resource_references):
                owners.append({"id": summary.id, "thread_id": summary.id, "archived": summary.archived})
        page = self._page(sorted(owners, key=lambda item: item["id"]), after, limit, key=lambda item: item["id"])
        if page["next_cursor"] is not None:
            page["next_cursor"] = json.dumps({**scope, "thread_id": page["next_cursor"]}, separators=(",", ":"))
        for owner in page["data"]:
            del owner["id"]
        return page

    @staticmethod
    def _page(items, after, limit, *, key):
        if isinstance(limit, bool) or not isinstance(limit, int) or limit <= 0:
            raise ValueError("Resource pagination limit must be positive")
        remaining = items if after is None else [item for item in items if key(item) > after]
        page = remaining[:limit]
        next_cursor = key(page[-1]) if len(remaining) > limit and page else None
        return {"data": deepcopy(page), "next_cursor": next_cursor}
