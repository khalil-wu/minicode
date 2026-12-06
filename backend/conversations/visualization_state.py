"""The desktop visualization's two thread-owned persisted state records."""
from __future__ import annotations

import json
import math
from pathlib import Path
import re
from typing import Any

from pydantic import JsonValue, TypeAdapter, ValidationError

from backend.atomic_io import atomic_write_text, file_mutation_locks


_json_value = TypeAdapter(JsonValue)
_drive = re.compile(r"^[A-Za-z]:[\\/]")
_unc = re.compile(r"^\\\\[^\\]+\\[^\\]+|^//[^/]+/[^/]+")
_MAX_JS_ARRAY_INDEX = (1 << 32) - 2


def is_absolute_visualization_path(path: str) -> bool:
    return path.startswith("/") and not path.startswith("//") or bool(_drive.match(path) or _unc.match(path))


def canonical_widget_path(path: str) -> str:
    """DBCl.XHz is the ZIaK.XH path identity, rather than a path hash."""
    path = re.sub(r"^\\\\\?\\UNC\\", r"\\\\", path, flags=re.I)
    path = re.sub(r"^\\\\\?\\(?=[A-Za-z]:[\\/])", "", path)
    path = path.replace("\\", "/")
    windows_path = path[1:] if re.match(r"^/[a-z]:/", path, re.I) else path
    wsl = re.match(r"^//(?:wsl\$|wsl\.localhost)/([^/]+)(?:/(.*))?$", path, re.I)
    if wsl is not None:
        native = "/" + (wsl[2] or "")
        canonical = ("win32:" + native.lower() if re.match(r"^/mnt/[a-z](?:/|$)", native, re.I)
            else "wsl:" + wsl[1].lower() + ":" + native)
    elif _drive.match(windows_path) or _unc.match(windows_path):
        windows_path = windows_path.lower()
        drive = re.match(r"^/?([a-z]):(?:/(.*))?$", windows_path)
        canonical = ("win32:/mnt/" + drive[1] + ("/" + drive[2] if drive[2] else "")
            if drive is not None else "win32:" + windows_path)
    else:
        canonical = path
    return canonical if canonical == "/" else canonical.rstrip("/")


def _js_number_to_string(value: int | float) -> str:
    """ECMA-262 Number::toString(x, 10) for finite IEEE-754 float64 values."""
    if isinstance(value, bool):
        raise TypeError("bool is not a JS number")
    try:
        num = float(value)
    except OverflowError as exc:
        raise ValueError("JSON number exceeds IEEE-754 float64 range") from exc
    if not math.isfinite(num):
        raise ValueError("JSON number must be finite")
    if num == 0.0:
        return "0"
    sign = "-" if num < 0 else ""
    if num < 0:
        num = -num
    # Python repr(float) produces the shortest round-trip IEEE-754 decimal
    # representation (ties to even), matching ECMA-262 Number::toString.
    raw = repr(num)
    if "e" in raw or "E" in raw:
        mantissa, exp_str = raw.lower().split("e", 1)
        exp = int(exp_str)
    else:
        mantissa = raw
        exp = 0
    if "." in mantissa:
        int_part, frac_part = mantissa.split(".", 1)
        combined = int_part + frac_part
        stripped = combined.lstrip("0")
        leading_zeros = len(combined) - len(stripped)
        digits = stripped.rstrip("0")
        n = len(int_part) - leading_zeros + exp
    else:
        stripped = mantissa.lstrip("0")
        digits = stripped.rstrip("0")
        n = len(stripped) + exp
    k = len(digits)
    if k <= n <= 21:
        return sign + digits + ("0" * (n - k))
    if 0 < n <= 21:
        return sign + digits[:n] + "." + digits[n:]
    if -6 < n <= 0:
        return sign + "0." + ("0" * (-n)) + digits
    exponent = n - 1
    exp_sign = "+" if exponent > 0 else "-"
    if k == 1:
        return f"{sign}{digits}e{exp_sign}{abs(exponent)}"
    return f"{sign}{digits[0]}.{digits[1:]}e{exp_sign}{abs(exponent)}"


def _js_string(value: str) -> str:
    # JSON.stringify escapes unpaired UTF-16 surrogates while keeping Unicode.
    return json.dumps(value, ensure_ascii=False).encode("utf-8", errors="backslashreplace").decode("utf-8")


def _js_object_keys(mapping: dict[Any, Any]) -> list[str]:
    """ECMA-262 OrdinaryOwnPropertyKeys: array indices ascending, then insertion order."""
    indexed: list[tuple[int, str]] = []
    regular: list[str] = []
    for key in mapping:
        if not isinstance(key, str):
            raise TypeError("JSON object keys must be strings")
        if key == "0":
            indexed.append((0, key))
        elif key.isascii() and key.isdigit() and not key.startswith("0"):
            idx = int(key)
            if idx <= _MAX_JS_ARRAY_INDEX:
                indexed.append((idx, key))
            else:
                regular.append(key)
        else:
            regular.append(key)
    if indexed:
        indexed.sort(key=lambda item: item[0])
        return [key for _, key in indexed] + regular
    return regular


def _serialize_js_json(value: Any, *, indent: int | None, depth: int, seen: set[int]) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return _js_number_to_string(value)
    if isinstance(value, str):
        return _js_string(value)
    if isinstance(value, (list, tuple)):
        if not value:
            return "[]"
        obj_id = id(value)
        if obj_id in seen:
            raise ValueError("Circular reference detected")
        seen.add(obj_id)
        try:
            next_depth = depth + 1
            items = [_serialize_js_json(item, indent=indent, depth=next_depth, seen=seen) for item in value]
        finally:
            seen.remove(obj_id)
        if indent is None:
            return "[" + ",".join(items) + "]"
        inner_pad = " " * (indent * (depth + 1))
        outer_pad = " " * (indent * depth)
        return "[\n" + inner_pad + (",\n" + inner_pad).join(items) + "\n" + outer_pad + "]"
    if isinstance(value, dict):
        if not value:
            return "{}"
        obj_id = id(value)
        if obj_id in seen:
            raise ValueError("Circular reference detected")
        seen.add(obj_id)
        try:
            keys = _js_object_keys(value)
            next_depth = depth + 1
            sep = ":" if indent is None else ": "
            pairs = [
                f"{_js_string(key)}{sep}{_serialize_js_json(value[key], indent=indent, depth=next_depth, seen=seen)}"
                for key in keys
            ]
        finally:
            seen.remove(obj_id)
        if indent is None:
            return "{" + ",".join(pairs) + "}"
        inner_pad = " " * (indent * (depth + 1))
        outer_pad = " " * (indent * depth)
        return "{\n" + inner_pad + (",\n" + inner_pad).join(pairs) + "\n" + outer_pad + "}"
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def state_key(host_id: str, thread_id: str, *, interaction: bool = False) -> str:
    prefix = "visualization-interaction-state-v1" if interaction else "visualization-state-v3"
    return prefix + ":" + _json_text([host_id, thread_id])


def _json_text(value: Any, *, pretty: bool = False) -> str:
    return _serialize_js_json(value, indent=2 if pretty else None, depth=0, seen=set())


def normalize_widget_state(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        return {"ok": False, "reason": "invalid_state"}
    try:
        parsed = _json_value.validate_python(value, strict=True)
        state = {"modelContent": parsed.get("modelContent"), "privateContent": parsed.get("privateContent")}
        if "imageIds" in parsed:
            images = parsed["imageIds"]
            if not isinstance(images, list) or any(not isinstance(image, str) for image in images):
                return {"ok": False, "reason": "invalid_state"}
            state["imageIds"] = images
        state.update((key, item) for key, item in parsed.items() if key not in state)
        if len(_json_text(state).encode("utf-8")) > 16384:
            return {"ok": False, "reason": "state_too_large"}
    except (ValidationError, TypeError, ValueError):
        return {"ok": False, "reason": "invalid_state"}
    if state.get("imageIds"):
        return {"ok": False, "reason": "images_unsupported"}
    return {"ok": True, "state": state}


def normalize_interaction_state(value: Any) -> dict[str, Any]:
    if value is None:
        return {"ok": True, "state": {"modelContent": None}}
    if not isinstance(value, dict):
        return {"ok": False, "reason": "invalid_state"}
    try:
        parsed = _json_value.validate_python(value, strict=True)
        text = _json_text(parsed, pretty=True)
        if len(text.encode("utf-16-le", errors="surrogatepass")) // 2 > 32768:
            return {"ok": False, "reason": "invalid_state"}
    except (ValidationError, TypeError, ValueError):
        return {"ok": False, "reason": "invalid_state"}
    return {"ok": True, "state": {"modelContent": parsed}}


class VisualizationStateStore:
    """Persist D6SK records without changing chat history or read receipts.

    The receiving repository supplies the durable store identity. Both native
    keys live in a separate resource file so clone/delete can retain their
    existing conversation lifecycle fence without creating a second owner.
    """

    def __init__(self, repository):
        self.repository = repository
        self.root = repository.storage_root / ".visualization-state"

    def _path(self, thread_id: str) -> Path:
        return self.root / (self.repository._safe_id(thread_id) + ".json")

    @staticmethod
    def _read(path: Path) -> dict[str, Any]:
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError, UnicodeDecodeError, OSError):
            return {}
        return value if isinstance(value, dict) else {}

    @staticmethod
    def _records(value: dict[str, Any], key: str) -> dict[str, Any]:
        records = value.get(key)
        return records if isinstance(records, dict) else {}

    def load(self, host_id: str, thread_id: str, widget_path: str) -> dict[str, Any] | None:
        path = self._path(thread_id)
        with file_mutation_locks([path]):
            value = self._read(path)
        row = self._records(value, state_key(host_id, thread_id)).get(canonical_widget_path(widget_path))
        if (not isinstance(row, dict) or any(not isinstance(row.get(key), str) for key in ("hostId", "threadId", "path"))
                or "state" not in row):
            return None
        normalized = normalize_widget_state(row.get("state"))
        return normalized["state"] if normalized["ok"] else None

    def records(self, host_id: str, thread_id: str) -> dict[str, dict[str, Any]]:
        """The renderer projects native untrusted-input items from these maps."""
        path = self._path(thread_id)
        with file_mutation_locks([path]):
            value = self._read(path)
        result = {}
        for interaction in (False, True):
            records = self._records(value, state_key(host_id, thread_id, interaction=interaction))
            valid = {}
            for widget_id, row in list(records.items())[-100:]:
                if (not isinstance(row, dict) or row.get("hostId") != host_id or row.get("threadId") != thread_id
                        or not isinstance(row.get("path"), str) or not is_absolute_visualization_path(row["path"])
                        or canonical_widget_path(row["path"]) != widget_id):
                    continue
                if interaction:
                    if not isinstance(row.get("state"), dict) or "modelContent" not in row["state"]:
                        continue
                    normalized = normalize_interaction_state(row["state"]["modelContent"])
                else:
                    normalized = normalize_widget_state(row.get("state"))
                if normalized["ok"]:
                    valid[widget_id] = {"hostId": host_id, "threadId": thread_id,
                        "path": row["path"], "state": {"modelContent": normalized["state"]["modelContent"]}}
            result["interaction" if interaction else "state"] = valid
        return result

    def save(self, host_id: str, thread_id: str, widget_path: str, state: Any, *, interaction: bool = False) -> dict[str, Any]:
        if not isinstance(widget_path, str) or not is_absolute_visualization_path(widget_path):
            return {"ok": False, "reason": "invalid_path"}
        normalized = normalize_interaction_state(state) if interaction else normalize_widget_state(state)
        if not normalized["ok"]:
            return normalized
        try:
            path = self._path(thread_id)
            with file_mutation_locks([path]):
                value = self._read(path)
                key = state_key(host_id, thread_id, interaction=interaction)
                records = self._records(value, key)
                widget_id = canonical_widget_path(widget_path)
                if interaction and normalized["state"]["modelContent"] is None and records.get(widget_id) is None:
                    return {"ok": True}
                # waIq.m deletes then reinserts an updated entry before evicting
                # the oldest keys. The two native maps have independent caps.
                records.pop(widget_id, None)
                records[widget_id] = {"hostId": host_id, "threadId": thread_id,
                    "path": widget_path, "state": normalized["state"]}
                value[key] = dict(list(records.items())[-100:])
                atomic_write_text(path, _json_text(value) + "\n")
            return {"ok": True}
        except Exception:
            # D6SK.b returns this exact mutation result on storage failure.
            return {"ok": False, "reason": "storage_unavailable"}

    def delete(self, thread_id: str) -> None:
        path = self._path(thread_id)
        with file_mutation_locks([path]):
            path.unlink(missing_ok=True)
