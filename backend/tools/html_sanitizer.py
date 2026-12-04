"""HTML sanitizer for web_fetch — strips noise, preserves readable text."""
from __future__ import annotations

import re
from html.parser import HTMLParser

_ALWAYS_NOISE_ELEMENTS = {"script", "style", "svg", "canvas", "noscript", "template", "nav", "aside"}
_LANDMARK_NOISE_ELEMENTS = {"header", "footer"}
_NOISE_ELEMENTS = _ALWAYS_NOISE_ELEMENTS | _LANDMARK_NOISE_ELEMENTS
_BLOCK_NOISE_ELEMENTS = {"header", "nav", "footer", "aside"}
_CONTENT_CONTAINERS = {"article", "section", "main"}
_VOID_ELEMENTS = {
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
}
_BLOCK_ELEMENTS = {
    "title", "head", "body", "main",
    "p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6",
    "ul", "ol", "dl", "dt", "dd",
    "table", "thead", "tbody", "tfoot", "tr", "caption",
    "article", "section", "pre", "blockquote",
    "figure", "figcaption", "details", "summary", "address",
    "form", "fieldset", "legend", "hr", "header", "footer",
}

_HIDDEN_STYLE_RE = re.compile(
    r"(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b",
    re.IGNORECASE,
)
_DANGEROUS_HREF_SCHEMES = ("javascript:", "vbscript:", "data:", "blob:", "file:")
_CONTROL_CHARS_RE = re.compile(r"[\x00-\x1f\x7f]+")
_MAX_HREF_LEN = 2_048


def _is_hidden_attrs(attrs_map: dict[str, str | None]) -> bool:
    if "hidden" in attrs_map:
        return True
    aria_hidden = attrs_map.get("aria-hidden")
    if aria_hidden is not None and aria_hidden.strip().lower() == "true":
        return True
    style = attrs_map.get("style")
    if style and _HIDDEN_STYLE_RE.search(style):
        return True
    return False


def _sanitize_href(raw_href: str | None) -> str:
    if not raw_href:
        return ""
    cleaned = _CONTROL_CHARS_RE.sub("", raw_href).strip()
    if not cleaned or len(cleaned) > _MAX_HREF_LEN:
        return ""
    # Strip whitespace inside scheme prefix checks (e.g. "java\tscript:").
    scheme_probe = re.sub(r"\s+", "", cleaned).lower()
    if any(scheme_probe.startswith(scheme) for scheme in _DANGEROUS_HREF_SCHEMES):
        return ""
    return cleaned


class _ReadableHTMLParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._ignored_stack: list[str] = []
        self._content_containers: list[str] = []
        self._links: list[str] = []
        self._in_title = False
        self.has_body_text = False

    def _unwind_unclosed_landmarks_for(self, tag: str) -> None:
        """Recover when malformed pages leave <header>/<nav>/<aside> unclosed before <main>/<article>."""
        if tag not in {"main", "article", "body"}:
            return
        while self._ignored_stack and self._ignored_stack[-1] in _BLOCK_NOISE_ELEMENTS:
            self._ignored_stack.pop()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if self._ignored_stack:
            self._unwind_unclosed_landmarks_for(tag)
        if self._ignored_stack:
            if tag == self._ignored_stack[-1] and tag not in _VOID_ELEMENTS:
                self._ignored_stack.append(tag)
            return

        attrs_map = {k.lower(): v for k, v in attrs}
        is_noise = (
            tag in _ALWAYS_NOISE_ELEMENTS
            or (tag in _LANDMARK_NOISE_ELEMENTS and not self._content_containers)
            or (tag not in _VOID_ELEMENTS and _is_hidden_attrs(attrs_map))
        )
        if is_noise:
            if tag in _BLOCK_NOISE_ELEMENTS or tag in _BLOCK_ELEMENTS:
                self.parts.append("\n")
            if tag not in _VOID_ELEMENTS:
                self._ignored_stack.append(tag)
            return

        if tag in _CONTENT_CONTAINERS:
            self._content_containers.append(tag)
        if tag == "title":
            self._in_title = True
        if tag == "br" or tag in _BLOCK_ELEMENTS:
            self.parts.append("\n")
        elif tag == "a":
            self._links.append(_sanitize_href(attrs_map.get("href")))

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if self._ignored_stack:
            # Match ONLY an open tag on the stack — mismatched end tags such as
            # `</nav>` inside `<aside>` must never prematurely end suppression.
            for idx in range(len(self._ignored_stack) - 1, -1, -1):
                if self._ignored_stack[idx] == tag:
                    del self._ignored_stack[idx:]
                    return
            if tag in {"body", "html"} and all(
                entry not in {"script", "style"} for entry in self._ignored_stack
            ):
                self._ignored_stack.clear()
            return

        if tag in _CONTENT_CONTAINERS:
            for idx in range(len(self._content_containers) - 1, -1, -1):
                if self._content_containers[idx] == tag:
                    del self._content_containers[idx:]
                    break
        if tag == "title":
            self._in_title = False
        if tag == "a" and self._links:
            href = self._links.pop()
            if href:
                self.parts.append(f" [{href}]")
        elif tag in _BLOCK_ELEMENTS:
            self.parts.append("\n")
        elif tag in {"td", "th"}:
            self.parts.append(" | ")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag_lower = tag.lower()
        if self._ignored_stack:
            return
        attrs_map = {k.lower(): v for k, v in attrs}
        is_noise = (
            tag_lower in _ALWAYS_NOISE_ELEMENTS
            or (tag_lower in _LANDMARK_NOISE_ELEMENTS and not self._content_containers)
            or _is_hidden_attrs(attrs_map)
        )
        if is_noise:
            if tag_lower in _BLOCK_NOISE_ELEMENTS or tag_lower in _BLOCK_ELEMENTS:
                self.parts.append("\n")
            return
        if tag_lower == "br" or tag_lower in _BLOCK_ELEMENTS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        if not self._ignored_stack:
            self.parts.append(data)
            if not self._in_title and data.strip():
                self.has_body_text = True


def sanitize_html(html: str) -> str:
    """Strip noise from HTML, return clean readable text.

    Ignore noise containers and attributes, decode HTML entities and retain
    text/link structure. HTML tokenization owns quotes and nested markup.
    """
    return sanitize_html_with_status(html)[0]


def sanitize_html_with_status(html: str) -> tuple[str, str, str, bool]:
    """Extract readable text and distinguish a page shell from its body."""
    parser = _ReadableHTMLParser()
    parser.feed(html)
    parser.close()
    text = "".join(parser.parts).replace("\xa0", " ")

    text = re.sub(r"\n{3,}", "\n\n", text)
    text = re.sub(r"[ \t]+", " ", text)
    lines = [line.strip() for line in text.splitlines()]
    text = "\n".join(line for line in lines if line)
    text = text.strip()
    status = assess_extraction(text, len(html))
    if text and not parser.has_body_text:
        return text, "partial", "Only the page title was available; the page body was not fetched.", False
    limitation = "Only part of the page's readable content was available." if status == "partial" else ""
    return text, status, limitation, parser.has_body_text


def assess_extraction(cleaned: str, raw_length: int) -> str:
    """Return extraction_status: ok, partial, or failed."""
    if not cleaned:
        return "failed"
    ratio = len(cleaned) / max(raw_length, 1)
    if ratio < 0.01:
        return "partial"
    return "ok"
