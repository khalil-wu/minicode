"""Compare the actual runtime projections against the shipped desktop 49173 catalog."""
import hashlib
import json
from pathlib import Path

from backend.agent.prompting import build_stable_prompt
from backend.llm.model_catalog import responses_model_catalog_entry
from backend.llm.model_metadata import source_guardian_model_metadata
from backend.llm.model_request_policy import source_model_request_capabilities
from backend.llm.model_runtime_definitions import _native_bundled_model_catalog
from backend.llm.source_context_metadata import source_context_metadata


def test_desktop_catalog_projections_share_the_native_model_records():
    path = Path(__file__).parents[2] / "llm" / "source_models_catalog.json"
    data = path.read_text(encoding="utf-8")
    assert hashlib.sha256(data.encode()).hexdigest() == "46a084eb29fd60c0c70794695f30cf0a427f02622e5c5888001bd010de64d8cb"
    records = json.loads(data)["models"]
    assert [record["slug"] for record in _native_bundled_model_catalog()] == [record["slug"] for record in records]
    for record in records:
        slug = record["slug"]
        adapter = responses_model_catalog_entry(slug)
        assert adapter.context_window == record["context_window"]
        assert adapter.max_context_window == record["max_context_window"]
        assert adapter.reasoning_effort_levels == tuple(item["effort"] for item in record["supported_reasoning_levels"])
        assert adapter.default_reasoning_effort == record["default_reasoning_level"]
        assert adapter.default_reasoning_summary == record["default_reasoning_summary"]
        assert adapter.multi_agent_reasoning_effort == (record.get("multi_agent_reasoning_effort") or "")
        assert build_stable_prompt(model_slug=slug) == record["model_messages"]["instructions_template"]
        assert source_context_metadata(slug)["model_messages"] == record["model_messages"]
        assert source_model_request_capabilities(slug)["experimental_supported_tools"] == record["experimental_supported_tools"]
        admission = source_guardian_model_metadata(slug)
        assert admission["multi_agent_version"] == record.get("multi_agent_version")
        assert admission["supports_reasoning_effort_updates"] == record.get("supports_reasoning_effort_updates", False)
