"""Local desktop visualization roots through the Source host filesystem entry."""
from __future__ import annotations

import asyncio
from datetime import UTC, datetime
import errno
import logging
from pathlib import Path
import re
from typing import TYPE_CHECKING, cast

from backend.agent.conversation_query_guard import conversation_query_guards
from backend.environments.manager import LocalEnvironment

if TYPE_CHECKING:
    from backend.agent.environment_selection import TurnEnvironment
    from backend.agent.run_context import RunContext
    from backend.conversations.models import ConversationSummary
    from backend.conversations.repository import ConversationRepository


_OPTIONAL_DIRECTORY_CODES = frozenset({
    "EACCES", "EPERM", "EROFS", "ENOENT", "ENOTDIR", "EEXIST", "ENOSPC",
    "EDQUOT", "EIO", "ELOOP", "ENAMETOOLONG",
})
_OPTIONAL_DIRECTORY_PREFIX = re.compile(
    r"(?:^|:\s*)(?:EACCES|EPERM|EROFS|ENOENT|ENOTDIR|EEXIST|ENOSPC|EDQUOT|EIO|ELOOP|ENAMETOOLONG)(?=:|,|\s|$)"
)
_OPTIONAL_DIRECTORY_OS_ERROR = re.compile(
    r"\(os error (?:1|2|3|5|13|17|20|28|30|36|40|62|63|69|112|206)\)"
)
_logger = logging.getLogger(__name__)


def local_visualization_directory_uri(conversation: ConversationSummary, state_root: Path) -> str:
    raw_created_at = str(getattr(conversation, "created_at", "") or "").strip()
    if not raw_created_at:
        raise ValueError("Conversation created_at is empty")
    parsed = datetime.fromisoformat(raw_created_at)
    created_at = parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)
    return state_root.joinpath(
        "visualizations",
        *created_at.strftime("%Y/%m/%d").split("/"),
        conversation.id,
    ).as_uri()


def is_optional_visualization_directory_error(error: BaseException) -> bool:
    if not isinstance(error, Exception):
        return False
    if isinstance(error, OSError) and errno.errorcode.get(error.errno) in _OPTIONAL_DIRECTORY_CODES:
        return True
    message = str(error)
    return bool(_OPTIONAL_DIRECTORY_PREFIX.search(message) or _OPTIONAL_DIRECTORY_OS_ERROR.search(message))


def _assert_current_turn(run_context: RunContext, conversation_id: str) -> None:
    if (run_context.cancel_event is not None and run_context.cancel_event.is_set()
            or conversation_query_guards().active_owner(conversation_id) is not run_context):
        raise asyncio.CancelledError("The turn no longer owns its conversation generation")


async def create_local_visualization_directory(run_context: RunContext, conversation_id: str,
        turn_environment: TurnEnvironment) -> tuple[tuple[str, ...], tuple[str, ...]]:
    """Create through the exact captured local host, then commit its own URI.

    Native FsRequestProcessor::create_directory uses the host local filesystem
    with sandbox=None before changing turn sandbox/runtime roots. MiniCode's
    captured LocalEnvironment.filesystem has the same explicit host entry.
    This call does not reuse, enlarge or retry a model tool's sandbox profile.
    Only the host-computed or previously host-committed URI reaches that entry.
    Return the native builder's successful and unavailable root collections;
    unknown/cancel errors propagate rather than becoming unavailable roots.
    """
    if run_context.session_source != "desktop" or not isinstance(turn_environment.environment, LocalEnvironment):
        return (), ()
    if turn_environment.config.sandbox_mode not in {"workspace-write", "danger-full-access"}:
        return (), ()
    from backend.config_helpers import STATE_ROOT
    from backend.conversations.repository import ConversationLifecycleBusyError

    _assert_current_turn(run_context, conversation_id)
    repository = cast("ConversationRepository", run_context.conversation_repository)
    # Fence concurrent conversation deletion during host I/O + URI commit while
    # degrading gracefully on transient lifecycle lock contention or malformed timestamps.
    for attempt in range(3):
        try:
            with repository.conversation_lifecycle(conversation_id):
                conversation = repository.get_conversation_summary(conversation_id)
                if conversation is None:
                    raise asyncio.CancelledError("The conversation no longer exists in the admitted store")
                try:
                    directory_uri = (
                        conversation.visualization_directory_uri
                        or local_visualization_directory_uri(conversation, STATE_ROOT)
                    )
                except (ValueError, TypeError):
                    _logger.warning(
                        "Optional turn directory skipped: invalid conversation created_at",
                        exc_info=True,
                        extra={"conversation_id": conversation_id},
                    )
                    return (), ()
                try:
                    try:
                        await turn_environment.environment.filesystem.create_directory(
                            directory_uri,
                            sandbox=None,
                            recursive=True,
                            follow_symlinks=True,
                        )
                    finally:
                        _assert_current_turn(run_context, conversation_id)
                except Exception as error:
                    if not is_optional_visualization_directory_error(error):
                        raise
                    _logger.warning(
                        "Optional turn directory unavailable",
                        exc_info=True,
                        extra={"conversation_id": conversation_id, "directory_uri": directory_uri},
                    )
                    return (), (directory_uri,)
                if not conversation.visualization_directory_uri:
                    stored = repository.set_visualization_directory_uri(conversation_id, directory_uri)
                    if stored is None:
                        raise asyncio.CancelledError("The conversation no longer exists in the admitted store")
                _assert_current_turn(run_context, conversation_id)
                return (directory_uri,), ()
        except ConversationLifecycleBusyError:
            _assert_current_turn(run_context, conversation_id)
            if attempt < 2:
                await asyncio.sleep(0.02 * (attempt + 1))
                continue
            _logger.warning(
                "Optional turn directory skipped: conversation lifecycle lock busy",
                extra={"conversation_id": conversation_id},
            )
            return (), ()
    return (), ()
