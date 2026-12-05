"""Source memory query contracts on the existing owned command transport."""
from backend.services.memory_read_service import memory_status, thread_memory_read


async def handle_thread_memory_read(session, data):
    raw_thread_id = data.get("threadId") if isinstance(data, dict) else None
    thread_id = raw_thread_id.strip() if isinstance(raw_thread_id, str) else ""
    if not thread_id:
        raise ValueError("threadId is required")
    result = await thread_memory_read(session, thread_id)
    await session.emit_command_result("thread/memory/read", "", data={"conversation_id": thread_id, **result})
    return True


async def handle_memory_status(session, data):
    raw_minimum = data.get("minConsolidatedThreads") if isinstance(data, dict) else None
    minimum = 20 if raw_minimum is None else raw_minimum
    result = await memory_status(session, minimum=minimum)
    await session.emit_command_result("memory/status", "", data=result)
    return True


HANDLERS = {"thread/memory/read": handle_thread_memory_read, "memory/status": handle_memory_status}
