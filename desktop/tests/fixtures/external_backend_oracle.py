from __future__ import annotations

import os
import traceback

import uvicorn
from fastapi import Request
from fastapi.responses import FileResponse
from starlette.exceptions import HTTPException

import backend.main as backend_main
import backend.llm.model_registry as model_registry
from backend.llm.base import LLMAdapter, StreamEvent, StreamEventType, ToolCallEvent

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
    return {"report": oracle_report, "models": [{"calls": model.calls, "request_owners": model.request_owners, "saw_browser_result": model.saw_browser_result,
             "direct_catalogs": model.direct_catalogs,
             "host_secret_leaked": model.host_secret_leaked} for model in models]}


if __name__ == "__main__":
    uvicorn.run(backend_main.app, host="127.0.0.1", port=int(os.environ["MINICODE_ORACLE_BACKEND_PORT"]), log_level="warning")
