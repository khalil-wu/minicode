"""Validate portable Dashboard runtime imports without executing authored code."""
from __future__ import annotations

import re
import sys
from html.parser import HTMLParser

_DASHBOARD_MAJOR_ENTRY = "https://persistent.oaistatic.com/plugins/visualize/charts/v1/dashboard.js"
_DASHBOARD_ENTRY = re.compile(
    r"https://persistent\.oaistatic\.com/plugins/visualize/charts/"
    r"(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})/dashboard\.js"
)
_IMPORT_RE = re.compile(r"""(?:^|[;\n])\s*import\s+(?:[^'"]+?\s+from\s+)?['"]([^'"]+)['"]""", re.MULTILINE)


def _supported_entry(url: str) -> bool:
    if url == _DASHBOARD_MAJOR_ENTRY:
        return True
    match = _DASHBOARD_ENTRY.fullmatch(url)
    if not match:
        return False
    version = tuple(int(match.group(i)) for i in (1, 2, 3))
    return version >= (1, 7, 1)


class _DashboardImportParser(HTMLParser):
    def __init__(self, allowed: set[str] | None = None) -> None:
        super().__init__(convert_charrefs=True)
        self.allowed = allowed
        self.entry: str | None = None
        self.has_import_map = False
        self.base_href = False
        self._in_module_script = False
        self._in_template = 0
        self._buffer: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        t = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if t == "template":
            self._in_template += 1
            return
        if t == "base" and "href" in attr_map and self._in_template == 0:
            self.base_href = True
        if t == "script" and self._in_template == 0:
            script_type = attr_map.get("type", "").strip().lower()
            if script_type == "importmap":
                self.has_import_map = True
            elif script_type == "module" and not attr_map.get("src"):
                self._in_module_script = True
                self._buffer = []

    def handle_data(self, data: str) -> None:
        if self._in_module_script:
            self._buffer.append(data)

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t == "template" and self._in_template > 0:
            self._in_template -= 1
            return
        if t == "script" and self._in_module_script:
            source = "".join(self._buffer)
            self._in_module_script = False
            self._buffer = []
            for match in _IMPORT_RE.finditer(source):
                candidate = match.group(1).strip()
                if self.allowed is not None:
                    if candidate in self.allowed:
                        self.entry = candidate
                elif _supported_entry(candidate):
                    self.entry = candidate


def _find_entry(html: str, allowed: set[str] | None = None, *, for_edit: bool = False) -> str | None:
    parser = _DashboardImportParser(allowed)
    parser.feed(html)
    parser.close()
    if for_edit and (parser.has_import_map or parser.base_href):
        feature = "import maps" if parser.has_import_map else "document base URLs"
        raise ValueError(
            f"--check-dashboard-edit cannot resolve {feature}. "
            "Confirm the saved and edited Pages load the same Dashboard module URL."
        )
    return parser.entry


def validate_dashboard_import(
    html: str,
    expected_base_url: str | None = None,
    *,
    original_html: str | None = None,
) -> str | None:
    expected = None if expected_base_url is None else expected_base_url.rstrip("/") + "/dashboard.js"
    if expected is not None and not _supported_entry(expected):
        raise ValueError("The installed Visualize chart pin must use Charts 1.7.1 or later.")
    allowed = None if expected is None else {expected, _DASHBOARD_MAJOR_ENTRY}
    if original_html is not None:
        saved = _find_entry(original_html, for_edit=True)
        if saved is None:
            raise ValueError("Original Dashboard HTML must have an active supported Dashboard import.")
        if _find_entry(html, {saved}, for_edit=True) is None:
            raise ValueError(f"Edited HTML must retain the original Dashboard import: {saved}")
        return saved
    if _find_entry(html, allowed) is not None:
        return None
    if allowed and _find_entry(html):
        raise ValueError(
            "Dashboard runtime differs from the installed chart guide. "
            f"Import {_DASHBOARD_MAJOR_ENTRY} or {expected}."
        )
    entry = expected or "https://persistent.oaistatic.com/plugins/visualize/charts/<version>/dashboard.js"
    raise ValueError(
        f'Dashboard HTML must import the Dashboard runtime in an active module script: import "{entry}"; '
        "Use Charts 1.7.1 or later."
    )


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit("Usage: python3 dashboard_check.py <fragment.html> [original.html]")
    html_text = open(sys.argv[1], encoding="utf-8").read()
    orig_text = open(sys.argv[2], encoding="utf-8").read() if len(sys.argv) > 2 else None
    validate_dashboard_import(html_text, original_html=orig_text)
    print("OK")
