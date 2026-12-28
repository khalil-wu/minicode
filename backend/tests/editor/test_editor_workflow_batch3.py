from __future__ import annotations
import asyncio
import json
from types import SimpleNamespace
from pathlib import Path
import pytest
from backend.workspace.service import WorkspaceService
from backend.workspace.editor_language import (
    EditorDocument,
    EditorLanguageRequest,
    editor_language_request,
)
from backend.lsp.editor import editor_language_servers
from backend.workspace.delivery import (
    GitDeliveryRequest,
    git_delivery_action,
    git_delivery_status,
    run_delivery_command,
)
from backend.conversations.repository import ConversationRepository
from backend.conversations.import_export import import_conversation_tree


@pytest.mark.asyncio
async def test_bundled_python_uses_unsaved_documents_for_completion_navigation_diagnostics_and_formatting(
    tmp_path,
):
    (tmp_path / "main.py").write_text("# disk content\n", encoding="utf-8")
    (tmp_path / "helper.py").write_text("# disk helper\n", encoding="utf-8")
    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    revision = 0

    async def request(method, content, line=0, character=0):
        nonlocal revision
        revision += 1
        return (
            await editor_language_request(
                service,
                EditorLanguageRequest(
                    window_owner_id="primary", window_instance_id="editor-python-instance", client_id="editor-python", snapshot_revision=revision,
                    method=method,
                    line=line,
                    character=character,
                    documents=[
                        EditorDocument(document_id="main-model", model_version=revision, path="main.py", content=content),
                        EditorDocument(
                            document_id="helper-model", model_version=1,
                            path="helper.py",
                            content="def greeting() -> str:\n    return 'hello'\n",
                        ),
                    ],
                ), binding_token="editor-python-proof",
            )
        )["result"]

    try:
        completion = await request("completion", "value = 'hello'\nvalue.", 1, 6)
        items = completion if isinstance(completion, list) else completion["items"]
        assert "upper" in {item["label"] for item in items}
        definitions = await request(
            "definition", "from helper import greeting\ngreeting()", 1, 4
        )
        assert any(
            "helper.py" in item.get("uri", item.get("targetUri", ""))
            for item in definitions
        )
        diagnostics = await request("diagnostics", 'value: int = "wrong"\n')
        assert any(item.get("severity") == 1 for item in diagnostics)
        formatted = await request("formatting", "value=[1,2,3]\n")
        assert formatted["text"] == "value = [1, 2, 3]\n"
        assert (tmp_path / "main.py").read_text() == "# disk content\n"
    finally:
        await editor_language_servers.shutdown()


@pytest.mark.asyncio
async def test_bundled_yaml_uses_local_schema_for_completion_and_diagnostics(tmp_path):
    (tmp_path / "schema.json").write_text(
        json.dumps(
            {
                "type": "object",
                "properties": {"serverPort": {"type": "integer"}},
                "additionalProperties": False,
            }
        ),
        encoding="utf-8",
    )
    (tmp_path / "config.yaml").write_text("", encoding="utf-8")
    service = WorkspaceService(get_workspace_root=lambda: tmp_path)
    prefix = (
        "# yaml-language-server: $schema=" + (tmp_path / "schema.json").as_uri() + "\n"
    )
    revision = 0

    async def request(method, content, line=0, character=0):
        nonlocal revision
        revision += 1
        return (
            await editor_language_request(
                service,
                EditorLanguageRequest(
                    window_owner_id="primary", window_instance_id="editor-yaml-instance", client_id="editor-yaml", snapshot_revision=revision,
                    method=method,
                    line=line,
                    character=character,
                    documents=[EditorDocument(document_id="config-model", model_version=revision, path="config.yaml", content=content)],
                ), binding_token="editor-yaml-proof",
            )
        )["result"]

    try:
        result = await request("completion", prefix + "ser", 1, 3)
        items = result if isinstance(result, list) else result["items"]
        assert "serverPort" in {item["label"] for item in items}
        diagnostics = await request("diagnostics", prefix + "serverPort: wrong\n")
        assert any(item.get("severity") == 1 for item in diagnostics)
        result = await request("formatting", "hello:   world\n")
        assert result
    finally:
        await editor_language_servers.shutdown()


@pytest.mark.asyncio
async def test_git_delivery_staged_only_branch_and_local_push(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    await git_delivery_action(root, GitDeliveryRequest(action="init"))
    await run_delivery_command(root, ["git", "config", "user.name", "MiniCode Test"])
    await run_delivery_command(
        root, ["git", "config", "user.email", "test@example.invalid"]
    )
    (root / "tracked.txt").write_text("first\n")
    (root / "untracked.txt").write_text("keep untracked\n")
    await run_delivery_command(root, ["git", "add", "tracked.txt"])
    await git_delivery_action(
        root,
        GitDeliveryRequest(
            action="commit", message="First\n\nMultiline body", expected_branch="main"
        ),
    )
    output, _, _ = await run_delivery_command(
        root, ["git", "ls-tree", "--name-only", "HEAD"]
    )
    assert output == "tracked.txt"
    remote = tmp_path / "remote.git"
    await run_delivery_command(tmp_path, ["git", "init", "--bare", str(remote)])
    await run_delivery_command(root, ["git", "remote", "add", "origin", str(remote)])
    await git_delivery_action(
        root, GitDeliveryRequest(action="push", remote="origin", expected_branch="main")
    )
    assert (await git_delivery_status(root))["upstream"] == "origin/main"
    await git_delivery_action(
        root,
        GitDeliveryRequest(
            action="branch", branch="feature/test", expected_branch="main"
        ),
    )
    assert (await git_delivery_status(root))["branch"] == "feature/test"


def test_conversation_import_remaps_tree_without_overwriting_and_preserves_history(
    tmp_path,
):
    repo = ConversationRepository(base_dir=tmp_path)
    original = repo.create_conversation(title="Original")
    child = repo.create_conversation(title="Child", parent_conversation_id=original.id)
    original.transcript = [
        {"role": "user", "content": "hello"},
        {"role": "assistant", "content": "world"},
    ]
    repo.save_conversation(original)
    payload = repo.export_conversation_tree(original.id)
    imported = import_conversation_tree(repo, payload, "/new/project")
    assert imported["count"] == 2 and imported["conversation_id"] != original.id
    copied = repo.get_conversation(imported["conversation_id"])
    assert [entry["content"] for entry in copied.transcript] == ["hello", "world"]
    imported_child = next(
        repo.get_conversation(item["id"])
        for item in imported["conversations"]
        if item["title"] == "Child"
    )
    assert imported_child.parent_conversation_id == copied.id
    assert (
        copied.permission_mode == "confirm" and copied.workspace_root == "/new/project"
    )
    assert repo.get_conversation(child.id).parent_conversation_id == original.id


@pytest.mark.asyncio
async def test_inline_code_has_no_tools_and_cancels_provider_on_disconnect(
    tmp_path, monkeypatch
):
    from backend.workspace.editor_ai import (
        EditorCompletionRequest,
        editor_completion_response,
    )

    (tmp_path / "main.py").write_text("x = 1")
    started, closed = asyncio.Event(), asyncio.Event()

    class Adapter:
        async def side_query(self, messages, *, options, turn_context):
            assert options.operation == "editor_inline_complete"
            assert options.max_tokens == 128 and options.max_retries == 0
            assert json.loads(messages[1].content)["prefix"] == "x = "
            started.set()
            await asyncio.Event().wait()

        async def aclose(self):
            closed.set()

    monkeypatch.setattr(
        "backend.llm.model_registry.create_session_llm",
        lambda *args, **kwargs: Adapter(),
    )
    monkeypatch.setattr(
        "backend.config.load_config",
        lambda **kwargs: SimpleNamespace(llm=SimpleNamespace(model="test")),
    )
    response = editor_completion_response(
        WorkspaceService(get_workspace_root=lambda: tmp_path),
        EditorCompletionRequest(
            path="main.py", prefix="x = ", suffix="", max_tokens=128
        ),
    )
    task = asyncio.create_task(anext(response.body_iterator))
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert closed.is_set()


@pytest.mark.asyncio
async def test_mcp_tool_selection_preserves_connection_credentials_and_other_policy(
    monkeypatch,
):
    from backend.services import mcp_service
    import copy

    original = {
        "transport": "http",
        "url": "https://example.invalid/mcp",
        "headers": {"Authorization": "Bearer test-only"},
        "required": True,
        "tool_timeout_sec": 91,
        "enabled_tools": ["read"],
        "disabled_tools": ["write"],
    }
    memory = {"servers": {"docs": copy.deepcopy(original)}}
    monkeypatch.setattr(mcp_service, "_read_current_config_data", lambda: memory)

    async def write(data, **kwargs):
        memory.update(data)

    monkeypatch.setattr(mcp_service, "_write_config_data", write)

    class Manager:
        def get_server_config(self, name):
            return SimpleNamespace(source="user")

        def get_all_status(self):
            return []

        async def reload_config(self):
            pass

    await mcp_service.update_mcp_server(
        Manager(),
        {
            "original_name": "docs",
            "tools_only": True,
            "enabled_tools": ["read", "write"],
        },
    )
    assert memory["servers"]["docs"] == {
        **original,
        "enabled_tools": ["read", "write"],
        "disabled_tools": [],
    }


@pytest.mark.asyncio
async def test_speech_uses_multipart_with_existing_provider_headers_and_closes_client():
    import httpx
    from backend.config import LLMSettings
    from backend.llm.openai_adapter import OpenAIAdapter

    captured = []

    def handle(request):
        captured.append(request)
        return httpx.Response(200, json={"text": "这是可编辑的草稿"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        adapter = OpenAIAdapter(
            LLMSettings(
                provider="custom",
                api_key="test-only",
                base_url="https://example.invalid/v1",
                model="chat",
            ),
            http_client=client,
        )
        text = await adapter.transcribe_audio(
            b"audio",
            filename="recording.webm",
            model="whisper-1",
            language="zh",
            prompt="MiniCode",
        )
        assert text == "这是可编辑的草稿"
        assert (
            captured[0]
            .headers["content-type"]
            .startswith("multipart/form-data; boundary=")
        )
        assert captured[0].headers["authorization"] == "Bearer test-only"
        assert captured[0].url.path == "/v1/audio/transcriptions"
        assert b"MiniCode" in captured[0].content
        await adapter.aclose()


@pytest.mark.asyncio
async def test_environment_stream_cancellation_stops_its_owned_process(
    tmp_path, monkeypatch
):
    import sys
    from backend.workspace import environment_setup

    monkeypatch.setattr(
        environment_setup,
        "environment_commands",
        lambda root: {
            "node_dependencies": [
                sys.executable,
                "-u",
                "-c",
                'import time; print("ready", flush=True); time.sleep(60)',
            ]
        },
    )
    process = None
    spawn = environment_setup.spawn_exec

    async def capture(*args, **kwargs):
        nonlocal process
        process = await spawn(*args, **kwargs)
        return process

    monkeypatch.setattr(environment_setup, "spawn_exec", capture)
    response = environment_setup.environment_setup_response(
        tmp_path, environment_setup.EnvironmentSetupRequest(action="node_dependencies")
    )
    assert "ready" in await anext(response.body_iterator)
    await response.body_iterator.aclose()
    assert process.returncode is not None


@pytest.mark.asyncio
async def test_environment_setup_disconnect_kills_sigterm_resistant_tree_and_blocks_overlapping_retry(
    tmp_path, monkeypatch
):
    import os
    import signal
    import socket
    import sys
    import httpx
    import psutil
    import uvicorn
    from fastapi import FastAPI
    from backend.workspace import environment_setup
    from backend.workspace.api import create_workspace_router

    def is_pid_alive(pid: int) -> bool:
        try:
            proc = psutil.Process(pid)
            return proc.is_running() and proc.status() != psutil.STATUS_ZOMBIE
        except psutil.NoSuchProcess:
            return False

    async def wait_until(predicate, timeout: float = 8.0) -> None:
        async with asyncio.timeout(timeout):
            while not predicate():
                await asyncio.sleep(0.02)

    root = (tmp_path / "workspace").resolve()
    root.mkdir()
    root_unconfirmed = (tmp_path / "workspace-unconfirmed").resolve()
    root_unconfirmed.mkdir()
    marker = root / "child.json"
    marker2 = root_unconfirmed / "child.json"
    resistant_script = (
        "import json,os,signal,subprocess,sys,time\n"
        "from pathlib import Path\n"
        "if os.name != 'nt':\n"
        "    signal.signal(signal.SIGTERM, lambda *_: None)\n"
        "child = subprocess.Popen([sys.executable, '-u', '-c', "
        "\"import os,signal,time; os.name!='nt' and signal.signal(signal.SIGTERM, lambda *_: None); time.sleep(60)\"])\n"
        "Path('child.json').write_text(json.dumps({'pid': os.getpid(), 'pgid': os.getpgrp() if os.name!='nt' else os.getpid(), 'child': child.pid}))\n"
        "print('OWNED_SETUP_READY', flush=True)\n"
        "while True:\n"
        "    time.sleep(0.1)\n"
    )
    (root / "install.py").write_text(resistant_script, encoding="utf-8")
    (root_unconfirmed / "install.py").write_text(resistant_script, encoding="utf-8")
    current_command = [sys.executable, "-u", str(root / "install.py")]
    current_commands_by_root = {
        str(root): current_command,
        str(root_unconfirmed): [sys.executable, "-u", str(root_unconfirmed / "install.py")],
    }
    monkeypatch.setattr(
        environment_setup,
        "environment_commands",
        lambda path: {"node_dependencies": list(current_commands_by_root[str(Path(path).resolve())])},
    )
    monkeypatch.setattr("backend.workspace.trust.is_workspace_trusted", lambda path: Path(path).resolve() in {root, root_unconfirmed})
    monkeypatch.setattr("backend.api._state.bootstrap", None)

    cleanup_started = asyncio.Event()
    original_terminate = environment_setup.terminate_process_tree
    force_unconfirmed_root = False

    async def traced_terminate(process):
        cleanup_started.set()
        if force_unconfirmed_root:
            return False
        return await original_terminate(process)

    monkeypatch.setattr(environment_setup, "terminate_process_tree", traced_terminate)

    app = FastAPI()
    app.include_router(create_workspace_router())
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error", lifespan="off"))
    serving = asyncio.create_task(server.serve(sockets=[listener]))
    try:
        await wait_until(lambda: server.started)
        async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=15) as client:
            params = {"workspace_root": str(root)}
            async with client.stream(
                "POST",
                "/api/workspace/environment/setup",
                params=params,
                json={"action": "node_dependencies"},
            ) as response:
                assert response.status_code == 200
                async for line in response.aiter_lines():
                    if "OWNED_SETUP_READY" in line:
                        break
                await wait_until(marker.exists)
                pids = json.loads(marker.read_text(encoding="utf-8"))
                assert is_pid_alive(pids["pid"]) and is_pid_alive(pids["child"])

            await wait_until(cleanup_started.is_set, timeout=2.0)
            overlap = await client.post(
                "/api/workspace/environment/setup",
                params=params,
                json={"action": "node_dependencies"},
            )
            assert overlap.status_code == 409, overlap.text
            assert environment_setup.environment_setup_operation_state(root)["state"] in {"running", "cleaning_up"}

            await wait_until(
                lambda: not is_pid_alive(pids["pid"])
                and not is_pid_alive(pids["child"])
                and environment_setup.environment_setup_operation_state(root) is None,
                timeout=8.0,
            )

            current_commands_by_root[str(root)] = [sys.executable, "-u", "-c", "print('CLEAN_RETRY_OK')"]
            retry_ok = await client.post(
                "/api/workspace/environment/setup",
                params=params,
                json={"action": "node_dependencies"},
            )
            assert retry_ok.status_code == 200, retry_ok.text
            assert json.loads(retry_ok.text.splitlines()[-1]) == {"exit_code": 0}
            assert environment_setup.environment_setup_operation_state(root) is None

            force_unconfirmed_root = True
            cleanup_started.clear()
            params2 = {"workspace_root": str(root_unconfirmed)}
            async with client.stream(
                "POST",
                "/api/workspace/environment/setup",
                params=params2,
                json={"action": "node_dependencies"},
            ) as response2:
                assert response2.status_code == 200
                async for line in response2.aiter_lines():
                    if "OWNED_SETUP_READY" in line:
                        break
                await wait_until(marker2.exists)
                pids2 = json.loads(marker2.read_text(encoding="utf-8"))

            await wait_until(
                lambda: (environment_setup.environment_setup_operation_state(root_unconfirmed) or {}).get("state")
                == "cleanup_unconfirmed",
                timeout=3.0,
            )
            retained = environment_setup.environment_setup_operation_state(root_unconfirmed)
            assert retained is not None
            assert retained["cleanup_receipt"]["manual_recovery_required"] is True
            assert retained["cleanup_receipt"]["completed"] is False
            blocked = await client.post(
                "/api/workspace/environment/setup",
                params=params2,
                json={"action": "node_dependencies"},
            )
            assert blocked.status_code == 409, blocked.text
    finally:
        for file_path in (marker, marker2):
            if file_path.exists():
                info = json.loads(file_path.read_text(encoding="utf-8"))
                if os.name != "nt":
                    try:
                        os.killpg(info["pgid"], signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                else:
                    for key in ("child", "pid"):
                        try:
                            psutil.Process(info[key]).kill()
                        except psutil.NoSuchProcess:
                            pass
        environment_setup._WORKSPACE_SETUP_OPERATIONS.clear()
        server.should_exit = True
        await asyncio.wait_for(serving, 8.0)
        listener.close()


@pytest.mark.asyncio
async def test_editor_completion_preserves_code_whitespace_and_returns_readable_timeout_errors(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import httpx
    from backend.config import AppConfig, LLMSettings
    from backend.llm.anthropic_adapter import AnthropicAdapter
    from backend.llm.base import LLMAdapter, LLMMessage, LLMSideCallContext, LLMTurnContext, SideQueryOptions, StreamEvent, StreamEventType
    from backend.llm.openai_adapter import OpenAIAdapter
    from backend.workspace.editor_ai import EditorCompletionRequest, _completion_response

    sample_file = tmp_path / "main.c"
    sample_file.write_text("void a() {}\n", encoding="utf-8")
    cfg = AppConfig(llm=LLMSettings(api_key="test", provider="openai", model="gpt-test"))

    async def _collect(response) -> dict:
        chunks = [part.decode("utf-8") if isinstance(part, bytes) else part async for part in response.body_iterator]
        return json.loads("".join(chunks))

    class _FakeInlineAdapter(LLMAdapter):
        def __init__(self, outcome):
            self._outcome = outcome
            self.seen_options: list[SideQueryOptions] = []

        async def stream_chat(self, messages, tools=None, metadata=None):
            yield StreamEvent(type=StreamEventType.DONE)

        async def simple_chat(self, messages) -> str:
            return ""

        def model_id(self) -> str:
            return "gpt-test"

        async def aclose(self) -> None:
            return None

        async def side_query(self, messages, *, options: SideQueryOptions, turn_context: LLMTurnContext | None = None) -> str:
            self.seen_options.append(options)
            if isinstance(self._outcome, Exception):
                raise self._outcome
            if turn_context is not None:
                turn_context.usage.input_tokens = 12
                turn_context.usage.output_tokens = 4
            return self._outcome

    # 1. Empty TimeoutError and empty non-timeout RuntimeError produce non-empty readable errors.
    for exc, fragment in ((TimeoutError(), "超时"), (RuntimeError(), "RuntimeError")):
        adapter = _FakeInlineAdapter(exc)
        monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda *_a, **_kw: adapter)
        payload = await _collect(
            _completion_response(EditorCompletionRequest(path="main.c", prefix="int x = ", suffix="void a() {}"), cfg, "main.c")
        )
        assert isinstance(payload["error"], str) and fragment in payload["error"]

    # 2. Trailing newline, leading indentation, and trailing spaces are preserved end-to-end.
    raw_code = "    int owned_prediction = 2;\n"
    code_adapter = _FakeInlineAdapter(raw_code)
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda *_a, **_kw: code_adapter)
    ok_payload = await _collect(
        _completion_response(EditorCompletionRequest(path="main.c", prefix="void f() {\n", suffix="}\n"), cfg, "main.c")
    )
    assert code_adapter.seen_options[0].preserve_whitespace is True
    assert ok_payload["text"] == raw_code
    assert ok_payload["usage"]["input_tokens"] == 12

    # 3. Fenced wrapper stripping keeps inner indentation and newline without stripping code body.
    fenced_adapter = _FakeInlineAdapter("```c\n    return 1;\n\n```")
    monkeypatch.setattr("backend.llm.model_registry.create_session_llm", lambda *_a, **_kw: fenced_adapter)
    fenced_payload = await _collect(
        _completion_response(EditorCompletionRequest(path="main.c", prefix="", suffix=""), cfg, "main.c")
    )
    assert fenced_payload["text"] == "    return 1;\n\n"

    # 4. Concrete OpenAI Chat, OpenAI Responses, and Anthropic adapters preserve whitespace only when opted in.
    openai_adapter = OpenAIAdapter(
        LLMSettings(
            api_key="test",
            provider="openai",
            base_url="https://inline.invalid/v1",
            model="gpt-test",
            wire_api="chat_completions",
        )
    )
    try:
        async def _fake_chat_stream(*_args, **_kwargs):
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=raw_code)
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="stop")

        monkeypatch.setattr(openai_adapter, "_stream_chat_completions", _fake_chat_stream)
        assert await openai_adapter.side_query(
            [LLMMessage(role="user", content="complete")],
            options=SideQueryOptions(operation="editor_inline_complete", preserve_whitespace=True, max_retries=0),
        ) == raw_code
        assert await openai_adapter.side_query(
            [LLMMessage(role="user", content="summarize")],
            options=SideQueryOptions(operation="summary", preserve_whitespace=False, max_retries=0),
        ) == raw_code.strip()

        async def _fake_responses_stream():
            yield {"type": "response.output_text.delta", "delta": raw_code}
            yield {"type": "response.completed", "response": {"id": "resp-1", "usage": {"input_tokens": 5, "output_tokens": 3}}}

        assert await openai_adapter._collect_simple_responses_stream(
            _fake_responses_stream(),
            model="gpt-test",
            context=LLMSideCallContext(options=SideQueryOptions(operation="editor_inline_complete", preserve_whitespace=True), record={}),
        ) == raw_code
        assert await openai_adapter._collect_simple_responses_stream(
            _fake_responses_stream(),
            model="gpt-test",
            context=LLMSideCallContext(options=SideQueryOptions(operation="summary", preserve_whitespace=False), record={}),
        ) == raw_code.strip()
    finally:
        await openai_adapter.aclose()

    anthropic_adapter = AnthropicAdapter(
        api_key="test",
        model="claude-test",
        base_url="https://inline.invalid",
        provider_id="anthropic",
    )
    try:
        async def _fake_anthropic_stream(*_args, **_kwargs):
            yield StreamEvent(type=StreamEventType.TEXT_CHUNK, content=raw_code)
            yield StreamEvent(type=StreamEventType.DONE, finish_reason="end_turn")

        monkeypatch.setattr(anthropic_adapter, "_stream_chat_with_context", _fake_anthropic_stream)
        assert await anthropic_adapter.side_query(
            [LLMMessage(role="user", content="complete")],
            options=SideQueryOptions(operation="editor_inline_complete", preserve_whitespace=True, max_retries=0),
        ) == raw_code
        assert await anthropic_adapter.side_query(
            [LLMMessage(role="user", content="summarize")],
            options=SideQueryOptions(operation="summary", preserve_whitespace=False, max_retries=0),
        ) == raw_code.strip()
    finally:
        await anthropic_adapter.aclose()
