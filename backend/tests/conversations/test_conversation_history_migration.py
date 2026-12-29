from __future__ import annotations

import json

import pytest

from backend.conversations.import_export import import_conversation_tree
from backend.conversations.models import ConversationRecord
from backend.conversations.public_projection import project_public_conversation
from backend.conversations.repository import ConversationRepository


@pytest.mark.parametrize("layout", ["monolithic", "split"])
def test_legacy_utf8_survives_migration_current_fallback_and_original_bytes(tmp_path, layout):
    literal = "Keep the literal token \u00c3\u00a9 exactly."
    record = ConversationRecord(
        id="conv_legacy_literal", title=literal,
        transcript=[{"id": "user-old", "role": "user", "content": literal}],
        context_snapshot={"history": [{"role": "user", "content": literal}]},
    )
    if layout == "monolithic":
        payload = record.to_dict()
        payload.pop("encoding_version", None)
        sources = {tmp_path / f"{record.id}.json": json.dumps(payload, ensure_ascii=False)}
    else:
        metadata = record.to_meta_dict()
        metadata.pop("encoding_version", None)
        sources = {
            tmp_path / f"{record.id}.meta.json": json.dumps(metadata, ensure_ascii=False),
            tmp_path / f"{record.id}.transcript.jsonl": json.dumps(record.transcript[0], ensure_ascii=False) + "\n",
            tmp_path / f"{record.id}.snapshot.json": json.dumps(record.context_snapshot, ensure_ascii=False),
        }
    for path, body in sources.items():
        path.write_text(body, encoding="utf-8")
    original = {path: path.read_bytes() for path in sources}
    repo = ConversationRepository(tmp_path)
    loaded = repo.get_conversation(record.id)
    assert loaded.title == loaded.transcript[0]["content"] == literal
    assert loaded.context_snapshot["history"][0]["content"] == literal
    loaded.title = "Updated title"
    repo.save_conversation(loaded)
    cold = ConversationRepository(tmp_path).get_conversation(record.id)
    assert cold.transcript[0]["content"] == cold.context_snapshot["history"][0]["content"] == literal
    assert {path: path.read_bytes() for path in sources} == original
    manifest = json.loads((tmp_path / f"{record.id}.manifest.json").read_text(encoding="utf-8"))
    (tmp_path / f"{record.id}.g{manifest['current_generation']}.transcript.jsonl").write_text("{broken", encoding="utf-8")
    fallback = ConversationRepository(tmp_path).get_conversation(record.id)
    assert fallback.title == fallback.transcript[0]["content"] == literal
    assert fallback.context_snapshot["history"][0]["content"] == literal
    assert {path: path.read_bytes() for path in sources} == original
    assert ConversationRepository(tmp_path).delete_conversation(record.id)
    assert all(not path.exists() for path in sources)


@pytest.mark.parametrize("source,size", [("workspace_snapshot", 1), ("tool_patch", 1), ("tool_patch", 300_000)])
def test_export_import_keeps_complete_owned_diff_without_private_history(tmp_path, source, size):
    repo = ConversationRepository(tmp_path / "source")
    patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+" + "n" * size + "\n"
    created = repo.create_conversation(conversation_id="conv_export_source", context_snapshot={"history": [{"role": "system", "content": "PRIVATE_PROVIDER_MARKER"}]})
    created.transcript = [{"id": "answer", "role": "assistant", "content": "Changed a.txt", "metadata": {"turn_diff": {
        "thread_id": created.id, "conversation_id": created.id, "message_id": "answer", "turn_id": "turn", "revision": 3,
        "source": source, "diff": patch,
    }}}]
    repo.save_conversation(created)
    exported = repo.export_conversation_tree(created.id)
    assert exported["conversations"][0]["transcript"][0]["metadata"]["turn_diff"]["diff"] == patch
    assert "PRIVATE_PROVIDER_MARKER" not in json.dumps(exported)
    target = tmp_path / "target"
    result = import_conversation_tree(ConversationRepository(target), exported)
    cold = ConversationRepository(target)
    diff = cold.get_message_turn_diff(result["conversation_id"], "answer", turn_id="turn", revision=3)
    assert diff["diff"] == patch
    assert diff["thread_id"] == diff["conversation_id"] == result["conversation_id"]
    imported = cold.get_conversation(result["conversation_id"])
    public = project_public_conversation(imported)
    wire_diff = public["transcript"][0]["metadata"]["turn_diff"]
    assert wire_diff["thread_id"] == wire_diff["conversation_id"] == imported.id
    if source == "workspace_snapshot" or size > 262_144:
        assert wire_diff["diff"] is None and wire_diff["deferred"] is True
