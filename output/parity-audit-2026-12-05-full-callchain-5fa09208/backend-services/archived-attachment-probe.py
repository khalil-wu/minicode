"""Compare active/archived attachment reads using production service functions.

All sessions, ownership, and bytes are in memory. No live conversation, file
store, network, Electron UI, or reference application is accessed.
"""
from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
import sys
from types import SimpleNamespace

AUDIT_DIRECTORY = Path(__file__).resolve().parent
REPOSITORY = AUDIT_DIRECTORY.parents[2]
sys.path.insert(0, str(REPOSITORY))

from backend.services.chat_api_service import (  # noqa: E402
    ChatApiServiceError,
    attachment_native_payload,
    attachment_preview_payload,
)


def main() -> None:
    owner_id = "audit-archived-conversation"
    workspace = "/audit-in-memory-workspace"
    artifact_id = "audit-attachment"
    body = b"Audit-owned attachment text."
    conversation = SimpleNamespace(id=owner_id, archived=False)
    reads: list[dict[str, str]] = []

    def get_payload(identifier: str, *, conversation_id: str, workspace_root: str):
        reads.append({"artifact_id": identifier, "conversation_id": conversation_id,
                      "workspace_root": workspace_root})
        if (identifier, conversation_id, workspace_root) != (artifact_id, owner_id, workspace):
            return None
        return {
            "artifact_id": artifact_id,
            "content": body.decode(),
            "native_data": base64.b64encode(body).decode(),
            "metadata": {"attachment": {"file_name": "audit.txt", "media_type": "text/plain",
                                         "kind": "document", "size_bytes": len(body)}},
        }

    session = SimpleNamespace(
        conversation_repo=SimpleNamespace(
            get_conversation=lambda identifier: conversation if identifier == owner_id else None),
        session_lifecycle=SimpleNamespace(workspace_root_for_conversation=lambda _: workspace),
    )
    manager = SimpleNamespace(get_session=lambda identifier: session if identifier == "audit-session" else None)
    attachment_store = SimpleNamespace(get_payload=get_payload)
    common = dict(session_id="audit-session", conversation_id=owner_id, artifact_id=artifact_id,
                  ws_manager=manager, attachment_store=attachment_store)
    observed = []
    for archived in (False, True):
        conversation.archived = archived
        for name, function in (("preview", attachment_preview_payload), ("native", attachment_native_payload)):
            previous_reads = len(reads)
            try:
                value = function(**common)
                response = {"status": 200, "content_matches": value[0] == body if name == "native"
                            else value["content"] == body.decode()}
            except ChatApiServiceError as error:
                response = {"status": error.status_code, "detail": error.detail}
            observed.append({"archived": archived, "operation": name, **response,
                             "owner_scoped_store_reads": len(reads) - previous_reads})

    evidence = {
        "issue_id": "AUDIT261205-SVC-004",
        "source_sha256": hashlib.sha256((REPOSITORY / "backend/services/chat_api_service.py").read_bytes()).hexdigest(),
        "validation_scope": "Production service functions with identical owner-scoped in-memory fixture; only archived changes. Reference UI/HTTP server not run.",
        "observed": observed,
        "store_read_requests": reads,
        "fixture_policy": "No real conversation, network, filesystem store, or product mutation. Only this evidence JSON is written.",
    }
    assert [item["status"] for item in observed] == [200, 200, 404, 404]
    assert len(reads) == 2
    (AUDIT_DIRECTORY / "archived-attachment-result.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(evidence, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
