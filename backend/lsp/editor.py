"""Language servers for explicit editor operations in a trusted workspace.

The bundled Pyright, YAML and clangd entry points are launched here. Agent tool
language servers keep their separate permission-bound manager.
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path, PureWindowsPath
from typing import Any, Callable, Coroutine
from uuid import uuid4

from backend.config import PROJECT_ROOT
from backend.runtime_env import sanitized_subprocess_env
from backend.lsp.client import LSPClient, LSPTransportClosed, _uri_to_path
from backend.lsp.tsserver import (
    TSServerClient,
    is_tsserver_project_unconfigured,
    map_tsserver_references_to_lsp,
)
from backend.subprocesses import communicate, spawn_exec, terminate_process_tree


_CLANGD_DIR_VERSION_RE = re.compile(r"clangd[_-]([0-9]+(?:\.[0-9]+)*)")
CUSTOM_LSP_LANGUAGE_RE = re.compile(r"^[a-z0-9][a-z0-9._+-]{0,31}$")
_TS_JS_LANGUAGES = frozenset({"typescript", "typescriptreact", "javascript", "javascriptreact"})
_LANGUAGE_SERVER_ALIASES: dict[str, str] = {
    "typescriptreact": "typescript",
    "javascriptreact": "javascript",
}
_BUILTIN_SYSTEM_LSP_SERVERS: dict[str, tuple[str, str, tuple[str, ...]]] = {
    "go": ("gopls", "gopls", ("serve",)),
    "rust": ("rust-analyzer", "rust-analyzer", ()),
    "typescript": ("typescript-language-server", "typescript-language-server", ("--stdio",)),
    "javascript": ("typescript-language-server", "typescript-language-server", ("--stdio",)),
    "java": ("jdtls", "jdtls", ()),
    "kotlin": ("kotlin-language-server", "kotlin-language-server", ()),
    "swift": ("sourcekit-lsp", "sourcekit-lsp", ()),
    "latex": ("texlab", "texlab", ()),
}


# Codex early-bootstrap-601-123723b3f74b8be0.js, service registrations
# and the capabilities published after initialize. MiniCode's TypeScript
# adapter also exposes tsserver through typescript-language-server.
_REFERENCE_TYPE_SERVERS = frozenset({
    "jdtls", "kotlin-lsp", "ty", "rust-analyzer", "sourcekit-lsp",
    "typescript", "typescript-language-server",
})


def _supports_references(capabilities: dict[str, Any]) -> bool:
    provider = capabilities.get("referencesProvider")
    return provider is True or isinstance(provider, dict)


def _set_reference_type_order(capabilities: dict[str, Any], server_id: str) -> None:
    if server_id in _REFERENCE_TYPE_SERVERS and _supports_references(capabilities):
        capabilities.setdefault("referenceTypeOrder", ["read", "write", "call", "declaration"])


def normalize_editor_server_language(language: str) -> str:
    cleaned = str(language or "").strip().lower()
    return _LANGUAGE_SERVER_ALIASES.get(cleaned, cleaned)

_SEMANTIC_TOKEN_TYPES = (
    "namespace", "type", "class", "enum", "interface", "struct",
    "typeParameter", "parameter", "variable", "property", "enumMember",
    "event", "function", "method", "macro", "keyword", "modifier",
    "comment", "string", "number", "regexp", "operator", "decorator",
)
_SEMANTIC_TOKEN_TYPE_INDEX = {name: idx for idx, name in enumerate(_SEMANTIC_TOKEN_TYPES)}

_SEMANTIC_TOKEN_MODIFIERS = (
    "declaration", "definition", "readonly", "static", "deprecated",
    "abstract", "async", "modification", "documentation", "defaultLibrary",
)
_SEMANTIC_TOKEN_MODIFIER_INDEX = {name: idx for idx, name in enumerate(_SEMANTIC_TOKEN_MODIFIERS)}


def _remap_semantic_tokens(raw_result: Any, server_legend: Any) -> dict[str, Any] | None:
    if not isinstance(raw_result, dict):
        return None
    raw_data = raw_result.get("data")
    if not isinstance(raw_data, list):
        return None

    legend = server_legend if isinstance(server_legend, dict) else {}
    server_types = legend.get("tokenTypes") if isinstance(legend.get("tokenTypes"), list) else None
    server_mods = legend.get("tokenModifiers") if isinstance(legend.get("tokenModifiers"), list) else None

    type_map: list[int | None] | None = None
    if server_types is not None:
        type_map = [_SEMANTIC_TOKEN_TYPE_INDEX.get(str(name)) for name in server_types]

    mod_masks: list[int] | None = None
    if server_mods is not None:
        mod_masks = [
            (1 << _SEMANTIC_TOKEN_MODIFIER_INDEX[str(name)])
            if str(name) in _SEMANTIC_TOKEN_MODIFIER_INDEX
            else 0
            for name in server_mods
        ]

    remapped: list[int] = []
    carry_line = 0
    carry_start = 0
    limit = len(raw_data) - (len(raw_data) % 5)
    for idx in range(0, limit, 5):
        dl, ds, length, token_type, token_mods = (
            int(raw_data[idx]),
            int(raw_data[idx + 1]),
            int(raw_data[idx + 2]),
            int(raw_data[idx + 3]),
            int(raw_data[idx + 4]),
        )
        eff_line = carry_line + dl
        eff_start = (carry_start + ds) if dl == 0 else ds

        if type_map is not None:
            mapped_type = type_map[token_type] if 0 <= token_type < len(type_map) else None
        else:
            mapped_type = token_type if 0 <= token_type < len(_SEMANTIC_TOKEN_TYPES) else None

        if mapped_type is None or length <= 0:
            carry_line = eff_line
            carry_start = eff_start
            continue

        if mod_masks is not None:
            mapped_mods = 0
            for bit_idx, mask in enumerate(mod_masks):
                if mask and (token_mods & (1 << bit_idx)):
                    mapped_mods |= mask
        else:
            mapped_mods = token_mods & ((1 << len(_SEMANTIC_TOKEN_MODIFIERS)) - 1)

        remapped.extend((eff_line, eff_start, length, mapped_type, mapped_mods))
        carry_line = 0
        carry_start = 0

    payload: dict[str, Any] = {"data": remapped}
    if isinstance(raw_result.get("resultId"), str) and raw_result["resultId"]:
        payload["resultId"] = raw_result["resultId"]
    return payload


def _language_services_directory() -> Path:
    resources = os.environ.get("MINICODE_APP_RESOURCES_DIR")
    editor_resources = os.environ.get("MINICODE_EDITOR_LANGUAGE_SERVICES_DIR")
    return (
        Path(editor_resources)
        if editor_resources else Path(resources) / "language-services"
        if resources
        else PROJECT_ROOT / "desktop/language-services"
    )


def _user_language_services_directory() -> Path:
    explicit = os.environ.get("MINICODE_USER_LANGUAGE_SERVICES_DIR")
    if explicit:
        return Path(explicit).expanduser()
    from backend.agent.markdown_scopes import get_minicode_config_home_dir

    return get_minicode_config_home_dir() / "language-services"


def _is_within_user_language_services(target: str | Path | None) -> bool:
    if not target:
        return False
    try:
        resolved_root = _user_language_services_directory().resolve()
        resolved_target = Path(target).expanduser().resolve()
        return resolved_target != resolved_root and resolved_target.is_relative_to(resolved_root)
    except OSError:
        return False


def _user_managed_server_dir(server_id: str) -> Path:
    cleaned = str(server_id or "").strip()
    if not cleaned or not CUSTOM_LSP_LANGUAGE_RE.match(cleaned.lower()):
        raise ValueError(f"Unsupported language server id: {server_id}")
    return _user_language_services_directory() / cleaned


def _find_user_managed_server_binary(server_id: str, binary_name: str) -> Path | None:
    root = _user_language_services_directory() / server_id
    if not root.is_dir():
        return None
    suffixes = (".exe", ".cmd", ".bat", "") if sys.platform == "win32" else ("",)
    candidates = [
        root / f"{binary_name}{suffix}" for suffix in suffixes
    ] + [
        root / "bin" / f"{binary_name}{suffix}" for suffix in suffixes
    ] + [
        root / "node_modules" / ".bin" / f"{binary_name}{suffix}" for suffix in suffixes
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return None


def _server_id_for_language(language: str, *, custom_spec: dict[str, Any] | None = None) -> str:
    if custom_spec is not None and custom_spec.get("server_id"):
        return str(custom_spec["server_id"])
    normalized = normalize_editor_server_language(language)
    if normalized == "python":
        return "pyright"
    if normalized == "yaml":
        return "yaml-language-server"
    if normalized in {"c", "cpp"}:
        return "clangd"
    if normalized in _BUILTIN_SYSTEM_LSP_SERVERS:
        return _BUILTIN_SYSTEM_LSP_SERVERS[normalized][0]
    return normalized


def load_custom_editor_lsp_servers(workspace_root: str | Path | None = None) -> dict[str, dict[str, Any]]:
    """Read custom `lsp.servers` entries from effective config layers."""
    try:
        from backend.config import load_config_layer_stack

        cwd = Path(workspace_root) if workspace_root and "://" not in str(workspace_root) else None
        effective = load_config_layer_stack(cwd=cwd).effective_config()
    except Exception:
        return {}

    lsp_section = effective.get("lsp")
    if not isinstance(lsp_section, dict):
        return {}
    raw_servers = lsp_section.get("servers")
    if not isinstance(raw_servers, dict):
        return {}

    parsed: dict[str, dict[str, Any]] = {}
    for raw_lang, raw_spec in raw_servers.items():
        lang = str(raw_lang or "").strip().lower()
        if not CUSTOM_LSP_LANGUAGE_RE.match(lang) or not isinstance(raw_spec, dict):
            continue
        command = str(raw_spec.get("command") or "").strip()
        if not command:
            continue
        raw_args = raw_spec.get("args", [])
        if not isinstance(raw_args, list) or not all(isinstance(arg, str) for arg in raw_args):
            continue
        init_opts = raw_spec.get("initializationOptions")
        if init_opts is None:
            init_opts = raw_spec.get("initialization_options")
        if init_opts is not None and not isinstance(init_opts, dict):
            init_opts = None
        settings = raw_spec.get("settings")
        if settings is not None and not isinstance(settings, dict):
            settings = None
        server_id = str(raw_spec.get("serverId") or raw_spec.get("server_id") or "").strip() or Path(command).stem or lang
        parsed[lang] = {
            "language": lang,
            "server_id": server_id,
            "command": command,
            "args": list(raw_args),
            "initialization_options": dict(init_opts) if init_opts is not None else None,
            "settings": dict(settings) if settings is not None else {},
        }
    return parsed


def _read_npm_package_version(package_json: Path) -> str:
    try:
        data = json.loads(package_json.read_text(encoding="utf-8"))
        version = data.get("version") if isinstance(data, dict) else ""
        return str(version).strip() if isinstance(version, str) else ""
    except (OSError, ValueError, TypeError):
        return ""


def _parse_clangd_version(path: str | Path | None) -> str:
    if not path:
        return ""
    match = _CLANGD_DIR_VERSION_RE.search(str(path))
    return match.group(1) if match else ""


def _resolve_command_executable(raw_command: str) -> str | None:
    candidate = str(raw_command or "").strip()
    if not candidate:
        return None
    expanded = Path(candidate).expanduser()
    if os.path.isabs(candidate) or "/" in candidate or "\\" in candidate:
        return str(expanded) if expanded.is_file() else None
    return shutil.which(candidate)


def _find_tsserver_js(workspace_root: str | Path | None = None) -> tuple[Path | None, bool]:
    """Locate a real TypeScript ``tsserver.js`` entry point (returns (path, can_remove))."""
    explicit = os.environ.get("MINICODE_TSSERVER_PATH", "").strip()
    if explicit:
        explicit_path = Path(explicit).expanduser()
        if explicit_path.is_file():
            return explicit_path, _is_within_user_language_services(explicit_path)

    user_root = _user_language_services_directory()
    for candidate in (
        user_root / "typescript-language-server" / "node_modules" / "typescript" / "lib" / "tsserver.js",
        user_root / "typescript" / "node_modules" / "typescript" / "lib" / "tsserver.js",
    ):
        if candidate.is_file() and _is_within_user_language_services(candidate):
            return candidate, True

    if workspace_root and "://" not in str(workspace_root):
        ws = Path(workspace_root)
        for candidate in (
            ws / "node_modules" / "typescript" / "lib" / "tsserver.js",
            ws / "frontend" / "node_modules" / "typescript" / "lib" / "tsserver.js",
        ):
            if candidate.is_file():
                return candidate, False

    bundled_dir = _language_services_directory()
    bundled_tsserver = bundled_dir / "node_modules" / "typescript" / "lib" / "tsserver.js"
    if bundled_tsserver.is_file():
        return bundled_tsserver, False

    has_env_override = bool(
        os.environ.get("MINICODE_EDITOR_LANGUAGE_SERVICES_DIR")
        or os.environ.get("MINICODE_APP_RESOURCES_DIR")
    )
    if not has_env_override:
        repo_tsserver = PROJECT_ROOT / "frontend" / "node_modules" / "typescript" / "lib" / "tsserver.js"
        if repo_tsserver.is_file():
            return repo_tsserver, False

    return None, False


def _resolve_typescript_server_binary(
    *,
    workspace_root: str | Path | None = None,
) -> dict[str, Any]:
    server_id = "typescript-language-server"
    binary_name = "typescript-language-server"
    suffixes = (".exe", ".cmd", ".bat", "") if sys.platform == "win32" else ("",)
    tsserver_js, tsserver_can_remove = _find_tsserver_js(workspace_root)
    tsserver_init_opts = (
        {"tsserver": {"path": str(tsserver_js), "useSyntaxServer": "never"}}
        if tsserver_js is not None
        else None
    )

    user_bin = _find_user_managed_server_binary(server_id, binary_name)
    if user_bin is not None:
        can_remove = _is_within_user_language_services(user_bin)
        return {
            "server_id": server_id,
            "installed": True,
            "command": str(user_bin),
            "entry_path": str(user_bin),
            "args": ["--stdio"],
            "initialization_options": tsserver_init_opts,
            "settings": {},
            "version": _read_npm_package_version(
                _user_language_services_directory() / server_id / "node_modules" / server_id / "package.json"
            ),
            "managed": can_remove,
            "can_remove": can_remove,
            "custom": False,
            "backend_kind": "lsp",
        }

    # Check workspace-local or bundled typescript-language-server
    if workspace_root and "://" not in str(workspace_root):
        ws_bin_dir = Path(workspace_root) / "node_modules" / ".bin"
        for suffix in suffixes:
            candidate = ws_bin_dir / f"{binary_name}{suffix}"
            if candidate.is_file():
                return {
                    "server_id": server_id,
                    "installed": True,
                    "command": str(candidate),
                    "entry_path": str(candidate),
                    "args": ["--stdio"],
                    "initialization_options": tsserver_init_opts,
                    "settings": {},
                    "version": _read_npm_package_version(
                        Path(workspace_root) / "node_modules" / server_id / "package.json"
                    ),
                    "managed": False,
                    "can_remove": False,
                    "custom": False,
                    "backend_kind": "lsp",
                }

    bundled_dir = _language_services_directory()
    node_command = os.environ.get("MINICODE_EDITOR_NODE") or shutil.which("node")
    bundled_tsls_cli = bundled_dir / "node_modules" / server_id / "lib" / "cli.mjs"
    if node_command and bundled_tsls_cli.is_file():
        return {
            "server_id": server_id,
            "installed": True,
            "command": node_command,
            "entry_path": str(bundled_tsls_cli),
            "args": [str(bundled_tsls_cli), "--stdio"],
            "initialization_options": tsserver_init_opts,
            "settings": {},
            "version": _read_npm_package_version(bundled_dir / "node_modules" / server_id / "package.json"),
            "managed": True,
            "can_remove": False,
            "custom": False,
            "backend_kind": "lsp",
        }

    path_tsls = shutil.which(binary_name)
    if path_tsls:
        return {
            "server_id": server_id,
            "installed": True,
            "command": path_tsls,
            "entry_path": path_tsls,
            "args": ["--stdio"],
            "initialization_options": tsserver_init_opts,
            "settings": {},
            "version": "",
            "managed": False,
            "can_remove": False,
            "custom": False,
            "backend_kind": "lsp",
        }

    # Direct real TypeScript tsserver (bundled / workspace / repo / PATH)
    if node_command and tsserver_js is not None:
        pkg_json = tsserver_js.parent.parent / "package.json"
        return {
            "server_id": server_id,
            "installed": True,
            "command": node_command,
            "entry_path": str(tsserver_js),
            "args": [str(tsserver_js)],
            "initialization_options": None,
            "settings": {},
            "version": _read_npm_package_version(pkg_json),
            "managed": tsserver_can_remove,
            "can_remove": tsserver_can_remove,
            "custom": False,
            "backend_kind": "tsserver",
        }

    path_tsserver = shutil.which("tsserver")
    if path_tsserver:
        return {
            "server_id": server_id,
            "installed": True,
            "command": path_tsserver,
            "entry_path": path_tsserver,
            "args": [],
            "initialization_options": None,
            "settings": {},
            "version": "",
            "managed": False,
            "can_remove": False,
            "custom": False,
            "backend_kind": "tsserver",
        }

    return {
        "server_id": server_id,
        "installed": False,
        "command": None,
        "entry_path": None,
        "args": ["--stdio"],
        "initialization_options": None,
        "settings": {},
        "version": "",
        "managed": False,
        "can_remove": False,
        "custom": False,
        "backend_kind": "lsp",
    }


def resolve_editor_language_server_binary(
    language: str,
    *,
    workspace_root: str | Path | None = None,
) -> dict[str, Any]:
    """Resolve binary metadata and installation status for a supported editor LSP language."""
    raw_normalized = str(language or "").strip().lower()
    normalized = normalize_editor_server_language(raw_normalized)
    custom_servers = load_custom_editor_lsp_servers(workspace_root)
    custom_spec = custom_servers.get(raw_normalized) or custom_servers.get(normalized)
    if custom_spec is not None:
        command = _resolve_command_executable(custom_spec["command"])
        return {
            "server_id": custom_spec["server_id"],
            "installed": bool(command),
            "command": command,
            "entry_path": command,
            "args": list(custom_spec["args"]),
            "initialization_options": custom_spec["initialization_options"],
            "settings": dict(custom_spec["settings"]),
            "version": "",
            "managed": False,
            "can_remove": False,
            "custom": True,
            "backend_kind": "lsp",
        }
    if normalized in {"typescript", "javascript"}:
        return _resolve_typescript_server_binary(workspace_root=workspace_root)
    if normalized in _BUILTIN_SYSTEM_LSP_SERVERS:
        server_id, binary_name, default_args = _BUILTIN_SYSTEM_LSP_SERVERS[normalized]
        user_bin = _find_user_managed_server_binary(server_id, binary_name)
        command = str(user_bin) if user_bin is not None else shutil.which(binary_name)
        can_remove = bool(user_bin is not None and _is_within_user_language_services(user_bin))
        return {
            "server_id": server_id,
            "installed": bool(command),
            "command": command,
            "entry_path": command,
            "args": list(default_args),
            "initialization_options": None,
            "settings": {},
            "version": "",
            "managed": can_remove,
            "can_remove": can_remove,
            "custom": False,
            "backend_kind": "lsp",
        }

    directory = _language_services_directory()
    server_id = _server_id_for_language(normalized)
    if normalized in {"c", "cpp"}:
        user_bin = _find_user_managed_server_binary(server_id, "clangd")
        bundled = directory / "clangd/clangd_23.1.0/bin/clangd.exe"
        which_clangd = shutil.which("clangd")
        if user_bin is not None:
            command = str(user_bin)
            can_remove = _is_within_user_language_services(user_bin)
        else:
            command = str(bundled) if bundled.is_file() else which_clangd
            can_remove = False
        return {
            "server_id": server_id,
            "installed": bool(command),
            "command": command,
            "entry_path": command,
            "version": _parse_clangd_version(command),
            "managed": True,
            "can_remove": can_remove,
        }
    node_command = os.environ.get("MINICODE_EDITOR_NODE") or shutil.which("node")
    relative_entry = (
        "pyright/langserver.index.js"
        if normalized == "python"
        else "yaml-language-server/bin/yaml-language-server"
    )
    user_root = _user_language_services_directory() / server_id
    user_entry = user_root / "node_modules" / relative_entry
    if user_entry.is_file() and _is_within_user_language_services(user_entry):
        entry = user_entry
        package_json = user_root / "node_modules" / server_id / "package.json"
        can_remove = True
    else:
        entry = directory / "node_modules" / relative_entry
        package_json = directory / "node_modules" / server_id / "package.json"
        can_remove = False
    installed = bool(node_command and entry.is_file())
    version = _read_npm_package_version(package_json) if (installed or package_json.is_file()) else ""
    return {
        "server_id": server_id,
        "installed": installed,
        "command": node_command,
        "entry_path": str(entry) if entry.is_file() else None,
        "version": version,
        "managed": True,
        "can_remove": can_remove,
    }


def _extract_root_candidate(root_key: str) -> str:
    if root_key.startswith("executor:"):
        parts = root_key.split(":", 3)
        return parts[3] if len(parts) == 4 else root_key
    return root_key


def _workspace_root_matches(root_key: str, target_root: str) -> bool:
    candidate = _extract_root_candidate(root_key)
    target = str(target_root or "").strip()
    if not candidate or not target:
        return False
    is_uri = "://" in candidate or candidate.startswith("file:")
    target_is_uri = "://" in target or target.startswith("file:")
    if is_uri or target_is_uri:
        norm_candidate = candidate.rstrip("/")
        norm_target = target.rstrip("/")
        return norm_candidate == norm_target or norm_candidate.startswith(norm_target + "/")
    try:
        cand_path = Path(os.path.normcase(str(Path(candidate).expanduser().resolve())))
        targ_path = Path(os.path.normcase(str(Path(target).expanduser().resolve())))
        return cand_path == targ_path or cand_path.is_relative_to(targ_path)
    except (OSError, ValueError):
        return os.path.normcase(candidate) == os.path.normcase(target)


async def cpp_compiler_configuration(language: str) -> tuple[list[str], list[str]]:
    compiler = shutil.which("g++" if language == "cpp" else "gcc") or shutil.which("clang++" if language == "cpp" else "clang")
    flags = ["-x", "c++" if language == "cpp" else "c", "-std=c++17" if language == "cpp" else "-std=c17"]
    if compiler is None:
        return flags, []
    process = await spawn_exec(compiler, "-E", "-x", "c++" if language == "cpp" else "c", "-", "-v",
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        env=sanitized_subprocess_env())
    _, stderr = await communicate(process, input_data=b"", timeout=15)
    output = stderr.decode("utf-8", errors="replace")
    if process.returncode:
        raise RuntimeError(f"C/C++ 编译器无法读取头文件路径：{output.strip()}")
    in_search_paths = False
    for line in output.splitlines():
        if line.strip() == "#include <...> search starts here:":
            in_search_paths = True
        elif line.strip() == "End of search list.":
            in_search_paths = False
        elif in_search_paths:
            flags.extend(["-isystem", str(Path(line.strip()).resolve())])
        elif line.startswith("Target: "):
            flags.append("--target=" + line.removeprefix("Target: ").strip())
    return flags, ["--query-driver=" + Path(compiler).as_posix()]


class EditorLanguageProcess:
    def __init__(self) -> None:
        self.process: asyncio.subprocess.Process | None = None

    async def spawn_interactive(self, argv, *, container_argv=None, **kwargs):
        env = sanitized_subprocess_env({"ELECTRON_RUN_AS_NODE": "1"})
        self.process = await spawn_exec(*argv, env=env, **kwargs)
        return self.process

    async def terminate(self, process):
        return await terminate_process_tree(process)

    async def cleanup(self):
        return self.process is None or await self.terminate(self.process)

    def map_path_to_sandbox(self, path):
        return path

    def map_path_from_sandbox(self, path):
        return path


class EditorLanguageStateError(RuntimeError):
    """The renderer retired or superseded this document snapshot."""


class EditorLanguageUnavailableError(RuntimeError):
    """The configured language server binary or runtime is not installed/available."""


class EditorLanguageStoppedError(RuntimeError):
    """An active editor language request was interrupted by a settings disable or explicit server stop."""

    def __init__(self, reason: str, message: str) -> None:
        super().__init__(message)
        self.reason = reason


@dataclass
class EditorDocumentState:
    document_id: str
    snapshot_revision: int
    model_version: int
    path: str


@dataclass
class _PendingApplyEdit:
    apply_edit_id: str
    window_instance_id: str
    client_id: str
    future: asyncio.Future[dict[str, Any]]


class EditorLanguageServers:
    def __init__(self):
        self.clients: dict[tuple[str, str, str, str], LSPClient] = {}
        self.locks: dict[tuple[str, str, str, str], asyncio.Lock] = {}
        self.documents: dict[tuple[str, str, str, str], dict[str, EditorDocumentState]] = {}
        self.closed_clients: set[tuple[str, str]] = set()
        self.closed_documents: set[tuple[str, str, str]] = set()
        self.closed_windows: set[str] = set()
        self.window_bindings: dict[str, tuple[str, str]] = {}
        self.operations: dict[tuple[str, str, str, str], tuple[asyncio.Task[Any], set[str]]] = {}
        self._stop_reasons: dict[asyncio.Task[Any], tuple[str, str]] = {}
        self._client_epochs: dict[tuple[str, str, str, str], int] = {}
        self._document_epochs: dict[tuple[str, str, str, str], dict[str, int]] = {}
        self._pending_apply_edits: dict[str, _PendingApplyEdit] = {}

    def register_apply_edit(
        self, *, window_instance_id: str, client_id: str
    ) -> tuple[str, asyncio.Future[dict[str, Any]]]:
        apply_edit_id = uuid4().hex
        loop = asyncio.get_running_loop()
        future: asyncio.Future[dict[str, Any]] = loop.create_future()
        self._pending_apply_edits[apply_edit_id] = _PendingApplyEdit(
            apply_edit_id=apply_edit_id,
            window_instance_id=window_instance_id,
            client_id=client_id,
            future=future,
        )
        return apply_edit_id, future

    def resolve_apply_edit(
        self,
        *,
        window_instance_id: str,
        client_id: str,
        apply_edit_id: str,
        applied: bool,
        failure_reason: str | None = None,
        documents: list[dict[str, Any]] | None = None,
    ) -> bool:
        pending = self._pending_apply_edits.get(apply_edit_id)
        if pending is None:
            return False
        if pending.window_instance_id != window_instance_id or pending.client_id != client_id:
            return False
        if pending.future.done():
            return False
        payload: dict[str, Any] = {"applied": bool(applied)}
        if failure_reason:
            payload["failureReason"] = failure_reason
        if documents is not None:
            payload["documents"] = documents
        pending.future.set_result(payload)
        return True

    def cancel_apply_edit(self, apply_edit_id: str, reason: str = "Client cancelled workspace edit") -> None:
        pending = self._pending_apply_edits.pop(apply_edit_id, None)
        if pending is not None and not pending.future.done():
            pending.future.set_result({"applied": False, "failureReason": reason})

    def _cancel_pending_apply_edits(
        self,
        *,
        window_instance_id: str,
        client_id: str | None = None,
        reason: str = "Client cancelled workspace edit",
    ) -> None:
        for edit_id, pending in list(self._pending_apply_edits.items()):
            if pending.window_instance_id != window_instance_id:
                continue
            if client_id is not None and pending.client_id != client_id:
                continue
            self.cancel_apply_edit(edit_id, reason)

    def bind_browser_window(self, instance_id: str, owner_id: str, binding_token: str) -> bool:
        bound = self.window_bindings.get(instance_id)
        if bound is None:
            self.window_bindings[instance_id] = (owner_id, binding_token)
            return True
        return bound[0] == owner_id and hmac.compare_digest(bound[1], binding_token)

    @staticmethod
    def _path_key(path):
        if path.startswith("file:"):
            from backend.workspace.executor_paths import ExecutorPath
            return ExecutorPath.parse(path)._identity()
        return os.path.normcase(path)

    def _check_snapshot(self, key, documents, snapshot_revision):
        if key[0] in self.closed_windows:
            raise EditorLanguageStateError("The editor window was closed.")
        if key[:2] in self.closed_clients:
            raise EditorLanguageStateError("The editor language client was released.")
        owned = self.documents.get(key, {})
        for document in documents:
            if (*key[:2], document["document_id"]) in self.closed_documents:
                raise EditorLanguageStateError("The editor document was closed.")
            previous = owned.get(self._path_key(document["path"]))
            if previous is not None and (snapshot_revision < previous.snapshot_revision
                    or previous.document_id == document["document_id"] and document["model_version"] < previous.model_version):
                raise EditorLanguageStateError("The editor document snapshot was superseded.")

    async def _await_document_operation(self, key, documents, snapshot_revision, operation: Callable[[], Coroutine[Any, Any, Any]]):
        self._check_snapshot(key, documents, snapshot_revision)
        task = asyncio.create_task(operation())
        self.operations[key] = (task, {document["document_id"] for document in documents})
        try:
            return await task
        except asyncio.CancelledError:
            # Lifecycle cancellation has a concrete 409 receipt. Settings disable /
            # explicit stop produces a controlled result instead of bubbling raw cancellation.
            self._check_snapshot(key, documents, snapshot_revision)
            stopped = self._stop_reasons.pop(task, None)
            if stopped is not None:
                raise EditorLanguageStoppedError(stopped[0], stopped[1]) from None
            raise
        finally:
            self._stop_reasons.pop(task, None)
            if self.operations.get(key, (None,))[0] is task:
                self.operations.pop(key, None)

    def _cancel_document_operations(self, owner, document_ids: set[str] | None = None):
        for key, (task, dependencies) in self.operations.items():
            if key[:2] == owner and (document_ids is None or dependencies & document_ids):
                task.cancel()

    async def request(
        self,
        root: Path,
        language: str,
        method: str,
        documents: list[dict],
        params: dict,
        *,
        window_instance_id: str,
        client_id: str,
        snapshot_revision: int,
        executor=None,
        server_spec=None,
        check_enabled: Callable[[], tuple[bool, str | None]] | None = None,
        apply_edit_handler: Callable[[dict[str, Any]], Any] | None = None,
    ) -> dict:
        root_key = str(root)
        if executor is not None:
            from backend.workspace.executor_service import executor_registration_id
            root_key = f"executor:{executor_registration_id(executor.context)}:{executor.context.conversation_id}:{root}"
        server_language = normalize_editor_server_language(language)
        key = (window_instance_id, client_id, root_key, server_language)
        self._check_snapshot(key, documents, snapshot_revision)
        async with self.locks.setdefault(key, asyncio.Lock()):
            self._check_snapshot(key, documents, snapshot_revision)
            if check_enabled is not None:
                enabled, disabled_reason = check_enabled()
                if not enabled:
                    raise EditorLanguageStoppedError(
                        disabled_reason or "global_disabled",
                        "Code navigation is disabled.",
                    )
            client = self.clients.get(key)
            changed_launch = (executor is not None and client is not None
                and (client.server_spec != server_spec or client.execution_sandbox != executor.scope.process_sandbox_context()))
            if client is None or not client.is_running() or changed_launch:
                if client is not None:
                    await client.stop()
                self._check_snapshot(key, documents, snapshot_revision)
                if executor is None:
                    resolved = resolve_editor_language_server_binary(server_language, workspace_root=root)
                    backend_kind = str(resolved.get("backend_kind") or "lsp")
                    server_id = str(resolved.get("server_id") or "")
                    if resolved.get("custom") or server_language in _BUILTIN_SYSTEM_LSP_SERVERS:
                        command = resolved["command"]
                        if not command:
                            label = resolved.get("server_id") or server_language
                            raise EditorLanguageUnavailableError(
                                f"语言服务 {label}（{server_language}）不可用或未在 PATH 中安装。"
                            )
                        args = list(resolved.get("args") or ())
                        initialization_options = resolved.get("initialization_options")
                        configured_settings = dict(resolved.get("settings") or {})
                    elif server_language in {"c", "cpp"}:
                        command = resolved["command"]
                        if not command:
                            raise EditorLanguageUnavailableError(
                                "C/C++ 语言服务尚未准备，请运行 desktop 的 npm run clangd:prepare。"
                            )
                        flags, driver_args = await self._await_document_operation(key, documents, snapshot_revision, lambda: cpp_compiler_configuration(server_language))
                        # Requests are serialized by this client. Let clangd finish
                        # its current document parse before handling completion;
                        # otherwise a new include can return an empty symbol list.
                        args = ["--sync", "--use-dirty-headers", "--background-index", "--clang-tidy", "--completion-parse=always", "--completion-style=detailed", "--header-insertion=never", *driver_args]
                        initialization_options = {"fallbackFlags": flags}
                        configured_settings = {}
                    else:
                        command = resolved["command"]
                        entry_path = resolved["entry_path"]
                        if not command or not entry_path:
                            raise EditorLanguageUnavailableError(
                                "内置语言服务尚未安装，请在 desktop/language-services 运行 npm ci 后重启。"
                            )
                        args = [str(entry_path), "--stdio"]
                        initialization_options = None
                        configured_settings = None
                    self._check_snapshot(key, documents, snapshot_revision)
                    if backend_kind == "tsserver":
                        client = TSServerClient(
                            command,
                            args,
                            str(root),
                            sandbox_runner=EditorLanguageProcess(),
                            initialization_options=initialization_options,
                        )
                    else:
                        client = LSPClient(
                            command,
                            args,
                            str(root),
                            sandbox_runner=EditorLanguageProcess(),
                            initialization_options=initialization_options,
                        )
                    settings = (
                        configured_settings
                        if configured_settings is not None
                        else {
                            "python": {
                                "analysis": {
                                    "diagnosticMode": "openFilesOnly",
                                    "typeCheckingMode": "basic",
                                }
                            }
                        }
                        if server_language == "python"
                        else {
                            "yaml": {
                                "validate": True,
                                "hover": True,
                                "completion": True,
                                "format": {"enable": True},
                                "schemaStore": {"enable": False},
                            }
                        }
                        if server_language == "yaml" else {}
                    )
                else:
                    from backend.lsp.executor_editor import ExecutorEditorLSPClient
                    client = ExecutorEditorLSPClient(executor, server_spec)
                    server_id = PureWindowsPath(server_spec.argv[0]).stem
                    settings = server_spec.settings if server_spec.settings is not None else (
                        {"python": {"analysis": {"diagnosticMode": "openFilesOnly", "typeCheckingMode": "basic"}}}
                        if server_language == "python" else
                        {"yaml": {"validate": True, "hover": True, "completion": True, "format": {"enable": True}, "schemaStore": {"enable": False}}}
                        if server_language == "yaml" else {})
                self.clients[key] = client
                client.settings = settings

                async def start_client():
                    try:
                        await client.start()
                        _set_reference_type_order(client.capabilities, server_id)
                    except BaseException:
                        # LSPClient.start reports whether its runner completed
                        # cleanup. Retain unconfirmed launches for release/retry.
                        if getattr(client, "startup_cleanup_pending", True) is False:
                            self.clients.pop(key, None)
                        raise

                await self._await_document_operation(key, documents, snapshot_revision, start_client)
                await client._send_notification("workspace/didChangeConfiguration", {"settings": settings})
            # A close can arrive while startup is awaiting the server. Retire
            # that snapshot before publishing any didOpen/didChange message.
            self._check_snapshot(key, documents, snapshot_revision)
            owned = self.documents.setdefault(key, {})
            primary_doc = documents[0]
            primary_path_key = self._path_key(primary_doc["path"])
            primary_prev = owned.get(primary_path_key)
            primary_was_open = (
                primary_prev is not None and primary_prev.document_id == primary_doc["document_id"]
            )
            dependency_changed = False
            synced_paths: set[str] = set()
            # The requested document is first. Publish its dirty dependencies
            # before asking a synchronous server to parse that document.
            for document in [*documents[1:], primary_doc]:
                self._check_snapshot(key, documents, snapshot_revision)
                path_key = self._path_key(document["path"])
                previous = owned.get(path_key)
                replaced_document = previous is not None and previous.document_id != document["document_id"]
                if replaced_document:
                    self.closed_documents.add((*key[:2], previous.document_id))
                    await client.close_file(previous.path)
                owned[path_key] = EditorDocumentState(
                    document["document_id"], snapshot_revision, document["model_version"], document["path"],
                )
                synced = await self._await_document_operation(key, documents, snapshot_revision,
                    lambda: client._sync_file(document["path"], document["content"], document.get("language"),
                        **({"model_version": document["model_version"]} if executor is not None else {})))
                if path_key != primary_path_key and (previous is None or replaced_document or bool(synced)):
                    dependency_changed = True
                if previous is None or replaced_document or bool(synced):
                    synced_paths.add(path_key)
            primary_synced = primary_path_key in synced_paths
            if dependency_changed:
                self._client_epochs[key] = self._client_epochs.get(key, 0) + 1
            current_epoch = self._client_epochs.get(key, 0)
            doc_epochs = self._document_epochs.setdefault(key, {})
            for synced_key in synced_paths:
                doc_epochs[synced_key] = current_epoch
            if (
                primary_was_open
                and not primary_synced
                and (dependency_changed or doc_epochs.get(primary_path_key, 0) < current_epoch)
                and hasattr(client, "refresh_open_file")
            ):
                await self._await_document_operation(
                    key,
                    documents,
                    snapshot_revision,
                    lambda: client.refresh_open_file(
                        primary_doc["path"],
                        primary_doc["content"],
                        primary_doc.get("language"),
                    ),
                )
            doc_epochs[primary_path_key] = current_epoch
            self._check_snapshot(key, documents, snapshot_revision)
            collected_applied_edits: list[dict[str, Any]] = []
            response_status = "success"
            if method == "diagnostics":
                path = documents[0]["path"]
                expected = client._opened_files[path][0]

                async def current_diagnostics():
                    while True:
                        client.diagnostics_changed.clear()
                        snapshot = client.diagnostics.get(self._path_key(path))
                        # LSP versions are optional; YAML publishes unversioned
                        # results. didChange clears its previous document result.
                        if snapshot and snapshot.get("version", expected) == expected:
                            return snapshot["diagnostics"]
                        await client.diagnostics_changed.wait()

                result = await self._await_document_operation(key, documents, snapshot_revision, lambda: asyncio.wait_for(current_diagnostics(), 15))
            elif method == "formatting" and language == "python" and executor is None:
                async def format_python():
                    process = await spawn_exec(
                        sys.executable, "-m", "ruff", "format", "--stdin-filename", documents[0]["path"], "-",
                        cwd=root, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                    )
                    stdout, stderr = await communicate(process, input_data=documents[0]["content"].encode("utf-8"), timeout=15)
                    if process.returncode:
                        raise RuntimeError(stderr.decode("utf-8", errors="replace").strip())
                    return {"text": stdout.decode("utf-8")}
                result = await self._await_document_operation(key, documents, snapshot_revision, format_python)
            elif method == "codeAction" and not client.capabilities.get("codeActionProvider"):
                result = []
            elif method == "codeActionResolve":
                code_action_cap = client.capabilities.get("codeActionProvider")
                supports_resolve = isinstance(code_action_cap, dict) and bool(code_action_cap.get("resolveProvider"))
                if supports_resolve:
                    result = await self._await_document_operation(
                        key,
                        documents,
                        snapshot_revision,
                        lambda: client._send_request("codeAction/resolve", params),
                    )
                else:
                    result = dict(params)
            elif method == "executeCommand":
                exec_cap = client.capabilities.get("executeCommandProvider")
                if not exec_cap:
                    raise RuntimeError("Language server does not support workspace/executeCommand")
                if isinstance(exec_cap, dict):
                    advertised = exec_cap.get("commands")
                    if isinstance(advertised, list) and advertised and params.get("command") not in advertised:
                        raise RuntimeError(f"Language server does not advertise command: {params.get('command')}")

                async def _handle_apply_edit(apply_params: dict[str, Any]) -> dict[str, Any]:
                    edit = apply_params.get("edit") if isinstance(apply_params, dict) else None
                    ok, reason = self._validate_server_workspace_edit(
                        client, root, edit, executor=executor
                    )
                    if not ok:
                        return {"applied": False, "failureReason": reason or "Invalid workspace edit"}
                    if apply_edit_handler is None:
                        return {
                            "applied": False,
                            "failureReason": "Client cannot acknowledge workspace/applyEdit interactively in this request",
                        }
                    entry: dict[str, Any] = {"edit": edit}
                    label = apply_params.get("label")
                    if isinstance(label, str) and label:
                        entry["label"] = label
                    current_versions = [
                        {
                            "uri": client._path_to_uri(document["path"]),
                            "document_id": document["document_id"],
                            "lsp_version": client._opened_files[document["path"]][0],
                            "model_version": document["model_version"],
                        }
                        for document in documents
                        if document["path"] in client._opened_files
                    ]
                    target_hashes = (
                        self._closed_target_file_hashes(client, root, documents, [edit])
                        if executor is None
                        else {}
                    )
                    try:
                        raw_ack = apply_edit_handler(
                            {
                                "edit": edit,
                                "label": entry.get("label"),
                                "document_versions": current_versions,
                                "target_file_hashes": target_hashes,
                            }
                        )
                        if asyncio.iscoroutine(raw_ack) or isinstance(raw_ack, asyncio.Future):
                            raw_ack = await raw_ack
                    except asyncio.CancelledError:
                        return {"applied": False, "failureReason": "Client cancelled workspace edit"}
                    except Exception as exc:
                        return {"applied": False, "failureReason": str(exc) or "Failed to apply workspace edit"}
                    ack = raw_ack if isinstance(raw_ack, dict) else {"applied": bool(raw_ack)}
                    if not bool(ack.get("applied", False)):
                        failure = ack.get("failureReason") or ack.get("failure_reason")
                        result_payload: dict[str, Any] = {"applied": False}
                        if isinstance(failure, str) and failure:
                            result_payload["failureReason"] = failure
                        return result_payload
                    updated_docs = ack.get("documents")
                    if isinstance(updated_docs, list):
                        owned_docs = self.documents.get(key, {})
                        for updated in updated_docs:
                            if not isinstance(updated, dict):
                                continue
                            u_path = updated.get("path")
                            u_content = updated.get("content")
                            if not isinstance(u_path, str) or not isinstance(u_content, str):
                                continue
                            resolved_u_path = (
                                str((root / u_path).resolve())
                                if executor is None and not os.path.isabs(u_path)
                                else u_path
                            )
                            u_mv = updated.get("model_version")
                            if resolved_u_path in client._opened_files:
                                await client._sync_file(
                                    resolved_u_path,
                                    u_content,
                                    updated.get("language"),
                                    **(
                                        {"model_version": u_mv}
                                        if executor is not None and u_mv is not None
                                        else {}
                                    ),
                                )
                                if isinstance(u_mv, int) and u_mv >= 1:
                                    doc_state = owned_docs.get(resolved_u_path)
                                    if doc_state is not None and u_mv > doc_state.model_version:
                                        doc_state.model_version = u_mv
                                    for doc_item in documents:
                                        if doc_item["path"] == resolved_u_path and u_mv > doc_item["model_version"]:
                                            doc_item["model_version"] = u_mv
                    if executor is None and isinstance(edit, dict):
                        notify_watched = getattr(client, "notify_watched_files", None)
                        if callable(notify_watched):
                            watched_events: list[tuple[str, int]] = []
                            raw_doc_changes = edit.get("documentChanges")
                            if isinstance(raw_doc_changes, list):
                                for op in raw_doc_changes:
                                    if not isinstance(op, dict):
                                        continue
                                    op_kind = op.get("kind")
                                    if op_kind == "create" and isinstance(op.get("uri"), str):
                                        try:
                                            watched_events.append((_uri_to_path(op["uri"]), 1))
                                        except ValueError:
                                            pass
                                    elif op_kind == "delete" and isinstance(op.get("uri"), str):
                                        try:
                                            watched_events.append((_uri_to_path(op["uri"]), 3))
                                        except ValueError:
                                            pass
                                    elif op_kind == "rename":
                                        if isinstance(op.get("oldUri"), str):
                                            try:
                                                watched_events.append((_uri_to_path(op["oldUri"]), 3))
                                            except ValueError:
                                                pass
                                        if isinstance(op.get("newUri"), str):
                                            try:
                                                watched_events.append((_uri_to_path(op["newUri"]), 1))
                                            except ValueError:
                                                pass
                            if watched_events:
                                try:
                                    await notify_watched(watched_events)
                                except (OSError, ValueError, RuntimeError, LSPTransportClosed):
                                    pass
                    collected_applied_edits.append(entry)
                    return {"applied": True}

                previous_handler = (
                    client.set_apply_edit_handler(_handle_apply_edit)
                    if hasattr(client, "set_apply_edit_handler")
                    else None
                )
                try:
                    result = await self._await_document_operation(
                        key,
                        documents,
                        snapshot_revision,
                        lambda: client._send_request("workspace/executeCommand", params),
                    )
                finally:
                    if hasattr(client, "set_apply_edit_handler"):
                        client.set_apply_edit_handler(previous_handler)
            elif method == "documentHighlight" and not client.capabilities.get("documentHighlightProvider"):
                result = []
            elif method == "typeDefinition" and not client.capabilities.get("typeDefinitionProvider"):
                result = []
                response_status = "unsupported"
            elif method == "implementation" and not client.capabilities.get("implementationProvider"):
                result = []
                response_status = "unsupported"
            elif method == "definition" and client.capabilities and not client.capabilities.get("definitionProvider"):
                result = []
                response_status = "unsupported"
            elif method == "references":
                if client.capabilities and not _supports_references(client.capabilities):
                    result = []
                    response_status = "unsupported"
                elif isinstance(client, TSServerClient):
                    result = await self._await_document_operation(
                        key,
                        documents,
                        snapshot_revision,
                        lambda: client._send_request("textDocument/references", params),
                    )
                    response_status = await client.get_references_status(primary_doc["path"])
                else:
                    exec_cap = client.capabilities.get("executeCommandProvider")
                    advertised_cmds = (
                        exec_cap.get("commands")
                        if isinstance(exec_cap, dict) and isinstance(exec_cap.get("commands"), list)
                        else []
                    )
                    ts_refs: list[dict[str, Any]] | None = None
                    if server_language in {"typescript", "javascript"} and "typescript.tsserverRequest" in advertised_cmds:
                        pos = params.get("position") or {}
                        include_decl = bool((params.get("context") or {}).get("includeDeclaration", True))
                        try:
                            ts_resp = await self._await_document_operation(
                                key,
                                documents,
                                snapshot_revision,
                                lambda: client._send_request(
                                    "workspace/executeCommand",
                                    {
                                        "command": "typescript.tsserverRequest",
                                        "arguments": [
                                            "references",
                                            {
                                                "file": primary_doc["path"],
                                                "line": int(pos.get("line", 0)) + 1,
                                                "offset": int(pos.get("character", 0)) + 1,
                                            },
                                            {},
                                        ],
                                    },
                                ),
                            )
                            if isinstance(ts_resp, dict) and isinstance(ts_resp.get("body"), dict):
                                ts_refs = map_tsserver_references_to_lsp(
                                    ts_resp["body"].get("refs"),
                                    include_declaration=include_decl,
                                )
                                try:
                                    info_resp = await asyncio.wait_for(
                                        client._send_request(
                                            "workspace/executeCommand",
                                            {
                                                "command": "typescript.tsserverRequest",
                                                "arguments": [
                                                    "projectInfo",
                                                    {"file": primary_doc["path"], "needFileNameList": False},
                                                ],
                                            },
                                        ),
                                        timeout=0.5,
                                    )
                                    if isinstance(info_resp, dict) and is_tsserver_project_unconfigured(info_resp.get("body")):
                                        response_status = "unconfigured"
                                except Exception:
                                    pass
                        except Exception:
                            ts_refs = None
                    if ts_refs is not None:
                        result = ts_refs
                    else:
                        result = await self._await_document_operation(
                            key,
                            documents,
                            snapshot_revision,
                            lambda: client._send_request("textDocument/references", params),
                        )
            elif method == "inlayHint" and not client.capabilities.get("inlayHintProvider"):
                result = []
            elif method == "workspaceSymbol":
                if not client.capabilities.get("workspaceSymbolProvider"):
                    result = []
                else:
                    result = await self._await_document_operation(
                        key,
                        documents,
                        snapshot_revision,
                        lambda: client._send_request("workspace/symbol", params),
                    )
            elif method == "semanticTokens":
                provider = client.capabilities.get("semanticTokensProvider")
                supports_full = isinstance(provider, dict) and bool(provider.get("full"))
                if not supports_full:
                    result = None
                else:
                    raw = await self._await_document_operation(
                        key,
                        documents,
                        snapshot_revision,
                        lambda: client._send_request("textDocument/semanticTokens/full", params),
                    )
                    result = _remap_semantic_tokens(raw, provider.get("legend"))
            else:
                result = await self._await_document_operation(key, documents, snapshot_revision, lambda: client._send_request(f"textDocument/{method}", params))
            self._check_snapshot(key, documents, snapshot_revision)
            response: dict[str, Any] = {
                "result": result,
                "capabilities": client.capabilities,
                "snapshot_revision": snapshot_revision,
                "status": response_status,
            }
            if method in {"codeAction", "codeActionResolve", "executeCommand", "rename"}:
                # didChange/refresh versions belong to the LSP connection, not
                # Monaco. Keep the exact current mapping while this request's
                # snapshot is still protected by the language-client lock.
                response["document_versions"] = [
                    {"uri": client._path_to_uri(document["path"]), "document_id": document["document_id"],
                     "lsp_version": client._opened_files[document["path"]][0], "model_version": document["model_version"]}
                    for document in documents if document["path"] in client._opened_files
                ]
            if method == "executeCommand":
                response["applied_edits"] = collected_applied_edits
                if apply_edit_handler is not None:
                    response["applied_edits_acknowledged"] = True
            if method in {"rename", "codeAction", "codeActionResolve", "executeCommand"} and executor is None:
                hash_source = (
                    [entry["edit"] for entry in collected_applied_edits]
                    if method == "executeCommand"
                    else result
                )
                target_file_hashes = self._closed_target_file_hashes(
                    client, root, documents, hash_source
                )
                if target_file_hashes:
                    response["target_file_hashes"] = target_file_hashes
            return response

    def _uri_within_workspace(
        self,
        client: Any,
        root: Path | str,
        uri: str,
        *,
        executor: Any = None,
    ) -> tuple[bool, str | None]:
        if not isinstance(uri, str) or not uri.startswith("file:"):
            return False, None
        if executor is not None:
            try:
                from backend.workspace.executor_paths import ExecutorPath

                candidate = ExecutorPath.parse(uri)
                root_path = ExecutorPath.parse(str(root))
                cand_id = candidate._identity()
                root_id = root_path._identity()
                if cand_id == root_id or cand_id.startswith(root_id.rstrip("/") + "/"):
                    return True, candidate.uri
                return False, None
            except Exception:
                return False, None
        try:
            raw_path = _uri_to_path(uri)
            runner = getattr(client, "_sandbox_runner", None)
            if runner is not None and hasattr(runner, "unmap_path_from_sandbox"):
                raw_path = runner.unmap_path_from_sandbox(raw_path)
            target = Path(raw_path).resolve()
            resolved_root = Path(root).resolve()
            target.relative_to(resolved_root)
            return True, str(target)
        except (OSError, ValueError):
            return False, None

    def _validate_server_workspace_edit(
        self,
        client: Any,
        root: Path | str,
        edit: Any,
        *,
        executor: Any = None,
    ) -> tuple[bool, str | None]:
        if not isinstance(edit, dict):
            return False, "WorkspaceEdit must be an object"
        opened_versions = {
            self._path_key(path): state[0]
            for path, state in getattr(client, "_opened_files", {}).items()
        }
        if "documentChanges" in edit and edit["documentChanges"] is not None:
            doc_changes = edit["documentChanges"]
            if not isinstance(doc_changes, list):
                return False, "documentChanges must be an array"
            for entry in doc_changes:
                if not isinstance(entry, dict):
                    return False, "documentChanges entry must be an object"
                kind = entry.get("kind")
                if kind is not None:
                    if kind in {"create", "delete"}:
                        ok, _ = self._uri_within_workspace(client, root, entry.get("uri", ""), executor=executor)
                        if not ok:
                            return False, f"Resource {kind} URI is outside the workspace"
                    elif kind == "rename":
                        ok_old, _ = self._uri_within_workspace(client, root, entry.get("oldUri", ""), executor=executor)
                        ok_new, _ = self._uri_within_workspace(client, root, entry.get("newUri", ""), executor=executor)
                        if not (ok_old and ok_new):
                            return False, "Resource rename URI is outside the workspace"
                    else:
                        return False, f"Unsupported resource operation kind: {kind}"
                else:
                    text_doc = entry.get("textDocument")
                    edits = entry.get("edits")
                    if not isinstance(text_doc, dict) or not isinstance(edits, list):
                        return False, "Invalid TextDocumentEdit entry"
                    ok, resolved = self._uri_within_workspace(client, root, text_doc.get("uri", ""), executor=executor)
                    if not ok or resolved is None:
                        return False, "TextDocumentEdit URI is outside the workspace"
                    version = text_doc.get("version")
                    if version is not None:
                        if not isinstance(version, int) or isinstance(version, bool):
                            return False, "Invalid textDocument version"
                        expected_version = opened_versions.get(self._path_key(resolved))
                        if expected_version is None or expected_version != version:
                            return False, "Stale textDocument version in workspace/applyEdit"
            return True, None
        changes = edit.get("changes")
        if isinstance(changes, dict):
            for uri, edits in changes.items():
                if not isinstance(edits, list):
                    return False, "WorkspaceEdit changes entry must be a list"
                ok, _ = self._uri_within_workspace(client, root, uri, executor=executor)
                if not ok:
                    return False, "WorkspaceEdit URI is outside the workspace"
            return True, None
        return False, "WorkspaceEdit contains neither documentChanges nor changes"

    @classmethod
    def _collect_workspace_edit_uris(cls, payload: Any) -> list[str]:
        uris: list[str] = []
        if isinstance(payload, list):
            for item in payload:
                uris.extend(cls._collect_workspace_edit_uris(item))
            return uris
        if not isinstance(payload, dict):
            return uris
        if "edit" in payload and isinstance(payload["edit"], dict):
            uris.extend(cls._collect_workspace_edit_uris(payload["edit"]))
            return uris
        document_changes = payload.get("documentChanges")
        if isinstance(document_changes, list):
            for entry in document_changes:
                if not isinstance(entry, dict):
                    continue
                kind = entry.get("kind")
                if kind in {"create", "delete"}:
                    uri = entry.get("uri")
                    if isinstance(uri, str) and uri:
                        uris.append(uri)
                elif kind == "rename":
                    for key in ("oldUri", "newUri"):
                        uri = entry.get(key)
                        if isinstance(uri, str) and uri:
                            uris.append(uri)
                else:
                    uri = (entry.get("textDocument") or {}).get("uri")
                    if isinstance(uri, str) and uri:
                        uris.append(uri)
        else:
            changes = payload.get("changes")
            if isinstance(changes, dict):
                uris.extend(uri for uri in changes if isinstance(uri, str) and uri)
        return uris

    def _closed_target_file_hashes(
        self,
        client: Any,
        root: Path,
        documents: list[dict[str, Any]],
        result: Any,
    ) -> dict[str, str]:
        uris = self._collect_workspace_edit_uris(result)
        if not uris:
            return {}

        opened_keys = {self._path_key(document["path"]) for document in documents}
        opened_keys.update(self._path_key(path) for path in getattr(client, "_opened_files", {}))
        resolved_root = root.resolve()
        hashes: dict[str, str] = {}
        runner = getattr(client, "_sandbox_runner", None)
        for uri in dict.fromkeys(uris):
            try:
                raw_path = _uri_to_path(uri)
                if runner is not None and hasattr(runner, "unmap_path_from_sandbox"):
                    raw_path = runner.unmap_path_from_sandbox(raw_path)
                target = Path(raw_path).resolve()
                target.relative_to(resolved_root)
            except (OSError, ValueError):
                continue
            if self._path_key(str(target)) in opened_keys or not target.is_file():
                continue
            try:
                content = target.read_text(encoding="utf-8")
            except (OSError, UnicodeDecodeError):
                continue
            hashes[uri] = hashlib.sha256(content.encode("utf-8")).hexdigest()
        return hashes

    async def _stop_context(self, key):
        client = self.clients.get(key)
        if client is not None:
            await client.stop()
            self.clients.pop(key)
        self.documents.pop(key, None)
        self._client_epochs.pop(key, None)
        self._document_epochs.pop(key, None)

    async def close_documents(self, *, window_instance_id: str, client_id: str, document_ids: list[str]):
        owner = (window_instance_id, client_id)
        closed = set(document_ids)
        # This fence precedes the lock: queued requests and startup cannot
        # reopen a model whose onWillDispose has already reached this endpoint.
        self.closed_documents.update((*owner, document_id) for document_id in closed)
        self._cancel_document_operations(owner, closed)
        for key, lock in [(key, lock) for key, lock in self.locks.items() if key[:2] == owner]:
            async with lock:
                owned = self.documents.get(key, {})
                client = self.clients.get(key)
                closed_any = False
                for path, document in list(owned.items()):
                    if document.document_id in closed:
                        if client is not None and client.is_running():
                            await client.close_file(document.path)
                        owned.pop(path)
                        self._document_epochs.get(key, {}).pop(path, None)
                        closed_any = True
                if not owned:
                    await self._stop_context(key)
                elif closed_any:
                    self._client_epochs[key] = self._client_epochs.get(key, 0) + 1

    async def notify_file_changes(
        self,
        workspace_root: Path | str,
        path: Path | str,
        event_type: str = "modified",
    ) -> None:
        raw_root = str(workspace_root)
        raw_path = str(path)
        try:
            resolved_path = Path(raw_path).expanduser().resolve()
            resolved_root = Path(raw_root).expanduser().resolve()
            uri_root = resolved_root.as_uri()
            uri_path = resolved_path.as_uri()
        except (OSError, ValueError):
            resolved_path = None
            uri_root = ""
            uri_path = raw_path
        change_type = 1 if event_type == "created" else 3 if event_type == "deleted" else 2
        for key, lock in list(self.locks.items()):
            root_key = key[2]
            matches = _workspace_root_matches(root_key, raw_root) or (
                bool(uri_root) and _workspace_root_matches(root_key, uri_root)
            )
            if not matches:
                continue
            async with lock:
                client = self.clients.get(key)
                if client is None or not client.is_running():
                    continue
                self._client_epochs[key] = self._client_epochs.get(key, 0) + 1
                notify = getattr(client, "notify_watched_files", None)
                if not callable(notify):
                    continue
                target = uri_path if root_key.startswith("executor:") else (
                    str(resolved_path) if resolved_path is not None else raw_path
                )
                try:
                    await notify([(target, change_type)])
                except (OSError, ValueError, RuntimeError, LSPTransportClosed):
                    pass

    async def release_client(self, *, window_instance_id: str, client_id: str):
        owner = (window_instance_id, client_id)
        self.closed_clients.add(owner)
        self._cancel_pending_apply_edits(
            window_instance_id=window_instance_id,
            client_id=client_id,
            reason="Editor language client was released.",
        )
        self._cancel_document_operations(owner)
        failures = []
        for key, lock in [(key, lock) for key, lock in self.locks.items() if key[:2] == owner]:
            async with lock:
                try:
                    await self._stop_context(key)
                except (RuntimeError, OSError) as exc:
                    failures.append(str(exc))
                else:
                    self.locks.pop(key, None)
        if failures:
            raise RuntimeError("Editor language processes remain owned: " + "; ".join(failures))
        self.closed_documents = {entry for entry in self.closed_documents if entry[:2] != owner}

    async def release_window(self, window_instance_id: str):
        self.closed_windows.add(window_instance_id)
        self._cancel_pending_apply_edits(
            window_instance_id=window_instance_id,
            reason="Editor language window was released.",
        )
        owners = {key[:2] for key in self.locks if key[0] == window_instance_id}
        results = await asyncio.gather(*(self.release_client(window_instance_id=window, client_id=client) for window, client in owners), return_exceptions=True)
        failures = [str(result) for result in results if isinstance(result, BaseException)]
        if failures:
            raise RuntimeError("Editor language window cleanup failed: " + "; ".join(failures))

    def _key_matches_host(self, root_key: str, host_id: str) -> bool:
        normalized_host = str(host_id or "").strip() or "local"
        if normalized_host == "local":
            return not root_key.startswith("executor:")
        return root_key.startswith(f"executor:{normalized_host}:")

    def running_counts_by_server(self, *, host_id: str = "local") -> dict[str, int]:
        counts: dict[str, int] = {}
        for (_win, _client, root_key, language), client in list(self.clients.items()):
            if not self._key_matches_host(root_key, host_id):
                continue
            if client is not None and client.is_running():
                server_id = _server_id_for_language(language)
                counts[server_id] = counts.get(server_id, 0) + 1
        return counts

    def installed_servers_inventory(self, *, host_id: str = "local") -> list[dict[str, Any]]:
        normalized_host = str(host_id or "").strip() or "local"
        running_counts = self.running_counts_by_server(host_id=normalized_host)
        specs = (
            ("pyright", "Pyright", "python", ["Python"]),
            ("yaml-language-server", "YAML Language Server", "yaml", ["YAML"]),
            ("clangd", "clangd", "cpp", ["C", "C++"]),
            ("typescript-language-server", "TypeScript Language Server", "typescript", ["TypeScript", "JavaScript"]),
            ("gopls", "gopls", "go", ["Go"]),
            ("rust-analyzer", "rust-analyzer", "rust", ["Rust"]),
            ("jdtls", "Eclipse JDT.LS", "java", ["Java"]),
            ("kotlin-language-server", "Kotlin Language Server", "kotlin", ["Kotlin"]),
            ("sourcekit-lsp", "SourceKit-LSP", "swift", ["Swift"]),
            ("texlab", "TexLab", "latex", ["LaTeX"]),
        )
        inventory: list[dict[str, Any]] = []
        seen_server_ids: set[str] = set()
        if normalized_host != "local":
            for server_id, display_name, _probe_lang, languages in specs:
                running_count = running_counts.get(server_id, 0)
                if running_count == 0:
                    continue
                seen_server_ids.add(server_id)
                inventory.append({
                    "id": server_id,
                    "name": display_name,
                    "languages": languages,
                    "version": "",
                    "installed": True,
                    "status": "running",
                    "running_count": running_count,
                    "path": None,
                    "can_remove": False,
                })
            for server_id, running_count in running_counts.items():
                if server_id in seen_server_ids or running_count <= 0:
                    continue
                inventory.append({
                    "id": server_id,
                    "name": server_id,
                    "languages": [server_id],
                    "version": "",
                    "installed": True,
                    "status": "running",
                    "running_count": running_count,
                    "path": None,
                    "can_remove": False,
                })
            return inventory
        for server_id, display_name, probe_lang, languages in specs:
            resolved = resolve_editor_language_server_binary(probe_lang)
            running_count = running_counts.get(server_id, 0)
            installed = bool(resolved["installed"])
            if not installed and running_count == 0:
                continue
            seen_server_ids.add(server_id)
            status = "running" if running_count > 0 else "installed"
            inventory.append({
                "id": server_id,
                "name": display_name,
                "languages": languages,
                "version": str(resolved.get("version") or ""),
                "installed": installed,
                "status": status,
                "running_count": running_count,
                "path": resolved.get("entry_path"),
                "can_remove": bool(resolved.get("can_remove", False)),
            })
        return inventory

    def remove_user_managed_server(self, server_id: str) -> bool:
        """Remove a user-managed LSP installation under the user language-services root."""
        target = _user_managed_server_dir(server_id)
        if not target.exists() or target.is_symlink() or not _is_within_user_language_services(target):
            raise ValueError(f"Language server '{server_id}' is not a removable user-managed installation.")
        shutil.rmtree(target)
        return True

    def running_capabilities_for(
        self,
        *,
        workspace_root: Path | str,
        language: str,
        host_id: str = "local",
    ) -> dict[str, Any] | None:
        normalized_lang = normalize_editor_server_language(language)
        raw_root = str(workspace_root)
        for (_win, _client, root_key, client_lang), client in list(self.clients.items()):
            if client_lang != normalized_lang:
                continue
            if not self._key_matches_host(root_key, host_id):
                continue
            if not _workspace_root_matches(root_key, raw_root):
                continue
            if client is not None and client.is_running():
                return dict(client.capabilities or {})
        return None

    async def stop_matching(
        self,
        *,
        workspace_root: str | None = None,
        languages: set[str] | None = None,
        host_id: str | None = "local",
        reason: str = "server_stopped",
        message: str = "Editor language server was stopped.",
    ) -> int:
        """Stop active LSP servers matching host_id/workspace_root/languages without retiring open documents."""
        stopped = 0
        candidates = list(self.locks.items())
        for key, lock in candidates:
            _window_id, _client_id, root_key, language = key
            if host_id is not None and not self._key_matches_host(root_key, host_id):
                continue
            if languages is not None and language not in languages:
                continue
            if workspace_root is not None and not _workspace_root_matches(root_key, workspace_root):
                continue
            pending = self.operations.get(key)
            if pending is not None:
                task, _deps = pending
                self._stop_reasons[task] = (reason, message)
                task.cancel()
            async with lock:
                had_client = key in self.clients
                await self._stop_context(key)
                if had_client:
                    stopped += 1
        return stopped

    async def shutdown(self):
        owners = {key[:2] for key in self.locks}
        results = await asyncio.gather(*(self.release_client(window_instance_id=window, client_id=client) for window, client in owners), return_exceptions=True)
        failures = [str(result) for result in results if isinstance(result, BaseException)]
        if failures:
            raise RuntimeError("Editor language shutdown failed: " + "; ".join(failures))
        self.closed_clients.clear()
        self.closed_documents.clear()
        self.closed_windows.clear()


editor_language_servers = EditorLanguageServers()
