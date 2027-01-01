"""ACP v1 agent sessions, streaming updates, model selection and approvals."""
from __future__ import annotations

import asyncio
from contextlib import suppress

from backend.agent.message import AgentEvent
from .transport import AgentProtocolError, await_client_response, open_official_agent


def _content_text(block):
    if not isinstance(block, dict):
        return ""
    if block.get("type") == "text":
        return str(block.get("text") or "")
    if block.get("type") == "resource":
        resource = block.get("resource") or {}
        return str(resource.get("text") or resource.get("uri") or "")
    if block.get("type") == "resource_link":
        return str(block.get("uri") or "")
    return f"[{block.get('type', 'content')}]"


def _permission_outcome(response, options):
    # MiniCode may remember a decision for this session. That never authorizes
    # an agent to store an allow/deny rule across sessions.
    cancelled = {"outcome": "cancelled"}
    action = response.get("action") if isinstance(response, dict) else None
    if action in ("approve", "allow", "approve_once"):
        kind = "allow_once"
    elif action in ("reject", "deny", "reject_once"):
        kind = "reject_once"
    else:
        return cancelled
    if not isinstance(options, list):
        return cancelled
    choices = [option for option in options if isinstance(option, dict)]
    matching = [option.get("optionId") for option in choices if option.get("kind") == kind]
    if len(matching) != 1 or not isinstance(matching[0], str) or not matching[0].strip():
        return cancelled
    if sum(option.get("optionId") == matching[0] for option in choices) != 1:
        return cancelled
    return {"outcome": "selected", "optionId": matching[0]}


class NativeCompactionUnavailable(AgentProtocolError):
    """The current native session does not expose manual compaction."""


async def _discard_setup_updates(client, session_id, *, compact, advertised=None):
    # ACP v1 /protocol/v1/slash-commands: availableCommands replaces the
    # previous list. It can arrive after the session/load response. Never
    # send an unadvertised slash command as an ordinary user prompt.
    deadline = asyncio.get_running_loop().time() + 3
    while not client.notifications.empty() or (compact and advertised is None):
        if client.notifications.empty():
            try:
                notification = await asyncio.wait_for(
                    client.notifications.get(), deadline - asyncio.get_running_loop().time())
            except TimeoutError:
                break
        else:
            notification = client.notifications.get_nowait()
        if "id" in notification:
            await client.respond(notification["id"], error={"code": -32601, "message": "Unsupported client request during session setup"})
        elif compact and notification.get("method") == "_transport/closed":
            raise AgentProtocolError("Official ACP agent exited during session setup")
        elif compact and notification.get("method") == "session/update":
            params = notification.get("params") or {}
            update = params.get("update") or {}
            if params.get("sessionId") == session_id and update.get("sessionUpdate") == "available_commands_update":
                commands = update.get("availableCommands")
                advertised = isinstance(commands, list) and any(
                    isinstance(c, dict) and c.get("name") == "compact" for c in commands)
    if compact and not advertised:
        raise NativeCompactionUnavailable("This ACP session does not advertise /compact")


async def run_acp(spec, *, prompt, model, session_id, emit, approve, save_session,
                  compact=False, on_compaction_started=None):
    async with open_official_agent(spec) as client:
        caps = client.initialize_result.get("agentCapabilities", {})
        if compact and (not session_id or caps.get("loadSession") is not True):
            raise NativeCompactionUnavailable("This ACP agent cannot load the original session")
        if spec.get("provider") == "antigravity":
            await client.request("authenticate", {"methodId": "oauth-personal"})
        elif spec.get("provider") == "grok":
            await client.request("authenticate", {"methodId": "xai.api_key" if spec.get("env", {}).get("XAI_API_KEY") else "cached_token"})
        if compact:
            # Ignore advertisements that predate opening the bound session.
            await _discard_setup_updates(client, session_id, compact=False)
        if session_id and not caps.get("loadSession"):
            history = spec.get("history", [])
            if not history:
                raise AgentProtocolError("This ACP agent cannot resume its session and no conversation handoff is available")
            handoff = "\n\n".join(f"{m['role']}: {m['content']}" for m in history)
            if len(handoff) > 400000:
                raise AgentProtocolError("Conversation is too large to hand off to this ACP agent; start a new conversation")
            prompt = "Continue the following conversation in this workspace. Prior conversation:\n" + handoff + "\n\nNew user message:\n" + prompt
            session_id = ""
        async def open_session():
            return await client.request("session/load" if session_id else "session/new",
                {"cwd": spec["cwd"], "mcpServers": [], **({"sessionId": session_id} if session_id else {})})

        try:
            result = await open_session()
        except AgentProtocolError as error:
            if error.code != -32000 or spec.get("protocol", "acp") != "acp" or spec.get("provider") in {"antigravity", "grok"}:
                raise
            # ACP authentication may be process-local even with stored native
            # credentials. Reapply the previously selected method once.
            methods = [method for method in client.initialize_result.get("authMethods", [])
                       if method.get("type", "agent") == "agent"]
            selected = next((m for m in methods if m.get("id") == spec.get("auth_method_id")), None)
            if selected is None and not spec.get("auth_method_id") and len(methods) == 1:
                selected = methods[0]
            if selected is None:
                raise AgentProtocolError("Choose an authentication method in Models and accounts before continuing") from error
            # No browser/elicitation capability is advertised during a turn.
            # Interactive login belongs to the account setup flow.
            await client.request("authenticate", {"methodId": selected["id"]})
            result = await open_session()
        created = not session_id
        if created:
            session_id = result.get("sessionId")
        if (not isinstance(session_id, str) or not session_id.strip()
                or result.get("sessionId", session_id) != session_id):
            raise AgentProtocolError("Invalid or mismatched ACP session")
        if compact:
            # Refuse before changing any settings on an unsupported session.
            await _discard_setup_updates(client, session_id, compact=True)

        # Older ACP agents return an empty acknowledgement. If they do report
        # state, verify it again after every change, including a mode change
        # that silently resets a previously selected model or reasoning level.
        requested = {}
        active_model = model

        def checked_options(reply, *, mode=None):
            reply = reply or {}
            if reply.get("sessionId", session_id) != session_id:
                raise AgentProtocolError("Mismatched ACP session in configuration response")
            allowed_models = {active_model} if active_model == model else {model, active_model}
            if model and (reply.get("models") or {}).get("currentModelId", active_model) not in allowed_models:
                raise AgentProtocolError("The ACP agent did not apply the selected model")
            if mode and (reply.get("modes") or {}).get("currentModeId", mode) != mode:
                raise AgentProtocolError("The ACP agent did not apply the requested permission mode")
            options = reply.get("configOptions") or []
            for item in options:
                expected = requested.get(item.get("id"))
                if active_model and (item.get("category") == "model" or item.get("id") == "model"):
                    expected = active_model
                if mode and item.get("category") == "mode":
                    expected = mode
                if expected is not None and item.get("currentValue", expected) != expected:
                    raise AgentProtocolError("The ACP agent did not apply the requested session configuration")
            return options

        async def set_option(key, value, *, mode=False):
            requested[key] = value
            reply = await client.request("session/set_config_option",
                {"sessionId": session_id, "configId": key, "value": value})
            return checked_options(reply, mode=value if mode else None)

        config_options = result.get("configOptions") or []
        model_option = next((option for option in config_options
                             if option.get("category") == "model" or option.get("id") == "model"), None)
        effort = spec.get("reasoning_effort")
        if model and model_option:
            if model_option.get("currentValue") != model:
                from .reasoning import config_choices
                canonical_model_ids = {c["value"] for c in config_choices(model_option.get("options"))}
                legacy_model_ids = {
                    m.get("modelId")
                    for m in (result.get("models") or {}).get("availableModels", [])
                    if isinstance(m, dict) and isinstance(m.get("modelId"), str)
                }
                if model not in canonical_model_ids and effort is None and model in legacy_model_ids:
                    reply = await client.request(
                        "session/set_config_option",
                        {"sessionId": session_id, "configId": model_option["id"], "value": model},
                    )
                    reply_options = (reply or {}).get("configOptions") or []
                    returned_model_opt = next(
                        (o for o in reply_options if isinstance(o, dict) and (o.get("category") == "model" or o.get("id") == "model")),
                        None,
                    )
                    returned_thought_opt = next(
                        (o for o in reply_options if isinstance(o, dict) and o.get("category") == "thought_level" and o.get("type") == "select"),
                        None,
                    )
                    actual_model = returned_model_opt.get("currentValue") if returned_model_opt else None
                    actual_thought = returned_thought_opt.get("currentValue") if returned_thought_opt else None
                    valid_canonical = (
                        isinstance(actual_model, str)
                        and actual_model in canonical_model_ids
                        and isinstance(actual_thought, str)
                        and bool(actual_thought.strip())
                    )
                    if valid_canonical:
                        lower_model = model.lower()
                        lower_actual = actual_model.lower()
                        lower_thought = actual_thought.lower()
                        if lower_model == lower_actual or lower_model == f"{lower_actual}-{lower_thought}":
                            pass
                        elif lower_model.startswith(f"{lower_actual}-"):
                            suffix = lower_model[len(lower_actual) + 1:]
                            known_efforts = {
                                c["value"].lower() for c in config_choices(returned_thought_opt.get("options"))
                            } | {"low", "medium", "high", "xhigh", "max", "minimal", "none"}
                            if suffix in known_efforts and suffix != lower_thought:
                                valid_canonical = False
                        else:
                            valid_canonical = False
                    if valid_canonical:
                        active_model = actual_model
                        requested[model_option["id"]] = actual_model
                        config_options = checked_options(reply)
                    else:
                        requested[model_option["id"]] = model
                        config_options = checked_options(reply)
                        if not returned_model_opt:
                            raise AgentProtocolError("The ACP agent did not apply the selected model")
                else:
                    config_options = await set_option(model_option["id"], model)
        elif model:
            current = (result.get("models") or {}).get("currentModelId")
            if current != model:
                changed = await client.request("session/set_model", {"sessionId": session_id, "modelId": model})
                config_options = checked_options(changed)
        if effort is not None:
            from .reasoning import config_choices
            thought = next((o for o in config_options if o.get("category") == "thought_level" and o.get("type") == "select"), None)
            if not thought or effort not in {c["value"] for c in config_choices(thought.get("options"))}:
                raise AgentProtocolError("Reasoning effort is not available in the current ACP session config")
            config_options = await set_option(thought["id"], effort) or config_options
        # Apply only an advertised native mode. Never substitute full access
        # when the provider does not expose the requested permission setting.
        modes = (result.get("modes") or {}).get("availableModes", [])
        full_access = spec.get("permission_mode") in {"bypass", "full_access", "bypassPermissions"}
        if spec.get("provider") == "kiro":
            config_options = await set_option("autopilot", "on" if full_access else "off") or config_options
        wanted = {"yolo", "bypassPermissions", "full-access"} if full_access else {"default", "ask", "supervised"}
        if spec.get("permission_mode") == "plan":
            wanted = {"plan", "read-only"}
        native_mode = next((m.get("id") for m in modes if m.get("id") in wanted), None)
        mode_option = next((option for option in config_options if option.get("category") == "mode"
                            or option.get("id") in {"permissionMode", "permission_mode"}
                            or spec.get("provider") == "fx" and option.get("id") == "mode"), None)
        configured_mode = False
        if mode_option:
            options = mode_option.get("options", [])
            selected = next((option.get("value") for option in options if option.get("value") in wanted), None)
            if selected:
                await set_option(mode_option["id"], selected, mode=True)
                native_mode = selected
                configured_mode = True
        if spec.get("permission_mode") == "plan" and not native_mode:
            raise AgentProtocolError("This ACP agent does not advertise a read-only plan mode")
        if native_mode and not configured_mode:
            changed = await client.request("session/set_mode", {"sessionId": session_id, "modeId": native_mode})
            checked_options(changed, mode=native_mode)
        if created:
            await save_session(session_id)
        # Discard replay notifications produced by session/load: existing
        # history already belongs to MiniCode's durable conversation transcript.
        # Recheck advertisements queued while applying model/mode changes.
        await _discard_setup_updates(client, session_id, compact=compact, advertised=compact)
        # A session without /compact never started an operation. Publishing
        # an item during discovery would turn a capability check into an
        # interrupted operation in the transcript.
        if compact and on_compaction_started is not None:
            await on_compaction_started()
        dispatch_ready = asyncio.Event() if compact else None
        prompt_started = False

        async def send_prompt():
            nonlocal prompt_started
            if dispatch_ready is not None:
                # Publishing progress and scheduling this task can both yield
                # to a replacement command list. Keep the notification reader
                # out until the sending task has checked the latest list.
                try:
                    await _discard_setup_updates(client, session_id, compact=True, advertised=True)
                finally:
                    dispatch_ready.set()
            prompt_started = True
            return await client.request("session/prompt", {
                "sessionId": session_id, "prompt": [{"type": "text", "text": "/compact" if compact else prompt}]}, timeout=None)

        prompt_task = asyncio.create_task(send_prompt())
        read_task = None
        text, item_number, item_id = "", 0, ""
        tools = {}
        usage = {}

        async def finish_text():
            nonlocal text, item_id
            if item_id:
                await emit(AgentEvent.agent_message_completed(text, item_id=item_id))
                text, item_id = "", ""

        async def update(message):
            nonlocal text, item_number, item_id, usage
            method, params = message.get("method"), message.get("params") or {}
            if method == "_transport/closed":
                raise AgentProtocolError("Official ACP agent exited during the turn")
            if ("id" in message and method == "session/request_permission"
                    and (not session_id or params.get("sessionId") != session_id)):
                await client.respond(message["id"], {"outcome": {"outcome": "cancelled"}})
                return
            if params.get("sessionId", session_id) != session_id:
                return
            if "id" in message:
                if method == "session/request_permission":
                    tool = params.get("toolCall") or {}
                    response = await await_client_response(client,
                        approve(str(tool.get("title") or tool.get("kind") or "agent_tool"),
                                {"tool": tool, "options": params.get("options", [])}), terminal=prompt_task)
                    outcome = _permission_outcome(response, params.get("options"))
                    await client.respond(message["id"], {"outcome": outcome})
                else:
                    await client.respond(message["id"], error={"code": -32601, "message": "Client capability not advertised"})
                return
            if method != "session/update":
                return
            data = params.get("update") or {}
            kind = data.get("sessionUpdate")
            if kind == "agent_message_chunk":
                chunk = _content_text(data.get("content"))
                if not chunk:
                    return
                if not item_id:
                    item_number += 1
                    item_id = f"acp-message-{item_number}"
                    await emit(AgentEvent.agent_message_started(item_id=item_id))
                text += chunk
                await emit(AgentEvent.agent_message_delta(chunk, item_id=item_id))
            elif kind == "agent_thought_chunk":
                chunk = _content_text(data.get("content"))
                if chunk:
                    await emit(AgentEvent.thinking_chunk(chunk, source="model"))
            elif kind in {"tool_call", "tool_call_update"}:
                await finish_text()
                key = str(data.get("toolCallId") or "agent-tool")
                previous = tools.get(key, {})
                tools[key] = tool = {**previous, **data}
                acp_kind = {
                    "execute": "commandExecution",
                    "edit": "fileChange",
                    "delete": "fileChange",
                    "move": "fileChange",
                    "read": "fileRead",
                    "search": "workspaceSearch",
                    "fetch": "webSearch",
                }.get(str(tool.get("kind") or "").strip().lower(), "")
                tool_title = str(tool.get("title") or tool.get("kind") or "agent_tool")
                if not previous:
                    await emit(AgentEvent.tool_call(
                        key,
                        tool_title,
                        tool.get("rawInput") if isinstance(tool.get("rawInput"), dict) else {},
                        activity_kind=acp_kind,
                    ))
                raw_content = tool.get("content") or []
                content = "\n".join(
                    _content_text(c.get("content", c) if isinstance(c, dict) else c)
                    for c in raw_content
                )
                if data.get("status") in {"completed", "failed"}:
                    await emit(AgentEvent.tool_result(
                        key,
                        content[:60000] or tool_title,
                        is_error=data["status"] == "failed",
                        tool_name=tool_title,
                        activity_kind=acp_kind,
                    ))
                elif content and content != previous.get("_output"):
                    prior = previous.get("_output", "")
                    # ACP tool content is a replacement snapshot, not a delta.
                    # A rewritten snapshot is shown by its terminal result.
                    delta = content[len(prior):] if content.startswith(prior) else ""
                    if delta:
                        await emit(AgentEvent.tool_output_delta(key, delta[:60000]))
                    tool["_output"] = content
            elif kind == "plan":
                entries = data.get("entries") if isinstance(data.get("entries"), list) else []
                normalized_plan = []
                for entry in entries:
                    if not isinstance(entry, dict):
                        continue
                    raw_status = str(entry.get("status") or "").strip().lower()
                    status_val = (
                        "in_progress"
                        if raw_status in {"inprogress", "in_progress"}
                        else "completed"
                        if raw_status in {"completed", "done"}
                        else "pending"
                    )
                    normalized_plan.append({"step": str(entry.get("content") or ""), "status": status_val})
                await emit(AgentEvent.turn_plan_updated(thread_id="", turn_id="", plan=normalized_plan))
            elif kind == "usage_update":
                usage = {"input_tokens": int(data.get("inputTokens") or 0), "output_tokens": int(data.get("outputTokens") or 0)}

        try:
            if dispatch_ready is not None:
                await dispatch_ready.wait()
                if not prompt_started:
                    return await prompt_task  # Propagate the pre-dispatch protocol error.
            while True:
                if prompt_task.done() and client.notifications.empty():
                    result = prompt_task.result()
                    await finish_text()
                    if compact and (result.get("stopReason") != "end_turn" or result.get("sessionId", session_id) != session_id):
                        raise AgentProtocolError("The ACP agent did not finish compaction")
                    if created and spec.get("provider") == "antigravity" and spec.get("history") and (not result.get("stopReason")
                            or result.get("sessionId", session_id) != session_id):
                        raise AgentProtocolError("The ACP agent did not confirm the history handoff")
                    return {"status": "cancelled" if result.get("stopReason") == "cancelled" else "completed", "usage": usage}
                read_task = asyncio.create_task(client.notifications.get())
                done, _ = await asyncio.wait({read_task, prompt_task}, return_when=asyncio.FIRST_COMPLETED)
                if read_task in done:
                    await update(read_task.result())
                else:
                    read_task.cancel()
                    await asyncio.gather(read_task, return_exceptions=True)
        except asyncio.CancelledError:
            if prompt_started:
                with suppress(Exception):
                    async with asyncio.timeout(3 if compact else None):
                        await client.notify("session/cancel", {"sessionId": session_id})
            raise
        finally:
            for task in (read_task, prompt_task):
                if task is not None and not task.done():
                    task.cancel()
            await asyncio.gather(*(task for task in (read_task, prompt_task) if task is not None), return_exceptions=True)
