from __future__ import annotations

from pathlib import PurePosixPath
from types import SimpleNamespace

import pytest


class _MemoryEntry:
    def __init__(self, name):
        self.name, self.path = name, "/repo/" + name

    def is_symlink(self):
        return False

    def is_dir(self, **_kwargs):
        return False

    def is_file(self, **_kwargs):
        return True


class _MemoryDirectory:
    ENTRIES = ["aux.py", "con.txt", "aux.ts", "normal.py", "normal.ts"]

    def __enter__(self):
        return iter(_MemoryEntry(name) for name in self.ENTRIES)

    def __exit__(self, *_args):
        return None


class _MemoryPath(PurePosixPath):
    def resolve(self):
        return self

    def exists(self):
        return False

    def read_text(self, **_kwargs):
        raise FileNotFoundError(str(self))


@pytest.mark.parametrize("platform,expected", [
    ("posix", ["/repo/aux.py", "/repo/con.txt", "/repo/aux.ts", "/repo/normal.py", "/repo/normal.ts"]),
    ("nt", ["/repo/normal.py", "/repo/normal.ts"]),
])
def test_discovery_applies_windows_device_names_only_on_windows(monkeypatch, platform, expected):
    import backend.workspace.fuzzy_search as fuzzy

    monkeypatch.setattr(fuzzy, "os", SimpleNamespace(name=platform, scandir=lambda _path: _MemoryDirectory()))
    monkeypatch.setattr(fuzzy, "Path", _MemoryPath)
    returned = [str(path) for path, _is_dir in fuzzy.iter_search_paths(_MemoryPath("/repo"))]
    assert returned == expected
