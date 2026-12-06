"""Real sender capture -> retained snapshot -> review service/harness input.

The active sender lookup and model response are explicit in-memory fixtures.
No external provider, delivery transport, real shell or UI participates.
The reference expectation is the documented Rust String.len UTF-8 byte gate.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT))


async def run_case(tmp_path, name, user_text, assistant_text=None):
    from backend.agent.guardian.retained import GuardianEvidenceOwner, RetainedMessage, role_lines
    from backend.agent.guardian.sender_context import capture_sender_user_messages
    from backend.agent.guardian.sender_evidence import SENDER_MESSAGES_START, SENDER_MESSAGES_END
    from backend.agent.guardian.runtime import GuardianRuntime
    from backend.agent.guardian.service import GuardianReviewService
    from backend.tests.test_codex_guardian import FixtureModel, guardian_context

    source = GuardianEvidenceOwner()
    if assistant_text is not None:
        source.retained.record_message("assistant", RetainedMessage("sender-turn", "sender-a", assistant_text), acceptance_order=0)
    source.retained.record_message("user", RetainedMessage("sender-turn", "sender-u", user_text), acceptance_order=1)
    sender_id = "f63b5f00-1111-4111-8111-111111111111"
    receiver_id = "f63b5f00-2222-4222-8222-222222222222"
    delivery = {"type": "function_call_output", "id": "host-delivery", "call_id": None,
        "namespace": "codex_app", "name": "send_message_to_thread",
        "output": f"<codex_delegation><source_thread_id>{sender_id}</source_thread_id><input>review this task</input></codex_delegation>"}
    lookups = []

    def active_lookup(thread_id):
        lookups.append(thread_id)
        assert thread_id == sender_id
        return source.retained

    fragment = await capture_sender_user_messages(delivery, receiver_id, active_context_lookup=active_lookup)
    assert fragment is not None and len(fragment.messages) == 1 and lookups == [sender_id]
    receiver = GuardianEvidenceOwner()
    receiver.record_sender_messages(fragment)
    context, action = guardian_context(tmp_path)
    models = []

    def model_factory(config, **kwargs):
        model = FixtureModel(config)
        models.append(model)
        return model

    service = GuardianReviewService(receiver.snapshot,
        runtime_factory=lambda **kwargs: GuardianRuntime(**kwargs, llm_factory=model_factory))
    try:
        receipt = await service.decide(action, context, required=True)
        assert receipt.status == "approved"
        prompt_text = "\n".join(message.content for message in models[0].calls[0][0] if isinstance(message.content, str))
        sender_section = prompt_text.split(SENDER_MESSAGES_START, 1)[1].split(SENDER_MESSAGES_END, 1)[0]
        user_bytes = len(role_lines("user", user_text).encode("utf-8"))
        assistant_bytes = len(role_lines("assistant", assistant_text).encode("utf-8")) if assistant_text is not None else 0
        result = {"case": name, "user_rendered_characters": len(role_lines("user", user_text)),
            "user_rendered_bytes": user_bytes, "assistant_rendered_bytes": assistant_bytes,
            "reference_user_within_900_bytes": user_bytes <= 900,
            "reference_complete_exchange_within_900_bytes": user_bytes + assistant_bytes <= 900,
            "actual_user_in_reviewer_model_input": user_text in sender_section,
            "actual_assistant_in_reviewer_model_input": assistant_text in sender_section if assistant_text is not None else None,
            "actual_omission_notice": "unavailable" in sender_section,
            "reviewer_final_status": receipt.status}
        assert result["actual_user_in_reviewer_model_input"], result
        assert not result["actual_omission_notice"], result
        if assistant_text is not None:
            assert result["actual_assistant_in_reviewer_model_input"], result
        return result
    finally:
        await service.aclose()


async def main(tmp_root):
    cases = [("ascii_within_budget", "a" * 850, None), ("chinese_user_over_bytes", "中" * 400, None),
        ("emoji_user_over_bytes", "🙂" * 230, None), ("chinese_assistant_exchange_over_bytes", "yes", "前" * 300)]
    rows = []
    for index, case in enumerate(cases):
        path = tmp_root / str(index)
        path.mkdir()
        rows.append(await run_case(path, *case))
    output = {"cases": rows,
        "scope": "Production sender capture, owner record/snapshot, service/pool/GuardianRuntime/QueryEngine to synthetic reviewer model input; active sender lookup and model reply are fixtures. No full admission, real cross-thread transport, provider, shell or UI.",
        "sha256": {name: hashlib.sha256((ROOT / name).read_bytes()).hexdigest() for name in [
            "backend/agent/guardian/sender_evidence.py", "backend/agent/guardian/sender_context.py",
            ".tmp/codex-src/codex-rs/core/src/context/guardian_sender_messages.rs"]}}
    Path(__file__).with_suffix(".json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="guardian-sender-", dir=Path(__file__).parent) as temporary:
        task_root = Path(temporary)
        os.environ["MINICODE_STATE_ROOT"] = str(task_root / "state")
        asyncio.run(main(task_root))
