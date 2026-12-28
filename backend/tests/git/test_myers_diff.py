from __future__ import annotations

import subprocess
from types import SimpleNamespace

import pytest

from backend.diff import myers
from backend.diff.myers import diff_opcodes
from backend.diff.unified import count_unified_diff_changes, iter_unified_diff


@pytest.mark.parametrize("old,new,expected", [
    # similar 2.7.0 algorithms/myers.rs::test_contiguous: the repeated 4s
    # retain the release snapshot's chosen alignment.
    ([0, 1, 2, 3, 4, 4, 4, 5], [0, 1, 2, 8, 9, 4, 4, 7], [
        ("equal", 0, 3, 0, 3), ("replace", 3, 4, 3, 5),
        ("equal", 4, 6, 5, 7), ("replace", 6, 8, 7, 8),
    ]),
    # similar 2.7.0 algorithms/replace.rs::test_replace.
    ([0, 1, 2, 3, 4], [0, 1, 2, 7, 8, 9], [
        ("equal", 0, 3, 0, 3), ("replace", 3, 5, 3, 6),
    ]),
], ids=["native-repeated-token-tie", "native-replace-block"])
def test_release_edit_script_vectors(old, new, expected):
    assert diff_opcodes([f"{value}\n" for value in old], [f"{value}\n" for value in new]) == expected


def test_empty_side_cursor_adaptation_preserves_native_change_values_and_order():
    old, new = ["0\n", "1\n"], ["1\n", "1\n"]
    operations = diff_opcodes(old, new)
    assert [(tag, old[i1:i2], new[j1:j2]) for tag, i1, i2, j1, j2 in operations] == [
        ("delete", ["0\n"], []), ("equal", ["1\n"], ["1\n"]), ("insert", [], ["1\n"]),
    ]
    assert [(i1, i2, j1, j2) for _, i1, i2, j1, j2 in operations] == [
        (0, 1, 0, 0), (1, 2, 0, 1), (2, 2, 1, 2),
    ]


def test_expired_deadline_keeps_known_prefix_suffix_and_exact_file_content(tmp_path, monkeypatch):
    # TextDiff sets the relative deadline before matching. Expire it before
    # the first middle-snake search without relying on machine speed.
    ticks = iter([0.0, 1.0])
    monkeypatch.setattr(myers, "time", SimpleNamespace(monotonic=lambda: next(ticks)))
    prefix, suffix = "prefix one\nprefix two\n", "suffix one\nsuffix two\n"
    old = prefix + "old first\nshared interior\nold last\n" + suffix
    new = prefix + "new first\nshared interior\nnew last\n" + suffix
    patch = "".join(iter_unified_diff(old, new, fromfile="a/sample.txt", tofile="b/sample.txt", timeout=0.1))
    assert count_unified_diff_changes(patch) == (3, 3)
    assert " prefix one\n prefix two\n" in patch
    assert " suffix one\n suffix two\n" in patch
    assert "-shared interior\n" in patch and "+shared interior\n" in patch
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True, capture_output=True)
    target = tmp_path / "sample.txt"
    target.write_bytes(old.encode())
    applied = subprocess.run(["git", "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-"],
                             cwd=tmp_path, input=patch.encode(), capture_output=True)
    assert applied.returncode == 0, applied.stderr.decode()
    assert target.read_bytes() == new.encode()
