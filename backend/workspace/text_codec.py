"""VS Code's canonical editor codecs, using its installed iconv-lite mapping tables.

The tables were exported from @vscode/iconv-lite-umd 0.7.1. SBCS and DBCS
conversion follows that codec's replacement and sequence rules. See the table
provenance and accompanying MIT license; Python's similarly named codecs have
several different mappings and must not stand in for these tables.
"""
from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass
from functools import lru_cache
import gzip
import hashlib
import json
from pathlib import Path
import re


class TextCodecError(ValueError):
    pass


@dataclass(frozen=True)
class DecodedText:
    content: str
    encoding: str
    byte_hash: str


@dataclass(frozen=True)
class EncodedText(DecodedText):
    raw: bytes


@lru_cache(maxsize=1)
def _tables() -> dict:
    with gzip.open(Path(__file__).with_name("text_codec_tables.json.gz"), "rt", encoding="utf-8") as source:
        return json.load(source)


def canonical_encoding(value: str) -> str:
    normalized = re.sub(r":\d{4}$|[^0-9a-z]", "", str(value).lower())
    canonical = _tables()["aliases"].get(normalized)
    if canonical is None:
        raise TextCodecError(f"Unsupported text encoding: {value}")
    return canonical


def supported_encodings() -> tuple[str, ...]:
    return tuple(_tables()["catalog"])


def byte_hash(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def detect_bom(raw: bytes) -> str | None:
    for prefix, encoding in ((b"\xfe\xff", "utf16be"), (b"\xff\xfe", "utf16le"), (b"\xef\xbb\xbf", "utf8bom")):
        if raw.startswith(prefix):
            return encoding
    return None


def _unicode_points(content: str):
    """Read JS UTF-16 pairs as code points, replacing incomplete pairs."""
    index = 0
    while index < len(content):
        point = ord(content[index])
        index += 1
        if 0xD800 <= point < 0xDC00:
            if index < len(content) and 0xDC00 <= ord(content[index]) < 0xE000:
                point = 0x10000 + (point - 0xD800) * 0x400 + ord(content[index]) - 0xDC00
                index += 1
            else:
                point = -1
        elif 0xDC00 <= point < 0xE000:
            point = -1
        yield point


def _decoded_point(point: int) -> str:
    # iconv's output Buffer stores UTF-16 units, including its behavior for
    # out-of-range GB18030 pointers. Preserve those units for differential tests.
    if point < 0x10000:
        return chr(point & 0xFFFF)
    value = point - 0x10000
    lead = (0xD800 | (value >> 10)) & 0xFFFF
    trail = 0xDC00 | (value & 0x3FF)
    return (lead.to_bytes(2, "little") + trail.to_bytes(2, "little")).decode("utf-16le", "surrogatepass")


def _decode_dbcs(raw: bytes, codec: dict) -> str:
    output: list[str] = []
    index = start = node = 0
    while index < len(raw) or start < len(raw):
        if index == len(raw):
            output.append("\ufffd")
            index = start + 1
            start, node = index, 0
            continue
        point = codec["decode"][node][raw[index]]
        if point <= -1000:
            node = -1000 - point
            index += 1
            continue
        if point == -1:
            output.append("\ufffd")
            index = start
        elif point == -2:
            pointer = (raw[index - 3] - 0x81) * 12600 + (raw[index - 2] - 0x30) * 1260 + (raw[index - 1] - 0x81) * 10 + raw[index] - 0x30
            ranges = codec["gb18030"]
            slot = bisect_right(ranges["gbChars"], pointer) - 1
            output.append(_decoded_point(ranges["uChars"][slot] + pointer - ranges["gbChars"][slot]))
        elif point <= -10:
            output.extend(_decoded_point(value) for value in codec["decodeSeq"][-10 - point])
        else:
            output.append(_decoded_point(point))
        index += 1
        start, node = index, 0
    return "".join(output)


def _packed_bytes(value: int) -> bytes:
    return value.to_bytes(max(1, (value.bit_length() + 7) // 8), "big")


def _encode_dbcs(content: str, codec: dict) -> bytes:
    output = bytearray()
    trailing_lead = bool(content and 0xD800 <= ord(content[-1]) < 0xDC00)
    points = iter(_unicode_points(content[:-1] if trailing_lead else content))
    sequence = None
    next_point = None
    while True:
        if next_point is None:
            point = next(points, None)
            if point is None:
                break
        else:
            point, next_point = next_point, None
        encoded = -1
        if sequence is not None and point != -1:
            result = sequence.get(str(point))
            if isinstance(result, dict):
                sequence = result
                continue
            if isinstance(result, int):
                encoded = result
            else:
                fallback = sequence.get("-1")
                if fallback is not None:
                    encoded, next_point = fallback, point
            sequence = None
        elif point >= 0:
            bucket = codec["encode"][point >> 8] if point >> 8 < len(codec["encode"]) else None
            encoded = bucket[point & 0xFF] if bucket is not None else -1
            if encoded <= -10:
                sequence = codec["encodeSeq"][-10 - encoded]
                continue
            if encoded == -1 and "gb18030" in codec:
                ranges = codec["gb18030"]
                slot = bisect_right(ranges["uChars"], point) - 1
                if slot >= 0:
                    pointer = ranges["gbChars"][slot] + point - ranges["uChars"][slot]
                    output.extend((0x81 + pointer // 12600, 0x30 + pointer % 12600 // 1260, 0x81 + pointer % 1260 // 10, 0x30 + pointer % 10))
                    continue
        output.extend(_packed_bytes(codec["defaultByte"] if encoded == -1 else encoded))
    if sequence is not None and "-1" in sequence:
        output.extend(_packed_bytes(sequence["-1"]))
    if trailing_lead:
        output.extend(_packed_bytes(codec["defaultByte"]))
    return bytes(output)


def _decode_utf8_buffer(raw: bytes) -> str:
    """The UMD Buffer UTF-8 slice consumes one byte for an invalid sequence."""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError as error:
        prefix_length = error.start
    output: list[str] = [raw[:prefix_length].decode("utf-8")]
    index = prefix_length
    while index < len(raw):
        lead = raw[index]
        size = 4 if lead > 239 else 3 if lead > 223 else 2 if lead > 191 else 1
        point = None
        if index + size <= len(raw):
            tail = raw[index + 1:index + size]
            if size == 1 and lead < 128:
                point = lead
            elif size > 1 and all(value & 0xC0 == 0x80 for value in tail):
                value = lead & (0x0F if size >= 3 else 0x1F)
                for byte in tail:
                    value = value << 6 | byte & 0x3F
                if (size == 2 and value > 127 or
                    size == 3 and value > 2047 and not 0xD800 <= value <= 0xDFFF or
                    size == 4 and 0x10000 <= value < 0x110000):
                    point = value
        output.append("\ufffd" if point is None else chr(point))
        index += 1 if point is None else size
    return "".join(output)


def _decode_iconv_utf8(raw: bytes) -> str:
    """Drive UMD StringDecoder with the native file provider's 256 KiB chunks."""
    def byte_kind(value: int) -> int:
        return 0 if value <= 127 else 2 if value >> 5 == 6 else 3 if value >> 4 == 14 else 4 if value >> 3 == 30 else -1 if value >> 6 == 2 else -2

    output: list[str] = []
    pending = b""
    total = 0
    for start in range(0, len(raw), 256 * 1024):
        chunk = raw[start:start + 256 * 1024]
        if pending:
            need = total - len(pending)
            consumed = 0
            for offset in range(min(need, len(chunk))):
                if chunk[offset] & 0xC0 != 0x80:
                    # StringDecoder emits one replacement for the buffered
                    # prefix and retries the first invalid continuation byte.
                    consumed = offset
                    output.append("\ufffd")
                    pending = b""
                    break
            else:
                if need > len(chunk):
                    pending += chunk
                    continue
                consumed = need
                output.append(_decode_utf8_buffer(pending + chunk[:need]))
                pending = b""
            chunk = chunk[consumed:]
        end = len(chunk)
        for offset in range(1, min(3, len(chunk)) + 1):
            kind = byte_kind(chunk[-offset])
            if kind >= 0:
                if kind > offset:
                    end -= offset
                    pending, total = chunk[end:], kind
                break
            if kind == -2:
                break
        output.append(_decode_utf8_buffer(chunk[:end]))
    if pending:
        output.append("\ufffd")
    return "".join(output)


def decode_text(raw: bytes, encoding: str | None = None) -> DecodedText:
    detected = detect_bom(raw)
    canonical = canonical_encoding(encoding) if encoding is not None else (detected or "utf8")
    if canonical == "utf8" and detected == "utf8bom":
        canonical = "utf8bom"
    if canonical in {"utf8", "utf8bom"}:
        try:
            content = (_decode_iconv_utf8(raw) if canonical == "utf8bom" and encoding is not None
                       else raw.decode("utf-8", "strict" if encoding is None else "replace"))
        except UnicodeDecodeError as error:
            raise TextCodecError("Only UTF-8 text files are supported.") from error
        content = content.removeprefix("\ufeff")
    elif canonical in {"utf16le", "utf16be"}:
        content = raw[:len(raw) // 2 * 2].decode("utf-16le" if canonical == "utf16le" else "utf-16be", "surrogatepass").removeprefix("\ufeff")
    else:
        codec = _tables()["codecs"][canonical]
        content = "".join(chr(codec["decode"][value]) for value in raw) if codec["kind"] == "sbcs" else _decode_dbcs(raw, codec)
    return DecodedText(content, canonical, byte_hash(raw))


def encode_text(content: str, encoding: str | None = None) -> EncodedText:
    canonical = canonical_encoding(encoding) if encoding is not None else "utf8"
    if canonical in {"utf8", "utf8bom"}:
        try:
            text = content if encoding is None else "".join(chr(point) if point >= 0 else "\ufffd" for point in _unicode_points(content))
            raw = text.encode("utf-8")
        except UnicodeEncodeError as error:
            raise TextCodecError("Content is not valid Unicode text.") from error
        if canonical == "utf8bom":
            raw = b"\xef\xbb\xbf" + raw
    elif canonical in {"utf16le", "utf16be"}:
        raw = (b"\xff\xfe" if canonical == "utf16le" else b"\xfe\xff") + content.encode("utf-16le" if canonical == "utf16le" else "utf-16be", "surrogatepass")
    else:
        codec = _tables()["codecs"][canonical]
        if codec["kind"] == "sbcs":
            output = bytearray()
            for character in content:
                point = ord(character)
                if point > 0xFFFF:
                    output.extend((63, 63))
                else:
                    output.append(codec["encode"].get(str(point), 63))
            raw = bytes(output)
        else:
            raw = _encode_dbcs(content, codec)
    decoded = decode_text(raw, canonical)
    return EncodedText(decoded.content, canonical, byte_hash(raw), raw)
