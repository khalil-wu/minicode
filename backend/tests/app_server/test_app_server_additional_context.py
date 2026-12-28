"""Client world-state inputs from v2 JSON-RPC through Responses and cold replay."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import hashlib
import json
import shlex
import sys
from uuid import UUID

import pytest

from backend.agent.context import ContextBuilder
from backend.app_server.additional_context import decode_additional_context, validate_additional_context_names
from backend.app_server.protocol import JsonRpcError
from backend.app_server.service import AppServerService
from backend.conversations.repository import ConversationRepository
from backend.tests.support.guardian_http_fixture import http_endpoint, send_sse
from backend.tests.app_server.test_app_server_message_phase import (
    _desktop_socket, _isolate_settings_env, _responses, _write_phase_settings,
)
from backend.tests.app_server.test_app_server_prompt_and_shell_lifecycle import _RpcHarness


@pytest.mark.asyncio
@pytest.mark.parametrize("experimental", [False, True])
async def test_structure_precedes_capability_and_semantics_follow_it(tmp_path, monkeypatch, experimental):
    _isolate_settings_env(monkeypatch, tmp_path)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    service = AppServerService(repository=ConversationRepository(tmp_path / "store"), default_workspace=workspace)
    harness = _RpcHarness(service)
    try:
        await harness.rpc(1, "initialize", {"clientInfo": {"name": "fixture", "version": "1"},
            "capabilities": {"experimentalApi": experimental}})
        await harness.rpc(2, "initialized", {})
        tid = (await harness.rpc(3, "thread/start", {"cwd": str(workspace)}))["thread"]["id"]
        missing = "00000000-0000-4000-8000-000000000123"
        params = {"threadId": tid, "input": [{"type": "text", "text": "Inspect."}]}
        bad_name = {"k": {"kind": "untrusted", "value": "text", "name": "Bad"}}
        bad_app = {"k": {"kind": "application", "value": "text", "name": "label"}}
        seq = 3
        for method in ("turn/start", "turn/steer"):
            inactive = f"thread not found: {missing}" if method == "turn/start" else "no active turn to steer"
            gate = f"{method}.additionalContext requires experimentalApi capability"
            base = {**params, **({"threadId": missing} if method == "turn/start" else {"expectedTurnId": "absent"})}
            invalid = [
                ([], "invalid type: sequence, expected a map"),
                (7, "invalid type: integer `7`, expected a map"),
                ({"k": None}, "invalid type: null, expected struct AdditionalContextEntry"),
                ({"k": ["v", "untrusted"]}, "invalid length 2, expected struct AdditionalContextEntry with 3 elements"),
                ({"k": ["v", "untrusted", None, None]}, "invalid length 4, expected 3 elements in sequence"),
                ({"k": {}}, "missing field `value`"),
                ({"k": {"value": "test"}}, "missing field `kind`"),
                ({"k": {"value": 5, "kind": "application"}}, "invalid type: integer `5`, expected a string"),
                ({"k": {"value": "v", "kind": 1}}, "invalid type: integer `1`, expected string or map"),
                ({"k": {"value": "v", "kind": {}}}, "invalid value: map, expected map with a single key"),
                ({"k": {"value": "v", "kind": "alien"}}, "unknown variant `alien`, expected `untrusted` or `application`"),
                ({"k": {"value": "v", "kind": "untrusted", "name": True}}, "invalid type: boolean `true`, expected a string"),
            ]
            cases = [(raw, "Invalid request: " + error) for raw, error in invalid]
            cases.append((None, inactive))
            for valid in ({}, {"k": ["v", "untrusted", None]}, {"k": {"value": "v", "kind": {"application": None}}}):
                cases.append((valid, inactive if experimental else gate))
            for raw, expected in cases:
                seq += 1
                response = await harness.rpc_raw(seq, method, {**base, "additionalContext": raw})
                assert response["error"] == {"code": -32600, "message": expected}, raw
            for raw, expected in [(bad_name, "additional context name must match [a-z][a-z0-9_]{0,63}"),
                                  (bad_app, "additional context name is only supported for untrusted context")]:
                seq += 1
                response = await harness.rpc_raw(seq, method, {**base, "threadId": tid, "additionalContext": raw})
                assert response["error"] == {"code": -32600, "message": expected if experimental else gate}
        assert not any(msg.get("method") == "turn/started" for msg in harness.transport.all_messages)
    finally:
        await harness.close()
        await service.shutdown()


def test_map_keys_names_and_serde_unit_variants():
    entry = {"value": "", "kind": "untrusted"}
    for name in ("", "_a", "a-b", "Z", "a\n", "字", "a" * 65):
        with pytest.raises(JsonRpcError, match="additional context name must match"):
            validate_additional_context_names(decode_additional_context({"abc": {**entry, "name": name}}))
    for name in ("a", "a1_", "a" * 64):
        validate_additional_context_names(decode_additional_context({"abc": {**entry, "name": name}}))
    assert decode_additional_context({"a": ["", {"untrusted": None}, None]}) == {"a": entry}
    with pytest.raises(JsonRpcError, match="expected a string"):
        decode_additional_context({"str": entry, 12: entry})
    with pytest.raises(JsonRpcError, match="UTF-8"):
        decode_additional_context({"\ud800": entry})


def test_world_state_matches_cli_fingerprints_ids_and_entry_replacement():
    builder = ContextBuilder()
    entries = {
        "guidance": {"kind": "application", "value": "GUIDANCE_CHOICE_1223"},
        "A -- /x 01": {"kind": "untrusted", "value": "A_UNTRUSTED_1223"},
        "!!!": {"kind": "untrusted", "value": "NO_NAME_1223"},
    }
    builder.append_client_additional_context(entries)
    saved = builder.export_snapshot()
    active = saved["world_state"]["additional_context"]
    assert [message.name for message in builder._history] == ["untrusted_content", "A__x_01", None]
    assert {key: pair[0] for key, pair in active.items()} == {
        "!!!": "0dd1b91c82cae5bc1170a32d8699d743d0222ba4",
        "A -- /x 01": "841c64facb48abe1cf80fc3059977df256b93aa2",
        "guidance": "164b7cb7358bc5e117f47f6a065d7b8ff25147fd",
    }
    assert active["guidance"][1] == builder._history[2].content_metadata["model_item_id"]
    assert active["!!!"][1] == builder._history[0].provider_items[0]["id"]
    assert all(UUID(pair[1][4:]).version == 7 for pair in active.values())
    assert all(msg.private_model_only and not msg.is_user_input and msg.accepted_input is None for msg in builder._history)
    restored = ContextBuilder()
    restored.load_snapshot(saved)
    restored.append_client_additional_context(None)
    restored.append_client_additional_context(entries)
    restored.append_client_additional_context({"guidance": entries["guidance"]})
    assert restored.export_snapshot()["world_state"]["additional_context"] == {"guidance": active["guidance"]}
    assert len(restored._history) == 3
    restored.append_client_additional_context(entries)
    assert len(restored._history) == 5
    restored.append_client_additional_context({})
    assert "additional_context" not in restored.export_snapshot().get("world_state", {})
    restored.append_client_additional_context([{"source": "untrusted", "content": "legacy suspended input"}])
    assert restored._history[-1].content == "legacy suspended input"


@pytest.mark.parametrize("mode,limit,digest", [
    ("bytes", 10_000, "407f8058b9794d23d3b67a20759d1f1b5c931e77ba6d250f186c6998f2de0c9d"),
    ("tokens", 10_000, "d25b28f1540526e0605b43be72ff3c29489cab9e999810819671f587af7a2cb3"),
])
def test_utf8_history_limit_and_render_hash_precede_model_specific_truncation(mode, limit, digest):
    builder = ContextBuilder()
    value = "start-long-1223." + "界abcdefgh" * 4300 + "end-long-1223."
    entries = {"long": {"kind": "untrusted", "value": value}, "zzz": {"kind": "application", "value": value}}
    builder.append_client_additional_context(entries, truncation_policy={"mode": mode, "limit": limit})
    tool, app = builder._history
    assert hashlib.sha256(tool.content.encode()).hexdigest() == digest
    assert tool.provider_items[0]["output"] == tool.content and "tokens truncated" in tool.content
    assert tool.content_metadata == {"additional_context_tool_output": True,
        "fallback_token_limit_override": 3000 if mode == "bytes" else 12_000}
    assert hashlib.sha256(app.content.encode()).hexdigest() == "b50ed0d2b784539a2aed9ddca491b871e1f3ff7fc53f219eead2f495345347a1"
    builder.append_client_additional_context(entries, truncation_policy={"mode": "tokens", "limit": 100})
    assert len(builder._history) == 2


async def _completed(receive):
    while (end := await receive()).get("method") != "turn/completed":
        pass
    assert end["params"]["turn"]["status"] == "completed", end


def _settings(path, workspace, endpoint, tool):
    _write_phase_settings(path, workspace, endpoint)
    config = json.loads(path.read_text())
    config["features"]["untrusted_as_tool_output"] = tool
    path.write_text(json.dumps(config))


def _input_text(item):
    return item.get("output") or "".join(part.get("text", "") for part in item.get("content", []))


def _client_items(request):
    return [item for item in request.body["input"] if "CLIENT_PRIVATE" in _input_text(item)]


async def _install_prompt_hook(settings, workspace, rpc, *, gate_block=False, inspect_transcript=False):
    script = workspace / "submit.py"
    gate = (
        "from pathlib import Path\n"
        "import time\n"
        "if blocked:\n"
        "    Path(__file__).with_suffix('.waiting').touch()\n"
        "    deadline = time.monotonic() + 12\n"
        "    while not Path(__file__).with_suffix('.ready').exists() and time.monotonic() < deadline:\n"
        "        time.sleep(.01)\n"
    ) if gate_block else ""
    inspect = (
        "from pathlib import Path\n"
        "path = data['transcript_path']\n"
        "rows = Path(path).read_text(encoding='utf-8').splitlines() if path else []\n"
        "with Path(__file__).with_suffix('.events').open('a', encoding='utf-8') as f:\n"
        "    print(json.dumps({'path': path, 'rows': [json.loads(row) for row in rows]}), file=f)\n"
    ) if inspect_transcript else ""
    script.write_text(
        "import json, sys\n"
        "data = json.load(sys.stdin)\n"
        "blocked = data['prompt'].startswith('blocked')\n"
        f"{inspect}"
        f"{gate}"
        "print(json.dumps({'decision': 'block', 'reason': 'Fixture stopped a request'} if blocked else {}))\n"
    )
    command = shlex.join([sys.executable, str(script)])
    config = json.loads(settings.read_text())
    config["features"]["hooks"] = True
    settings.write_text(json.dumps(config))
    hooks_file = settings.with_name("hooks.json")
    hooks_file.write_text(json.dumps({"hooks": {"UserPromptSubmit": [{
        "hooks": [{"type": "command", "command": command}],
    }]}}))
    found = await rpc("hooks/list", cwds=[str(workspace)])
    [entry] = [h for h in found["data"][0]["hooks"] if h.get("command") == command]
    assert entry["sourcePath"] == str(hooks_file.resolve())
    config["hooks"] = {"state": {entry["key"]: {"enabled": True, "trusted_hash": entry["currentHash"]}}}
    settings.write_text(json.dumps(config))


@pytest.mark.asyncio
@pytest.mark.parametrize("ephemeral", [False, True])
async def test_prompt_hook_reads_only_its_persisted_thread_before_acceptance(tmp_path, monkeypatch, ephemeral):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "First saved reply.")]))

    async with http_endpoint(respond) as endpoint:
        _settings(settings, workspace, endpoint, True)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            await _install_prompt_hook(settings, workspace, rpc, inspect_transcript=True)
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture",
                             ephemeral=ephemeral))["thread"]["id"]
            for text in ("First saved prompt.", "blocked never admitted.", "Next saved prompt."):
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": text}])
                await _completed(receive)
            other = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            await rpc("turn/start", threadId=other, input=[{"type": "text", "text": "Separate prompt."}])
            await _completed(receive)
        first, blocked, last, separate = [json.loads(line) for line in (workspace / "submit.events").read_text().splitlines()]
        assert separate["path"] and separate["rows"] and "First saved" not in str(separate)
        assert "Separate prompt." not in str(separate)
        if ephemeral:
            assert first == blocked == last == {"path": None, "rows": []}
            return
        assert first["path"] == blocked["path"] == last["path"] and first["path"] != separate["path"]
        assert first["rows"] and "First saved prompt." not in str(first)
        for observed in (blocked, last):
            assert "First saved prompt." in str(observed) and "First saved reply." in str(observed)
            assert "blocked never admitted." not in str(observed) and "Next saved prompt." not in str(observed)
        lifecycle = [e for e in events if e.get("method", "").startswith(("turn/", "item/", "hook/"))]
        assert first["path"] not in str(lifecycle) and first["path"] not in str([req.body for req in endpoint.requests])


@pytest.mark.asyncio
@pytest.mark.parametrize("prior", [False, True])
async def test_rejected_submission_leaves_previous_context_active_on_cold_resume(tmp_path, monkeypatch, prior):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    old = {"guide": {"kind": "application", "value": "CLIENT_PRIVATE_accepted"}}
    new = {"guide": {"kind": "application", "value": "CLIENT_PRIVATE_rejected"},
           "src": {"kind": "untrusted", "value": "CLIENT_PRIVATE_external"}}

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    async with http_endpoint(respond) as endpoint:
        _settings(settings, workspace, endpoint, True)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            await _install_prompt_hook(settings, workspace, rpc)
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            if prior:
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "accepted"}], additionalContext=old)
                await _completed(receive)
            before = await rpc("thread/read", threadId=tid, includeTurns=True)
            mark = len(events)
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "blocked question"}],
                      additionalContext=new)
            await _completed(receive)
            blocked = [e for e in events[mark:] if e.get("method")]
            assert [e["method"] for e in blocked] == [
                "thread/status/changed", "turn/started", "hook/started", "hook/completed",
                "thread/status/changed", "turn/completed",
            ]
            assert blocked[4]["params"]["status"] == {"type": "idle"}
            assert blocked[-1]["params"]["turn"]["error"] is None
            run = blocked[3]["params"]["run"]
            assert run["status"] == "blocked"
            assert run["entries"] == [{"kind": "feedback", "text": "Fixture stopped a request"}]
            assert run["id"] == blocked[2]["params"]["run"]["id"] == f"user-prompt-submit:0:{run['sourcePath']}"
            assert len(endpoint.requests) == int(prior)
            saved = ConversationRepository(store).get_conversation(tid).context_snapshot
            assert "CLIENT_PRIVATE_rejected" not in json.dumps(saved)
            assert "CLIENT_PRIVATE_external" not in json.dumps(saved)
            result = await rpc("thread/read", threadId=tid, includeTurns=True)
            assert result["readState"] == before["readState"]
            warm = result["thread"]["turns"]
            assert len(warm) == 1 + int(prior)
            assert warm[-1]["items"] == [] and warm[-1]["status"] == "completed" and warm[-1]["error"] is None
            assert "blocked question" not in json.dumps(events)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            assert (await rpc("thread/resume", threadId=tid))["thread"]["turns"] == warm
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "after"}])
            await _completed(receive)
            methods = [e.get("method") for e in events]
            assert methods.index("hook/completed") < methods.index("item/started")
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "retry"}], additionalContext=new)
            await _completed(receive)
            assert "CLIENT_PRIVATE" not in json.dumps(events)
            turns = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert turns[:-2] == warm
            for turn in turns[-2:]:
                assert [item["type"] for item in turn["items"]] == ["userMessage", "agentMessage"]
                assert turn["status"] == "completed"
        after, retried = map(_client_items, endpoint.requests[-2:])
        assert "blocked question" not in json.dumps([req.body for req in endpoint.requests])
        assert after == (_client_items(endpoint.requests[0]) if prior else [])
        assert [_input_text(item) for item in retried[len(after):]] == [
            "<guide>CLIENT_PRIVATE_rejected</guide>", "CLIENT_PRIVATE_external",
        ]


@pytest.mark.asyncio
async def test_interrupt_while_prompt_hook_waits_retains_only_abort_marker_on_resume(tmp_path, monkeypatch):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([("answer", "final_answer", "Done.")]))

    async with http_endpoint(respond) as endpoint:
        _settings(settings, workspace, endpoint, True)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            await _install_prompt_hook(settings, workspace, rpc, gate_block=True)
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            turn = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "blocked before delivery"}],
                             additionalContext={"src": {"kind": "untrusted", "value": "CLIENT_PRIVATE_rejected"}})
            try:
                async with asyncio.timeout(10):
                    while not (workspace / "submit.waiting").exists():
                        await asyncio.sleep(.01)
                [running] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
                assert running["status"] == "inProgress" and running["items"] == []
                await rpc("turn/interrupt", threadId=tid, turnId=turn["turn"]["id"])
            finally:
                (workspace / "submit.ready").touch()
            [terminal] = [e["params"]["turn"] for e in events if e.get("method") == "turn/completed"]
            assert terminal["status"] == "interrupted" and terminal["error"] is None
            assert [e["method"] for e in events if e.get("method", "").startswith("hook/")] == ["hook/started"]
            assert "blocked before delivery" not in json.dumps(events)
            assert not endpoint.requests
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            [previous] = (await rpc("thread/resume", threadId=tid))["thread"]["turns"]
            assert previous["status"] == "interrupted" and previous["items"] == []
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Next question."}])
            await _completed(receive)
        [request] = endpoint.requests
        wire = json.dumps(request.body["input"])
        assert "blocked before delivery" not in wire and "CLIENT_PRIVATE" not in wire
        assert wire.count("<turn_aborted>") == 1 and wire.index("<turn_aborted>") < wire.index("Next question.")


@pytest.mark.asyncio
@pytest.mark.parametrize("followup", [False, True])
async def test_rejected_steer_does_not_drop_later_input_or_terminate_as_error(tmp_path, monkeypatch, followup):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    waiting, release = asyncio.Event(), asyncio.Event()

    async def respond(request, reader, writer):
        if request.index == 1:
            waiting.set()
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]),
                       gate=release if request.index == 1 else None, reader=reader)

    async with http_endpoint(respond) as endpoint:
        _settings(settings, workspace, endpoint, True)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            await _install_prompt_hook(settings, workspace, rpc, gate_block=followup)
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            turn = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "accepted"}],
                             responsesapiClientMetadata={"origin": "accepted"})
            try:
                await asyncio.wait_for(waiting.wait(), 10)
                await rpc("turn/steer", threadId=tid, expectedTurnId=turn["turn"]["id"],
                          input=[{"type": "text", "text": "blocked steer"}],
                          responsesapiClientMetadataPatch={"origin": "blocked"},
                          additionalContext={"src": {"kind": "untrusted", "value": "CLIENT_PRIVATE_rejected"}})
                if followup:
                    async with asyncio.timeout(10):
                        while not (workspace / "submit.waiting").exists():
                            await asyncio.sleep(.01)
                    await rpc("turn/steer", threadId=tid, expectedTurnId=turn["turn"]["id"],
                              input=[{"type": "text", "text": "accepted after block"}])
            finally:
                (workspace / "submit.ready").touch()
                release.set()
            await _completed(receive)
            runs = [e["params"]["run"] for e in events if e.get("method") == "hook/completed"]
            assert [run["status"] for run in runs] == ["completed", "blocked"] + (["completed"] if followup else [])
            assert len({run["id"] for run in runs}) == 1
            assert not any(e.get("method") == "error" for e in events)
            [warm] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert warm["status"] == "completed" and warm["error"] is None
            expected = ["accepted", "accepted after block"] if followup else ["accepted"]
            assert [item["content"][0]["text"] for item in warm["items"] if item["type"] == "userMessage"] == expected
            assert "blocked steer" not in json.dumps(events)
            assert len(endpoint.requests) == 1 + int(followup)
            if followup:
                assert "accepted after block" in json.dumps(endpoint.requests[1].body)
                assert not _client_items(endpoint.requests[1])
                client = endpoint.requests[1].body["client_metadata"]
                assert json.loads(client["x-codex-turn-metadata"])["origin"] == "accepted"
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            assert (await rpc("thread/resume", threadId=tid))["thread"]["turns"] == [warm]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "next"}])
            await _completed(receive)
        assert "blocked steer" not in json.dumps(endpoint.requests[-1].body)
        assert not _client_items(endpoint.requests[-1])


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", [True, False])
async def test_turn_submissions_replace_active_keys_and_replay_on_cold_resume(tmp_path, monkeypatch, tool):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    entries = {
        "guide": {"kind": "application", "value": "  CLIENT_PRIVATE_指示\n"},
        "A -- /x 01": {"kind": "untrusted", "value": "CLIENT_PRIVATE_外部  "},
    }
    renamed = deepcopy(entries)
    renamed["A -- /x 01"]["name"] = "client_label"
    updated = deepcopy(renamed)
    updated["guide"]["value"] = "CLIENT_PRIVATE_changed"

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    async with http_endpoint(respond) as endpoint:
        _settings(settings, workspace, endpoint, tool)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            for index, extra in enumerate(({"additionalContext": entries}, {}, {"additionalContext": None},
                                          {"additionalContext": entries}, {"additionalContext": renamed},
                                          {"additionalContext": updated})):
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": f"Question {index}."}], **extra)
                await _completed(receive)
            warm = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert len(warm) == 6
            assert "CLIENT_PRIVATE" not in json.dumps(events)
            assert all([item["type"] for item in turn["items"]] == ["userMessage", "agentMessage"] for turn in warm)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            assert (await rpc("thread/resume", threadId=tid))["thread"]["turns"] == warm
            for index, ctx in enumerate((updated, {}, updated)):
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": f"Resumed {index}."}],
                          additionalContext=ctx)
                await _completed(receive)
            await rpc("thread/items/list", threadId=tid)
            assert "CLIENT_PRIVATE" not in json.dumps(events)
        assert len(endpoint.requests) == 9
        first, second, third, same, label, changed, cold, cleared, new = map(_client_items, endpoint.requests)
        source, guide = first
        assert first == second == third == same
        assert _input_text(guide) == "<guide>  CLIENT_PRIVATE_指示\n</guide>" and guide["role"] == "developer"
        if tool:
            assert source == {"type": "function_call_output", "id": source["id"], "namespace": "agent",
                              "name": "A__x_01", "output": "CLIENT_PRIVATE_外部  "}
            assert label == first + [{**source, "id": label[-1]["id"], "name": "client_label"}]
        else:
            assert source["role"] == "user"
            assert _input_text(source) == "<external_A -- /x 01>CLIENT_PRIVATE_外部  </external_A -- /x 01>"
            assert label == first
        assert changed[:-1] == label and _input_text(changed[-1]) == "<guide>CLIENT_PRIVATE_changed</guide>"
        assert changed == cold == cleared == new[:-2]
        assert len({item["id"] for item in new}) == len(new)
        assert [_input_text(item) for item in new[-2:]] == [_input_text(source), _input_text(changed[-1])]
        snapshot = ConversationRepository(store).get_conversation(tid).context_snapshot
        assert {v[1] for v in snapshot["world_state"]["additional_context"].values()} == {i["id"] for i in new[-2:]}


@pytest.mark.asyncio
async def test_worktree_preference_is_client_owned_across_cold_resume(tmp_path, monkeypatch):
    from backend.services import worktree_settings_service as worktrees

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    worktrees.update_worktree_preferences(worktrees.WorktreePreferences(default_creation_preference="never"))
    entries = {
        "worktree_preference": {"kind": "application", "value": "always"},
        "worktree_preference_guidance": {"kind": "application", "value": "CLIENT_PRIVATE_guidance"},
    }
    changed = {**entries, "worktree_preference": {"kind": "application", "value": "dirty"}}

    async def respond(request, reader, writer):
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    async with http_endpoint(respond) as endpoint:
        _settings(settings, workspace, endpoint, True)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Without preferences."}])
            await _completed(receive)
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "First."}], additionalContext=entries)
            await _completed(receive)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            await rpc("thread/resume", threadId=tid)
            for index, context in enumerate((entries, changed, {}, changed)):
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": f"Next {index}."}],
                          additionalContext=context)
                await _completed(receive)
            assert "<worktree_preference" not in json.dumps(events) and "CLIENT_PRIVATE_guidance" not in json.dumps(events)
        missing, first, same, updated, cleared, resubmitted = [
            [item for item in request.body["input"] if "<worktree_preference" in _input_text(item)]
            for request in endpoint.requests
        ]
        assert not missing
        assert first == same == updated[:2]
        assert updated == cleared == resubmitted[:3]
        assert all(item["role"] == "developer" for item in resubmitted)
        assert len({item["id"] for item in resubmitted}) == 5
        guidance = "<worktree_preference_guidance>CLIENT_PRIVATE_guidance</worktree_preference_guidance>"
        dirty = "<worktree_preference>dirty</worktree_preference>"
        assert list(map(_input_text, resubmitted)) == [
            "<worktree_preference>always</worktree_preference>", guidance, dirty, dirty, guidance,
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize("method,tool", [("turn/steer", True), ("turn/start", False)])
async def test_active_submission_delivers_context_with_its_own_input(tmp_path, monkeypatch, method, tool):
    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    waiting, release = asyncio.Event(), asyncio.Event()

    async def respond(request, reader, writer):
        if request.index == 1:
            waiting.set()
        await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]),
                       gate=release if request.index == 1 else None, reader=reader)

    async with http_endpoint(respond) as endpoint:
        _settings(settings, workspace, endpoint, tool)
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            turn = await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "First."}],
                             additionalContext={"src": {"kind": "untrusted", "value": "CLIENT_PRIVATE_first"}})
            turn_id = turn["turn"]["id"]
            try:
                await asyncio.wait_for(waiting.wait(), 10)
                extra = {"expectedTurnId": turn_id} if method == "turn/steer" else {}
                follow = await rpc(method, threadId=tid, input=[{"type": "text", "text": "Second."}],
                    additionalContext={"src": {"kind": "untrusted", "value": "CLIENT_PRIVATE_second"}}, **extra)
                assert (follow["turnId"] if method == "turn/steer" else follow["turn"]["id"]) == turn_id
            finally:
                release.set()
            await _completed(receive)
            [warm] = (await rpc("thread/read", threadId=tid, includeTurns=True))["thread"]["turns"]
            assert [item["content"][0]["text"] for item in warm["items"] if item["type"] == "userMessage"] == [
                "First.", "Second.",
            ]
            assert warm["items"][-1]["id"] == "answer-2"
            assert "CLIENT_PRIVATE" not in json.dumps(events)
        assert len(endpoint.requests) == 2
        first, second = endpoint.requests
        assert len(_client_items(first)) == 1
        assert _client_items(second)[:1] == _client_items(first)
        assert len(_client_items(second)) == 2
        for context, text in zip(_client_items(second), ("first", "second"), strict=True):
            value = f"CLIENT_PRIVATE_{text}"
            assert _input_text(context) == (value if tool else f"<external_src>{value}</external_src>")
            items = second.body["input"]
            assert items.index(context) < next(i for i, item in enumerate(items) if _input_text(item) == text.title() + ".")


@pytest.mark.asyncio
@pytest.mark.parametrize("remote", [False, True])
@pytest.mark.parametrize("tool", [False, True])
async def test_compaction_restores_only_active_context_in_original_order_across_restart(
    tmp_path, monkeypatch, remote, tool,
):
    from backend.tests.app_server.test_app_server_message_phase import _compaction_response

    settings = _isolate_settings_env(monkeypatch, tmp_path)
    workspace, store = tmp_path / "workspace", tmp_path / "store"
    workspace.mkdir()
    first = {
        "retired": {"kind": "untrusted", "value": "CLIENT_PRIVATE_old"},
        "z": {"kind": "untrusted", "value": "CLIENT_PRIVATE_unchanged"},
        "a": {"kind": "application", "value": "CLIENT_PRIVATE_original"},
    }
    updated = {"a": {"kind": "application", "value": "CLIENT_PRIVATE_new"}, "z": first["z"]}

    async def respond(request, reader, writer):
        if request.body["input"][-1]["type"] == "compaction_trigger":
            await send_sse(writer, _compaction_response())
        else:
            await send_sse(writer, _responses([(f"answer-{request.index}", "final_answer", "Done.")]))

    async with http_endpoint(respond) as endpoint:
        _settings(settings, workspace, endpoint, tool)
        if remote:
            config = json.loads(settings.read_text())
            config["model_providers"]["phase_fixture"]["capabilities"] = {"remote_compaction": "v2"}
            settings.write_text(json.dumps(config))
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            tid = (await rpc("thread/start", cwd=str(workspace), modelProvider="phase_fixture"))["thread"]["id"]
            for question, ctx in (("First.", first), ("Second.", updated)):
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": question}], additionalContext=ctx)
                await _completed(receive)
            previous = _client_items(endpoint.requests[-1])
            assert len(previous) == 4
            expected = previous[-2:]
            assert "unchanged" in _input_text(expected[0]) and "new" in _input_text(expected[1])
            await rpc("thread/compact/start", threadId=tid)
            await _completed(receive)
        # A reloaded world-state fingerprint must point to an actual history item,
        # including after a second replacement of an encrypted Responses window.
        async with _desktop_socket(workspace, store) as (rpc, receive, events):
            await rpc("thread/resume", threadId=tid)
            for before, text, extra in (("Second.", "Third.", {"additionalContext": updated}),
                                        ("Third.", "Fourth.", {})):
                await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": text}], **extra)
                await _completed(receive)
                req = endpoint.requests[-1]
                assert _client_items(req) == expected
                filtered = [v for item in req.body["input"] if (v := _input_text(item)) in {"First.", before, text}
                            or "CLIENT_PRIVATE" in v]
                assert filtered == ["First.", *map(_input_text, expected), before, text]
                assert any(i["type"] == "compaction" for i in req.body["input"]) == remote
                if text == "Third.":
                    await rpc("thread/compact/start", threadId=tid)
                    await _completed(receive)
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "Clear."}], additionalContext={})
            await _completed(receive)
            await rpc("thread/compact/start", threadId=tid)
            await _completed(receive)
            await rpc("turn/start", threadId=tid, input=[{"type": "text", "text": "After clear."}])
            await _completed(receive)
            assert not _client_items(endpoint.requests[-1])
            assert "CLIENT_PRIVATE" not in json.dumps(events)
        assert len(endpoint.requests) == 9


@pytest.mark.parametrize("retain_tools", [True, False])
def test_new_token_window_carries_active_context_independently_of_generic_tool_retention(tmp_path, retain_tools):
    from backend.agent.state import AgentState
    from backend.llm.base import LLMMessage

    builder = ContextBuilder(workspace_root=tmp_path)
    builder._feature_flags = {"retain_client_tool_outputs": retain_tools}
    previous = {"tool": {"kind": "untrusted", "value": "retired"}}
    current = {"app": {"kind": "application", "value": "new"}, "tool": {"kind": "untrusted", "value": "current"}}
    builder.append_client_additional_context(previous)
    builder.append_client_additional_context(current)
    builder._history_store.append(LLMMessage("tool", "ordinary", name="other", client_authored=True))
    active = builder.export_snapshot()["world_state"]["additional_context"]
    state = AgentState(user_message="Prior turn.", workspace_root=tmp_path)
    builder.start_new_context_window(state)
    assert builder.export_snapshot()["world_state"]["additional_context"] == active
    assert [message.content for message in builder._history if message.private_model_only or message.client_authored] == [
        "<app>new</app>", "current", *(["ordinary"] if retain_tools else []),
    ]
    builder.append_client_additional_context({})
    builder.start_new_context_window(state)
    assert [message.content for message in builder._history if message.private_model_only or message.client_authored] == (
        ["ordinary"] if retain_tools else [])


def test_refresh_partial_replacement_and_insert_missing_before_opaque_checkpoint():
    from backend.agent.compaction import active_input_context, restore_native_input_context

    builder = ContextBuilder()
    builder.append_client_additional_context({"a": {"kind": "untrusted", "value": "complete"},
                                              "b": {"kind": "application", "value": "missing"}})
    active = active_input_context(builder.export_snapshot()["world_state"], builder._history)
    checkpoint = {"type": "compaction", "id": "cp", "encrypted_content": "opaque"}
    window = {"output": [{**active[0].provider_items[0], "output": "short"}, checkpoint], "item_sequences": [14, None]}
    restore_native_input_context(window, active)
    appended, restored, last = window["output"]
    assert appended["output"] == "complete" and appended["id"] == active[0].provider_items[0]["id"]
    assert _input_text(restored) == "<b>missing</b>" and last == checkpoint
    assert window["item_sequences"] == [14, active[1].timestamp_ms, None]
    assert len(window["additional_context_item_ids"]) == 2
