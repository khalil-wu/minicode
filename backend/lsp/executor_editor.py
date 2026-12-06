"""Editor LSP over the original executor's process and file-URI domain."""
from __future__ import annotations

import asyncio
from copy import deepcopy
import logging
import re
from typing import Any

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, ValidationError, field_validator

from backend.environments.errors import ExecutorProtocolError
from backend.lsp.client import LSPClient, LSPTransportClosed, _LANGUAGE_SERVERS, _SERVER_ARGS
from backend.workspace.executor_paths import ExecutorPath

logger = logging.getLogger(__name__)
_LANGUAGE_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_+-]{0,31}$")
_BUILTIN_LANGUAGE_EXTENSIONS: dict[str, str] = {
    "python": "py",
    "yaml": "yaml",
    "c": "c",
    "cpp": "cpp",
    "go": "go",
    "rust": "rs",
    "typescript": "ts",
    "typescriptreact": "tsx",
    "javascript": "js",
    "javascriptreact": "jsx",
    "java": "java",
    "kotlin": "kt",
    "swift": "swift",
    "latex": "tex",
}
_CLEANUP_WAIT_TIMEOUT_SECONDS = 2.0


class ExecutorLanguageServer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    argv: list[str] = Field(min_length=1)
    env: dict[str, str] = Field(default_factory=dict)
    initialization_options: dict[str, Any] | None = None
    settings: dict[str, Any] | None = None


class ExecutorLanguageConfiguration(BaseModel):
    """MiniCode editor configuration, not part of Source environments.toml."""
    model_config = ConfigDict(extra="forbid")
    language_servers: dict[str, ExecutorLanguageServer]

    @field_validator("language_servers")
    @classmethod
    def _validate_language_keys(cls, value: dict[str, ExecutorLanguageServer]) -> dict[str, ExecutorLanguageServer]:
        normalized: dict[str, ExecutorLanguageServer] = {}
        for raw_key, spec in value.items():
            key = str(raw_key or "").strip().lower()
            if not key or not _LANGUAGE_KEY_RE.match(key):
                raise ValueError(f"Invalid language server key: {raw_key!r}")
            normalized[key] = spec
        return normalized


def _custom_servers_from_application_config(service) -> dict[str, ExecutorLanguageServer]:
    """Extract custom ``lsp.servers`` entries from the captured application config."""
    app_cfg = getattr(service, "application_config", None)
    raw_servers: Any = None
    config_stack = getattr(app_cfg, "config_layer_stack", None)
    effective_fn = getattr(config_stack, "effective_config", None)
    if callable(effective_fn):
        try:
            effective = effective_fn()
        except Exception:
            effective = None
        if isinstance(effective, dict):
            lsp_section = effective.get("lsp")
            if isinstance(lsp_section, dict):
                raw_servers = lsp_section.get("servers")
    if not isinstance(raw_servers, dict):
        lsp_cfg = getattr(app_cfg, "lsp", None)
        if isinstance(lsp_cfg, dict):
            raw_servers = lsp_cfg.get("servers")
        else:
            raw_servers = getattr(lsp_cfg, "servers", None)
    if not isinstance(raw_servers, dict):
        return {}
    result: dict[str, ExecutorLanguageServer] = {}
    for raw_key, raw_spec in raw_servers.items():
        key = str(raw_key or "").strip().lower()
        if not key or not _LANGUAGE_KEY_RE.match(key):
            continue
        if isinstance(raw_spec, dict):
            command = str(raw_spec.get("command") or "").strip()
            raw_args = raw_spec.get("args") or []
            raw_env = raw_spec.get("env") or {}
            init_opts = raw_spec.get("initializationOptions")
            if init_opts is None:
                init_opts = raw_spec.get("initialization_options")
            settings = raw_spec.get("settings")
        else:
            command = str(getattr(raw_spec, "command", "") or "").strip()
            raw_args = getattr(raw_spec, "args", ()) or ()
            raw_env = getattr(raw_spec, "env", None) or {}
            init_opts = getattr(raw_spec, "initializationOptions", None)
            if init_opts is None:
                init_opts = getattr(raw_spec, "initialization_options", None)
            settings = getattr(raw_spec, "settings", None)
        if not command:
            continue
        argv = [command, *[str(arg) for arg in raw_args]]
        env = {str(k): str(v) for k, v in raw_env.items()} if isinstance(raw_env, dict) else {}
        result[key] = ExecutorLanguageServer(
            argv=argv,
            env=env,
            initialization_options=init_opts if isinstance(init_opts, dict) else None,
            settings=settings if isinstance(settings, dict) else None,
        )
    return result


async def configured_executor_language_servers(service) -> dict[str, ExecutorLanguageServer]:
    """Load merged custom LSP server definitions from application ``lsp.servers`` and ``.minicode/language-servers.json``."""
    merged = _custom_servers_from_application_config(service)
    try:
        path = await service.allowed(".minicode/language-servers.json", inventory=True)
        if await service.metadata(path) is not None:
            config = ExecutorLanguageConfiguration.model_validate_json(await service.read_text(path))
            merged.update(config.language_servers)
    except HTTPException:
        pass
    except ValidationError:
        pass
    except Exception:
        pass
    return merged


async def target_language_server(service, language: str) -> ExecutorLanguageServer:
    lang = str(language or "").strip().lower()
    # This is an explicit editor configuration read, never an editor/agent
    # write to the directory defining workspace behavior.
    path = await service.allowed(".minicode/language-servers.json", inventory=True)
    if await service.metadata(path) is not None:
        try:
            config = ExecutorLanguageConfiguration.model_validate_json(await service.read_text(path))
        except ValidationError as error:
            raise HTTPException(422, {"code": "editor.executor_language_server_configuration",
                "path_uri": path.uri, "errors": error.errors(include_input=False, include_context=False)}) from error
        if lang in config.language_servers:
            return config.language_servers[lang]
    configured_app = _custom_servers_from_application_config(service)
    if lang in configured_app:
        return configured_app[lang]
    extension = _BUILTIN_LANGUAGE_EXTENSIONS.get(lang)
    if extension is None or extension not in _LANGUAGE_SERVERS:
        raise HTTPException(422, {
            "code": "editor.unsupported_language_server",
            "language": lang,
            "detail": f"Unsupported language server for language: {lang or language!r}",
        })
    command = _LANGUAGE_SERVERS[extension]
    options = {"fallbackFlags": ["-x", "c++" if lang == "cpp" else "c",
        "-std=c++17" if lang == "cpp" else "-std=c17"]} if lang in {"c", "cpp"} else None
    # The executor resolves this name using its own PATH. No controller
    # executable discovery or bundled host path enters this launch.
    return ExecutorLanguageServer(argv=[command, *_SERVER_ARGS.get(command, [])], initialization_options=options)


class _ExecutorInput:
    def __init__(self, handle):
        self.handle = handle
        self.pending = bytearray()
        self.lock = asyncio.Lock()

    def write(self, chunk):
        self.pending.extend(chunk)

    async def drain(self):
        async with self.lock:
            chunk = bytes(self.pending)
            self.pending.clear()
            if await self.handle.write(chunk) != "accepted":
                raise LSPTransportClosed("The original executor language-server stdin is closed")


class _ExecutorStdio:
    def __init__(self, handle):
        self.handle = handle
        self.stdin = _ExecutorInput(handle)
        self.stdout, self.stderr = asyncio.StreamReader(), asyncio.StreamReader()
        self.reader = asyncio.create_task(self._read(), name=f"editor-lsp-stdio-{handle.process_id}")

    @property
    def returncode(self):
        return self.handle.exit_code if self.handle.exited else None

    async def _read(self):
        cursor = 0
        try:
            while True:
                result = await self.handle.read(after_seq=cursor, wait_ms=1000)
                for chunk in result.chunks:
                    {"stdout": self.stdout, "stderr": self.stderr}[chunk.stream].feed_data(chunk.chunk)
                cursor = result.next_seq - 1
                if result.failure:
                    raise ExecutorProtocolError(result.failure)
                if result.closed:
                    self.handle.closed = True
                    self.handle.exited, self.handle.exit_code = result.exited, result.exit_code
                    break
        except BaseException as error:
            self.stdout.set_exception(error)
            self.stderr.set_exception(error)
            raise
        finally:
            self.stdout.feed_eof()
            self.stderr.feed_eof()

    async def wait(self):
        await asyncio.shield(self.reader)
        return self.returncode


class ExecutorLanguageProcess:
    """The LSP runner owns a clone of the accepted original registration."""
    def __init__(self, service, spec: ExecutorLanguageServer):
        self.lease = service.lease.clone()
        self.environment = self.lease.environment
        self.cwd = service.cwd
        self.sandbox = deepcopy(service.scope.process_sandbox_context())
        policy = service.config.shell_environment_policy
        self.env_policy = {"inherit": policy.inherit, "ignoreDefaultExcludes": policy.ignore_default_excludes,
            "exclude": list(policy.exclude), "set": dict(policy.set_values), "includeOnly": list(policy.include_only)}
        self.spec = spec
        self.handle = None
        self.process = None

    async def spawn_interactive(self, argv, **_kwargs):
        def retain(handle):
            self.handle = handle
        handle = await self.environment.process.start(argv, self.cwd.uri, sandbox=self.sandbox,
            env=self.spec.env, env_policy=self.env_policy, pipe_stdin=True, process_observer=retain)
        self.process = _ExecutorStdio(handle)
        return self.process

    async def terminate(self, _process):
        await self.handle.aclose()
        return self.handle.released

    async def cleanup(self):
        if self.handle is not None:
            receipt = await self.handle.aclose()
            if not self.handle.released:
                raise RuntimeError(f"Original executor language-server cleanup is unconfirmed: {receipt}")
        try:
            if self.process is not None:
                try:
                    await asyncio.wait_for(self.process.wait(), timeout=_CLEANUP_WAIT_TIMEOUT_SECONDS)
                except asyncio.CancelledError:
                    current = asyncio.current_task()
                    if current is not None and current.cancelling() > 0:
                        raise
                except TimeoutError:
                    self.process.reader.cancel()
                    await asyncio.gather(self.process.reader, return_exceptions=True)
                except (ExecutorProtocolError, LSPTransportClosed, OSError):
                    logger.debug("Executor LSP stdio reader ended with transport error during cleanup", exc_info=True)
                except Exception:
                    logger.warning("Executor LSP stdio reader exited with error during cleanup", exc_info=True)
        finally:
            await self.lease.aclose()
        return True


class ExecutorEditorLSPClient(LSPClient):
    def __init__(self, service, spec: ExecutorLanguageServer):
        self.service = service
        self.server_spec = spec
        runner = ExecutorLanguageProcess(service, spec)
        self.execution_sandbox = runner.sandbox
        super().__init__(spec.argv[0], spec.argv[1:], service.cwd.uri,
            server_name="executor-editor-language", sandbox_runner=runner,
            initialization_options=spec.initialization_options)

    def _normalize_file_path(self, path):
        return ExecutorPath.parse(path, platform_os=self.service.scope.platform_os).uri

    def _file_key(self, path):
        return ExecutorPath.parse(path, platform_os=self.service.scope.platform_os)._identity()

    def _path_to_uri(self, path):
        return self._normalize_file_path(path)

    def _file_path_from_uri(self, uri):
        return self._normalize_file_path(uri)

    async def _read_source_file(self, path):
        return await self.service.read_text(path)

    def _workspace_name(self):
        return self.service.cwd.name

    def _client_process_id(self):
        # The controller's PID has no meaning to a server on another machine.
        return None
