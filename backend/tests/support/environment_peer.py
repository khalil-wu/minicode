"""Shared environments.toml setup and stdio peer for executor tests."""
from __future__ import annotations

import json
from pathlib import Path

PEER = Path(__file__).resolve().parents[1] / "fixtures" / "environments_stdio_peer.py"


def configure(tmp_path, entries, *, default="test", include_local=False):
    def value_literal(value):
        if isinstance(value, dict):
            return "{ " + ", ".join(f"{json.dumps(key)} = {value_literal(item)}" for key, item in value.items()) + " }"
        return json.dumps(value)
    text = f"default = {json.dumps(default)}\ninclude_local = {str(include_local).lower()}\n"
    for entry in entries:
        text += "\n[[environments]]\n"
        for key, value in entry.items():
            text += f"{key} = {value_literal(value)}\n"
    (tmp_path / "environments.toml").write_text(text, encoding="utf-8")
