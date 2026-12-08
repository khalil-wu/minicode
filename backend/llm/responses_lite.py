"""Responses Lite request projection from Codex 37103d7f client.rs/tool_spec.rs."""
from __future__ import annotations

from copy import deepcopy
import json
from backend.llm.responses_input import (
    base_instruction_response_item, response_prefix_id, response_prefix_namespace,
)


RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite"
RESPONSES_LITE_WS_METADATA = "ws_request_header_x_openai_internal_codex_responses_lite"


def create_tools_json_for_responses_lite(tools: list[dict]) -> list[dict]:
    """Keep source order while collecting the default functions namespace."""
    functions = {"type": "namespace", "name": "functions", "description": "", "tools": []}
    functions_index = None
    result = []
    for tool in tools:
        value = deepcopy(tool)
        if value["type"] in {"function", "custom"}:
            functions["tools"].append(value)
        elif value["type"] == "namespace" and value["name"] == "functions":
            if str(value.get("description", "")).strip():
                functions["description"] = value["description"]
            functions["tools"].extend(value["tools"])
        else:
            result.append(value)
            continue
        if functions_index is None:
            functions_index = len(result)
    if functions_index is not None and functions["tools"]:
        result.insert(functions_index, functions)
    return result


def _normalize_lite_image_details(items: list[dict]) -> None:
    # client_common.rs normalizes only the model's content items. Arbitrary
    # nested JSON, attribution and tool arguments are not content items.
    for item in items:
        if item.get("type") == "message" or "role" in item:
            content = item.get("content")
        elif item.get("type") in {"function_call_output", "custom_tool_call_output"}:
            content = item.get("output")
        else:
            continue
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "input_image":
                    block.pop("detail", None)


def prepare_responses_lite_request(payload: dict) -> None:
    """Build the source AdditionalTools/base prefix on the request copy."""
    namespace = response_prefix_namespace(payload.get("client_metadata"))
    prefix = []
    tools = payload.pop("tools", [])
    if tools:
        definitions = create_tools_json_for_responses_lite(tools)
        encoded = json.dumps(definitions, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
        prefix.append({"type": "additional_tools", "id": response_prefix_id("at", namespace, encoded),
            "role": "developer", "tools": definitions})
    instructions = payload.pop("instructions", "")
    if instructions:
        prefix.append(base_instruction_response_item(instructions, namespace))
    inputs = deepcopy(payload.get("input", []))
    _normalize_lite_image_details(inputs)
    payload["input"] = [*prefix, *inputs]
    payload["parallel_tool_calls"] = False
    payload.setdefault("reasoning", {})["context"] = "all_turns"
    include = payload.setdefault("include", [])
    if "reasoning.encrypted_content" not in include:
        include.append("reasoning.encrypted_content")
    payload.setdefault("extra_headers", {})[RESPONSES_LITE_HEADER] = "true"


def websocket_responses_lite_payload(payload: dict) -> dict:
    """The WebSocket projection has a transport-only compatibility key."""
    return {**payload, "client_metadata": {**(payload.get("client_metadata") or {}),
        RESPONSES_LITE_WS_METADATA: "true"}}
