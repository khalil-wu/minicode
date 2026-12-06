import { createProjection, fullAccess, terminalStatus, asObject, BridgeError } from "./bridge.mjs";

async function openMuse(input, context, onNotification = () => {}, sdk) {
  sdk ??= await import("@muse-code/sdk");
  if (context?.signal?.aborted) throw new BridgeError("Muse cancelled before startup");
  const readOnly = input.action === "probe" || input.spec.permission_mode === "plan";
  const args = [...(input.spec.args ?? []), "serve"];
  if (readOnly) args.push("--disable-shell", "--disable-write");
  if (input.action === "probe") args.push("--no-session-log");
  else args.push("--trust-workspace");
  if (fullAccess(input.spec)) args.push("--disable-sandbox");
  const env = { ...(input.spec.env ?? process.env), MUSE_NO_AUTO_UPDATE: "1" };
  delete env.META_API_KEY; // Muse's native account owns provider selection.
  const handshake = sdk.spawnMspConnection({
    command: input.spec.command, args, cwd: input.spec.cwd, env,
    shutdownTimeoutMs: 500, onStderr: () => {},
  });
  context.onCancel(() => handshake.close());
  handshake.onNotification(onNotification);
  handshake.onServerRequest(async (request) => {
    if (!["approval/request", "userInput/request"].includes(request.method)) throw new BridgeError("Unsupported Muse server request");
    onNotification(request);
    return {}; // Presentation receipt; approval/decide carries the decision.
  });
  try {
    return await handshake.initialize({
      clientInfo: { name: "minicode", title: "MiniCode", version: "0.1.0" },
      capabilities: { requestedCapabilities: [], userInputDialogs: true },
    });
  } catch (error) { await handshake.close(); throw error; }
}

export async function probeMuse(input, context, sdk) {
  const host = await openMuse(input, context, undefined, sdk);
  context.onCancel(() => host.close());
  try {
    const result = await host.connection.request("model/list", {});
    const models = new Map();
    for (const model of result.models ?? []) {
      if ((model.providerId ?? result.providerId) !== "meta") continue;
      if (typeof model.modelId !== "string" || !model.modelId) continue;
      models.set(model.modelId, { id: model.modelId, name: model.displayLabel || model.modelId, description: model.description,
        reasoning_efforts: Array.isArray(model.variants) ? model.variants.filter(value => typeof value === "string") : [] });
    }
    return {
      // MSP can return cached models without an authenticated account.
      auth: { status: "unknown", message: "Muse SDK does not expose a verified login status" },
      models: [...models.values()], version: host.initializeResult.serverInfo?.version,
    };
  } finally { await host.close(); }
}

export async function runMuse(input, context, sdk) {
  const projection = createProjection(context.emit);
  const items = new Map(), reasoningText = new Map();
  let host, sessionId, turnId, resolveDone, rejectDone, closed = false;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // Protocol callbacks may arrive before a command acknowledges admission.
  done.catch(() => {});
  const approvals = new Map();
  let lastAgentItem = "";
  const onItem = (item, completed) => {
    if (item.turnId && item.turnId !== turnId) return;
    items.set(item.itemId, item);
    const id = item.itemId;
    if (item.kind === "agentMessage") {
      if (lastAgentItem && lastAgentItem !== id) projection.closeText(lastAgentItem, "model_process");
      lastAgentItem = id;
      // Phase is resolved by subsequent tools or the native turn terminal.
      projection.text(id, item.text ?? "");
    } else if (item.kind === "reasoning") {
      const value = Array.isArray(item.summary) ? item.summary.join("\n") : item.text ?? "";
      const previous = reasoningText.get(id) ?? "";
      if (value.startsWith(previous)) projection.thinking(id, value.slice(previous.length), completed);
      reasoningText.set(id, value);
    } else if (item.kind === "toolCall") {
      if (lastAgentItem) projection.closeText(lastAgentItem, "model_process");
      lastAgentItem = "";
      projection.tool(item.callId || id, item.tool || "tool", asObject(item.args), item.visibleOutput || item.failureReason || "",
        completed ? terminalStatus(item.status) : "running");
    }
  };
  const onNotification = ({ method, params: data }) => {
    if (closed || !sessionId || data.sessionId !== sessionId) return;
    try {
      if (["item/started", "item/updated", "item/completed"].includes(method)) onItem(data.item, method === "item/completed");
      else if (method === "item/delta") {
        const item = items.get(data.itemId);
        if (!item || (item.turnId && item.turnId !== turnId)) return;
        if (item.kind === "agentMessage" && (!data.field || data.field === "text")) {
          item.text = (item.text ?? "") + data.delta;
          projection.text(data.itemId, data.delta, { delta: true });
        } else if (item.kind === "reasoning") {
          reasoningText.set(data.itemId, (reasoningText.get(data.itemId) ?? "") + data.delta);
          projection.thinking(data.itemId, data.delta);
        } else if (item.kind === "toolCall" && data.field === "output") {
          context.emit({ kind: "tool_output", id: item.callId || data.itemId, text: data.delta });
        }
      } else if (method === "approval/requested" || method === "approval/request") {
        if (data.turnId !== turnId) return;
        const key = `${data.approvalId}:${data.currentRequirementId?.sourceIndex}`;
        if (approvals.has(key)) return;
        const task = (async () => {
          const answer = await context.approve(data.toolName || "tool", {
            id: data.approvalId, args: asObject(data.rawArgs), choices: data.availableChoices,
            subject: data.subject,
          });
          const approved = ["approve", "allow", "approve_once"].includes(answer?.action);
          const wanted = approved ? "approved" : "denied";
          const feedback = !approved && typeof answer?.guidance === "string" && answer.guidance.trim()
            ? answer.guidance.trim()
            : undefined;
          const choices = Array.isArray(data.availableChoices) ? data.availableChoices : [];
          const choice = (feedback
            ? choices.find((row) => row.decision === wanted && row.acceptsFeedback === true && row.scope === "once")
              ?? choices.find((row) => row.decision === wanted && row.acceptsFeedback === true)
            : undefined)
            ?? choices.find((row) => row.decision === wanted && row.scope === "once")
            ?? choices.find((row) => row.decision === wanted);
          if (!choice) throw new BridgeError("Muse approval has no matching native choice");
          await host.connection.command("approval/decide", {
            sessionId, approvalId: data.approvalId, requirementId: data.currentRequirementId,
            choiceId: choice.choiceId,
            ...(feedback && choice.acceptsFeedback !== false ? { feedback } : {}),
          });
        })();
        approvals.set(key, task);
        task.catch(rejectDone);
      } else if (["userInput/requested", "userInput/request"].includes(method)) {
        if (data.turnId !== turnId || approvals.has(`input:${data.userInputId}`)) return;
        const task = (async () => {
          const questions = Array.isArray(data.questions) ? data.questions : [];
          const answer = await context.approve("request_user_input", { id: data.userInputId, questions: questions.map((question) => ({
            id: question.id, header: question.header, question: question.question,
            multiSelect: question.selection?.mode === "multiple",
            options: Array.isArray(question.options) ? question.options : [],
          })) });
          const answers = questions.map((question) => {
            const values = answer.answers?.[question.id]?.answers ?? [];
            const opts = Array.isArray(question.options) ? question.options : [];
            const selected = values.filter((value) => opts.some((option) => option.label === value));
            const custom = values.filter((value) => !selected.includes(value)).join("\n");
            if (!values.length || custom.length > 500) return null;
            if (question.selection?.mode === "single" && selected.length > 1) throw new BridgeError("Muse question accepts one choice");
            return { questionId: question.id,
              ...(selected.length ? question.selection?.mode === "single" ? { selectedLabel: selected[0] } : { selectedLabels: selected } : {}),
              ...(custom ? selected.length ? { note: custom } : { freeText: custom } : {}),
            };
          });
          await host.connection.command(answers.some((answer) => !answer) ? "userInput/cancel" : "userInput/answer", {
            sessionId, userInputId: data.userInputId, ...(answers.every(Boolean) ? { answers } : {}),
          });
        })();
        approvals.set(`input:${data.userInputId}`, task);
        task.catch(rejectDone);
      } else if (method === "turn/completed" && data.turnId === turnId) {
        const status = terminalStatus(data.terminal);
        const rawReason = (typeof data.error?.message === "string" && data.error.message.trim())
          || (typeof data.reason === "string" && data.reason.trim())
          || "";
        const sanitizedReason = rawReason
          .replace(/\b(sk-[A-Za-z0-9_-]{8,}|Bearer\s+\S+)/gi, "[REDACTED]")
          .slice(0, 500);
        const failureReason = sanitizedReason || (status === "failed" || data.error ? "Muse turn failed" : "");
        resolveDone({
          status,
          ...(data.usage ? { usage: data.usage } : {}),
          ...(failureReason ? { reason: failureReason } : {}),
        });
      }
    } catch (error) { rejectDone(error); }
  };
  try {
    host = await openMuse(input, context, onNotification, sdk);
    context.onCancel(async () => {
      try { if (sessionId && turnId) await host.connection.command("turn/interrupt", { sessionId, turnId }); }
      finally { await host.close(); }
    });
    host.connection.onProtocolError(rejectDone);
    host.connection.closed.then(() => { if (!closed) rejectDone(new BridgeError("Muse connection closed during turn")); });
    const approvalMode = fullAccess(input.spec) ? "allowAll" : "promptUnmatched";
    const opening = input.session_id
      ? await host.connection.command("session/resume", { sessionId: input.session_id, excludeItems: true })
      : await host.connection.command("session/start", {
        workspaceRoot: input.spec.cwd, ...(input.model ? { modelId: input.model } : {}), providerId: "meta", approvalMode,
        permissionProfile: fullAccess(input.spec) ? ":unrestricted" : ":ask-me",
      });
    sessionId = opening.session.sessionId;
    if (input.session_id && sessionId !== input.session_id) throw new BridgeError("Muse resumed a different session");
    if (opening.history?.noneReason === "projectionUnavailable") throw new BridgeError("Muse session has no live view");
    context.session(sessionId);
    if (input.session_id) {
      await host.connection.command("session/setApprovalMode", { sessionId, mode: approvalMode });
      if (input.model) await host.connection.command("session/setModel", { sessionId, model: { modelId: input.model, providerId: "meta" } });
    }
    turnId = host.connection.mintCommandId();
    const admission = await host.connection.command("turn/start", {
      sessionId, input: [{ type: "text", text: input.prompt }], displayText: input.prompt,
      workspaceRoots: [input.spec.cwd], ifBusy: "queue",
      ...(input.spec.reasoning_effort != null ? { reasoningEffort: input.spec.reasoning_effort } : {}),
    }, { commandId: turnId });
    if (admission.turnId !== turnId) throw new BridgeError("Muse changed the admitted turn identity");
    const result = await done;
    projection.finish(result.status);
    return result;
  } catch (error) { projection.finish("failed"); throw error; }
  finally { closed = true; if (host) await host.close(); }
}
