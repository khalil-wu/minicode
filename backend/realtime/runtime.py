"""One realtime service belongs to its original thread, never its visible tab."""
from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import logging
import time
from typing import Any

from websockets.exceptions import ConnectionClosed

from backend.application_network import ApplicationNetworkDenied
from backend.ids import new_uuid7
from backend.agent.turn_state import FINAL_TEXT_SOURCES
from backend.realtime.protocol import Start, transcript_tail_fragment
from backend.realtime.transport import RealtimeConfig, RealtimeConnection

logger = logging.getLogger(__name__)

SIDEBAND_RECONNECT_BASE_DELAY_SECONDS = 0.2
SIDEBAND_RECONNECT_MAX_DELAY_SECONDS = 5.0
SIDEBAND_STABLE_CONNECTION_SECONDS = 30.0
_MAX_U32 = 0xFFFFFFFF


@dataclass
class _OutputAudioState:
    item_id: str
    audio_end_ms: int


def _decoded_samples_per_channel(data: str, num_channels: int) -> int | None:
    try:
        raw_bytes = base64.b64decode(data, validate=True)
    except Exception:
        return None
    channels = max(int(num_channels), 1)
    samples = (len(raw_bytes) // 2) // channels
    if samples < 0 or samples > _MAX_U32:
        return None
    return samples


def _audio_duration_ms(event: dict) -> int:
    raw_rate = event.get("sample_rate", 24000)
    if isinstance(raw_rate, int) and not isinstance(raw_rate, bool) and raw_rate >= 0:
        sample_rate = max(raw_rate, 1)
    else:
        sample_rate = 24000

    raw_channels = event.get("channels") if "channels" in event else event.get("num_channels", 1)
    if isinstance(raw_channels, int) and not isinstance(raw_channels, bool) and raw_channels >= 0:
        num_channels = max(raw_channels, 1)
    else:
        num_channels = 1

    raw_samples = event.get("samples_per_channel")
    if isinstance(raw_samples, int) and not isinstance(raw_samples, bool) and 0 <= raw_samples <= _MAX_U32:
        samples_per_channel: int | None = raw_samples
    else:
        raw_data = next(
            (
                value
                for value in (event.get("audio"), event.get("delta"), event.get("data"))
                if isinstance(value, str)
            ),
            None,
        )
        samples_per_channel = (
            _decoded_samples_per_channel(raw_data, num_channels)
            if isinstance(raw_data, str)
            else None
        )
    if samples_per_channel is None:
        return 0
    return min((samples_per_channel * 1000) // sample_rate, _MAX_U32)


def _sideband_reconnect_delay(rapid_disconnects: int) -> float:
    shift = max(0, int(rapid_disconnects) - 1)
    multiplier = 1 << min(shift, 30)
    return min(
        SIDEBAND_RECONNECT_BASE_DELAY_SECONDS * multiplier,
        SIDEBAND_RECONNECT_MAX_DELAY_SECONDS,
    )


def _websocket_status_code(exc: BaseException) -> int | None:
    response = getattr(exc, "response", None)
    code = getattr(response, "status_code", None)
    if isinstance(code, int):
        return code
    code = getattr(exc, "status_code", None)
    if isinstance(code, int):
        return code
    return None


def _is_sideband_session_ended_error(exc: BaseException) -> bool:
    return _websocket_status_code(exc) in {404, 410}


def _connection_closed_rcvd_code(exc: ConnectionClosed) -> int | None:
    rcvd = getattr(exc, "rcvd", None)
    if rcvd is not None:
        return getattr(rcvd, "code", None)
    return None


@dataclass
class Delegation:
    identity: str
    assistant_message_id: str
    user_message_id: str
    turn_id: str | None = None
    final_sent: bool = False
    final_text: str = ""
    final_item_id: str = ""
    transcript_delta: str = ""
    superseded: bool = False
    steered: bool = False


class RealtimeRuntime:
    def __init__(self, config: RealtimeConfig, start: Start, *, emit, commit, delegate, record_tail, track_admission, startup_context: str, active_changed):
        self.config, self.params = config, start
        self.emit, self.commit, self.delegate = emit, commit, delegate
        self.active_changed = active_changed
        self.desktop_client = None
        self.record_tail, self.track_admission = record_tail, track_admission
        from backend.realtime.prompts import backend_prompt
        instructions = backend_prompt(start, config)
        if start.include_startup_context is not False:
            instructions = "\n\n".join(part for part in (instructions, startup_context) if part)
        self.connection = RealtimeConnection(config, start, instructions)
        self.task: asyncio.Task | None = None
        self.active = False
        self.context_active = False
        self.closing = False
        self.started = False
        self.ended = False
        self.transcripts: dict[str, dict] = {}
        self.delegations: list[Delegation] = []
        self.admissions: set[asyncio.Task] = set()
        self.write_lock = asyncio.Lock()
        self.close_lock = asyncio.Lock()
        self.last_user_item_id = ""
        self.last_handoff_user_item_id = ""
        self.transcript_tail: list[dict] = []
        self.active_handoff_id: str | None = None
        self._promoted_items: set[tuple[str, str]] = set()
        self._admission_lock = asyncio.Lock()
        self._output_audio_state: _OutputAudioState | None = None
        self._reconnecting = False
        self._pending_outbound: list[tuple[str, tuple[Any, ...], dict[str, Any]]] = []

    def launch(self):
        self.active = True
        self.active_changed()
        self.task = asyncio.create_task(self._run(), name=f"realtime:{self.params.thread_id}")
        from backend.async_cleanup import _consume_task_result
        self.task.add_done_callback(_consume_task_result)
        self.task.add_done_callback(lambda _done: self.active_changed())

    async def _send(self, kind, **fields):
        await self.emit({"type": f"thread/realtime/{kind}", "threadId": self.params.thread_id,
            "conversation_id": self.params.thread_id, **fields})

    async def _item(self, item: dict):
        await self.commit(item)
        await self._send("item/completed", item=item, timestamp=datetime.now(timezone.utc).isoformat())

    def _record(self, kind: str, **fields):
        return {"id": str(new_uuid7()), "realtimeSessionId": self.connection.session_id, "type": kind, **fields}

    def _is_v3_sideband(self) -> bool:
        return (
            self.connection.is_sideband
            and self.connection.version == "v3"
            and bool(self.connection.call_id)
        )

    def _can_reconnect_sideband(self) -> bool:
        return self._is_v3_sideband() and not self.closing and self.active

    def _should_treat_close_as_clean(self, exc: BaseException) -> bool:
        if not isinstance(exc, ConnectionClosed):
            return False
        close_code = _connection_closed_rcvd_code(exc)
        if self._is_v3_sideband():
            return close_code == 1000
        return close_code in {1000, 1001}

    async def _dispatch_connection_op(self, op: str, *args, **kwargs):
        if op == "text":
            await self.connection.text(*args, **kwargs)
        elif op == "speech":
            await self.connection.speech(*args, **kwargs)
        elif op == "handoff":
            await self.connection.handoff(*args, **kwargs)
        elif op == "send":
            await self.connection.send(*args, **kwargs)
        else:
            raise ValueError(f"unsupported realtime outbound op: {op}")

    async def _send_or_queue_outbound(self, op: str, *args, **kwargs):
        async with self.write_lock:
            if self._is_v3_sideband():
                if self._reconnecting or self.connection.socket is None or self._pending_outbound:
                    self._pending_outbound.append((op, args, kwargs))
                    return
                try:
                    await self._dispatch_connection_op(op, *args, **kwargs)
                except ApplicationNetworkDenied:
                    raise
                except (ConnectionClosed, OSError):
                    if self.closing or not self.active:
                        raise
                    self._pending_outbound.append((op, args, kwargs))
                    self._reconnecting = True
                    await self.connection.close_transport()
                return
            await self._dispatch_connection_op(op, *args, **kwargs)

    async def _flush_pending_outbound_and_mark_connected(self):
        async with self.write_lock:
            while self._pending_outbound:
                op, args, kwargs = self._pending_outbound[0]
                await self._dispatch_connection_op(op, *args, **kwargs)
                self._pending_outbound.pop(0)
            self._reconnecting = False

    async def _read_socket_loop(self):
        socket = self.connection.socket
        if socket is None:
            raise ConnectionClosed(None, None)
        if hasattr(socket, "recv"):
            while True:
                frame = await socket.recv()
                if not isinstance(frame, str):
                    raise ValueError("realtime transport expected a JSON text frame")
                await self._receive(json.loads(frame))
        else:
            async for frame in socket:
                if not isinstance(frame, str):
                    raise ValueError("realtime transport expected a JSON text frame")
                await self._receive(json.loads(frame))

    def _update_output_audio_state(self, event: dict) -> None:
        raw_item_id = event.get("item_id")
        if not isinstance(raw_item_id, str) or not raw_item_id:
            return
        duration_ms = _audio_duration_ms(event)
        if duration_ms == 0:
            return
        if self._output_audio_state is not None and self._output_audio_state.item_id == raw_item_id:
            self._output_audio_state.audio_end_ms = min(
                self._output_audio_state.audio_end_ms + duration_ms,
                _MAX_U32,
            )
            return
        self._output_audio_state = _OutputAudioState(item_id=raw_item_id, audio_end_ms=duration_ms)

    async def _run(self):
        outcome, reason = "ended", "transport_closed"
        rapid_disconnects = 0
        reconnecting = False
        try:
            await self.connection.open()
            self.started = True
            self.context_active = True
            await self._item(self._record("realtimeSessionStarted"))
            await self._send("started", realtimeSessionId=self.connection.session_id, version=self.connection.version)
            if self.connection.sdp is not None:
                await self._send("sdp", sdp=self.connection.sdp)

            while True:
                connected_at = time.monotonic()
                try:
                    if reconnecting:
                        await self._flush_pending_outbound_and_mark_connected()
                        reconnecting = False
                    await self._read_socket_loop()
                    if self._reconnecting and self._can_reconnect_sideband():
                        raise ConnectionResetError("realtime sideband transport lost during write")
                    break
                except asyncio.CancelledError:
                    reason = "requested"
                    raise
                except ApplicationNetworkDenied as exc:
                    outcome, reason = "failed", "error"
                    logger.warning(
                        "Realtime transport denied by network policy for thread %s: %s",
                        self.params.thread_id,
                        type(exc).__name__,
                    )
                    await self._send("error", message=str(exc))
                    break
                except (ConnectionClosed, OSError) as exc:
                    if not self._reconnecting and self._should_treat_close_as_clean(exc):
                        reason = "transport_closed"
                        break
                    if self._can_reconnect_sideband():
                        async with self.write_lock:
                            self._reconnecting = True
                        await self.connection.close_transport()
                        if self.closing or not self.active:
                            reason = "requested"
                            break
                        if time.monotonic() - connected_at >= SIDEBAND_STABLE_CONNECTION_SECONDS:
                            rapid_disconnects = 0
                        rapid_disconnects += 1
                        delay = _sideband_reconnect_delay(rapid_disconnects)
                        logger.warning(
                            "Realtime V3 sideband transport lost for thread %s (call_id=%s); reconnecting in %.3fs: %s",
                            self.params.thread_id,
                            self.connection.call_id,
                            delay,
                            exc,
                        )
                        reconnecting = True
                        await asyncio.sleep(delay)
                        if self.closing or not self.active:
                            reason = "requested"
                            break
                        try:
                            await self.connection.reconnect_sideband()
                        except asyncio.CancelledError:
                            reason = "requested"
                            raise
                        except Exception as reconnect_exc:
                            if self.closing or not self.active:
                                reason = "requested"
                                break
                            if _is_sideband_session_ended_error(reconnect_exc):
                                logger.info(
                                    "Realtime V3 sideband session ended while reconnecting for thread %s (call_id=%s)",
                                    self.params.thread_id,
                                    self.connection.call_id,
                                )
                                outcome, reason = "ended", "transport_closed"
                                break
                            outcome, reason = "failed", "error"
                            logger.warning(
                                "Failed to reconnect realtime V3 sideband for thread %s: %s",
                                self.params.thread_id,
                                type(reconnect_exc).__name__,
                            )
                            await self._send("error", message=str(reconnect_exc))
                            break
                        continue
                    outcome, reason = "failed", "error"
                    await self._send("error", message=str(exc))
                    break
        except asyncio.CancelledError:
            reason = "requested"
            raise
        except Exception as exc:
            outcome, reason = "failed", "error"
            logger.warning("Realtime transport failed for thread %s: %s", self.params.thread_id, type(exc).__name__)
            await self._send("error", message=str(exc))
        finally:
            self._reconnecting = False
            self.active = False
            self.active_changed()
            await self.connection.close()
            try:
                await self._finish(outcome, reason)
            except Exception:
                self.context_active = False
                logger.exception("Failed to save realtime transcript before closure")
                await self._send("error", message="failed to save the realtime transcript before closure")
                await self._send("closed", reason="error")

    async def _finish(self, outcome: str, reason: str | None):
        if self.ended:
            return
        self.ended = True
        for role, item in tuple(self.transcripts.items()):
            if item["text"]:
                await self._item(item)
                self.transcript_tail.append(item)
        self.transcripts.clear()
        if self.params.flush_transcript_tail_on_session_end and self.transcript_tail:
            tail = "\n".join(f"{item['role']}: {item['text']}" for item in self.transcript_tail)
            await self.record_tail(transcript_tail_fragment(tail), str(new_uuid7()))
            self.transcript_tail.clear()
        self.context_active = False
        if self.started:
            await self._item(self._record("realtimeSessionClosed", outcome=outcome))
        await self._send("closed", reason=reason)

    async def _transcript(self, role: str, text: str, *, done: bool):
        item = self.transcripts.get(role)
        if item is None:
            item = self._record("transcriptSegment", role=role, text="")
            self.transcripts[role] = item
            await self._send("item/started", item=dict(item))
        if done:
            item["text"] = text
            await self._send("transcript/done", role=role, text=text)
            await self._item(item)
            self.transcripts.pop(role, None)
            self.transcript_tail.append(item)
            if role == "user":
                self.last_user_item_id = item["id"]
        else:
            item["text"] += text
            await self._send("item/transcript/delta", itemId=item["id"], delta=text)
            await self._send("transcript/delta", role=role, delta=text)

    async def _receive(self, event: dict):
        kind = event["type"]
        version = self.connection.version
        if kind == "session.updated" or (version == "v3" and kind == "session.started"):
            self.connection.session_id = event.get("session", {}).get("id", self.connection.session_id)
        elif (version == "v3" and kind == "output_audio.delta") or (version == "v2" and kind in {"response.output_audio.delta", "response.audio.delta"}) or (version == "v1" and kind == "conversation.output_audio.delta"):
            if version == "v2":
                self._update_output_audio_state(event)
            audio = {"data": event.get("audio", event.get("delta", event.get("data"))),
                "sampleRate": event.get("sample_rate", 24000), "numChannels": event.get("channels", event.get("num_channels", 1))}
            for source, target in (("samples_per_channel", "samplesPerChannel"), ("item_id", "itemId")):
                if source in event:
                    audio[target] = event[source]
            await self._send("outputAudio/delta", audio=audio)
        elif version == "v3" and kind in {"input_transcript.added", "output_transcript.added"}:
            await self._transcript("user" if kind.startswith("input") else "assistant", event["item"]["text"], done=False)
        elif version == "v3" and kind == "turn.done":
            role, text = event["turn"]["role"], event["turn"]["transcript"]
            if role in {"user", "assistant"}:
                await self._transcript(role, text, done=True)
        elif version != "v3" and (kind == "conversation.item.input_audio_transcription.delta" or (version == "v1" and kind == "conversation.input_transcript.delta")):
            await self._transcript("user", event["delta"], done=False)
        elif version != "v3" and (kind == "conversation.item.input_audio_transcription.completed" or (version == "v1" and kind == "conversation.input_transcript.turn_marked")):
            await self._transcript("user", event["transcript"], done=True)
        elif version != "v3" and (kind in {"response.output_audio_transcript.delta", "response.output_text.delta"} or (version == "v1" and kind == "conversation.output_transcript.delta")):
            await self._transcript("assistant", event["delta"], done=False)
        elif version != "v3" and (kind == "response.output_audio_transcript.done" or (version == "v2" and kind == "response.output_text.done")):
            await self._transcript("assistant", event.get("transcript", event.get("text", "")), done=True)
        elif version != "v3" and (kind == "conversation.item.added" or (version == "v2" and kind == "conversation.item.created")):
            await self._send("itemAdded", item=event["item"])
        elif version == "v1" and kind == "conversation.handoff.requested":
            await self._handoff(event["handoff_id"], event["input_transcript"], event)
        elif version == "v3" and kind == "delegation.created" and event["item"].get("type") == "delegation" and event["item"].get("target") == "client":
            item = event["item"]
            prompt = "".join(part["text"] for part in item["content"] if part["type"] == "input_text")
            await self._handoff(item["id"], prompt, event)
        elif version == "v2" and kind == "conversation.item.done":
            item = event["item"]
            if item.get("type") == "function_call" and item.get("name") == "background_agent":
                self._output_audio_state = None
                arguments = item.get("arguments", "")
                try:
                    decoded = json.loads(arguments)
                except json.JSONDecodeError:
                    decoded = None
                prompt = next((decoded[key].strip() for key in ("input_transcript", "input", "text", "prompt", "query")
                    if isinstance(decoded, dict) and isinstance(decoded.get(key), str) and decoded[key].strip()), arguments)
                await self._handoff(item.get("call_id") or item["id"], prompt, event)
            elif item.get("type") == "function_call" and item.get("name") == "remain_silent":
                self._output_audio_state = None
                async with self.write_lock:
                    await self.connection.send({"type": "conversation.item.create", "item": {
                        "type": "function_call_output", "call_id": item.get("call_id") or item["id"], "output": "{}"}})
        elif kind == "error":
            error = event["error"]
            message = error["message"] if isinstance(error, dict) else str(error)
            if version == "v2" and message.startswith("Conversation already has an active response in progress:"):
                self.connection.response_active = self.connection.response_pending = True
            else:
                await self._send("error", message=message)
        elif version == "v2" and kind == "response.created":
            self.connection.response_active = True
        elif version == "v2" and kind in {"response.done", "response.cancelled"}:
            self._output_audio_state = None
            async with self.write_lock:
                await self.connection.response_finished()
        elif version == "v2" and kind == "input_audio_buffer.speech_started":
            audio_state = self._output_audio_state
            self._output_audio_state = None
            event_item_id = event.get("item_id")
            if not isinstance(event_item_id, str):
                event_item_id = None
            if audio_state is not None and (event_item_id is None or event_item_id == audio_state.item_id):
                async with self.write_lock:
                    await self.connection.send({
                        "type": "conversation.item.truncate",
                        "item_id": audio_state.item_id,
                        "content_index": 0,
                        "audio_end_ms": audio_state.audio_end_ms,
                    })
            await self._send("itemAdded", item=event)
        else:
            logger.debug("Realtime event type %s has no Source projection", kind)

    def _format_pending_transcript_delta(self) -> tuple[str, set[str]]:
        captured_ids: set[str] = set()
        lines: list[str] = []
        for item in self.transcript_tail:
            item_id = item.get("id")
            if item_id:
                captured_ids.add(item_id)
            text = str(item.get("text") or "").strip()
            if text:
                lines.append(f"{item['role']}: {text}")
        for role, item in self.transcripts.items():
            text = str(item.get("text") or "").strip()
            if text and item.get("id") not in captured_ids:
                lines.append(f"{role}: {text}")
        return "\n".join(lines), captured_ids

    async def _handoff(self, identity: str, prompt: str, original: dict):
        if any(item.identity == identity for item in self.delegations):
            return
        await self._send("itemAdded", item={"type": "handoff_requested", "handoffId": identity,
            "inputTranscript": prompt, "source": original})
        if self.params.client_managed_handoffs:
            return
        user_item = self.transcripts.get("user")
        user_id = user_item["id"] if user_item is not None else self.last_user_item_id
        transcript_delta, captured_ids = self._format_pending_transcript_delta()
        delegation = Delegation(
            identity,
            "assistant_" + str(new_uuid7()),
            user_id or "user_" + str(new_uuid7()),
            transcript_delta=transcript_delta,
        )
        self.last_handoff_user_item_id = user_id
        self.delegations.append(delegation)
        self._admit(prompt, delegation, captured_ids)

    def _admit(self, prompt, delegation, captured_ids=None):
        captured = set(captured_ids or ())

        async def admit():
            async with self._admission_lock:
                if self.closing:
                    return
                steered_result = await self.delegate(prompt, delegation)
                if captured:
                    self.transcript_tail = [item for item in self.transcript_tail if item.get("id") not in captured]
                if self.closing:
                    return
                existing_active = next(
                    (
                        item
                        for item in self.delegations
                        if item.identity == self.active_handoff_id
                        and item is not delegation
                        and not item.final_sent
                        and not item.superseded
                    ),
                    None,
                )
                if existing_active is None:
                    existing_active = next(
                        (
                            item
                            for item in self.delegations
                            if item is not delegation
                            and not item.final_sent
                            and not item.superseded
                            and (
                                bool(steered_result)
                                or (delegation.turn_id is not None and item.turn_id == delegation.turn_id)
                            )
                        ),
                        None,
                    )
                if existing_active is not None and (
                    bool(steered_result)
                    or (delegation.turn_id is not None and existing_active.turn_id == delegation.turn_id)
                ):
                    if self.connection.version == "v2":
                        async with self.write_lock:
                            if self.closing:
                                return
                            delegation.steered = True
                            delegation.final_sent = True
                            self.active_handoff_id = existing_active.identity
                            await self.connection.acknowledge_steer(delegation.identity)
                    else:
                        existing_active.superseded = True
                        existing_active.final_sent = True
                        self.active_handoff_id = delegation.identity
                else:
                    self.active_handoff_id = delegation.identity

        task = asyncio.create_task(admit(), name=f"realtime-delegation:{delegation.identity}")
        self.track_admission(task)
        self.admissions.add(task)
        def settled(done):
            self.admissions.discard(done)
            if not done.cancelled() and done.exception() is not None:
                logger.error("Realtime delegation admission failed", exc_info=done.exception())
        task.add_done_callback(settled)

    async def observe_backend_event(self, kind: str, data: dict):
        if not self.active or not self.started or self.closing:
            return
        item = data.get("item", {})
        message_id = str(data.get("message_id") or data.get("assistant_message_id") or "")
        turn_id = str(data.get("turn_id") or data.get("run_id") or "")
        for delegation in self.delegations:
            if not delegation.final_sent and not delegation.superseded and message_id == delegation.assistant_message_id and turn_id:
                delegation.turn_id = turn_id

        candidates = [
            delegation
            for delegation in self.delegations
            if not delegation.final_sent
            and not delegation.superseded
            and delegation.turn_id is not None
            and turn_id == delegation.turn_id
        ]
        if not candidates:
            return
        active_candidate = next((d for d in candidates if d.identity == self.active_handoff_id), None)
        delegation = active_candidate or candidates[-1]
        if self.connection.version == "v2" and self.active_handoff_id and delegation.identity != self.active_handoff_id:
            return

        if kind == "agent_message.delta" and data.get("source") == "commentary":
            text = str(data.get("delta") or data.get("content") or "")
            if text:
                await self._send_or_queue_outbound("handoff", delegation.identity, text, final=False)
        elif kind == "agent.progress" and self.params.backend_reasoning_status and self.connection.version == "v3":
            text = str(data.get("message") or "").encode("utf-8")[:256].decode("utf-8", errors="ignore")
            if text:
                await self._send_or_queue_outbound(
                    "send",
                    {
                        "type": "delegation.context.append",
                        "delegation_item_id": delegation.identity,
                        "channel": "commentary",
                        "content": [{"type": "input_text", "text": "[STATUS] " + text}],
                    },
                )
        elif kind == "item.completed" and item.get("type") == "agent_message" and item.get("source") in FINAL_TEXT_SOURCES:
            text = str(item.get("text") or "")
            if text:
                delegation.final_text, delegation.final_item_id = text, item["id"]
        elif kind == "done":
            status = data.get("status")
            if status in {"completed", "partial"} and delegation.final_text:
                delegation.final_sent = True
                if self.active_handoff_id == delegation.identity:
                    self.active_handoff_id = None
                await self._send_or_queue_outbound("handoff", delegation.identity, delegation.final_text, final=True)
                promoted_key = (turn_id, delegation.final_item_id)
                if promoted_key not in self._promoted_items:
                    self._promoted_items.add(promoted_key)
                    await self._item(self._record("bemItemPromoted", turnId=turn_id,
                        itemId=delegation.final_item_id, presentation={"type": "wholeItem"}))
            elif status is not None:
                delegation.final_sent = True
                if self.active_handoff_id == delegation.identity:
                    self.active_handoff_id = None

    async def append_audio(self, audio):
        if not self.started or not self.active:
            raise ValueError("thread realtime transport is not ready")
        async with self.write_lock:
            if self._is_v3_sideband() and (self._reconnecting or self.connection.socket is None):
                return
            await self.connection.audio(audio)

    async def append_text(self, text, role):
        if not self.started or not self.active:
            raise ValueError("thread realtime transport is not ready")
        await self._send_or_queue_outbound("text", text, role)

    async def append_speech(self, text):
        if not self.started or not self.active:
            raise ValueError("thread realtime transport is not ready")
        await self._send_or_queue_outbound("speech", text)

    async def aclose(self):
        async with self.close_lock:
            self.closing = True
            pending = [task for task in list(self.admissions) if not task.done()]
            if self.task is not None and not self.task.done():
                pending.append(self.task)
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            self.active = False
            self.active_changed()
