from __future__ import annotations

from pathlib import Path

from backend.lsp.tsserver import classify_tsserver_reference_type, map_tsserver_references_to_lsp


def test_tsserver_reference_classification_uses_semantic_flags_only(tmp_path: Path) -> None:
    sample = str(tmp_path / "app.ts")
    refs = [
        {
            "file": sample,
            "start": {"line": 1, "offset": 10},
            "end": {"line": 1, "offset": 13},
            "lineText": "function foo() { return foo(); }",
            "isDefinition": True,
            "isWriteAccess": True,
        },
        {
            "file": sample,
            "start": {"line": 2, "offset": 1},
            "end": {"line": 2, "offset": 4},
            "lineText": "foo();",
            "isWriteAccess": False,
        },
        {
            "file": sample,
            "start": {"line": 3, "offset": 1},
            "end": {"line": 3, "offset": 4},
            "lineText": "await foo(x);",
            "isWriteAccess": True,
        },
        {
            "file": sample,
            "start": {"line": 4, "offset": 1},
            "end": {"line": 4, "offset": 4},
            "lineText": "foo",
            "isWriteAccess": False,
            "referenceType": "call",
        },
        {
            "file": sample,
            "start": {"line": 5, "offset": 1},
            "end": {"line": 5, "offset": 4},
            "lineText": "foo()",
            "isDefinition": "yes",  # truthy non-bool must not be treated as True
            "isWriteAccess": 1,
        },
    ]

    assert [classify_tsserver_reference_type(r) for r in refs] == [
        "declaration",
        "read",
        "write",
        "call",
        "read",
    ]

    mapped = map_tsserver_references_to_lsp(refs, include_declaration=True)
    assert [loc["referenceType"] for loc in mapped] == [
        "declaration",
        "read",
        "write",
        "call",
        "read",
    ]
    assert mapped[1]["lineText"] == "foo();"

    without_decl = map_tsserver_references_to_lsp(refs, include_declaration=False)
    assert [loc["referenceType"] for loc in without_decl] == ["read", "write", "call", "read"]
