"""Model-visible environment fields from the pinned original Rust renderer."""
from dataclasses import replace
from types import SimpleNamespace

import pytest

from backend.agent.environment_prompt import (
    build_turn_environment_state,
    render_environment_context,
)
from backend.agent.environment_selection import (
    FailedTurnEnvironment,
    TurnEnvironmentRequest,
    TurnEnvironmentSelection,
)
from backend.tests.executor.test_executor_tool_admission import (
    executor_host as original_executor_host,
)

executor_host = original_executor_host


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_selected_environment_matches_source_text_and_keeps_peer_platform_internal(executor_host, tmp_path):
    target = tmp_path / "xml-&\"'<>"
    target.mkdir()
    identity = executor_host.environments.primary().selection.environment_id
    request = TurnEnvironmentRequest(identity, target.as_uri(), (target.as_uri(),))
    await executor_host.owner.update_selections((TurnEnvironmentSelection.from_request(request),))
    snapshot = await executor_host.owner.snapshot()
    try:
        ready = snapshot.primary()
        assert ready.peer_info["platformOs"]
        state = build_turn_environment_state(snapshot, current_date="2026-12-08", timezone="Asia/Shanghai")
        assert "platform" not in state["environments"][identity]
        expected_path = str(tmp_path) + "/xml-&amp;&quot;&apos;&lt;&gt;"
        expected = (
            "<environment_context>\n"
            f"  <cwd>{expected_path}</cwd>\n"
            f"  <shell>{ready.shell['name']}</shell>\n"
            "  <current_date>2026-12-08</current_date>\n"
            "  <timezone>Asia/Shanghai</timezone>\n"
            f"  <filesystem><workspace_roots><root>{expected_path}</root></workspace_roots>"
            '<permission_profile type="disabled"><file_system type="unrestricted" /></permission_profile></filesystem>\n'
            "</environment_context>"
        )
        assert render_environment_context(snapshot, current_date="2026-12-08", timezone="Asia/Shanghai") == expected
        assert ready.peer_info["platformOs"]
    finally:
        await snapshot.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("executor_host", ["local"], indirect=True)
async def test_platform_metadata_change_and_old_platform_snapshot_do_not_emit_source_environment_diff(executor_host):
    ready = executor_host.environments.primary()
    previous = build_turn_environment_state(executor_host.environments, current_date="2026-12-08", timezone="Asia/Shanghai")
    # Older MiniCode snapshots may still contain a field absent from the source.
    previous["environments"][ready.selection.environment_id]["platform"] = "old-peer-platform"
    changed = replace(ready, peer_info={**ready.peer_info, "platformOs": "new-peer-platform"})
    snapshot = SimpleNamespace(environments=(changed,), primary=lambda: changed)
    assert render_environment_context(snapshot, current_date="2026-12-08", timezone="Asia/Shanghai", previous_state=previous) == ""
    assert changed.peer_info["platformOs"] == "new-peer-platform"


def test_failed_environment_attributes_and_text_use_all_five_original_xml_entities():
    value = "-&\"'<>"
    selection = SimpleNamespace(environment_id="failed" + value, cwd="file:///opaque-%26%22%27%3C%3E")
    failed = FailedTurnEnvironment(selection, (), "failed" + value, "Thread")
    snapshot = SimpleNamespace(environments=(failed,), primary=lambda: None)
    assert render_environment_context(snapshot, current_date="date" + value, timezone="zone" + value,
        shell_version="version" + value) == (
        "<environment_context>\n"
        "  <environments>\n"
        '    <environment id="failed-&amp;&quot;&apos;&lt;&gt;">\n'
        "      <cwd>/opaque-&amp;&quot;&apos;&lt;&gt;</cwd>\n"
        "      <status>failed</status>\n"
        "      <error>failed-&amp;&quot;&apos;&lt;&gt;</error>\n"
        "    </environment>\n"
        "  </environments>\n"
        "  <shell_version>version-&amp;&quot;&apos;&lt;&gt;</shell_version>\n"
        "  <current_date>date-&amp;&quot;&apos;&lt;&gt;</current_date>\n"
        "  <timezone>zone-&amp;&quot;&apos;&lt;&gt;</timezone>\n"
        "</environment_context>"
    )
