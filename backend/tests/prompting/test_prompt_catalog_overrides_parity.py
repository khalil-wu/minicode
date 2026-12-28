from __future__ import annotations

import asyncio
from dataclasses import replace

import pytest

from backend.agent.context import ContextBuilder
from backend.agent.guardian.async_config import GuardianAsyncConfig
from backend.agent.guardian.contract import GUARDIAN_OUTPUT_CONTRACT
from backend.agent.guardian.prompt import POLICY, POLICY_TEMPLATE, build_guardian_policy
from backend.agent.guardian.retained import GuardianEvidenceOwner
from backend.agent.guardian.runtime import GuardianRuntime
from backend.agent.guardian.service import GuardianReviewService
from backend.agent.loop import run_agent_loop
from backend.agent.run_context import RunContext
from backend.agent.runtime import AgentRuntime
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType
from backend.llm.provider_contracts import ModelDefinition
from backend.permissions.prompt import permission_instructions
from backend.tests.guardian.test_codex_guardian import FixtureModel, guardian_context, model_definition
from backend.tests.sandbox.test_native_exec_policy_chain import setup as setup_exec_host


class _RecordingAnswerModel(LLMAdapter):
    def __init__(self) -> None:
        self.requests = []
        self._model = "source-exec-model"

    async def simple_chat(self, messages, *, max_tokens=None):
        return "ok"

    async def stream_chat(self, messages, tools=None, metadata=None):
        self.requests.append(messages)
        yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="done", phase="final_answer")
        yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")


def _with_model_messages(host, model_messages):
    info = ModelDefinition(
        provider="custom",
        id="source-exec-model",
        name="Source execution test",
        api="openai-completions",
        base_url="http://127.0.0.1/unused",
        extra={"model_messages": model_messages},
    )
    snapshot = replace(host.snapshot, model_info=info)
    run = replace(host.context.run_context, model_execution=snapshot)
    ctx = replace(host.context, model_execution=snapshot, run_context=run)
    host.snapshot = snapshot
    host.context = ctx
    return host


def _subdir(tmp_path, name: str):
    path = tmp_path / name
    path.mkdir(parents=True, exist_ok=True)
    return path


@pytest.mark.asyncio
async def test_permissions_catalog_approved_prefixes_all_modes_and_full_context_pipeline(tmp_path):
    rules = 'prefix_rule(pattern=["git", "status"], decision="allow")\n'

    # 1. Bundled approval + bundled approved_prefixes
    host_default = setup_exec_host(_subdir(tmp_path, "default"), approval_policy="on-request", rules=rules)
    default_text = permission_instructions(host_default.context)
    assert "## Approved command prefixes" in default_text
    assert '- ["git", "status"]' in default_text

    # 2. Bundled approval + custom catalog approved_prefixes
    host_custom = _with_model_messages(
        setup_exec_host(_subdir(tmp_path, "custom"), approval_policy="on-request", rules=rules),
        {"permissions": {"approved_prefixes": "Allowed prefixes override:\n{{ approved_prefixes }}"}},
    )
    custom_text = permission_instructions(host_custom.context)
    assert "## Approved command prefixes" not in custom_text
    assert 'Allowed prefixes override:\n- ["git", "status"]' in custom_text

    # 3. Bundled approval + empty catalog approved_prefixes suppresses prefix section
    host_empty = _with_model_messages(
        setup_exec_host(_subdir(tmp_path, "empty"), approval_policy="on-request", rules=rules),
        {"permissions": {"approved_prefixes": ""}},
    )
    empty_text = permission_instructions(host_empty.context)
    assert "Approved command prefixes" not in empty_text
    assert '["git", "status"]' not in empty_text

    # 4. Catalog on_request + catalog approved_prefixes appends rendered prefix section
    host_both = _with_model_messages(
        setup_exec_host(_subdir(tmp_path, "both"), approval_policy="on-request", rules=rules),
        {
            "approvals": {"on_request": "Catalog approval prose."},
            "permissions": {"approved_prefixes": "Catalog prefixes: {{ approved_prefixes }}"},
        },
    )
    both_text = permission_instructions(host_both.context)
    assert 'Catalog approval prose.\n\nCatalog prefixes: - ["git", "status"]' in both_text

    # 4b. Empty catalog on_request + catalog approved_prefixes omits leading blank separator
    host_empty_approval = _with_model_messages(
        setup_exec_host(_subdir(tmp_path, "empty-approval"), approval_policy="on-request", rules=rules),
        {
            "approvals": {"on_request": ""},
            "permissions": {"approved_prefixes": "Only prefixes: {{ approved_prefixes }}"},
        },
    )
    empty_approval_text = permission_instructions(host_empty_approval.context)
    assert 'Only prefixes: - ["git", "status"]' in empty_approval_text
    assert '\n\nOnly prefixes:' not in empty_approval_text

    # 4c. Catalog on_request WITHOUT catalog approved_prefixes does NOT append bundled prefixes
    host_catalog_only = _with_model_messages(
        setup_exec_host(_subdir(tmp_path, "catalog-only"), approval_policy="on-request", rules=rules),
        {"approvals": {"on_request": "Catalog approval only."}},
    )
    catalog_only_text = permission_instructions(host_catalog_only.context)
    assert "Catalog approval only." in catalog_only_text
    assert "Approved command prefixes" not in catalog_only_text
    assert '["git", "status"]' not in catalog_only_text

    # 5. Filtered-out rules or never/untrusted policies omit prefixes
    host_never = _with_model_messages(
        setup_exec_host(_subdir(tmp_path, "never"), approval_policy="never", rules=rules),
        {"permissions": {"approved_prefixes": "Should not show: {{ approved_prefixes }}"}},
    )
    assert "Should not show" not in permission_instructions(host_never.context)

    host_untrusted = _with_model_messages(
        setup_exec_host(_subdir(tmp_path, "untrusted"), approval_policy="untrusted", rules=rules),
        {"permissions": {"approved_prefixes": "Should not show: {{ approved_prefixes }}"}},
    )
    assert "Should not show" not in permission_instructions(host_untrusted.context)

    host_ignored = _with_model_messages(
        setup_exec_host(_subdir(tmp_path, "ignored"), approval_policy="on-request", rules=rules, ignored=True),
        {"permissions": {"approved_prefixes": "Should not show: {{ approved_prefixes }}"}},
    )
    assert "Should not show" not in permission_instructions(host_ignored.context)

    # Full end-to-end ContextBuilder -> run_agent_loop -> outbound model request verification
    adapter = _RecordingAnswerModel()
    snapshot = replace(host_both.snapshot, llm=adapter)
    runtime = AgentRuntime(
        metrics_file=tmp_path / "runtime/metrics.jsonl",
        swarm_store_dir=tmp_path / "runtime/swarm",
        enable_lease_heartbeat=False,
    )
    run = RunContext(model_execution=snapshot, agent_runtime=runtime, exec_policy_owner=host_both.owner)
    builder = ContextBuilder(llm=adapter)
    permission = replace(host_both.context.permission, mode="confirm", approval_policy="on-request")
    try:
        events = [
            event
            async for event in run_agent_loop(
                "Inspect git status",
                adapter,
                host_both.registry,
                host_both.context.artifact_store,
                host_both.checker,
                context_builder=builder,
                permission_context=permission,
                run_context=run,
                session_id="prefix-e2e-session",
                metadata={"conversation_id": "prefix-e2e-owner", "workspace_root": str(host_both.workspace)},
            )
        ]
        assert next(e for e in reversed(events) if e.type == "done").data["status"] == "completed"
        perm_messages = [str(m.content) for m in adapter.requests[0] if "<permissions instructions>" in str(m.content)]
        assert len(perm_messages) == 1
        assert 'Catalog approval prose.\n\nCatalog prefixes: - ["git", "status"]' in perm_messages[0]
    finally:
        runtime.close(release_lease=True)


def test_guardian_empty_catalog_policy_and_template_preserve_explicit_empty_strings():
    bundled_policy_marker = POLICY.strip().splitlines()[0]
    bundled_template_marker = POLICY_TEMPLATE.strip().splitlines()[0]

    # Default (missing catalog fields) uses bundled defaults
    default_rendered = build_guardian_policy({}, model_definition())
    assert bundled_policy_marker in default_rendered
    assert bundled_template_marker in default_rendered
    assert GUARDIAN_OUTPUT_CONTRACT in default_rendered

    # Non-empty custom catalog policy and template
    custom_model = model_definition(
        model_messages={
            "auto_review": {
                "policy": "Custom tenant policy.",
                "policy_template": "HEADER {{ tenant_policy_config }} FOOTER",
            }
        }
    )
    custom_rendered = build_guardian_policy({}, custom_model)
    assert custom_rendered == f"HEADER Custom tenant policy. FOOTER\n\n{GUARDIAN_OUTPUT_CONTRACT}\n"

    # Empty catalog policy="" must NOT fall back to bundled POLICY
    empty_policy_model = model_definition(model_messages={"auto_review": {"policy": ""}})
    empty_policy_rendered = build_guardian_policy({}, empty_policy_model)
    assert bundled_policy_marker not in empty_policy_rendered
    assert bundled_template_marker in empty_policy_rendered
    assert GUARDIAN_OUTPUT_CONTRACT in empty_policy_rendered

    # Empty catalog policy_template="" must NOT fall back to bundled POLICY_TEMPLATE
    empty_template_model = model_definition(model_messages={"auto_review": {"policy_template": ""}})
    empty_template_rendered = build_guardian_policy({}, empty_template_model)
    assert bundled_template_marker not in empty_template_rendered
    assert bundled_policy_marker not in empty_template_rendered
    assert empty_template_rendered == f"\n\n{GUARDIAN_OUTPUT_CONTRACT}\n"

    # Higher-priority non-blank config override wins over empty catalog policy
    override_rendered = build_guardian_policy({"guardian_policy_config": "Tenant override wins."}, empty_policy_model)
    assert "Tenant override wins." in override_rendered
    assert bundled_policy_marker not in override_rendered

    # H-GUARDIAN-BLANK-CONFIG-SUPPRESSES-CATALOG-POLICY: blank/whitespace config normalizes to None and falls back to catalog
    for blank_cfg in (
        {"guardian_policy_config": ""},
        {"guardian_policy_config": "   \n  "},
        {"auto_review": {"policy": ""}},
        {"auto_review": {"policy": " \t\n "}},
    ):
        blank_rendered = build_guardian_policy(blank_cfg, custom_model)
        assert blank_rendered == f"HEADER Custom tenant policy. FOOTER\n\n{GUARDIAN_OUTPUT_CONTRACT}\n"

    # H-GUARDIAN-CONFIG-TEMPLATE-KEY-IGNORED: experimental_policy_template takes precedence over catalog template
    exp_template_rendered = build_guardian_policy(
        {"auto_review": {"policy": "OWNED_CONFIG", "experimental_policy_template": "OWNED_CONFIG_TEMPLATE={{ tenant_policy_config }}"}},
        custom_model,
    )
    assert exp_template_rendered == f"OWNED_CONFIG_TEMPLATE=OWNED_CONFIG\n\n{GUARDIAN_OUTPUT_CONTRACT}\n"

    # Blank experimental_policy_template falls back to catalog template (while preserving explicit empty catalog template)
    blank_exp_rendered = build_guardian_policy(
        {"auto_review": {"experimental_policy_template": "   \n "}},
        custom_model,
    )
    assert blank_exp_rendered == f"HEADER Custom tenant policy. FOOTER\n\n{GUARDIAN_OUTPUT_CONTRACT}\n"
    blank_exp_with_empty_catalog = build_guardian_policy(
        {"auto_review": {"experimental_policy_template": ""}},
        empty_template_model,
    )
    assert blank_exp_with_empty_catalog == f"\n\n{GUARDIAN_OUTPUT_CONTRACT}\n"

    # Guardian v2 async classifier preserves explicit empty catalog policy AND normalizes blank config to catalog fallback
    v2_cfg = GuardianAsyncConfig()
    v2_rendered = v2_cfg.render_instructions({}, empty_policy_model)
    assert bundled_policy_marker not in v2_rendered
    v2_blank_cfg = v2_cfg.render_instructions({"auto_review": {"policy": "   "}}, custom_model)
    assert "Custom tenant policy." in v2_blank_cfg


@pytest.mark.asyncio
async def test_guardian_service_forwards_empty_catalog_policy_template_to_reviewer_request(tmp_path):
    empty_template_model = model_definition(
        model_messages={"auto_review": {"policy": "", "policy_template": ""}}
    )
    ctx, action = guardian_context(tmp_path, model_info=empty_template_model)
    owner = GuardianEvidenceOwner()
    owner.record_accepted_message("user", "Run echo approved", turn_id="turn", message_id="u-1", acceptance_order=0)
    reviewer_models: list[FixtureModel] = []

    def llm_factory(cfg, **kwargs):
        m = FixtureModel(cfg)
        reviewer_models.append(m)
        return m

    def runtime_factory(**kwargs):
        return GuardianRuntime(**kwargs, llm_factory=llm_factory)

    service = GuardianReviewService(evidence_source=owner.snapshot, runtime_factory=runtime_factory)
    try:
        receipt = await service.decide(action, ctx, required=True)
        assert receipt is not None
        assert receipt.status == "approved"
        assert len(reviewer_models) == 1
        sent_messages = reviewer_models[0].calls[0][0]
        developer_policy = sent_messages[0].content
        assert POLICY.strip().splitlines()[0] not in developer_policy
        assert POLICY_TEMPLATE.strip().splitlines()[0] not in developer_policy
        assert developer_policy == f"\n\n{GUARDIAN_OUTPUT_CONTRACT}\n"
    finally:
        await service.aclose()
