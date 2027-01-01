"""Source app-server realtime arguments and version-specific public wire messages."""
from __future__ import annotations

from typing import Annotated, Literal
from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic.alias_generators import to_camel
from html import escape

V1_VOICES = ("juniper", "maple", "spruce", "ember", "vale", "breeze", "arbor", "sol", "cove")
V2_VOICES = ("alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse", "marin", "cedar")
# Codex desktop 49173, app-server 0.180.0-alpha.5.1 thread/realtime/listVoices.
V3_VOICES = V1_VOICES + (
    "marin", "aube", "bubbie", "haetsal", "hanul", "himari", "leher", "miko",
    "neer", "porto", "rindo", "rio", "rivage", "selva", "sonna", "tinta", "viola",
)
Version = Literal["v1", "v2", "v3"]
Role = Literal["user", "assistant", "developer"]


class SourceParams(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, extra="forbid", strict=True, hide_input_in_errors=True)


class AudioChunk(SourceParams):
    data: str
    sample_rate: int = Field(ge=0, le=0xFFFFFFFF)
    num_channels: int = Field(ge=0, le=0xFFFF)
    samples_per_channel: int | None = Field(default=None, ge=0, le=0xFFFFFFFF)
    item_id: str | None = None


class Websocket(SourceParams):
    type: Literal["websocket"]


class Webrtc(SourceParams):
    type: Literal["webrtc"]
    sdp: str


class ExistingCall(SourceParams):
    type: Literal["existingCall"]
    call_id: str


Transport = Annotated[Websocket | Webrtc | ExistingCall, Field(discriminator="type")]


class InitialItem(SourceParams):
    role: Role
    text: str


class Start(SourceParams):
    thread_id: str
    output_modality: Literal["audio", "text"]
    transport: Transport = Websocket(type="websocket")
    version: Version | None = None
    model: str | None = None
    voice: str | None = None
    client_managed_handoffs: bool = False
    delegation_ack_filler: bool | None = None
    flush_transcript_tail_on_session_end: bool = False
    codex_responses_as_items: bool = False
    codex_response_item_prefix: str | None = None
    codex_response_handoff_mode: Literal["thinking", "commentary", "bemTags"] = "thinking"
    backend_reasoning_status: bool = False
    codex_response_handoff_channel_prefixes: dict[str, list[str]] | None = None
    include_startup_context: bool | None = None
    initial_items: list[InitialItem] | None = None
    realtime_start_instructions: str | None = None
    realtime_end_instructions: str | None = None
    prompt: str | None = None
    realtime_session_id: str | None = None
    voice_session_id: str | None = None

    @model_validator(mode="before")
    @classmethod
    def source_optional_defaults(cls, value):
        if isinstance(value, dict):
            value = dict(value)
            for field in ("transport", "clientManagedHandoffs", "flushTranscriptTailOnSessionEnd",
                          "codexResponsesAsItems", "codexResponseHandoffMode"):
                if value.get(field, False) is None:
                    value.pop(field)
        return value


class Thread(SourceParams):
    thread_id: str


class AppendAudio(Thread):
    audio: AudioChunk


class AppendText(Thread):
    text: str
    role: Role = "user"


class AppendSpeech(Thread):
    text: str


COMMAND_PARAMS = {"start": Start, "appendAudio": AppendAudio, "appendText": AppendText,
    "appendSpeech": AppendSpeech, "stop": Thread}
NOTIFICATIONS = ("started", "itemAdded", "item/started", "item/transcript/delta", "item/completed",
    "transcript/delta", "transcript/done", "outputAudio/delta", "sdp", "error", "closed")


def voice_options(version: str) -> tuple[tuple[str, ...], str | None]:
    # V3 advertises no defaultV3 and omits audio when no voice was selected.
    if version == "v3":
        return V3_VOICES, None
    if version == "v2":
        return V2_VOICES, "marin"
    if version == "v1":
        return V1_VOICES, "cove"
    raise ValueError("realtime.version must be v1, v2 or v3")


def voices() -> dict:
    v1, default_v1 = voice_options("v1")
    v2, default_v2 = voice_options("v2")
    return {"voices": {"v1": list(v1), "v2": list(v2), "v3": list(V3_VOICES),
                       "defaultV1": default_v1, "defaultV2": default_v2}}


def input_text(text: str) -> list[dict]:
    return [{"type": "input_text", "text": text}]


def context_chunks(text: str) -> list[str]:
    """Source's 500-byte UTF-8 context append bound, without splitting scalars."""
    pieces, current, size = [], [], 0
    for char in text:
        width = len(char.encode())
        if size + width > 500:
            pieces.append("".join(current)); current, size = [], 0
        current.append(char); size += width
    pieces.append("".join(current))
    return pieces


def text_message(version: str, text: str, role: str) -> dict:
    if version == "v3":
        return {"type": "session.context.append", "content": input_text(text)}
    return {"type": "conversation.item.create", "item": {"type": "message", "role": role,
        "content": [{"type": "output_text" if role == "assistant" else "input_text", "text": text}]}}


def _bound_xml_field(text: str, *, limit: int = 4096) -> str:
    raw = str(text or "")
    escaped_full = escape(raw, quote=False)
    if len(escaped_full.encode("utf-8")) <= limit:
        return escaped_full
    ellipsis = "…"
    budget = max(0, limit - len(ellipsis.encode("utf-8")))
    kept: list[str] = []
    used = 0
    for ch in reversed(raw):
        width = len(escape(ch, quote=False).encode("utf-8"))
        if used + width > budget:
            break
        kept.append(ch)
        used += width
    return escape(ellipsis + "".join(reversed(kept)), quote=False)


def transcript_tail_fragment(transcript: str) -> str:
    instruction = "The user just ended their realtime session. Here is the remaining handoff/transcript tail. You probably do not have to do anything; acknowledge the handoff unless the transcript itself asks for something."
    return ("<realtime_delegation>\n  <source>transcript_tail_flush</source>\n  <input>" + _bound_xml_field(instruction)
        + "</input>\n  <transcript_delta>" + _bound_xml_field(transcript) + "</transcript_delta>\n</realtime_delegation>")


def handoff_delegation_fragment(prompt: str, transcript: str = "") -> str:
    lines = ["<realtime_delegation>", f"  <input>{_bound_xml_field(prompt)}</input>"]
    if str(transcript or "").strip():
        lines.append(f"  <transcript_delta>{_bound_xml_field(transcript)}</transcript_delta>")
    lines.append("</realtime_delegation>")
    return "\n".join(lines)
