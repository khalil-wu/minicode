from __future__ import annotations

from types import SimpleNamespace

from backend.agent.checkpoint import load_latest_checkpoint
from backend.agent.context import ContextBuilder
from backend.agent.query_recovery import prepare_query_recovery
from backend.agent.runtime_records import AgentRunRecord
from backend.agent.state import AgentState
from backend.agent.turn_kernel import TurnKernel
from backend.services import plugin_settings_service


def test_plugin_checkpoint_restores_canonical_ids_against_current_inventory(tmp_path, monkeypatch):
    inventory = [
        {"id": f"demo@{market}", "name": "demo", "displayName": "Demo UI", "enabled": True,
         "plugin_namespace": "demo",
         "skill_count": 1, "mcp_server_names": ["server"]}
        for market in ("one", "two")
    ]
    roots = []
    monkeypatch.setattr("backend.config.load_config_layer_stack", lambda *, cwd=None: roots.append(cwd) or object())
    monkeypatch.setattr(plugin_settings_service, "get_plugin_snapshot", lambda **kwargs: {"plugins": inventory})
    mentions = [{"config_name": item["id"]} for item in inventory]
    state = AgentState("original request", conversation_id="audit", workspace_root=tmp_path)
    state.prompt_context["plugin_injections"] = plugin_settings_service.resolve_enabled_plugin_mentions(mentions, workspace_root=tmp_path)
    builder = ContextBuilder()
    builder.append_user("original request")
    kernel = object.__new__(TurnKernel)
    kernel.runtime = SimpleNamespace(state_root=tmp_path / "checkpoints")
    kernel.metadata = {}
    kernel.run_record = AgentRunRecord("old-run", conversation_id="audit")
    assert kernel._save_checkpoint(session_id="audit-session", user_message=state.user_message,
        state=state, context_builder=builder, reason="interrupted") == "saved"
    checkpoint = load_latest_checkpoint("audit-session", tmp_path / "checkpoints", conversation_id="audit")
    assert checkpoint.resume_payload["selected_plugins"] == mentions
    inventory[1]["enabled"] = False
    monkeypatch.setattr("backend.agent.query_recovery.load_latest_checkpoint", lambda *args, **kwargs: checkpoint)
    restored = AgentState("original request", conversation_id="audit", workspace_root=tmp_path)
    recovered = prepare_query_recovery(session_id="audit-session", conversation_id="audit",
        metadata={"resume_from_checkpoint": True}, state=restored, context_builder=ContextBuilder(),
        max_iterations_budget=3, current_run_id="new-run", connected_mcp_servers=("plugin:demo@one:server",))
    assert recovered.restored
    assert [item["config_name"] for item in restored.prompt_context["plugin_injections"]] == ["demo@one"]
    instructions = ContextBuilder()._build_plugin_instructions(restored)
    assert "`demo:`" in instructions
    assert "plugin:demo@one:server" in instructions
    assert roots == [tmp_path, tmp_path]
