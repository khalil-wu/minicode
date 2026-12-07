"""Read real isolated requirements through the production AppServer handler.

No listener, model, tool command, user settings or installed application is run.
Only platform policy discovery and active workspace selection are fixtures.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(REPO))
RESULT = Path(__file__).with_suffix(".json")


async def probe() -> dict:
    with tempfile.TemporaryDirectory(prefix="minicode-audit-config-") as directory:
        isolated = Path(directory)
        requirements_file = isolated / "requirements.toml"
        environment = {
            "MINICODE_STATE_ROOT": str(isolated),
            "MINICODE_REQUIREMENTS_FILE": str(requirements_file),
            "MINICODE_SYSTEM_CONFIG_FILE": str(isolated / "system.toml"),
            "MINICODE_MANAGED_SETTINGS_DIR": str(isolated / "managed"),
            "MINICODE_PROFILE": "",
        }
        with patch.dict(os.environ, environment):
            from backend.config import get_config_requirements
            from backend.app_server.service import AppServerService
            from backend.managed_settings import ManagedSettingsResult

            async def read() -> dict:
                # The handler does not inspect self or session. Run its complete
                # production body, including real getter and thread offload.
                return await AppServerService.handle_config_requirements_read(None, {}, None)

            with patch("backend.managed_settings._load_admin_platform_settings", return_value=ManagedSettingsResult({})), patch(
                "backend.workspace.state.get_explicit_active_workspace_root", return_value=None
            ):
                empty = await read()
                assert empty == {"requirements": None}
                requirements_file.write_text('allowed_approval_policies = ["on-request"]\n', encoding="utf-8")
                ordinary = await read()
                assert ordinary["requirements"]["allowedApprovalPolicies"] == ["on-request"]

                requirements_file.write_text(
                    'allowed_approvals_reviewers = ["auto_review"]\n'
                    '[auto_review]\nrequired_on_models = ["audit-model"]\n',
                    encoding="utf-8",
                )
                parsed = get_config_requirements()
                restricted = await read()
                assert parsed.raw["allowed_approvals_reviewers"] == ["auto_review"]
                assert parsed.can_select_user_reviewer() is False
                assert parsed.auto_review_required_for_model("audit-model") is True
                assert "allowedApprovalsReviewers" not in restricted["requirements"]
                assert "autoReview" not in restricted["requirements"]

                requirements_file.write_text('allowed_web_search_modes = ["live"]\n', encoding="utf-8")
                web_search = await read()
                assert web_search["requirements"]["allowedWebSearchModes"] == ["live"]

                return {
                    "empty_control": empty,
                    "ordinary_policy_control": ordinary,
                    "restricted_reviewers": {
                        "parsed_raw": dict(parsed.raw),
                        "runtime_can_select_user": parsed.can_select_user_reviewer(),
                        "runtime_model_requires_auto_review": parsed.auto_review_required_for_model("audit-model"),
                        "handler_response": restricted,
                    },
                    "web_search_response": web_search,
                    "boundaries": [
                        "Production config loader and handler; direct invocation, not JSON-RPC transport.",
                        "Temporary requirements.toml; platform MDM lookup and workspace selection replaced at environmental boundaries.",
                        "No user config, native UI, model or tool command executed.",
                        "Only projection loss is asserted; runtime policy enforcement is not claimed bypassed.",
                    ],
                }


if __name__ == "__main__":
    result = asyncio.run(probe())
    paths = ["backend/config_requirements.py", "backend/managed_settings.py", "backend/config_helpers.py", "backend/config_layers.py", "backend/config.py", "backend/app_server/service.py"]
    result["source_sha256"] = {p: hashlib.sha256((REPO / p).read_bytes()).hexdigest() for p in paths}
    result["head"] = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO, text=True).strip()
    RESULT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"cases": 4, "projection_loss_confirmed": True, "output": str(RESULT)}, ensure_ascii=False))
