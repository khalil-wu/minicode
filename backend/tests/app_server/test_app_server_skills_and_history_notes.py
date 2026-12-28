from __future__ import annotations

import asyncio
import hashlib
import uuid
from pathlib import Path
from unittest.mock import patch

import pytest

from backend.agent.context_window import ContextWindowConfig
from backend.app_server.service import AppServerService
from backend.app_server.turn_bridge import ActiveTurn, run_thread_turn
from backend.config import AgentSettings, AppConfig, LLMSettings, PermissionSettings, TokenBudget
from backend.config_layers import ConfigLayerStack
from backend.conversations.repository import ConversationRepository
from backend.feature_flags import FeatureFlags
from backend.llm.model_registry import create_session_llm
from backend.skills.loader import SkillLoader
from backend.skills.manager import SkillManager
from backend.skills.marketplace import (
    bundled_skill_detail,
    bundled_skills_marketplace,
    install_marketplace_skill,
)
from backend.tests.conversations.test_codex_history_notes_chain import (
    HINT_PREFIX,
    PRIVATE_NAMES,
    call as responses_call,
    final as responses_final,
    service_chain,
    streamed_calls,
)
from backend.tests.conversations.test_history_notes_service import notes_runtime
from backend.tools.registry import ToolRegistry


class _RpcSessionRecorder:
    def __init__(self) -> None:
        self.events: list[dict] = []

    async def notify(self, method: str, params: dict) -> None:
        self.events.append({"method": method, "params": params})

    async def send_request(self, method: str, params: dict) -> dict:
        self.events.append({"method": method, "params": params, "kind": "request"})
        return {"decision": "accept"}


def _write_skill(
    root: Path,
    dir_name: str,
    *,
    name: str | None = None,
    description: str | None = "Full skill description.",
    openai_yaml: str | None = None,
) -> Path:
    skill_dir = root / dir_name
    skill_dir.mkdir(parents=True, exist_ok=True)
    lines = ["---"]
    if name is not None:
        lines.append(f"name: {name}")
    if description is not None:
        lines.append(f"description: {description}")
    lines.extend(["---", "", "# Body", "Use this skill carefully."])
    skill_file = skill_dir / "SKILL.md"
    skill_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
    if openai_yaml is not None:
        agents_dir = skill_dir / "agents"
        agents_dir.mkdir(parents=True, exist_ok=True)
        (agents_dir / "openai.yaml").write_text(openai_yaml, encoding="utf-8")
    return skill_file


def _patch_skill_dirs(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> dict[str, Path]:
    fake_home = tmp_path / "home"
    config_home = tmp_path / "config-home"
    managed_home = tmp_path / "managed-home"
    project_root = tmp_path / "builtin-root"

    user_dir = config_home / "skills"
    builtin_dir = project_root / "skills"
    managed_dir = managed_home / "skills"
    for d in (fake_home, user_dir, builtin_dir, managed_dir):
        d.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda root: Path(root).resolve().is_relative_to(tmp_path.resolve()))
    monkeypatch.setattr("backend.skills.loader.PROJECT_ROOT", project_root)
    monkeypatch.setattr("backend.skills.loader.get_minicode_config_home_dir", lambda: config_home)
    monkeypatch.setattr("backend.skills.loader._get_managed_minicode_dir", lambda: managed_home)
    monkeypatch.setattr("backend.skills.loader.Path.home", classmethod(lambda cls: fake_home))
    monkeypatch.setattr(SkillLoader, "_plugin_search_dirs", staticmethod(lambda _stack: []))
    return {"user": user_dir, "builtin": builtin_dir, "managed": managed_dir, "config_home": config_home}


@pytest.mark.asyncio
async def test_skills_list_interface_and_full_description_parity(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_skill_dirs(monkeypatch, tmp_path)
    ws = tmp_path / "workspace"
    ws.mkdir()

    _write_skill(
        ws / ".agents" / "skills",
        "orchard-notes",
        name="orchard-notes",
        description="Complete field notes guide for orchard observations and pruning logs.",
        openai_yaml=(
            "interface:\n"
            "  display_name: Field Journal\n"
            "  short_description: Tree notes\n"
            "  brand_color: '#3B82F6'\n"
            "  default_prompt: Group my orchard notes by tree.\n"
        ),
    )
    _write_skill(
        ws / ".agents" / "skills",
        "plain-skill",
        name="plain-skill",
        description="Plain skill full description.",
    )

    service = AppServerService(
        repository=ConversationRepository(base_dir=tmp_path / "repo"),
        default_workspace=ws,
    )
    session = _RpcSessionRecorder()
    res = await service.handle_skills_list({"cwds": [str(ws)]}, session)
    by_name = {s["name"]: s for s in res["data"][0]["skills"]}

    rich = by_name["orchard-notes"]
    assert rich["description"] == "Complete field notes guide for orchard observations and pruning logs."
    assert rich["shortDescription"] == "Tree notes"
    assert rich["interface"]["displayName"] == "Field Journal"
    assert rich["interface"]["shortDescription"] == "Tree notes"
    assert rich["interface"]["brandColor"] == "#3B82F6"
    assert rich["interface"]["defaultPrompt"] == "Group my orchard notes by tree."

    plain = by_name["plain-skill"]
    assert plain["description"] == "Plain skill full description."
    assert "shortDescription" not in plain
    assert "interface" not in plain


@pytest.mark.asyncio
async def test_skills_list_scope_enum_and_repo_priority(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    dirs = _patch_skill_dirs(monkeypatch, tmp_path)
    ws_with_repo = tmp_path / "project-a"
    ws_without_repo = tmp_path / "project-b"
    ws_with_repo.mkdir()
    ws_without_repo.mkdir()

    repo_file = _write_skill(
        ws_with_repo / ".agents" / "skills",
        "orchard-notes",
        name="orchard-notes",
        description="Project orchard notes.",
    )
    _write_skill(dirs["user"], "orchard-notes", name="orchard-notes", description="User orchard notes.")
    _write_skill(dirs["builtin"], "sys-helper", name="sys-helper", description="System helper.")
    _write_skill(dirs["managed"], "org-policy", name="org-policy", description="Admin policy.")

    service = AppServerService(
        repository=ConversationRepository(base_dir=tmp_path / "repo"),
        default_workspace=ws_with_repo,
    )
    session = _RpcSessionRecorder()

    desktop_priority = {"repo": 0, "user": 1, "system": 2, "admin": 3}

    for cwds in ([str(ws_with_repo), str(ws_without_repo)], [str(ws_without_repo), str(ws_with_repo)]):
        res = await service.handle_skills_list({"cwds": cwds, "forceReload": True}, session)
        all_skills = [skill for entry in res["data"] for skill in entry["skills"]]
        assert all(skill["scope"] in desktop_priority for skill in all_skills)

        by_scope_sample = {s["name"]: s["scope"] for s in res["data"][0]["skills"]}
        assert by_scope_sample["sys-helper"] == "system"
        assert by_scope_sample["org-policy"] == "admin"

        # Simulate Codex desktop deduplicator picking lowest priority index for duplicate names.
        chosen: dict[str, dict] = {}
        for skill in all_skills:
            cur = chosen.get(skill["name"])
            if cur is None or desktop_priority[skill["scope"]] < desktop_priority[cur["scope"]]:
                chosen[skill["name"]] = skill
        assert chosen["orchard-notes"]["scope"] == "repo"
        assert Path(chosen["orchard-notes"]["path"]).resolve() == repo_file.resolve()


@pytest.mark.asyncio
async def test_skills_list_file_diagnostics_scoped_to_broken_workspace(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_skill_dirs(monkeypatch, tmp_path)
    ws_broken = tmp_path / "ws-broken"
    ws_clean = tmp_path / "ws-clean"
    ws_broken.mkdir()
    ws_clean.mkdir()

    _write_skill(ws_broken / ".agents" / "skills", "good-skill", name="good-skill", description="Valid skill.")
    bad_file = _write_skill(
        ws_broken / ".agents" / "skills",
        "broken-skill",
        name="broken-skill",
        description=None,
    )
    _write_skill(ws_clean / ".agents" / "skills", "clean-skill", name="clean-skill", description="Clean skill.")

    service = AppServerService(
        repository=ConversationRepository(base_dir=tmp_path / "repo"),
        default_workspace=ws_broken,
    )
    session = _RpcSessionRecorder()
    res = await service.handle_skills_list({"cwds": [str(ws_broken), str(ws_clean)]}, session)

    broken_entry, clean_entry = res["data"][0], res["data"][1]
    assert [s["name"] for s in broken_entry["skills"] if s["scope"] == "repo"] == ["good-skill"]
    assert len(broken_entry["errors"]) == 1
    assert Path(broken_entry["errors"][0]["path"]).resolve() == bad_file.resolve()
    assert "description" in broken_entry["errors"][0]["message"].lower()

    assert [s["name"] for s in clean_entry["skills"] if s["scope"] == "repo"] == ["clean-skill"]
    assert clean_entry["errors"] == []

    # Fix the broken file and forceReload -> error disappears and skill is discovered.
    _write_skill(
        ws_broken / ".agents" / "skills",
        "broken-skill",
        name="broken-skill",
        description="Now valid description.",
    )
    res_fixed = await service.handle_skills_list(
        {"cwds": [str(ws_broken), str(ws_clean)], "forceReload": True}, session
    )
    assert res_fixed["data"][0]["errors"] == []
    assert sorted(s["name"] for s in res_fixed["data"][0]["skills"] if s["scope"] == "repo") == ["broken-skill", "good-skill"]


@pytest.mark.asyncio
async def test_skills_list_reload_cache_and_invalidation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _patch_skill_dirs(monkeypatch, tmp_path)
    ws = tmp_path / "ws-cache"
    ws.mkdir()
    _write_skill(ws / ".agents" / "skills", "initial-skill", name="initial-skill", description="Initial.")

    service = AppServerService(
        repository=ConversationRepository(base_dir=tmp_path / "repo"),
        default_workspace=ws,
    )
    session = _RpcSessionRecorder()

    first = await service.handle_skills_list({"cwds": [str(ws)], "forceReload": False}, session)
    assert [s["name"] for s in first["data"][0]["skills"] if s["scope"] == "repo"] == ["initial-skill"]

    # Add a new skill on disk and perform a non-skill config/batchWrite (changing only model).
    _write_skill(ws / ".agents" / "skills", "late-orchard", name="late-orchard", description="Added later.")
    with patch.object(service, "_apply_config_writes", return_value={"status": "ok"}):
        await service.handle_config_batch_write(
            {"cwd": str(ws), "edits": [{"keyPath": "model", "value": "gpt-5.4", "mergeStrategy": "upsert"}]},
            session,
        )

    # Normal read retains cached snapshot.
    cached = await service.handle_skills_list({"cwds": [str(ws)], "forceReload": False}, session)
    assert [s["name"] for s in cached["data"][0]["skills"] if s["scope"] == "repo"] == ["initial-skill"]

    # forceReload rescans disk and picks up late-orchard.
    reloaded = await service.handle_skills_list({"cwds": [str(ws)], "forceReload": True}, session)
    assert sorted(s["name"] for s in reloaded["data"][0]["skills"] if s["scope"] == "repo") == ["initial-skill", "late-orchard"]

    # Next normal read reuses the refreshed snapshot (even if another skill is added on disk).
    _write_skill(ws / ".agents" / "skills", "third-skill", name="third-skill", description="Added third.")
    reused = await service.handle_skills_list({"cwds": [str(ws)], "forceReload": False}, session)
    assert sorted(s["name"] for s in reused["data"][0]["skills"] if s["scope"] == "repo") == ["initial-skill", "late-orchard"]

    # Explicit mutation (skills/extraRoots/set) invalidates cache so forceReload=False rescans.
    await service.handle_skills_extra_roots_set({"roots": []}, session)
    after_invalidation = await service.handle_skills_list({"cwds": [str(ws)], "forceReload": False}, session)
    assert sorted(s["name"] for s in after_invalidation["data"][0]["skills"] if s["scope"] == "repo") == [
        "initial-skill",
        "late-orchard",
        "third-skill",
    ]


@pytest.mark.asyncio
async def test_setup_codex_recommended_catalog_detail_and_local_install(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    curated_onboard = Path(__file__).resolve().parents[2] / "skills" / "curated" / "onboard-new-user" / "SKILL.md"
    expected_bytes = curated_onboard.read_bytes()
    expected_sha256 = hashlib.sha256(expected_bytes).hexdigest()

    listing = bundled_skills_marketplace()
    entries = {s["name"]: s for s in listing["skills"]}
    assert "setup-codex" in entries
    entry = entries["setup-codex"]
    assert entry["id"] == "onboard-new-user"
    assert entry["title"] == "Setup MiniCode"
    assert entry["path"] == "skills/.curated/onboard-new-user"
    assert entry["installed"] is False

    detail_by_name = bundled_skill_detail("setup-codex")
    detail_by_id = bundled_skill_detail("onboard-new-user")
    assert detail_by_name == detail_by_id
    assert hashlib.sha256(detail_by_name["raw_content"].encode("utf-8")).hexdigest() == expected_sha256
    assert "MiniCode" in detail_by_name["raw_content"]
    assert "Codex" not in detail_by_name["raw_content"]

    install_root = tmp_path / "installed-skills"
    install_root.mkdir()
    result = await install_marketplace_skill("onboard-new-user", skills_dir=install_root)
    assert result["installed"] is True
    assert result["skill"]["name"] == "setup-codex"
    assert result["skill"]["id"] == "onboard-new-user"
    installed_file = Path(result["path"])
    assert installed_file.is_file()
    assert hashlib.sha256(installed_file.read_bytes()).hexdigest() == expected_sha256

    listing_installed = bundled_skills_marketplace(installed_names={"setup-codex"})
    assert next(s for s in listing_installed["skills"] if s["name"] == "setup-codex")["installed"] is True

    # Discoverable by SkillLoader for $setup-codex invocation.
    dirs = _patch_skill_dirs(monkeypatch, tmp_path)
    ws = tmp_path / "ws"
    ws.mkdir()
    monkeypatch.setattr("backend.skills.loader.get_minicode_config_home_dir", lambda: install_root.parent)
    installed_user_dir = install_root.parent / "skills"
    if not installed_user_dir.exists():
        installed_user_dir.symlink_to(install_root)
    loader = SkillLoader(ws)
    SkillManager(loader).discover()
    metas = loader.get_metas("setup-codex")
    assert len(metas) == 1
    assert metas[0].name == "setup-codex"


async def _run_native_history_notes_app_server_turn(
    tmp_path: Path,
    *,
    use_registered_factory: bool,
    use_native_notes: bool = True,
    hint_status: int = 200,
) -> tuple[list[dict], list[dict], str, str]:
    batches = (
        [
            streamed_calls([responses_call("read_file", {"path": "orchard.md"}, namespace="notes", call_id="note-read-1")]),
            [responses_final("turn-done")],
        ]
        if (use_native_notes and hint_status == 200)
        else [[responses_final("turn-done")]]
    )

    with service_chain(
        batches,
        note_result={"path": "orchard.md", "content": "Honeycrisp harvest notes"},
        hint_status=hint_status,
    ) as server:
        url = server.url
        model_requests = server.model_requests
        note_requests = server.note_requests
        runtime, _model, _storage = notes_runtime(tmp_path, url)
        ws = tmp_path / "ws"
        ws.mkdir(parents=True, exist_ok=True)

        cfg = AppConfig(
            llm=LLMSettings(provider="service-fixture", model="fixture", api_key="", wire_api="responses"),
            token_budget=TokenBudget(total=96000, response_reserve=4096),
            permissions=PermissionSettings(require_confirm=[], require_diff_review=[]),
            agent=AgentSettings(code_mode_only=False, max_iterations=4),
            feature_flags=FeatureFlags({"token_budget": True}),
            context_window_config=ContextWindowConfig(
                model_context_window=96000,
                use_history_notes_extension=use_native_notes,
            ),
        )

        llm_factory = (
            (lambda c: create_session_llm(c, provider_override="service-fixture", model_override="fixture", model_runtime=runtime))
            if use_registered_factory
            else None
        )
        service = AppServerService(
            repository=ConversationRepository(base_dir=tmp_path / "repo"),
            default_workspace=ws,
            llm_factory=llm_factory,
            model_runtime=None if use_registered_factory else runtime,
        )
        rpc = _RpcSessionRecorder()

        async def _go() -> tuple[str, str]:
            if use_registered_factory:
                await runtime.refresh_oauth_credentials("service-fixture")
                await runtime.refresh_provider_auth("service-fixture", publish_snapshot=False)
            started = await service.handle_thread_start({"cwd": str(ws)}, rpc)
            tid = started["thread"]["id"]
            with patch("backend.config.load_config", return_value=cfg), patch(
                "backend.services.tool_registry_factory.build_tool_registry", return_value=ToolRegistry()
            ):
                turn_id = f"turn-notes-{uuid.uuid4().hex[:8]}"
                active = ActiveTurn(tid, turn_id, asyncio.Event())
                await run_thread_turn(
                    session=rpc,
                    service=service,
                    thread_id=tid,
                    turn_id=turn_id,
                    params={"input": [{"type": "text", "text": "Read the notes for the orchard."}]},
                    active_turn=active,
                )
            completed = [e for e in rpc.events if e["method"] == "turn/completed"]
            assert len(completed) == 1
            return tid, completed[0]["params"]["turn"]["status"]

        tid, turn_status = await _go()
        return model_requests, note_requests, tid, turn_status


def _extract_tool_names(request_body: dict) -> set[str]:
    names: set[str] = set()
    for tool in request_body.get("tools") or []:
        if tool.get("type") == "namespace":
            ns = str(tool.get("name") or "")
            for fn in tool.get("tools") or []:
                names.add(f"{ns}__{fn.get('name')}")
        elif tool.get("name"):
            names.add(str(tool["name"]))
    return names


@pytest.mark.asyncio
async def test_app_server_native_history_notes_activation_registered_and_default(tmp_path: Path) -> None:
    for idx, use_registered in enumerate((True, False)):
        model_reqs, note_reqs, tid, turn_status = await _run_native_history_notes_app_server_turn(
            tmp_path / f"case-{idx}",
            use_registered_factory=use_registered,
            use_native_notes=True,
            hint_status=200,
        )
        assert turn_status == "completed"
        assert len(model_reqs) == 2

        first_tools = _extract_tool_names(model_reqs[0]["body"])
        assert PRIVATE_NAMES.issubset(first_tools)
        assert "notes__thread_hint" not in first_tools

        # Prompt carries the thread hint returned by the notes backend.
        first_input_text = str(model_reqs[0]["body"].get("input")) + str(model_reqs[0]["body"].get("instructions"))
        assert HINT_PREFIX in first_input_text

        # Exactly 1 thread_hint call + 1 read_file call, both carrying thread id and /root.
        hint_calls = [r for r in note_reqs if r["path"].endswith("/alpha/notes/v2/thread_hint")]
        read_calls = [r for r in note_reqs if r["path"].endswith("/alpha/notes/v2/read_file")]
        assert len(hint_calls) == 1
        assert len(read_calls) == 1
        for req in hint_calls + read_calls:
            assert req["body"]["context"]["session_id"] == tid
            assert req["body"]["context"]["current_agent_name"] == "/root"
        assert read_calls[0]["body"]["path"] == "orchard.md"


@pytest.mark.asyncio
async def test_app_server_native_history_notes_hint_503_and_disabled_gate(tmp_path: Path) -> None:
    # Hint failure (HTTP 503): tools remain registered, no failed hint injected, turn completes.
    model_reqs_503, note_reqs_503, _tid, status_503 = await _run_native_history_notes_app_server_turn(
        tmp_path / "hint-503",
        use_registered_factory=True,
        use_native_notes=True,
        hint_status=503,
    )
    assert status_503 == "completed"
    assert len(model_reqs_503) == 1
    assert PRIVATE_NAMES.issubset(_extract_tool_names(model_reqs_503[0]["body"]))
    assert len([r for r in note_reqs_503 if r["path"].endswith("/thread_hint")]) == 1
    assert HINT_PREFIX not in str(model_reqs_503[0]["body"])

    # Disabled extension: 0 native tools, 0 note backend requests.
    model_reqs_off, note_reqs_off, _tid2, status_off = await _run_native_history_notes_app_server_turn(
        tmp_path / "disabled",
        use_registered_factory=True,
        use_native_notes=False,
        hint_status=200,
    )
    assert status_off == "completed"
    assert len(model_reqs_off) == 1
    assert PRIVATE_NAMES.isdisjoint(_extract_tool_names(model_reqs_off[0]["body"]))
    assert note_reqs_off == []


@pytest.mark.asyncio
async def test_app_server_turn_start_and_steer_activate_skill_inputs_and_preserve_history(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """H-APP-SKILL-INPUT-DROPPED: structured skill input items activate skills on turn/start and turn/steer and round-trip in thread/read."""
    from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent, UsageInfo

    _patch_skill_dirs(monkeypatch, tmp_path)
    ws = tmp_path / "workspace"
    ws.mkdir()
    primary_skill = _write_skill(
        ws / ".agents" / "skills",
        "orchard-notes",
        name="orchard-notes",
        description="Orchard field notes workflow.",
    )
    primary_skill.write_text(
        "---\nname: orchard-notes\ndescription: Orchard field notes workflow.\n---\n\nPRIMARY_SKILL_BODY_MARKER_136\n",
        encoding="utf-8",
    )
    steer_skill = _write_skill(
        ws / ".agents" / "skills",
        "harvest-check",
        name="harvest-check",
        description="Harvest verification checklist.",
    )
    steer_skill.write_text(
        "---\nname: harvest-check\ndescription: Harvest verification checklist.\n---\n\nSTEER_SKILL_BODY_MARKER_136\n",
        encoding="utf-8",
    )
    (ws / "sample.txt").write_text("apple\n", encoding="utf-8")

    observed_prompts: list[str] = []
    steer_gate = asyncio.Event()
    proceed_after_steer = asyncio.Event()

    class _SkillCaptureLLM(LLMAdapter):
        model = "gpt-5.4"
        provider = "openai"

        def __init__(self, steps: list[dict]) -> None:
            self._steps = list(steps)

        async def stream_chat(self, messages, tools=None, **kwargs):
            observed_prompts.append("\n".join(str(m.get("content") if isinstance(m, dict) else getattr(m, "content", "")) for m in messages))
            step = self._steps.pop(0) if self._steps else {"text": "done"}
            if step.get("wait_for_steer"):
                steer_gate.set()
                await asyncio.wait_for(proceed_after_steer.wait(), timeout=5.0)
            if "tool_call" in step:
                tc = step["tool_call"]
                yield StreamEvent(
                    type=StreamEventType.TOOL_CALL,
                    tool_calls=[ToolCallEvent(id=tc["id"], name=tc["name"], arguments=tc["arguments"])],
                    tool_calls_final=True,
                )
                yield StreamEvent(type=StreamEventType.DONE, usage=UsageInfo())
                return
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=step.get("text", "done"))
            yield StreamEvent(type=StreamEventType.DONE, usage=UsageInfo())

        async def simple_chat(self, messages, **kwargs) -> str:
            return "ok"

        def count_tokens(self, text: str) -> int:
            return max(1, len(text) // 4)

    current_llm: list[LLMAdapter] = []
    repo = ConversationRepository(tmp_path / "store")
    service = AppServerService(repository=repo, default_workspace=ws, llm_factory=lambda _cfg: current_llm[0])
    rpc_session = _RpcSessionRecorder()

    thread_id = (await service.handle_thread_start({"cwd": str(ws)}, rpc_session))["thread"]["id"]

    # 1. Skill-only turn/start using a relative path resolves against cwd and activates the skill body.
    rel_primary = str(primary_skill.relative_to(ws))
    current_llm[:] = [
        _SkillCaptureLLM([
            {"tool_call": {"id": "tc-read", "name": "read_file", "arguments": {"file_path": "sample.txt"}}, "wait_for_steer": True},
            {"text": "Finished with both skills."},
        ])
    ]
    start_res = await service.handle_turn_start(
        {
            "threadId": thread_id,
            "cwd": str(ws),
            "input": [{"type": "skill", "name": "orchard-notes", "path": rel_primary}],
        },
        rpc_session,
    )
    turn_id = start_res["turn"]["id"]

    # 2. Mid-turn skill-only turn/steer (no text) is accepted and injects the steered skill body on next iteration.
    await asyncio.wait_for(steer_gate.wait(), timeout=5.0)
    steer_res = await service.handle_turn_steer(
        {
            "threadId": thread_id,
            "expectedTurnId": turn_id,
            "input": [{"type": "skill", "name": "harvest-check", "path": str(steer_skill)}],
        },
        rpc_session,
    )
    assert steer_res["turnId"] == turn_id
    proceed_after_steer.set()

    active_tasks = [a.task for a in service._active_turns.values() if a.task is not None]
    assert active_tasks
    await asyncio.wait_for(asyncio.gather(*active_tasks), timeout=10.0)

    assert len(observed_prompts) >= 2
    assert "PRIMARY_SKILL_BODY_MARKER_136" in observed_prompts[0]
    assert "STEER_SKILL_BODY_MARKER_136" in observed_prompts[-1]

    # 3. thread/read preserves structured skill input parts for both initial and steered user messages.
    read_res = await service.handle_thread_read({"threadId": thread_id, "includeTurns": True}, rpc_session)
    turns = read_res["thread"]["turns"]
    assert len(turns) == 1
    user_items = [item for item in turns[0]["items"] if item["type"] == "userMessage"]
    skill_parts = [part for item in user_items for part in item["content"] if part.get("type") == "skill"]
    assert {"type": "skill", "name": "orchard-notes", "path": str(primary_skill.resolve())} in skill_parts
    assert {"type": "skill", "name": "harvest-check", "path": str(steer_skill.resolve())} in skill_parts

    # 4. Empty skill path is rejected (does not fall back to name-only loading).
    with pytest.raises(Exception):
        await service.handle_turn_start(
            {
                "threadId": thread_id,
                "cwd": str(ws),
                "input": [{"type": "skill", "name": "orchard-notes", "path": ""}],
            },
            rpc_session,
        )

