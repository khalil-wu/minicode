from __future__ import annotations

import pytest

from scripts.check_repository import layout_errors


def test_layout_keeps_component_names_and_versioned_fixtures():
    assert layout_errors([
        "frontend/src/chat/BrowserPanel.test.tsx",
        "frontend/src/panels/file-viewer/FileViewerPanel.test.tsx",
        "backend/tests/app_server/test_interrupt_transcript_recovery.py",
        "frontend/src/assets/Original_Name/Icon.svg",
        "desktop/tests/fixtures/Original.Name/test-file.js",
        "frontend/tests/e2e/browser-history.spec.ts",
        "desktop/tests/browser/site-permissions.test.js",
        "scripts/checks/check_ci_test_paths.py",
        "backend/tests/compaction/test_native_compaction_v2.py",
        "tests/fixtures/upstream-v1/test_Sample.py",
        "desktop/scripts/prepare-network-runtime.py",
    ]) == []


@pytest.mark.parametrize("path", [
    "frontend/src.v3/main.tsx",
    "frontend/srcv3/chat/Message.tsx",
    "scripts/checks/verify-paths.py",
    "scripts/ci-checks/verify_paths.py",
    "backend/tests/app-server/test_interrupt.py",
    "tests/WorkSpace/test_lookup.py",
    "frontend/src/panels/file_viewer/Panel.tsx",
    "frontend/tests/e2e/user_Settings/navigation.spec.ts",
    "desktop/tests/Browser/permissions.test.js",
    "desktop/fixtures/peer.py",
    "desktop/test-fixtures/owner.cs",
    "backend/tests/tools/test_read-file.py",
    "tests/runtime/test_Task.py",
    "tests/runtime/task_test.py",
    "tests/runtime/test-task.py",
    "desktop/tests/shell/windowState.test.js",
    "frontend/tests/e2e/browser_history.spec.ts",
])
def test_layout_identifies_the_misnamed_path(path):
    error, = layout_errors([path])
    assert path in error


def test_duplicate_test_names_report_both_suites():
    paths = ["backend/tests/tools/test_lookup.py", "tests/workspace/test_lookup.py"]
    error, = layout_errors(paths)
    assert all(path in error for path in paths)
