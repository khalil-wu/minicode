"""Source concurrent forked retained conversations with monotonic commit and immediate cancellation."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass

from backend.agent.guardian.async_request import prepare_retained
from backend.agent.guardian.async_sampler import GuardianSamplingError

MAX_OUTSTANDING = 16


@dataclass
class ConversationRequest:
    evidence: object
    instructions: str
    checkpoint: object
    context: object
    authorization: object
    reset_token_limit: int
    ready: asyncio.Future
    pending_score: object | None = None


class Reservation:
    def __init__(self, backend: ConversationBackend, index: int):
        self.backend = backend
        self.index = index
        self._submitted = False
        self._abandoned = False
        self._released = False
        self._task: asyncio.Task | None = None
        self._request: ConversationRequest | None = None

    def _release_slot(self) -> None:
        if not self._released:
            self._released = True
            self.backend._release_reservation(self)

    def submit(self, request: ConversationRequest) -> None:
        if self._submitted:
            return
        self._submitted = True
        self._request = request
        if self._abandoned or not self.backend.valid:
            self._release_slot()
            self.backend._superseded(request)
            return
        task = asyncio.create_task(
            self.backend._execute(self, request),
            name=f"guardian-conversation:{self.index}",
        )
        self._task = task
        self.backend._register_task(task)

    def abandon(self, *, force_cancel: bool = False) -> None:
        if not self._submitted:
            if not self._abandoned:
                self._abandoned = True
                self._release_slot()
            return
        # Cancel an in-flight submitted request when explicitly forced (invalidation,
        # caller cancellation, or before a score was delivered). Once a score has
        # been delivered normally, let the stream finish draining to commit history
        # (pending.expired() and backend.invalidate() still cancel it immediately).
        ready = self._request.ready if self._request is not None else None
        score_delivered = ready is not None and ready.done() and not ready.cancelled()
        if force_cancel or not score_delivered:
            self._abandoned = True
            if self._task is not None and not self._task.done():
                self._task.cancel()


class ConversationBackend:
    def __init__(self, sampler, is_current):
        self.sampler = sampler
        self.is_current = is_current
        self.outstanding = 0
        self.valid = True
        self.history = []
        self.cursor = None
        self.reuse_key = None
        self._committed_index = 0
        self._next_index = 0
        self.completed_reviews = 0
        self.audit = []
        self._tasks: set[asyncio.Task] = set()
        self._reservations: set[Reservation] = set()
        self._closed_event = asyncio.Event()
        self._drained_event = asyncio.Event()
        self._drained_event.set()
        # Lifecycle task that resolves once invalidated and all in-flight tasks drain,
        # allowing callers to await/observe backend teardown and collect replaced generations.
        self.worker = asyncio.create_task(self._await_teardown(), name="guardian-conversation-lifecycle")

    async def _await_teardown(self) -> None:
        try:
            await self._closed_event.wait()
            while self._tasks:
                pending = tuple(self._tasks)
                for task in pending:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*pending, return_exceptions=True)
            await self._drained_event.wait()
        finally:
            self.valid = False
            self.history, self.cursor, self.reuse_key = [], None, None

    def _register_task(self, task: asyncio.Task) -> None:
        self._tasks.add(task)
        self._drained_event.clear()

        def _done(completed: asyncio.Task) -> None:
            self._tasks.discard(completed)
            if not self._tasks and not self._reservations:
                self._drained_event.set()

        task.add_done_callback(_done)

    def _release_reservation(self, reservation: Reservation) -> None:
        if reservation in self._reservations:
            self._reservations.discard(reservation)
            self.outstanding = max(0, self.outstanding - 1)
        if not self._tasks and not self._reservations:
            self._drained_event.set()

    def reserve(self) -> Reservation:
        if not self.valid:
            raise GuardianSamplingError("superseded", "Guardian conversation generation has been replaced")
        if self.outstanding >= MAX_OUTSTANDING:
            raise GuardianSamplingError("queue_full", "Guardian conversation queue is full")
        self._next_index += 1
        self.outstanding += 1
        self._drained_event.clear()
        reservation = Reservation(self, self._next_index)
        self._reservations.add(reservation)
        return reservation

    def invalidate(self) -> None:
        self.valid = False
        self.history, self.cursor, self.reuse_key = [], None, None
        self._committed_index = 0
        for reservation in tuple(self._reservations):
            reservation.abandon(force_cancel=True)
        for task in tuple(self._tasks):
            if not task.done():
                task.cancel()
        self._closed_event.set()

    async def _execute(self, reservation: Reservation, request: ConversationRequest) -> None:
        pending = request.pending_score
        try:
            if (
                reservation._abandoned
                or not self.valid
                or not self.is_current(request.authorization)
                or request.ready.cancelled()
                or (pending is not None and pending.is_expired())
            ):
                if not self.is_current(request.authorization):
                    self.history, self.cursor, self.reuse_key = [], None, None
                    self._committed_index = 0
                self._superseded(request)
                return

            key = (request.authorization, request.instructions, request.checkpoint)
            # Fork latest compatible committed history without clearing committed state.
            # Failed, cancelled, or expired runs leave committed history intact.
            if self.history and self._committed_index < reservation.index and self.reuse_key == key:
                base_history = list(self.history)
                base_cursor = self.cursor
            else:
                base_history = []
                base_cursor = None

            prepared = prepare_retained(
                request.evidence,
                base_history,
                base_cursor,
                sampler=self.sampler,
                instructions=request.instructions,
                checkpoint=request.checkpoint,
                reset_token_limit=request.reset_token_limit,
            )
            if (
                reservation._abandoned
                or not self.valid
                or not self.is_current(request.authorization)
                or request.ready.cancelled()
                or (pending is not None and pending.is_expired())
            ):
                self._superseded(request)
                return

            if pending is not None:
                sample_task = asyncio.create_task(
                    self.sampler.sample_retained(
                        prepared,
                        ready=request.ready,
                        instructions=request.instructions,
                        context=request.context,
                        reasoning_effort=request.evidence.config.reasoning_effort,
                    )
                )
                expiry_task = asyncio.create_task(pending.expired())
                try:
                    done, _ = await asyncio.wait(
                        {sample_task, expiry_task},
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                    if expiry_task in done and not sample_task.done():
                        sample_task.cancel()
                        await asyncio.gather(sample_task, return_exceptions=True)
                        history = None
                    else:
                        history = await sample_task
                finally:
                    pending_tasks = [t for t in (sample_task, expiry_task) if not t.done()]
                    for task in pending_tasks:
                        task.cancel()
                    if pending_tasks:
                        await asyncio.gather(*pending_tasks, return_exceptions=True)
            else:
                history = await self.sampler.sample_retained(
                    prepared,
                    ready=request.ready,
                    instructions=request.instructions,
                    context=request.context,
                    reasoning_effort=request.evidence.config.reasoning_effort,
                )

            expired_after = (
                reservation._abandoned
                or request.ready.cancelled()
                or (pending is not None and pending.is_expired())
            )
            if (
                history is not None
                and not expired_after
                and self.valid
                and self.is_current(request.authorization)
            ):
                # Monotonic commit: only newer completions replace committed history.
                if self._committed_index < reservation.index:
                    self.history, self.cursor, self.reuse_key = history, prepared.cursor, key
                    self._committed_index = reservation.index
                self.completed_reviews += 1
                self.audit.append(
                    {
                        "status": "committed",
                        "input_tokens": prepared.input_tokens,
                        "existing_context_tokens": prepared.existing_context_tokens,
                        "transcript_entry_count": prepared.cursor.transcript_entry_count,
                    }
                )
            else:
                self.audit.append({"status": "not_retained"})
        except asyncio.CancelledError:
            self._superseded(request)
            self.audit.append({"status": "not_retained", "reason": "cancelled"})
        except GuardianSamplingError as error:
            if not request.ready.done():
                request.ready.set_exception(error)
            self.audit.append({"status": "not_retained", "reason": error.kind})
        except Exception as error:
            # Never poison the conversation backend on a single transient request failure;
            # deliver the error to this request only and leave committed history intact.
            if not request.ready.done():
                request.ready.set_exception(error)
            self.audit.append({"status": "not_retained", "reason": type(error).__name__})
        finally:
            reservation._release_slot()

    @staticmethod
    def _superseded(request: ConversationRequest) -> None:
        if not request.ready.done():
            request.ready.set_exception(
                GuardianSamplingError("superseded", "Guardian conversation request was superseded")
            )

    async def aclose(self) -> None:
        self.invalidate()
        await asyncio.gather(self.worker, return_exceptions=True)
