"""Explicitly configured dictation; provider compatibility is not availability."""
from __future__ import annotations

import asyncio
import json
import re
import time
from collections.abc import Sequence
from typing import Any, Literal

import httpx
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

from backend.api.i18n import bind_request_locale, get_current_locale, t_api
from backend.config import get_llm_settings_payload, load_config_layer_stack
from backend.services.llm_adapter_factory import build_provider_adapter
from backend.realtime.protocol import Version, voice_options
from backend.services.dictation_history import dictation_history

router = APIRouter(dependencies=[Depends(bind_request_locale)])
_transcribing_recordings: set[str] = set()
# These are observations from this backend run, not a promise that a remote
# service remains online. The UI shows the observation time explicitly.
_checks: dict[tuple[str, str, str], dict] = {}


def voice_service_status(provider: str = "", model: str = "", *, settings_data: dict | None = None, locale: str | None = None) -> dict:
    settings = get_llm_settings_payload(settings_data)
    selected = provider or settings["provider"]
    if selected not in {"openai", "anthropic", "custom"}:
        raise HTTPException(status_code=422, detail=t_api("voice.provider_required", locale=locale))
    section = settings[selected]
    wire = "anthropic" if selected == "anthropic" else section["wire_api"]
    compatible = wire in {"chat", "responses"}
    endpoint = section["base_url"]
    has_auth = section["has_api_key"] or any(key.lower() == "authorization" for key in section.get("headers", {}))
    configured = bool(endpoint) and (has_auth or (selected == "custom" and not section.get("auth_header")))
    if not compatible:
        reason_code = "voice.incompatible_messages_api"
    elif not configured:
        reason_code = "voice.provider_not_configured"
    elif not model.strip():
        reason_code = "voice.model_required"
    else:
        reason_code = "voice.ready_unverified"
    check = _checks.get((selected, endpoint, model.strip()))
    if check and compatible and configured:
        reason_code = "voice.last_check_ok" if check["ok"] else "voice.last_check_failed"
    reason = t_api(reason_code, locale=locale)
    return {
        "provider": selected, "label": section.get("display_name") or {"openai": "OpenAI", "anthropic": "Anthropic", "custom": t_api("voice.custom_provider_label", locale=locale)}[selected],
        "endpoint": endpoint, "compatible": compatible, "configured": configured,
        "can_attempt": compatible and configured and bool(model.strip()), "reason": reason, "reason_code": reason_code,
        "last_check": check,
    }


def _require_service(provider: str, model: str, settings_data: dict) -> dict:
    service = voice_service_status(provider, model, settings_data=settings_data)
    if not service["can_attempt"]:
        raise HTTPException(status_code=422, detail=service["reason"])
    return service


@router.get("/api/settings/voices")
def get_realtime_voices(version: Version | None = None):
    """Project the local realtime protocol into the desktop /settings/voices selector.

    Voice mode and language affect account recordings, which are not part of
    the local protocol. Only advertise voices we can actually start.
    """
    realtime = load_config_layer_stack().effective_config().get("realtime") or {}
    allowed, default = voice_options(version or realtime.get("version", "v2"))
    configured = realtime.get("voice")
    return {"selected": configured if configured in allowed else default,
            "voices": [{"voice": slug, "name": slug.capitalize()} for slug in allowed]}


@router.get("/api/voice/status")
def get_voice_status(provider: str = Query(""), model: str = Query("")):
    return voice_service_status(provider, model)


@router.get("/api/voice/recordings")
def list_voice_recordings():
    return {"recordings": dictation_history.list()}


@router.post("/api/voice/recordings")
async def save_voice_recording(
    audio: UploadFile = File(...), language: str = Form(""),
    duration_ms: int = Form(..., ge=0),
    status: Literal["saved", "cancelled", "interrupted"] = Form("saved"),
    conversation_id: str = Form(""), workspace_root: str = Form(""),
):
    data = await audio.read()
    if not data:
        raise HTTPException(status_code=422, detail=t_api("voice.empty_recording"))
    return dictation_history.create(data, mime_type=audio.content_type or "audio/webm", language=language,
        duration_ms=duration_ms, status=status, conversation_id=conversation_id, workspace_root=workspace_root)


_AUDIO_MIME_EXTENSIONS = {
    "audio/aac": "aac",
    "audio/flac": "flac",
    "audio/x-flac": "flac",
    "audio/m4a": "m4a",
    "audio/x-m4a": "m4a",
    "audio/mp3": "mp3",
    "audio/mpeg": "mp3",
    "audio/mp4": "mp4",
    "video/mp4": "mp4",
    "audio/ogg": "ogg",
    "application/ogg": "ogg",
    "audio/vnd.wave": "wav",
    "audio/wav": "wav",
    "audio/wave": "wav",
    "audio/x-wav": "wav",
    "audio/webm": "webm",
    "video/webm": "webm",
}


def _audio_extension_for_mime(mime_type: str, audio: bytes = b"") -> str:
    media = str(mime_type or "").split(";", 1)[0].strip().lower()
    if media in _AUDIO_MIME_EXTENSIONS:
        return _AUDIO_MIME_EXTENSIONS[media]
    if len(audio) >= 12 and audio[:4] == b"RIFF" and audio[8:12] == b"WAVE":
        return "wav"
    if audio.startswith(b"\x1a\x45\xdf\xa3"):
        return "webm"
    if len(audio) >= 8 and audio[4:8] == b"ftyp":
        return "mp4"
    if audio.startswith(b"OggS"):
        return "ogg"
    if audio.startswith(b"fLaC"):
        return "flac"
    return "bin"


def _recording_audio(recording_id: str) -> tuple[dict, bytes]:
    try:
        return dictation_history.read_audio(recording_id)
    except (KeyError, FileNotFoundError):
        raise HTTPException(status_code=404, detail=t_api("voice.recording_not_found_recent")) from None


@router.get("/api/voice/recordings/{recording_id}/audio")
def download_voice_recording(recording_id: str):
    record, audio = _recording_audio(recording_id)
    extension = _audio_extension_for_mime(record["mime_type"], audio)
    return Response(audio, media_type=record["mime_type"], headers={
        "Content-Disposition": f'attachment; filename="dictation-{record["id"]}.{extension}"',
        "Cache-Control": "no-store",
    })


@router.delete("/api/voice/recordings/{recording_id}")
def delete_voice_recording(recording_id: str):
    try:
        dictation_history.delete(recording_id)
    except KeyError:
        raise HTTPException(status_code=404, detail=t_api("voice.recording_deleted")) from None
    return {"deleted": recording_id}


MAX_DICTATION_DICTIONARY_ENTRIES = 200
MAX_DICTATION_ENTRY_CHARS = 120
MAX_DICTATION_PROMPT_CHARS = 800
_CAMEL_BOUNDARY_RE = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
_TOKEN_SPLIT_RE = re.compile(r"[\s_\-]+")


def _normalize_dictation_dictionary(entries: Sequence[str]) -> list[str]:
    normalized: list[str] = []
    seen: set[str] = set()
    for raw in entries:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip()
        if not cleaned:
            continue
        if len(cleaned) > MAX_DICTATION_ENTRY_CHARS:
            cleaned = cleaned[:MAX_DICTATION_ENTRY_CHARS].strip()
        if not cleaned:
            continue
        key = cleaned.casefold()
        if key in seen:
            continue
        seen.add(key)
        normalized.append(cleaned)
        if len(normalized) >= MAX_DICTATION_DICTIONARY_ENTRIES:
            break
    return normalized


def _build_dictation_prompt(entries: Sequence[str], *, max_chars: int = MAX_DICTATION_PROMPT_CHARS) -> str:
    kept: list[str] = []
    used = 0
    for entry in entries:
        extra = len(entry) + (1 if kept else 0)
        if used + extra > max_chars:
            break
        kept.append(entry)
        used += extra
    return "\n".join(kept)


def _dictation_entry_pattern(entry: str) -> str:
    variants: list[str] = [re.escape(entry)]
    # Support spoken spacing/casing for camelCase, kebab-case, snake_case, and dotted code tokens.
    parts: list[str] = []
    for chunk in _TOKEN_SPLIT_RE.split(entry):
        if not chunk:
            continue
        subparts = [p for p in _CAMEL_BOUNDARY_RE.split(chunk) if p]
        parts.extend(subparts or [chunk])
    if len(parts) > 1:
        relaxed = r"[\s_\-]*".join(re.escape(part) for part in parts)
        if relaxed not in variants:
            variants.append(relaxed)
    if "." in entry:
        dot_parts = [p for p in entry.split(".") if p]
        if len(dot_parts) > 1:
            dot_segments: list[str] = []
            for seg in dot_parts:
                seg_parts: list[str] = []
                for chunk in _TOKEN_SPLIT_RE.split(seg):
                    if not chunk:
                        continue
                    seg_parts.extend([s for s in _CAMEL_BOUNDARY_RE.split(chunk) if s] or [chunk])
                dot_segments.append(r"[\s_\-]*".join(re.escape(sub) for sub in (seg_parts or [seg])))
            dot_relaxed = r"\s*\.\s*".join(dot_segments)
            if dot_relaxed not in variants:
                variants.append(dot_relaxed)
    body = "|".join(variants)
    prefix = r"(?<![A-Za-z0-9_])" if entry[0].isascii() and (entry[0].isalnum() or entry[0] == "_") else ""
    suffix = r"(?![A-Za-z0-9_])" if entry[-1].isascii() and (entry[-1].isalnum() or entry[-1] == "_") else ""
    return f"{prefix}(?:{body}){suffix}"


def apply_dictation_dictionary(text: str, entries: Sequence[str]) -> str:
    if not text or not entries:
        return text
    ordered = sorted(entries, key=len, reverse=True)
    groups: list[str] = []
    replacements: dict[str, str] = {}
    for index, entry in enumerate(ordered):
        group_name = f"d{index}"
        groups.append(f"(?P<{group_name}>{_dictation_entry_pattern(entry)})")
        replacements[group_name] = entry
    pattern = re.compile("|".join(groups), re.IGNORECASE)

    def _replace(match: re.Match[str]) -> str:
        group = match.lastgroup
        return replacements[group] if group is not None else match.group(0)

    return pattern.sub(_replace, text)


class RecordingTranscriptionRequest(BaseModel):
    provider: Literal["", "openai", "anthropic", "custom"] = ""
    model: str = Field(min_length=1, max_length=200)
    expected_endpoint: str
    dictionary: list[str] = Field(default_factory=list, max_length=MAX_DICTATION_DICTIONARY_ENTRIES)


@router.post("/api/voice/recordings/{recording_id}/transcribe")
async def transcribe_voice_recording(recording_id: str, request: RecordingTranscriptionRequest):
    request_locale = get_current_locale()
    record, audio = _recording_audio(recording_id)
    settings_data = load_config_layer_stack().effective_config()
    service = _require_service(request.provider, request.model, settings_data)
    if service["endpoint"] != request.expected_endpoint:
        raise HTTPException(status_code=409, detail=t_api("voice.endpoint_changed", locale=request_locale))
    if recording_id in _transcribing_recordings:
        raise HTTPException(status_code=409, detail=t_api("voice.recording_transcribing", locale=request_locale))
    extension = _audio_extension_for_mime(record["mime_type"], audio)

    async def transcribe():
        if recording_id in _transcribing_recordings:
            yield json.dumps({"error": t_api("voice.recording_transcribing", locale=request_locale)}, ensure_ascii=False)
            return
        adapter = build_provider_adapter(service["provider"], model_override=request.model, settings_snapshot=settings_data)
        _transcribing_recordings.add(recording_id)
        try:
            normalized_dictionary = _normalize_dictation_dictionary(request.dictionary)
            text = await adapter.transcribe_audio(
                audio,
                filename="recording." + extension,
                model=request.model,
                language=record["language"],
                prompt=_build_dictation_prompt(normalized_dictionary),
            )
            text = apply_dictation_dictionary(text, normalized_dictionary)
            dictation_history.update(recording_id, text=text, status="completed", error="")
            _checks[(service["provider"], service["endpoint"], request.model)] = {"ok": True, "at": time.time(), "error": ""}
            yield json.dumps({"text": text}, ensure_ascii=False)
        except asyncio.CancelledError:
            dictation_history.update(recording_id, status="interrupted")
            raise
        except (ValueError, NotImplementedError, httpx.HTTPError) as exc:
            dictation_history.update(recording_id, status="failed", error=str(exc))
            _checks[(service["provider"], service["endpoint"], request.model)] = {"ok": False, "at": time.time(), "error": str(exc)}
            yield json.dumps({"error": str(exc)}, ensure_ascii=False)
        finally:
            _transcribing_recordings.discard(recording_id)
            await adapter.aclose()

    return StreamingResponse(transcribe(), media_type="application/json", headers={"Cache-Control": "no-store"})


class RealtimeStopRequest(BaseModel):
    conversationId: str | None = None
    threadId: str | None = None
    conversation_id: str | None = None
    thread_id: str | None = None
    sessionId: str | None = None
    session_id: str | None = None
    reason: str | None = None


@router.post("/api/realtime/stop")
async def stop_realtime_session(payload: RealtimeStopRequest | None = None):
    """Idempotently stop active realtime voice session(s) for window close / host disconnect."""
    from backend.api import _state

    body = payload or RealtimeStopRequest()
    tid = str(body.threadId or body.conversationId or body.thread_id or body.conversation_id or "").strip()
    session_id = str(body.sessionId or body.session_id or "").strip()
    reason = str(body.reason or "client_stop").strip() or "client_stop"

    stopped_thread_ids: list[str] = []
    targets: list[tuple[Any, Any]] = []

    def _collect_owner(owner: Any) -> None:
        rt = getattr(owner, "realtime_runtime", None)
        if rt is None:
            return
        owner_tid = str(getattr(owner, "conversation_id", "") or "").strip()
        if tid and owner_tid != tid:
            return
        if not tid and session_id:
            rt_session = str(getattr(rt, "session_id", "") or "").strip()
            if rt_session and rt_session != session_id:
                return
        targets.append((owner, rt))

    ws_manager = getattr(_state, "ws_manager", None)
    execution_contexts = getattr(ws_manager, "execution_contexts", None) if ws_manager is not None else None
    if execution_contexts is not None:
        for runtime_owner in execution_contexts.thread_runtimes():
            _collect_owner(runtime_owner)

    bootstrap = getattr(_state, "bootstrap", None)
    app_server = getattr(bootstrap, "app_server", None) if bootstrap is not None else None
    if app_server is not None:
        app_runtimes = getattr(app_server, "_thread_runtimes", None)
        if isinstance(app_runtimes, dict):
            for runtime_owner in list(app_runtimes.values()):
                _collect_owner(runtime_owner)

    seen_runtimes: set[int] = set()
    for owner, rt in targets:
        if id(rt) in seen_runtimes:
            continue
        seen_runtimes.add(id(rt))
        owner_tid = str(getattr(owner, "conversation_id", "") or "").strip()
        was_active = bool(getattr(rt, "active", True))
        try:
            aclose = getattr(rt, "aclose", None)
            if callable(aclose):
                await aclose()
            else:
                close_fn = getattr(rt, "close", None)
                if callable(close_fn):
                    res = close_fn(reason=reason) if "reason" in getattr(close_fn, "__code__", type("", (), {"co_varnames": ()})()).co_varnames else close_fn()
                    if asyncio.iscoroutine(res):
                        await res
        finally:
            if getattr(owner, "realtime_runtime", None) is rt:
                owner.realtime_runtime = None
        if was_active or True:
            if owner_tid and owner_tid not in stopped_thread_ids:
                stopped_thread_ids.append(owner_tid)

    stopped = bool(seen_runtimes)
    response: dict[str, object] = {
        "stopped": stopped,
        "threadId": tid or (stopped_thread_ids[0] if len(stopped_thread_ids) == 1 else ""),
    }
    if stopped_thread_ids and not tid:
        response["threadIds"] = stopped_thread_ids
    return response
