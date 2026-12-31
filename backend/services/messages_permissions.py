"""Per-chat Messages decisions shared with the bundled stdio server."""
import hashlib
import json
import os
from pathlib import Path
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from backend.atomic_io import atomic_write_text, file_mutation_locks


class _Change(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ReadPolicy(_Change):
    action: Literal["setReadPolicy"]
    policy: Literal["ask", "allow", "allow_all"]


class SendPolicy(_Change):
    action: Literal["setSendPolicy"]
    policy: Literal["ask", "allow_all"]


class _Chat(_Change):
    contact: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=1024)]


class ReadDecision(_Chat):
    action: Literal["setReadDecision"]
    decision: Literal["ask", "allow", "never"]


class RemoveApproval(_Chat):
    action: Literal["removeReadDecision", "removeSendApproval"]


Change = Annotated[ReadPolicy | SendPolicy | ReadDecision | RemoveApproval, Field(discriminator="action")]


def permissions_path() -> Path:
    # Same priority as bundled/messages/server.mjs and its .mcp.json env_vars.
    root = (os.getenv("MINICODE_HOME") or os.getenv("MINICODE_CONFIG_DIR")
            or os.getenv("CODEX_HOME") or Path.home() / ".minicode")
    return Path(root).absolute() / "messages-permissions.json"


def _snapshot(document: dict, revision: str) -> dict:
    rules = []
    for contact, entry in document["approvedChats"].items():
        decision = entry.get("readDecision")
        if decision is None and "read" in entry:
            decision = "allow" if entry["read"] else "never"
        rules.append({"id": contact, "contact": contact, "displayName": entry.get("displayName") or contact,
                      "read": decision or "ask", "hasReadDecision": decision is not None,
                      "send": "allow" if entry.get("send") is True else "ask"})
    return {"revision": revision, "readDefault": document.get("readDefault", "ask"),
            "sendDefault": document.get("sendDefault", "ask"), "rules": rules}


def _load(raw: bytes | None) -> dict:
    try:
        doc = json.loads(raw) if raw is not None else {"version": 1}
        if (not isinstance(doc, dict) or doc.get("version", 1) != 1
                or doc.get("readDefault", "ask") not in ("ask", "allow", "allow_all")
                or doc.get("sendDefault", "ask") not in ("ask", "allow_all")):
            raise ValueError
        entries = doc.get("approvedChats", doc.get("chats", {}))
        if not isinstance(entries, dict):
            raise ValueError
        seen = set()
        for key, entry in entries.items():
            if (not key.strip() or key.strip() != key or key.lower() in seen or not isinstance(entry, dict)
                    or ("readDecision" in entry and entry["readDecision"] not in ("ask", "allow", "never"))
                    or any(field in entry and not isinstance(entry[field], bool) for field in ("read", "send"))
                    or not isinstance(entry.get("displayName") or "", str)):
                raise ValueError
            seen.add(key.lower())
        doc["approvedChats"] = entries
        return doc
    except (ValueError, UnicodeError) as exc:
        raise HTTPException(409, "Messages permissions are invalid. The original file was not changed.") from exc


def _apply(doc: dict, change: Change) -> None:
    if isinstance(change, ReadPolicy):
        doc["readDefault"] = change.policy
    elif isinstance(change, SendPolicy):
        doc["sendDefault"] = change.policy
    else:
        entries = doc["approvedChats"]
        contact = next((k for k in entries if k.lower() == change.contact.lower()), change.contact)
        entry = entries.setdefault(contact, {})
        if isinstance(change, ReadDecision):
            entry.update(readDecision=change.decision, read=change.decision == "allow")
        elif change.action == "removeReadDecision":
            entry.pop("readDecision", None)
            entry.pop("read", None)
        else:
            entry.pop("send", None)
        # Legacy read=False is an explicit denial, even with a permissive default.
        if not entry.get("send") and "read" not in entry and "readDecision" not in entry:
            del entries[contact]


def messages_permissions(change: Change | None = None, revision: str | None = None) -> dict:
    path = permissions_path()
    try:
        with file_mutation_locks([path]):
            raw = path.read_bytes() if path.exists() else None
            document = _load(raw)
            current = hashlib.sha256(raw or b"").hexdigest()
            if change is not None:
                if revision != current:
                    raise HTTPException(409, "Messages permissions changed. Reload before retrying.")
                _apply(document, change)
                document.pop("chats", None)
                content = json.dumps(document, ensure_ascii=False, indent=2) + "\n"
                atomic_write_text(path, content, mode=0o600, preserve_line_endings=False)
                current = hashlib.sha256(content.encode()).hexdigest()
            return _snapshot(document, current)
    except OSError as exc:
        raise HTTPException(503, "Could not access Messages permissions.") from exc
