"""Shared environments.toml setup and stdio peer for executor tests."""
from __future__ import annotations

from pathlib import Path

import tomlkit

PEER = Path(__file__).resolve().parents[1] / "fixtures" / "environment_stdio_peer.py"


def configure(tmp_path, entries, *, default="test", include_local=False):
    document = {"default": default, "include_local": include_local}
    if entries:
        document["environments"] = entries
    (tmp_path / "environments.toml").write_text(tomlkit.dumps(document), encoding="utf-8")


def configure_remote(tmp_path, spec):
    configure(tmp_path, [{"id": "remote", **spec}], default="remote")
