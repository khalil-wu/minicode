import os
import subprocess
import sys
from pathlib import Path


def test_scheduler_registry_belongs_to_the_selected_state_root(tmp_path):
    repo = Path(__file__).resolve().parents[3]
    result = subprocess.run([sys.executable, '-c', 'from backend.tasks.scheduler import SCHEDULE_FILE, SCHEDULE_REGISTRY_FILE; print(SCHEDULE_FILE); print(SCHEDULE_REGISTRY_FILE)'], cwd=repo, env={**os.environ, 'MINICODE_STATE_ROOT': str(tmp_path), 'PYTHONIOENCODING': 'utf-8'}, capture_output=True, text=True, encoding="utf-8", check=True)
    assert result.stdout.splitlines() == [str(tmp_path / '.minicode' / 'scheduled_tasks.json'), str(tmp_path / '.minicode' / 'scheduled_task_projects.json')]
