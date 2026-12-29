from __future__ import annotations

import json
import logging
import os
import sys
import traceback

import uvicorn
from fastapi import Request
from fastapi.responses import FileResponse
from starlette.exceptions import HTTPException

import backend.main as backend_main
import backend.llm.model_registry as model_registry
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent


def _redact_secrets(value):
    secrets = [
        secret
        for name in ("MINICODE_EMBEDDED_BROWSER_TOKEN", "MINICODE_RUNTIME_TOKEN")
        if (secret := os.environ.get(name))
    ]
    if isinstance(value, str):
        redacted = value
        for secret in secrets:
            redacted = redacted.replace(secret, "[REDACTED]")
        return redacted
    if isinstance(value, dict):
        return {k: _redact_secrets(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_redact_secrets(v) for v in value]
    if isinstance(value, tuple):
        return [_redact_secrets(v) for v in value]
    return value


class _TokenRedactingFilter(logging.Filter):
    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
        except Exception:
            rendered = str(record.msg)
        redacted = _redact_secrets(rendered)
        if redacted != rendered:
            record.msg = redacted
            record.args = ()
        return True


_root_logger = logging.getLogger()
_redacting_filter = _TokenRedactingFilter()
_stderr_handler = logging.StreamHandler(sys.stderr)
_stderr_handler.setLevel(logging.INFO)
_stderr_handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
_stderr_handler.addFilter(_redacting_filter)
_root_logger.setLevel(logging.INFO)
_root_logger.addFilter(_redacting_filter)
_root_logger.addHandler(_stderr_handler)
for _handler in _root_logger.handlers:
    _handler.addFilter(_redacting_filter)


def _cua_diagnostics() -> dict:
    info: dict = {
        "platform": sys.platform,
        "editor_node": os.environ.get("MINICODE_EDITOR_NODE"),
        "sessions": [],
    }
    try:
        candidates = []
        session_manager = getattr(backend_main, "session_manager", None)
        if session_manager is not None:
            raw_sessions = getattr(session_manager, "_sessions", None) or getattr(session_manager, "sessions", None) or {}
            if isinstance(raw_sessions, dict):
                candidates.extend(raw_sessions.values())
        app_state_mgr = getattr(getattr(backend_main.app, "state", None), "session_manager", None)
        if app_state_mgr is not None and app_state_mgr is not session_manager:
            raw_sessions = getattr(app_state_mgr, "_sessions", None) or getattr(app_state_mgr, "sessions", None) or {}
            if isinstance(raw_sessions, dict):
                candidates.extend(raw_sessions.values())
        for session in candidates:
            entry: dict = {
                "session_id": getattr(session, "session_id", None),
                "managers": [],
            }
            managers = []
            if getattr(session, "mcp_manager", None) is not None:
                managers.append(("session", session.mcp_manager))
            for attr in ("_active_run_context", "run_context"):
                rc = getattr(session, attr, None)
                prepared = getattr(rc, "environment_capabilities", None)
                if prepared is not None and getattr(prepared, "mcp_manager", None) is not None:
                    managers.append((attr, prepared.mcp_manager))
                    runtime = getattr(prepared, "runtime", None)
                    cua_cfg = getattr(runtime, "cua_repl_config", None)
                    if cua_cfg is not None:
                        entry["runtime_cua_config"] = {
                            "enabled": getattr(cua_cfg, "enabled", None),
                            "disabled_reason": getattr(cua_cfg, "disabled_reason", ""),
                            "source": getattr(cua_cfg, "source", ""),
                            "command": getattr(cua_cfg, "command", ""),
                        }
                    warnings = getattr(prepared, "warnings", None)
                    if warnings:
                        entry["warnings"] = list(warnings)
            for label, manager in managers:
                servers = getattr(manager, "_servers", None) or {}
                state = servers.get("cua_repl") if isinstance(servers, dict) else None
                if state is not None:
                    cfg = getattr(state, "config", None)
                    exc = getattr(state, "last_exception", None)
                    entry["managers"].append({
                        "owner": label,
                        "status": str(getattr(state, "status", "")),
                        "last_error": str(getattr(state, "last_error", "")),
                        "last_exception": f"{type(exc).__name__}: {exc}" if exc is not None else "",
                        "enabled": getattr(cfg, "enabled", None),
                        "disabled_reason": getattr(cfg, "disabled_reason", ""),
                        "source": getattr(cfg, "source", ""),
                        "tools_count": len(getattr(state, "tools", ()) or ()),
                    })
                else:
                    entry["managers"].append({"owner": label, "present": False})
            info["sessions"].append(entry)
    except Exception as exc:
        info["diagnostic_error"] = f"{type(exc).__name__}: {exc}"
    return _redact_secrets(info)

models = []
oracle_report = None
native_http_exception_handler = backend_main.app.exception_handlers[HTTPException]


@backend_main.app.exception_handler(HTTPException)
async def record_native_lifecycle_failure(request: Request, error: HTTPException):
    if request.url.path == "/api/workspace/language/lifecycle":
        print(f"[oracle-language-lifecycle-error] HTTP {error.status_code}: {error.detail}", flush=True)
        traceback.print_exception(error)
    return await native_http_exception_handler(request, error)


class NativeBrowserModel(LLMAdapter):
    def __init__(self, settings):
        self._settings = settings
        self._provider_id = "openai"
        self.calls = 0
        self.request_owners = []
        self.direct_catalogs = []
        self.saw_browser_result = False
        self.host_secret_leaked = False
        models.append(self)

    async def stream_chat(self, messages, tools=None, metadata=None):
        self.calls += 1
        self.request_owners.append({"session_id": (metadata or {}).get("session_id", ""),
                                   "query_source": (metadata or {}).get("query_source", "")})
        direct = self._tool_names(tools)
        self.direct_catalogs.append(direct)
        if "mcp__cua_repl__js" not in direct:
            print(f"[oracle-cua-missing] {json.dumps(_cua_diagnostics(), ensure_ascii=False)}", file=sys.stderr, flush=True)
        assert "mcp__cua_repl__js" in direct, "The default native CUA is missing from the model's actual direct catalog"
        assert "browser_control" not in direct, "The legacy browser tool must remain outside the default direct catalog"
        self.saw_browser_result |= any(
            message.role == "tool" and message.tool_call_id == "external-native-browser"
            and "external-tab" in self._tool_text(message) and "about:blank" in self._tool_text(message)
            for message in messages
        )
        self.host_secret_leaked |= os.environ["MINICODE_EMBEDDED_BROWSER_TOKEN"] in repr(
            (messages, metadata, [self._tool_text(message) for message in messages])
        )
        if self.calls == 1:
            assert "exec" in direct, "The Code Mode catalog probe must use the advertised entry point"
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(
                id="external-native-discovery", name="exec", arguments={"code": """
const nativeCua = ALL_TOOLS.find(tool => tool.name === 'mcp__cua_repl__js');
if (nativeCua) throw new Error('The direct-only native CUA is unexpectedly available in Code Mode');
if (ALL_TOOLS.some(tool => tool.name === 'browser_control')) throw new Error('Legacy browser_control is unexpectedly available');
text({nativeCuaAvailableInCodeMode: false, legacyBrowserControlAvailable: false});
"""},
            )])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
        elif self.calls == 2:
            yield StreamEvent(type=StreamEventType.TOOL_CALL, tool_calls=[ToolCallEvent(
                id="external-native-browser", name="mcp__cua_repl__js",
                arguments={"code": "await cua.getState();", "title": "Reading the owned native browser"},
            )])
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="tool_calls")
        else:
            assert self.saw_browser_result, "The actual native CUA browser result never reached the model"
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content="The owned native browser was observed.", phase="final_answer")
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop", end_turn=True)

    async def simple_chat(self, messages, *, max_tokens=None):
        return "Owned oracle model."

    @staticmethod
    def _tool_text(message):
        return message.content + "\n" + "\n".join(
            item["text"]
            for body in (message.code_mode_output, message.mcp_output, message.history_notes_output, message.native_tool_output)
            for item in body or [] if item["type"] == "input_text"
        )

    @classmethod
    def _tool_names(cls, schemas):
        names = []
        for schema in schemas or []:
            if schema.get("type") == "namespace":
                names.extend(cls._tool_names(schema.get("tools", [])))
            else:
                names.append(schema.get("function", schema).get("name"))
        return sorted(names)


def native_model_factory(config, **kwargs):
    return NativeBrowserModel(config.llm)


backend_main._create_session_llm = native_model_factory
model_registry.create_session_llm = native_model_factory


@backend_main.app.get("/oracle")
async def oracle_page():
    return FileResponse(os.environ["MINICODE_ORACLE_FRONTEND_FILE"], media_type="text/html")


@backend_main.app.get("/oracle/language-state")
async def language_state():
    from backend.lsp.editor import editor_language_servers

    return {"clients": [{"window_instance_id": key[0], "client_id": key[1], "pid": client._process.pid}
                        for key, client in editor_language_servers.clients.items()]}


@backend_main.app.post("/oracle/report")
async def store_report(request: Request):
    global oracle_report
    oracle_report = await request.json()
    return {"stored": True}


@backend_main.app.get("/oracle/report")
async def get_report():
    return {"report": oracle_report, "cua_diagnostics": _cua_diagnostics(), "models": [{"calls": model.calls, "request_owners": model.request_owners, "saw_browser_result": model.saw_browser_result,
             "direct_catalogs": model.direct_catalogs,
             "host_secret_leaked": model.host_secret_leaked} for model in models]}


if __name__ == "__main__":
    uvicorn.run(backend_main.app, host="127.0.0.1", port=int(os.environ["MINICODE_ORACLE_BACKEND_PORT"]), log_level="warning")
