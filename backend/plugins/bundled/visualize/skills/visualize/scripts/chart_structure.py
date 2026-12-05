"""Inspect static composition structure without rendering or executing HTML."""
from __future__ import annotations

import json
import sys
from html.parser import HTMLParser


VOID_ELEMENTS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img",
    "input", "link", "meta", "param", "source", "track", "wbr",
})


class ChartStructure(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[tuple[str, list[dict]]] = []
        self.roots: list[dict] = []
        self.ids: list[str] = []
        self.scripts: list[dict] = []
        self.document_tags: list[str] = []

    def handle_decl(self, decl: str) -> None:
        if decl.strip().lower().startswith("doctype"):
            self.document_tags.append("!doctype")

    def handle_starttag(self, tag: str, attributes: list[tuple[str, str | None]]) -> None:
        tag_l = tag.lower()
        if tag_l in ("html", "head", "body"):
            self.document_tags.append(tag_l)
        if tag_l in ("noscript", "title", "textarea"):
            self.set_cdata_mode(tag_l)
        attrs = dict(reversed(attributes))
        if "id" in attrs and attrs["id"] is not None:
            self.ids.append(attrs["id"])
        active = list(self.stack[-1][1]) if self.stack else []
        if "id" in attrs or "data-viz-composition" in attrs:
            root = {"id": attrs.get("id"), "tag": tag_l, "elements": [], "configs": [], "options": []}
            self.roots.append(root)
            active.append(root)
        for root in active:
            root["elements"].append({"tag": tag_l, "attrs": attrs})
        if tag_l == "script":
            inert = any(parent == "template" for parent, _ in self.stack)
            script = {"attrs": attrs, "source": "", "inert": inert}
            self.scripts.append(script)
            for root in active:
                if "data-viz-chart" in attrs:
                    root["configs"].append(script)
                if "data-viz-options" in attrs:
                    root["options"].append(script)
        if tag_l not in VOID_ELEMENTS:
            self.stack.append((tag_l, active))

    def handle_endtag(self, tag: str) -> None:
        tag_l = tag.lower()
        for index in range(len(self.stack) - 1, -1, -1):
            if self.stack[index][0] == tag_l:
                del self.stack[index:]
                break

    def handle_data(self, data: str) -> None:
        if self.stack and self.stack[-1][0] == "script":
            self.scripts[-1]["source"] += data


def parse_structure(html: str) -> dict:
    parser = ChartStructure()
    parser.feed(html)
    parser.close()
    return {
        "roots": parser.roots,
        "ids": parser.ids,
        "scripts": parser.scripts,
        "document_tags": parser.document_tags,
    }


if __name__ == "__main__":
    try:
        source = sys.stdin.read() if len(sys.argv) < 2 else open(sys.argv[1], encoding="utf-8").read()
        print(json.dumps(parse_structure(source)))
    except Exception as error:
        sys.exit(str(error))
